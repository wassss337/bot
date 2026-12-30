/**
 * A human-like Mineflayer AFK bot system designed to keep Minecraft servers alive
 * by simulating real player behavior, including movement, interaction, and chat responses.
 *
 * Now supports MULTIPLE bots (configured in 'config.json' as a "bots" array).
 * Each bot runs fully independently:
 * - Auto-reconnect (different delays for server offline vs. in-game disconnects)
 * - Connection timeout watchdog
 * - Random "human-like" actions (walking, looking, jumping, etc.)
 * - Social interaction (responds to chat mentions)
 */

// --- 1. IMPORTS ---

const mineflayer = require('@wp2508/mineflayer');
const config = require('./config.json');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { GoalNearXZ } = goals;

// --- 2. CONSTANTS ---

// Reconnect delay for in-game disconnects (e.g., kicked, connection lost)
const RECONNECT_DELAY = 10000;      // 10 seconds

// Reconnect delay for initial connection failures (e.g., server is offline)
const RECONNECT_FAIL_DELAY = 300000; // 5 minutes

// Time to wait for a server tick before assuming a frozen connection
const WATCHDOG_TIMEOUT = 45000;    // 45 seconds

// Proactive reconnect timer to simulate a player taking a break (3 hours)
const SESSION_DURATION = 10800000; // 3 hours

// Optional stagger: delay between starting each bot, so they don't all
// connect in the same second (looks less suspicious on the server side)
const BOT_START_STAGGER = 15000;   // 15 seconds between each bot launch

// --- 3. GLOBAL HELPER ---

/**
 * Generates a random integer within a specified range.
 * @param {number} min - The minimum value (inclusive).
 * @param {number} max - The maximum value (inclusive).
 * @returns {number} A random integer.
 */
function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Generates a unique instance ID for logging (bot1, bot2, ...).
 */
let instanceCounter = 0;

// --- 4. MAIN BOT FUNCTION ---

/**
 * Creates and runs a single bot instance with its own state and logic.
 * Recursively calls itself (via handleDisconnect) to handle reconnects.
 * @param {object} botConfig - The per-bot config (username, etc.)
 */
/**
 * Creates and runs a single bot instance with its own state and logic.
 * Recursively calls itself (via handleDisconnect) to handle reconnects.
 * @param {object} botConfig - The per-bot config (username, etc.)
 */
function createAndRunBot(botConfig) {
  // Merge top-level server settings (host, port, version) with this bot's own settings.
  // Bot-specific fields (label, botUsername) override the common ones.
  botConfig = { ...config, ...botConfig };

  const instanceId = botConfig.label || `bot${++instanceCounter}`;
  const log = (msg) => console.log(`[${instanceId}] ${msg}`);
  const logError = (msg) => console.error(`[${instanceId}] ${msg}`);

  log(`Attempting to connect to server ${botConfig.serverHost}:${botConfig.serverPort}...`);

  // --- State Variables (each bot has its OWN copies of these) ---

  // Tracks if the bot has ever spawned in the world.
  // Crucial for the 10-sec vs 5-min reconnect logic.
  let hasSuccessfullySpawned = false;

  // Prevents duplicate reconnect logic from 'error' and 'end' firing simultaneously.
  let isDisconnecting = false;

  // Tracks the bot's current state for action toggling.
  let isSneaking = false;

  // Timestamp for chat reply cooldown to prevent spam.
  let lastChatReply = 0;

  // Timer object for the connection watchdog.
  let watchdogTimer = null;

  // Timers for the random action loop and session limit (so we can clean them up)
  let actionLoopTimer = null;
  let sessionTimer = null;

  // --- Bot Initialization ---

  const bot = mineflayer.createBot({
    host: botConfig.serverHost,
    port: botConfig.serverPort,
    username: botConfig.botUsername,
    auth: 'offline',

    // IMPORTANT: We MUST specify the version manually.
    // Aternos and other servers often fail auto-detection ('version: false'),
    // causing a '-1' protocol error. Read from this bot's config.
    version: botConfig.serverVersion,

    viewDistance: botConfig.viewDistance || 'normal',

    // Helps mineflayer's internal timeout detection.
    checkTimeoutInterval: WATCHDOG_TIMEOUT
  });

  // --- Plugin Loading ---

  bot.loadPlugin(pathfinder);

  // --- Internal Helper Functions ---

  /**
   * (Watchdog) Resets the timeout timer.
   * Called on every 'physicTick', proving the connection is alive.
   */
  function resetWatchdog() {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(forceReconnect, WATCHDOG_TIMEOUT);
  }

  /**
   * (Watchdog) Called if the watchdog timer is not reset in time.
   * Forces a disconnect, which triggers the 'end' event and reconnect logic.
   */
  function forceReconnect() {
    log(`WATCHDOG: No server tick received for ${WATCHDOG_TIMEOUT / 1000}s. Forcing reconnect...`);
    bot.end('watchdog_timeout'); // 'end' event will call handleDisconnect
  }

  /**
   * Unified function to handle all disconnect/error scenarios.
   * Prevents duplicate timers and manages the 10-sec vs 5-min logic.
   * @param {string} reason - The reason for the disconnect.
   */
  function handleDisconnect(reason) {
    // If we are already handling a disconnect, ignore subsequent events.
    if (isDisconnecting) return;
    isDisconnecting = true; // Set flag

    logError(`⛔️ Bot Disconnected/Failed! Reason: ${reason}`);

    // Clean up all timers for THIS bot instance
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (actionLoopTimer) clearTimeout(actionLoopTimer);
    if (sessionTimer) clearTimeout(sessionTimer);

    // Smart Reconnect Logic:
    if (hasSuccessfullySpawned) {
      // Bot was in-game, so it's a normal disconnect. Reconnect quickly.
      log(`Attempting to reconnect in ${RECONNECT_DELAY / 1000} seconds...`);
      setTimeout(() => createAndRunBot(botConfig), RECONNECT_DELAY);
    } else {
      // Bot NEVER spawned. Server is likely offline. Reconnect slowly.
      log(`[System] Failed to connect (Server offline?). Attempting to reconnect in ${RECONNECT_FAIL_DELAY / 1000 / 60} minutes...`);
      setTimeout(() => createAndRunBot(botConfig), RECONNECT_FAIL_DELAY);
    }
  }

  /**
   * The core "human-like" action loop.
   * Selects a random action and performs it, then schedules the next call.
   */
  function performRandomAction() {
    // Safety check in case bot disconnected mid-action
    if (!bot.entity) return;

    const actionId = randomInt(0, 10); // We have 11 actions (0-10)
    log(`[Action] Performing Action ID: ${actionId}`);

    // Stop any pathfinder movement if we're doing a stationary action
    if (actionId !== 5 && bot.pathfinder.isMoving()) {
      log(' -> Stopping pathfinder for a stationary action.');
      bot.pathfinder.stop();
    }

    switch (actionId) {
      case 0: { // Short Random Movement Burst
        const directions = ['forward', 'back', 'left', 'right'];
        const direction = directions[randomInt(0, 3)];
        const duration = randomInt(100, 300);
        log(` -> Moving ${direction} for ${duration}ms`);
        bot.setControlState(direction, true);
        setTimeout(() => { if (bot && bot.entity) { bot.setControlState(direction, false); } }, duration);
        break;
      }

      case 1: // Jump
        log(' -> Jumping');
        bot.setControlState('jump', true);
        bot.setControlState('jump', false); // Can be set false immediately
        break;

      case 2: { // Look Around
        const yaw = Math.random() * Math.PI * 2 - Math.PI;             // Full 360 horizontal
        const pitch = (Math.random() * (Math.PI / 2)) - (Math.PI / 4); // Realistic vertical
        log(' -> Looking around');
        bot.look(yaw, pitch, false);
        break;
      }

      case 3: { // "Fake" Mining (Swing arm at nearby block)
        log(' -> "Fake" mining a nearby block...');
        const block = bot.findBlock({ matching: (blk) => blk.type !== 0, maxDistance: 3 });
        if (block) {
          bot.lookAt(block.position, false, () => {
            bot.swingArm();
            setTimeout(() => bot.swingArm(), 300);
            setTimeout(() => bot.swingArm(), 600);
          });
        } else { bot.swingArm(); } // Swing at air if no block found
        break;
      }

      case 4: // Toggle Sneak
        isSneaking = !isSneaking;
        log(` -> Toggling sneak state: ${isSneaking}`);
        bot.setControlState('sneak', isSneaking);
        break;

      case 5: { // Wander (Pathfinder)
        if (bot.pathfinder.isMoving()) {
          log(' -> Already wandering, skipping.');
          break;
        }
        log(' -> Wandering to a new location...');
        const pos = bot.entity.position;
        const targetX = pos.x + randomInt(-16, 16);
        const targetZ = pos.z + randomInt(-16, 16);
        const goal = new GoalNearXZ(targetX, targetZ, 2); // 2-block radius tolerance
        bot.pathfinder.setGoal(goal);
        break;
      }

      case 6: { // Switch Hotbar Slot
        const newSlot = randomInt(0, 8);
        log(` -> Switching hotbar to slot ${newSlot}`);
        bot.setQuickBarSlot(newSlot);
        break;
      }

      case 7: { // Look at Nearest Player
        const player = bot.nearestEntity((e) => e.type === 'player' && e.username !== bot.username);
        if (player) {
          log(` -> Looking at nearby player: ${player.username}`);
          bot.lookAt(player.position.offset(0, player.height, 0)); // Look at their eyes
        } else {
          log(' -> Tried to look at player, but no one is nearby.');
          performRandomAction(); // Do another action instead
          return; // Exit current function call
        }
        break;
      }

      case 8: // Do Nothing (Idle)
        log(' -> Idling for a moment...');
        // The setTimeout at the end handles the delay
        break;

      case 9: { // Break Grass/Flowers
        log(' -> Looking for grass/flowers to break...');
        const blockToBreak = bot.findBlock({
          matching: (blk) => ['grass', 'short_grass', 'poppy', 'dandelion', 'dead_bush'].includes(blk.name),
          maxDistance: 6,
        });
        if (blockToBreak) {
          log(` -> Found and breaking ${blockToBreak.name}`);
          bot.lookAt(blockToBreak.position.offset(0.5, 0.5, 0.5), false, () => {
            bot.dig(blockToBreak); // Automatically swings arm
          });
        } else { log(' -> No grass/flowers nearby.'); }
        break;
      }

      case 10: { // Toss Random Item
        log(' -> Tossing a random inventory item...');
        // Filter for main inventory (slots 9-35) to avoid tossing armor/hotbar
        const mainInventoryItems = bot.inventory.items().filter(item => item.slot >= 9 && item.slot <= 35);
        if (mainInventoryItems.length > 0) {
          const itemToToss = mainInventoryItems[randomInt(0, mainInventoryItems.length - 1)];
          log(` -> Tossing 1x ${itemToToss.name}`);
          bot.toss(itemToToss.type, null, 1); // Toss one of that item
        } else { log(' -> No items in main inventory to toss.'); }
        break;
      }
    }

    // Schedule the next random action after a random delay
    const nextActionDelay = randomInt(2000, 7000); // 2-7 second delay
    log(`[Info] Next action in ${nextActionDelay}ms...\n`);
    actionLoopTimer = setTimeout(performRandomAction, nextActionDelay);
  }


  // --- Event Listeners ---

  /**
   * Called once the bot successfully spawns in the world.
   * Entry point for all "in-game" logic.
   */
  bot.on('spawn', () => {
    hasSuccessfullySpawned = true; // Mark as successfully connected
    log(`✅ ${botConfig.botUsername} has spawned!`);

    // Configure pathfinder with default movements for this world
    const defaultMove = new Movements(bot);
    bot.pathfinder.setMovements(defaultMove);

    // Start the "human-like" action loop after a short delay
    setTimeout(() => {
      log("Starting random action cycle...");
      performRandomAction();
    }, 3000);

    // Start the connection watchdog
    log('[System] Watchdog started.');
    resetWatchdog();

    // Proactive 3-Hour Reconnect (Human-like behavior)
    log(`[System] Session timer started. Bot will proactively reconnect in ${SESSION_DURATION / 1000 / 60 / 60} hours.`);
    sessionTimer = setTimeout(() => {
      log('[System] Proactive 3-hour session timer elapsed. Triggering a reconnect...');
      bot.end('proactive_session_reconnect'); // 'end' event will call handleDisconnect
    }, SESSION_DURATION);
  });

  /**
   * (Watchdog) "Pets" the watchdog on every server physics tick.
   */
  bot.on('physicTick', resetWatchdog);

  /**
   * Handles incoming chat messages for social interaction.
   * Each bot only reacts to mentions of ITS OWN username.
   */
  bot.on('chat', (username, message) => {
    if (username === bot.username) return; // Ignore self

    const messageLower = message.toLowerCase();
    const botNameLower = botConfig.botUsername.toLowerCase();

    // Check if this bot's name was mentioned
    if (messageLower.includes(botNameLower)) {
      log(`[Chat] Mentioned by ${username}: ${message}`);

      // Cooldown check (30 seconds) to prevent spam
      const now = Date.now();
      if (now - lastChatReply < 30000) {
        log('[Chat] Reply cooldown active, ignoring.');
        return;
      }
      lastChatReply = now; // Reset cooldown

      // Select a random "AFK" reply
      const replies = ["Sorry, I'm AFK.", "brb", "zZzZz...", "?"];
      const reply = replies[randomInt(0, replies.length - 1)];

      // Wait a "human" delay (1.5-4.5s) before replying
      const replyDelay = randomInt(1500, 4500);
      setTimeout(() => { if (bot && bot.entity) bot.chat(reply); }, replyDelay);
    }
  });

  /**
   * Handles connection errors (e.g., server offline, protocol mismatch).
   */
  bot.on('error', (err) => {
    logError(`⚠️ Error: ${err.message}`);
    handleDisconnect(err.message);
  });

  /**
   * Handles being kicked from the server.
   */
  bot.on('kicked', (reason) => {
    hasSuccessfullySpawned = true; // If kicked, we must have spawned before
    handleDisconnect(`Kicked: ${JSON.stringify(reason)}`);
  });

  /**
   * Handles the end of the connection (any reason).
   * The 'isDisconnecting' flag prevents duplicate reconnect logic.
   */
  bot.on('end', (reason) => {
    handleDisconnect(`Connection ended: ${reason}`);
  });
}


// --- 5. INITIAL CALL: LAUNCH ALL BOTS ---

/**
 * Starts every bot from config.bots with a stagger delay
 * so they don't connect simultaneously.
 */
function launchAllBots() {
  const bots = config.bots || [];

  if (bots.length === 0) {
    console.error('[System] No bots found in config.json! Add a "bots" array.');
    process.exit(1);
  }

  console.log(`[System] Launching ${bots.length} bots with a ${BOT_START_STAGGER / 1000}s stagger...`);

  bots.forEach((botConfig, index) => {
    setTimeout(() => {
      createAndRunBot(botConfig);
    }, index * BOT_START_STAGGER);
  });
}

launchAllBots();
