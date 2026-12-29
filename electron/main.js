'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  WebContentsView,
  dialog,
  ipcMain,
  nativeImage,
  screen,
  session,
  shell,
} = require('electron');
const { autoUpdater } = require('electron-updater');

const pkg = require('../package.json');
const STATION_ICON = path.join(__dirname, 'ui', 'assets', 'station.png');
const { buildFrameRateThrottleScript } = require('./frame-rate-throttle');
const { buildProfilePerformancePolicyScript } = require('./profile-performance-policy');
const { createSessionSummary } = require('./session-summary');
const { createFileLogger, teeConsole } = require('./logger');
const { runSmokeVerification } = require('./smoke-test');
const AUTO_SWITCH_XP_RETRY_MS = 1000;
const AUTO_SWITCH_XP_CONFIRM_TIMEOUT_MS = 5000;
const AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS = 15_000;
const AUTO_CAPTURE_CONFIRM_TIMEOUT_MS = 1500;
// Keep enough throws in flight to clear full AoE waves without flooding the game socket.
const AUTO_CAPTURE_MAX_IN_FLIGHT = 8;
const AUTO_CAPTURE_SEND_GAP_MS = 60;
const AUTO_CAPTURE_STATS_LOG_MS = 5 * 60_000;
const AUTO_BATTLE_PASS_CONFIRM_TIMEOUT_MS = 5 * 60_000;
const AUTO_BATTLE_PASS_POLL_MS = 60_000;
const AUTO_RESTOCK_RETRY_MS = 30_000;
const AUTO_RESTOCK_SCOUT_CACHE_MS = 60_000;
const MEMORY_SNAPSHOT_INTERVAL_MS = 5000;
// Auto Switch XP: Route Scout is CPU-heavy, so routine drift (partner level/stats, bestiary
// kill counts) is coalesced to at most one re-evaluation per minute, while changes that
// can flip the best route (active partner, moves, boosts, bike, bounties, catalog) re-run
// promptly. A slow forced refresh still picks up time-based expiries and live telemetry.
const AUTO_SWITCH_XP_POLL_MS = 60_000;
const AUTO_SWITCH_XP_MIN_REEVALUATE_MS = 60_000;
const AUTO_SWITCH_XP_FORCED_REFRESH_MS = 180_000;
const AUTO_SWITCH_XP_MAX_ATTEMPTS = 3;
const AUTO_SWITCH_XP_RETRY_COOLDOWN_MS = 60_000;
const AUTO_RESTOCK_REPLAN_MS = 30_000;
const STATE_BROADCAST_MIN_INTERVAL_MS = 250;
const GRID_HIDE_DELAY_MS = 250;
const SESSION_SUMMARY_BROADCAST_DELAY_MS = 750;
// Automatic recovery of crashed renderers and failed page loads (network outages).
const SLOT_RECOVERY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
const SLOT_CRASH_WINDOW_MS = 10 * 60_000;
const SLOT_MAX_CRASHES_PER_WINDOW = 3;
// Permissions an idle game never needs; everything else keeps Chromium's default.
const DENIED_SLOT_PERMISSIONS = new Set([
  'geolocation',
  'media',
  'midi',
  'midiSysex',
  'display-capture',
  'hid',
  'serial',
  'usb',
  'idle-detection',
  'window-management',
]);
const { createAutoUpdater } = require('./auto-update');
const { applyChromiumFlags } = require('./chromium-flags');
const {
  sendPerformancePolicy,
  setSlotBackgroundThrottling,
  applyFpsAndThrottlePolicy,
  getProfileDefaults,
  resolveProfileName,
} = require('./performance-profiles');
const { createMemoryMonitor } = require('./memory-monitor');
const {
  CATALOG_CACHE_FILENAME,
  loadCatalogCache,
  saveCatalogCache,
  createWelcomeInterner,
  createSlotCatalogView,
} = require('./catalog-cache');
const {
  scheduleHiddenTrim,
  restoreVisibleSlot,
  cancelHiddenTrim,
  computeSlotExtraSpawns,
  evaluateAutoScoutAsync,
  createStaggeredSlotStarter,
} = require('./slot-trim');
const {
  resolveThemeChromeColors,
  buildWindowChromeOptions,
  applyThemeToChrome,
  attachShortcutForwarder,
  captureStageFrame,
} = require('./window-chrome');
const { createQuitLifecycle, createTrayController } = require('./tray');
const { createNotificationManager, detectShinyCaptureEvent } = require('./notifications');
const {
  createAutoCaptureState,
  resetAutoCaptureGameState,
  updateAutoCapturePlayer,
  updateAutoCaptureField,
  updateAutoCaptureBattle,
  collectAutoCaptureThrows,
  nextAutoCaptureRecheckDelay,
  filterAutoCaptureQueue,
  findAutoCaptureThrowBySlot,
  markAutoCaptureThrowSent,
  reportAutoCaptureSendResult,
  confirmAutoCaptureThrow,
  timeoutAutoCaptureThrow,
  resolveAutoCaptureThrow,
  settleThrowsForEndedSlots,
  recordExternalAutoCaptureBall,
  autoCaptureStatsSnapshot,
} = require('./auto-capture');
const {
  isValidHuntSlug,
  resolveBestXpRoute,
  getHuntSwitchLockDelayMs,
  buildAutoSwitchXpSignatures,
} = require('./auto-switch-xp');
const {
  createAutoBattlePassState,
  getDailyPassState,
  chooseAutoBattlePassRedeemAction,
  reportAutoBattlePassSendResult,
  reportAutoBattlePassCompletion,
} = require('./auto-battle-pass');
const { planAutoRestock } = require('./auto-restock');
const { MarketSniper, normalizeMarket } = require('./market-sniping');
const { MarketPublisher } = require('./market-publisher');
const { PokedexChase, normalizeChase } = require('./pokedex-chase');
const {
  ACCOUNT_IDS,
  resolveAppDataDir,
  createConfigStore,
} = require('./config-store');
const { computeViewLayout, normalizeRect } = require('./layout');
const {
  buildUserAgents,
  configureSessionUserAgent,
  attachWebContentsUserAgentPolicy,
  extractNavDetails,
} = require('./user-agent');
const {
  ELEMENT_TYPES,
  createPlayerStateStore,
  createFieldTelemetry,
  resolveActiveBountyEffects,
  bountyExtraSpawnCount,
  resolveCycleDateKey,
  evaluateRoutes,
  evaluateBountyBoard,
  clearCombatMemo,
} = require('./scout');
const {
  evaluatePreparedSlotScout,
  slimScoutResultForUi,
} = require('./scout/slot-evaluation');
const { createScoutWorkerClient } = require('./scout-worker-client');
const { createStreamFarm } = require('./stream-farm/manager');

if (process.argv.includes('--version')) {
  process.stdout.write(`${pkg.productName} ${pkg.version}\n`);
  process.exit(0);
}

const IS_SMOKE_TEST = process.argv.includes('--smoke-test') || process.env.POKEIDLE_SMOKE_TEST === '1';
const APP_DATA_DIR = resolveAppDataDir();
const TELEMETRY_STORAGE_PATH = path.join(APP_DATA_DIR, 'field-telemetry.json');
fs.mkdirSync(APP_DATA_DIR, { recursive: true });
app.setPath('userData', APP_DATA_DIR);
app.setPath('sessionData', APP_DATA_DIR);

// Mirror main-process console output into <data dir>/logs/main.log for bug reports. Only
// inside a real Electron runtime: the unit tests load this file with a mocked Electron.
const IS_ELECTRON_RUNTIME = Boolean(process.versions.electron);
if (IS_ELECTRON_RUNTIME) {
  if (process.platform === 'win32') app.setAppUserModelId('io.github.soletherpy.pokeidlefarmmanager');
  teeConsole(createFileLogger(path.join(APP_DATA_DIR, 'logs')));
  console.info(
    `[Main] ${pkg.productName} ${pkg.version} starting ` +
    `(Electron ${process.versions.electron}, ${process.platform}-${process.arch}).`,
  );
  process.on('uncaughtException', (error) => {
    console.error('[Main] Uncaught exception:', error);
    if (!app.isReady()) {
      try {
        dialog.showErrorBox(pkg.productName, `The app could not start.\n\n${error?.stack || error}`);
      } catch {
        // Nothing else can be reported this early.
      }
      app.exit(1);
    }
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[Main] Unhandled promise rejection:', reason);
  });
}

const USER_AGENTS = buildUserAgents(app.userAgentFallback, process.versions.electron);
app.userAgentFallback = USER_AGENTS.electron;
// Account sessions -> their partition name (used to keep auth popups in the same partition).
const managedSlotSessions = new WeakMap();
const permissionConfiguredSessions = new WeakSet();

const configStore = createConfigStore(APP_DATA_DIR);
applyChromiumFlags(app, configStore.peek());

const CATALOG_CACHE_PATH = path.join(APP_DATA_DIR, CATALOG_CACHE_FILENAME);
const welcomeInterner = createWelcomeInterner();
const quitLifecycle = createQuitLifecycle();
let trayController = null;
let updateController = null;
let memoryMonitor = null;
let memoryTickTimer = null;
let configRevision = 1;
let stateRevision = 0;
let lastSentConfigRevision = 0;
const lastStreamAlerts = new Map();

let mainWindow = null;
let openingNavigation = null;
let shellHasRequestedState = false;
let viewMode = 'dashboard';
let activeSlot = 'main';
let stageBounds = null;
let overlayOpen = false;
let statePushTimer = null;
let lastStateBroadcastAt = 0;
let stateBroadcastDeferred = false;
let boundsSaveTimer = null;
let telemetrySaveTimer = null;
let telemetryWriteInFlight = false;
let telemetryWriteQueued = false;
let finalTelemetryFlush = false;

const sharedCatalog = {
  version: null,
  revision: 0,
  speciesMap: new Map(),
};
// Base item catalog (/assets/items.json, heal + revive items) shared by every slot; the
// welcome packet only adds the game's own items on top of it (see game-preload.js).
const sharedItemCatalog = {
  revision: 0,
  items: [],
};
const scoutWorker = createScoutWorkerClient({ logger: console });
// Twitch / Kick stream farm (created once the app is ready; see electron/stream-farm/).
let streamFarm = null;
let attachedStreamViewer = null;
let attachedStreamViewerBoundsKey = null;

const slots = new Map();
const EMPTY_POKEMON_LIST = Object.freeze([]);
let memorySnapshot = {
  totalMB: null,
  sharedMB: null,
  slotsMB: 0,
  streamsMB: 0,
  bySlot: Object.fromEntries(ACCOUNT_IDS.map((id) => [id, 0])),
  byStream: Object.fromEntries(ACCOUNT_IDS.map((id) => [id, {}])),
  history: [],
};
let memorySnapshotAt = 0;

function bumpConfigRevision() {
  configRevision += 1;
}

function updateConfigWithRevision(partial) {
  const updated = configStore.update(partial);
  bumpConfigRevision();
  return updated;
}

function resetConfigWithRevision() {
  const reset = configStore.reset();
  bumpConfigRevision();
  return reset;
}

function slotDisplayLabel(slotId) {
  const cfg = configStore.peek ? configStore.peek() : configStore.get();
  const found = cfg?.accounts?.find((acc) => acc.id === slotId);
  if (slotId === 'main' && (!found?.name || found.name === 'Main')) {
    return formatMainLocale('account.defaultMain', {}, 'Main');
  }
  const m = String(slotId || '').match(/^farm-(\d+)$/);
  if (m && (!found?.name || found.name === `Farm ${m[1]}`)) {
    return formatMainLocale('account.defaultFarm', { number: m[1] }, `Farm ${m[1]}`);
  }
  return found?.name || String(slotId || '');
}

function loadStoredTelemetrySnapshots() {
  if (!fs.existsSync(TELEMETRY_STORAGE_PATH)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(TELEMETRY_STORAGE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function serializeTelemetrySnapshots() {
  const out = {};
  for (const [slotId, runtime] of slots.entries()) {
    out[slotId] = runtime.telemetry.toJSON();
  }
  return `${JSON.stringify(out)}\n`;
}

// Synchronous write, used on quit so the latest telemetry is never lost.
function flushTelemetrySnapshots() {
  finalTelemetryFlush = true;
  clearTimeout(telemetrySaveTimer);
  telemetrySaveTimer = null;
  try {
    const tmpPath = `${TELEMETRY_STORAGE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, serializeTelemetrySnapshots(), 'utf8');
    fs.renameSync(tmpPath, TELEMETRY_STORAGE_PATH);
  } catch (error) {
    console.warn('[Telemetry] Could not save the final snapshot:', error);
  }
}

// Routine saves happen on every zone change; write off the main thread's critical path.
async function writeTelemetrySnapshotsAsync() {
  telemetrySaveTimer = null;
  if (telemetryWriteInFlight) {
    telemetryWriteQueued = true;
    return;
  }
  telemetryWriteInFlight = true;
  try {
    const tmpPath = `${TELEMETRY_STORAGE_PATH}.async.tmp`;
    await fs.promises.writeFile(tmpPath, serializeTelemetrySnapshots(), 'utf8');
    // Quit can run while writeFile is pending. Commit in the same turn as this check.
    if (finalTelemetryFlush) fs.unlinkSync(tmpPath);
    else fs.renameSync(tmpPath, TELEMETRY_STORAGE_PATH);
  } catch (error) {
    console.warn('[Telemetry] Could not save a routine snapshot:', error);
  } finally {
    telemetryWriteInFlight = false;
    if (telemetryWriteQueued) {
      telemetryWriteQueued = false;
      scheduleTelemetrySave();
    }
  }
}

function scheduleTelemetrySave(delayMs = 2000) {
  if (telemetrySaveTimer || finalTelemetryFlush) return;
  telemetrySaveTimer = setTimeout(() => {
    writeTelemetrySnapshotsAsync();
  }, delayMs);
  telemetrySaveTimer.unref?.();
}

function mergeItemCatalogs(baseItems, ownItems) {
  // Same precedence as the game client: base catalog first, welcome items replace by id.
  const byId = new Map();
  for (const list of [baseItems, ownItems]) {
    for (const item of Array.isArray(list) ? list : []) {
      const id = Number(item?.id);
      if (Number.isSafeInteger(id) && id > 0) byId.set(id, item);
    }
  }
  return [...byId.values()];
}

function buildItemPrices(itemCatalog) {
  return Object.fromEntries(
    itemCatalog
      .filter((item) => Number.isSafeInteger(Number(item?.id)))
      .map((item) => {
        const price = item?.npcPrice;
        const valid = price !== undefined && price !== null && price !== '' &&
          typeof price !== 'boolean' && Number.isFinite(Number(price));
        return [Number(item.id), valid ? Math.max(0, Number(price)) : 0];
      }),
  );
}

function refreshSlotItemCatalog(runtime) {
  const rules = runtime.welcome?.worldRules;
  if (!rules) return false;
  rules.itemCatalog = mergeItemCatalogs(sharedItemCatalog.items, rules.ownItemCatalog);
  rules.itemPrices = buildItemPrices(rules.itemCatalog);
  rules.baseItemCatalogLoaded = sharedItemCatalog.items.length > 0;
  return runtime.sessionSummary?.reconcileItemPrices(rules.itemPrices) ?? false;
}

function partitionNameForSlot(slotId) {
  return `persist:pokeidle-${slotId}`;
}

function partitionDiskPath(slotId) {
  return path.join(APP_DATA_DIR, 'Partitions', `pokeidle-${slotId}`);
}

function gameOriginFromUrl(gameUrl) {
  try {
    return new URL(gameUrl).origin;
  } catch {
    return 'https://pokeidle.io';
  }
}

// Called on every automation step; the URL rarely changes, so memoise the last answer.
const officialUrlCheck = { url: undefined, result: false };
function isOfficialPokeIdleUrl(urlString) {
  if (urlString === officialUrlCheck.url) return officialUrlCheck.result;
  let result = false;
  try {
    const url = new URL(urlString);
    result = url.protocol === 'https:' && ['pokeidle.io', 'www.pokeidle.io'].includes(url.hostname);
  } catch {
    result = false;
  }
  officialUrlCheck.url = urlString;
  officialUrlCheck.result = result;
  return result;
}

function createInitialSlotRuntime(slotId, config, initialTelemetry = null) {
  const isFarm = slotId !== 'main';
  return {
    id: slotId,
    view: null,
    attached: false,
    gridHideTimer: null,
    authPopupCount: 0,
    authPopupOpen: false,
    sessionEpoch: 0,
    hiddenTrimTimer: null,
    lastLayout: null,
    status: 'hibernated',
    muted: typeof config.mutedBySlot?.[slotId] === 'boolean'
      ? config.mutedBySlot[slotId]
      : (isFarm ? Boolean(config.muteFarmsByDefault) : false),
    url: config.gameUrl,
    pid: null,
    stateStore: createPlayerStateStore(),
    telemetry: createFieldTelemetry(initialTelemetry),
    sessionSummary: createSessionSummary(),
    pokemonListSource: EMPTY_POKEMON_LIST,
    pokemonById: new Map(),
    pokemonListActiveId: null,
    pokemonListRevision: 0,
    pokemonListSummary: null,
    activePokemonSummary: null,
    activePokemonSource: null,
    appliedPerformancePolicyKey: null,
    performancePolicyWebContents: null,
    appliedBackgroundThrottling: null,
    appliedBoundsKey: null,
    welcome: null,
    welcomeRevision: 0,
    player: null,
    currentZone: null,
    serverClockOffsetMs: 0,
    sceneState: { tag: null, min: 0 },
    autoCapture: createAutoCaptureState(),
    autoCaptureQueue: [],
    autoCaptureDispatchTimer: null,
    autoCaptureRecheckTimer: null,
    autoCaptureInFlight: new Map(),
    autoCaptureStatsLoggedAt: 0,
    autoCaptureStatsLogged: '',
    nextGameRequestId: 0,
    automationRequests: new Map(),
    autoBattlePass: {
      ...createAutoBattlePassState(),
      retryTimer: null,
      pendingExternalRequestId: null,
      lastSeenPass: undefined,
    },
    autoRestock: {
      enabled: {
        refillPotions: false,
        refillPokeballs: false,
        refillRevives: false,
      },
      pending: null,
      retryTimer: null,
      followUpTimer: null,
      awaitingStock: [],
      lastAttemptSignature: null,
      scoutRoute: null,
      scoutRouteCacheKey: null,
      scoutRouteUpdatedAt: null,
      lastPlanInputs: null,
      lastPlannedAt: 0,
      lastWarning: null,
    },
    extraSpawnCache: null,
    recovery: {
      timer: null,
      attempts: 0,
      crashTimes: [],
    },
    autoSwitchXp: {
      enabled: false,
      bestSlug: null,
      scoutSignature: null,
      pendingSlug: null,
      pendingRequestId: null,
      pendingUntil: 0,
      awaitingAck: false,
      retryTimer: null,
      retryCount: 0,
      retryAfter: 0,
      reevaluateTimer: null,
      deferTimer: null,
      pokedexRevision: 0,
      minorSignature: null,
      signatureCache: null,
      lastEvaluatedAt: 0,
      lastScoutError: null,
      combatFreeAt: 0,
      huntSwitchFreeAt: 0,
    },
  };
}

function saveGameAutomation(slotId, patch) {
  const accounts = configStore.peek().gameAutomation;
  updateConfigWithRevision({
    gameAutomation: { ...accounts, [slotId]: { ...accounts[slotId], ...patch } },
  });
}

function initGameAutomation(runtime, settings) {
  const slotId = runtime.id;
  runtime.captureAll = false;
  runtime.marketActivity = [];
  runtime.marketPublisher = new MarketPublisher();
  runtime.chase = new PokedexChase(structuredClone(settings.chase));
  runtime.market = new MarketSniper({
    submitted: settings.submitted,
    lastBuy: settings.lastBuy,
    send: packet => sendAutomationPacket(slotId, runtime, packet, { owner: 'market' }),
    forget: requestId => runtime.automationRequests.delete(requestId),
    remember: (id, now) => saveGameAutomation(slotId, {
      submitted: [...runtime.market.submitted, id], lastBuy: now,
    }),
    onRulesChanged(nextMarket) {
      try {
        saveGameAutomation(slotId, { market: normalizeMarket(nextMarket) });
      } catch (error) {
        console.error('[Market] Failed to persist updated rules', slotId, error);
      }
      scheduleStateBroadcast(80);
    },
    activity(code, rule, listing, qty) {
      const latest = runtime.marketActivity[0];
      if (latest?.code === code && latest.itemId === rule.itemId && latest.currency === rule.currency &&
          latest.id === listing?.id && Date.now() - latest.at < 60_000) return;
      const entry = {
        at: Date.now(), code, itemId: rule.itemId, currency: rule.currency,
        id: listing?.id, price: listing?.preco, qty,
      };
      runtime.marketActivity.unshift(entry);
      runtime.marketActivity.length = Math.min(runtime.marketActivity.length, 8);
      if (!['empty', 'duplicate', 'price', 'held'].includes(code)) {
        console.info('[Market]', slotId, code, rule.itemId, rule.currency, listing?.id, listing?.preco, qty);
      }
      scheduleStateBroadcast(100);
    },
  });
  runtime.market.configure(settings.market);
}

function gameAutomationReady(runtime) {
  const wc = runtime.view?.webContents;
  return runtime.status === 'running' && runtime.player && runtime.welcome &&
    wc && !wc.isDestroyed() && isOfficialPokeIdleUrl(wc.getURL());
}

async function rankChaseRoutes(runtime, hardKey) {
  const chase = runtime.chase;
  const epoch = chase.scoutEpoch;
  const slotId = runtime.id;
  chase.scouting = true;
  chase.refreshAt = Date.now() + 5000;
  try {
    const { request } = prepareSlotScout({ slotId, accessibleOnly: true, includeBountyBoard: false });
    if (!request) return;
    const result = await evaluateAutoScoutAsync({
      scoutWorker, coalesceKey: 'chase:' + slotId, slotId, runtime, sharedCatalog,
      request: {
        slotId, catalogVersion: request.catalogVersion, trainerLevel: request.trainerLevel,
        partner: request.partner, player: runtime.player, telemetry: runtime.telemetry.peekZones(),
        preferences: request.preferences, includeBountyBoard: false, slimForUi: false,
      },
      runSync: () => evaluatePreparedSlotScout(request),
    });
    if (result.stale || !result.result?.ready || chase.scoutEpoch !== epoch ||
        chase.hardRankKey !== hardKey || !chase.options.enabled) return;
    chase.setRoutes(result.result.report.routes);
    chase.refreshAt = Date.now() + 60_000;
    updateChase(runtime);
    dispatchAutoCaptureThrows(slotId, runtime);
  } catch (error) {
    console.warn('[Pokédex Chase] Route evaluation failed', slotId, error);
  } finally {
    if (chase.scoutEpoch === epoch) chase.scouting = false;
  }
}

function updateChase(runtime) {
  const chase = runtime.chase;
  if (!chase.options.enabled || !gameAutomationReady(runtime)) return;
  const previous = chase.status;
  const previousBoosts = chase.boosts;
  const previousTier = chase.active?.tier;
  const previousProgress = chase.progress;
  const previousRun = chase.options.run;
  const now = Date.now();
  const hardRankKey = [runtime.player.activeId, sharedCatalog.revision].join('/');
  const rankKey = [hardRankKey, runtime.player.level].join('/');
  if (hardRankKey !== chase.hardRankKey) {
    chase.hardRankKey = hardRankKey;
    chase.rankKey = rankKey;
    chase.rates = null;
    chase.refreshAt = 0;
  } else if (rankKey !== chase.rankKey) {
    // Keep existing route rates active on trainer level-up so throwing never pauses while re-scouting.
    chase.rankKey = rankKey;
    chase.refreshAt = 0;
  }
  chase.update(runtime, now, slotServerNow(runtime, now), slug => {
    const requestId = ++runtime.nextGameRequestId;
    try {
      runtime.view.webContents.send('game:hunt-select', { requestId, slug, socketRevision: runtime.socketRevision });
      return requestId;
    } catch (error) {
      console.warn('[Pokédex Chase] Hunt request failed', runtime.id, error);
      return null;
    }
  }, sharedCatalog);
  if (chase.status === 'syncing' && chase.weekly.needsRead(now)) {
    sendAutomationPacket(runtime.id, runtime, { t: 'topcatch.pedir' }, { owner: 'chase' });
  }
  if (chase.done) {
    chase.options = normalizeChase({ ...chase.options, enabled: false });
    runtime.autoCapture.enabled = runtime.captureAll;
    runtime.autoCapture.shouldThrow = null;
    runtime.autoCapture.getThrowKey = null;
    runtime.autoCapture.getMaxDistinctKeys = null;
    cancelAutoCaptureDispatch(runtime, { keepSent: true });
    if (runtime.autoSwitchXp.enabled) ensureAutoSwitchXpReevaluation(runtime.id, runtime);
  } else if (chase.options.run && !chase.scouting && !chase.manual && now >= chase.refreshAt &&
             chase.progress < chase.options.target) {
    void rankChaseRoutes(runtime, hardRankKey);
  }
  if (chase.done || previousRun !== chase.options.run) {
    try {
      saveGameAutomation(runtime.id, { chase: chase.options });
    } catch (error) {
      console.error('[Pokédex Chase] Failed to save run', runtime.id, error);
    }
  }
  if (chase.done || previous !== chase.status || previousBoosts !== chase.boosts ||
      previousTier !== chase.active?.tier || previousProgress !== chase.progress) scheduleStateBroadcast(100);
}

function scheduleMarketUpdate(runtime) {
  if (!runtime.market.watch || viewMode !== 'market') return;
  runtime.marketPublisher.schedule(() => {
    if (viewMode !== 'market' || !isMainWindowPresentable()) return;
    const message = runtime.marketPublisher.message(runtime);
    if (message) mainWindow.webContents.send('client:market-changed', message);
  });
}

function stopMarketPreviews(except = null) {
  for (const runtime of slots.values()) {
    if (runtime === except || !runtime.market.watch) continue;
    runtime.market.watchPair(null);
    runtime.marketPublisher.reset();
    syncGameAutomation(runtime);
  }
}

function syncGameAutomation(runtime) {
  clearInterval(runtime.gameAutomationTimer);
  runtime.gameAutomationTimer = null;
  runtime.autoCapture.enabled = runtime.captureAll || runtime.chase.options.enabled;
  runtime.autoCapture.shouldThrow = runtime.chase.options.enabled
    ? mob => runtime.chase.canThrow(mob, sharedCatalog.speciesMap, Date.now())
    : null;
  runtime.autoCapture.getThrowKey = runtime.chase.options.enabled
    ? mob => runtime.chase.throwKey(mob, sharedCatalog.speciesMap, Date.now())
    : null;
  runtime.autoCapture.getMaxDistinctKeys = runtime.chase.options.enabled
    ? () => runtime.chase.remainingSpecies(Date.now())
    : null;
  const needed = () => runtime.chase.options.enabled || runtime.market.options.enabled ||
    runtime.market.watch || runtime.market.pending;
  if (!runtime.welcome || !needed()) return;
  const tick = () => {
    if (!needed()) {
      clearInterval(runtime.gameAutomationTimer);
      runtime.gameAutomationTimer = null;
      return;
    }
    if (!gameAutomationReady(runtime)) return;
    const prevReadFailed = runtime.market.readFailed;
    runtime.market.poll(Date.now(), !runtime.market.watch || isMainWindowPresentable());
    if (runtime.market.readFailed !== prevReadFailed) scheduleMarketUpdate(runtime);
    if (runtime.chase.options.enabled) {
      updateChase(runtime);
      if (runtime.chase.active) dispatchAutoCaptureThrows(runtime.id, runtime);
    }
  };
  tick();
  runtime.gameAutomationTimer = setInterval(tick, 1000);
  runtime.gameAutomationTimer.unref?.();
}

function initSlots() {
  const cfg = configStore.get();
  const telemetrySnapshots = loadStoredTelemetrySnapshots();
  for (const slotId of ACCOUNT_IDS) {
    const runtime = createInitialSlotRuntime(slotId, cfg, telemetrySnapshots[slotId] || null);
    slots.set(slotId, runtime);
    initGameAutomation(runtime, cfg.gameAutomation[slotId]);
  }
}

function telemetryNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function summarizePokemon(pk, activeId) {
  if (!pk || typeof pk !== 'object') return null;
  const ivTotal = pk.ivs && typeof pk.ivs === 'object'
    ? Object.values(pk.ivs).reduce((sum, v) => sum + (Number(v) || 0), 0)
    : null;
  return {
    id: pk.id,
    name: pk.name || pk.nome || `#${pk.speciesId || '?'}`,
    level: Number(pk.level) || 1,
    xp: telemetryNumber(pk.xp),
    xpAtLevelStart: telemetryNumber(pk.xpNivel),
    xpToNextLevel: telemetryNumber(pk.xpProximo),
    speciesId: pk.speciesId,
    powerTier: pk.powerTier ?? pk.potencia ?? 1,
    quality: Number.isFinite(Number(pk.quality ?? pk.qualidade)) ? Number(pk.quality ?? pk.qualidade) : null,
    ivTotal,
    active: activeId != null && String(pk.id) === String(activeId),
  };
}

function updatePokemonListRevision(runtime) {
  const player = runtime.player;
  const pokemons = Array.isArray(player?.pokemons) ? player.pokemons : EMPTY_POKEMON_LIST;
  const activeId = player?.activeId ?? null;
  const activeKey = activeId != null ? String(activeId) : null;
  const listChanged = runtime.pokemonListSource !== pokemons;
  const activeChanged = runtime.pokemonListActiveId !== activeKey;
  if (listChanged || activeChanged) {
    if (listChanged) {
      runtime.pokemonById = new Map(pokemons.map((pokemon) => [String(pokemon.id), pokemon]));
    }
    runtime.pokemonListSource = pokemons;
    runtime.pokemonListActiveId = activeKey;
    runtime.pokemonListRevision += 1;
    runtime.pokemonListSummary = null;
    runtime.activePokemonSource = activeKey != null
      ? (runtime.pokemonById.get(activeKey) ?? null)
      : null;
    runtime.activePokemonSummary = summarizePokemon(runtime.activePokemonSource, activeKey);
  }
  return { pokemons, activeId };
}

function getPokemonListSnapshot(runtime) {
  const { pokemons } = updatePokemonListRevision(runtime);
  if (!runtime.pokemonListSummary) {
    runtime.pokemonListSummary = pokemons
      .map((pokemon) => summarizePokemon(pokemon, runtime.pokemonListActiveId))
      .filter(Boolean);
  }
  return {
    revision: runtime.pokemonListRevision,
    pokemonList: runtime.pokemonListSummary,
  };
}

function getMemorySnapshot(now = Date.now()) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized?.()) {
    return memorySnapshot;
  }
  if (now - memorySnapshotAt >= MEMORY_SNAPSHOT_INTERVAL_MS) {
    memorySnapshot = memoryMonitor ? memoryMonitor.collectMemorySnapshot() : memorySnapshot;
    memorySnapshotAt = now;
    memoryMonitor?.evaluatePolicies?.(memorySnapshot);
    if (typeof updateTrayStatus === 'function') updateTrayStatus();
  }
  return memorySnapshot;
}

function automationActivity(runtime) {
  if (!gameAutomationReady(runtime)) return null;
  const { player, autoCapture, autoSwitchXp: xp, autoBattlePass: pass, autoRestock: shop } = runtime;
  const activity = {};
  if (runtime.captureAll) {
    activity.capture = autoCapture.pending.size ? 'pending'
      : !autoCapture.ballCatalog.length ? 'waiting'
      : autoCapture.ballCatalog.some(ball => Number(player.balls?.[ball.id]) > 0) ? 'ready' : 'noBalls';
  }
  if (xp.enabled) {
    activity.xp = xp.pendingSlug ? 'switching' : xp.retryTimer ? 'cooldown'
      : !runtime.activePokemonSummary ? 'noPartner' : xp.lastScoutError ? 'error'
      : !xp.scoutSignature ? 'scouting' : !xp.bestSlug ? 'noRoute'
      : player.huntSlug === xp.bestSlug && (!runtime.currentZone || runtime.currentZone === xp.bestSlug)
        ? 'onRoute' : 'waiting';
    activity.route = xp.pendingSlug || xp.bestSlug;
  }
  if (pass.enabled) {
    const daily = getDailyPassState(player, slotServerNow(runtime));
    activity.pass = pass.pending ? 'pending' : !daily.eligible ? 'level'
      : daily.freeClaimedToday && (!daily.premiumActive || daily.premiumClaimedToday) ? 'claimed' : 'waiting';
  }
  activity.restock = shop.pending || shop.awaitingStock.length ? 'pending' : shop.lastWarning || 'ready';
  return activity;
}

function buildPublicState(options = {}) {
  const includeConfig = options?.includeConfig !== false;
  const config = configStore.peek ? configStore.peek() : configStore.get();
  const memory = getMemorySnapshot();
  const streamMode = (viewMode === 'streams' || viewMode === 'stream') ? 'full' : 'summary';
  const memoryHistory = memoryMonitor ? memoryMonitor.getHistory() : (memory.history || []);
  const slotsSnapshot = {};

  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    const player = runtime.player;
    updatePokemonListRevision(runtime);
    const restockEnabled = Boolean(
      runtime.autoRestock?.enabled?.refillPotions ||
      runtime.autoRestock?.enabled?.refillPokeballs ||
      runtime.autoRestock?.enabled?.refillRevives,
    );
    slotsSnapshot[slotId] = {
      id: slotId,
      status: runtime.status,
      muted: runtime.muted,
      url: runtime.url,
      connected: Boolean(runtime.welcome && runtime.player),
      trainerLevel: telemetryNumber(player?.level),
      trainerXp: telemetryNumber(player?.xp),
      trainerXpAtLevelStart: telemetryNumber(player?.xpNivel),
      trainerXpToNextLevel: telemetryNumber(player?.xpProximo),
      sessionSummary: runtime.sessionSummary.snapshot(),
      activePokemon: runtime.activePokemonSummary,
      pokemonListRevision: runtime.pokemonListRevision,
      currentZone: runtime.currentZone,
      recovering: Boolean(runtime.recovery?.timer),
      effectiveAutoPotion: resolveEffectiveAutoPotion(runtime),
      autoCapture: runtime.autoCapture.enabled ? autoCaptureStatsSnapshot(runtime.autoCapture) : null,
      welcomeRevision: runtime.welcomeRevision,
      chase: runtime.chase?.snapshot(),
      ...(viewMode === 'automation' && { automationActivity: automationActivity(runtime) }),
      marketActivity: runtime.marketActivity,
      automations: {
        autoCapture: Boolean(runtime.captureAll),
        autoSwitchXp: Boolean(runtime.autoSwitchXp?.enabled),
        autoRedeemPass: Boolean(runtime.autoBattlePass?.enabled),
        autoRestock: restockEnabled,
        autoRestockOptions: {
          refillPotions: Boolean(runtime.autoRestock?.enabled?.refillPotions),
          refillPokeballs: Boolean(runtime.autoRestock?.enabled?.refillPokeballs),
          refillRevives: Boolean(runtime.autoRestock?.enabled?.refillRevives),
        },
      },
    };
  }

  const state = {
    version: pkg.version,
    dataDirectory: APP_DATA_DIR,
    platform: process.platform,
    stateRevision: ++stateRevision,
    configRevision,
    viewMode,
    activeSlot,
    streamMode,
    streamSummary: streamFarm ? streamFarm.getSummaryState() : null,
    catalogLoaded: sharedCatalog.speciesMap.size > 0,
    catalogSize: sharedCatalog.speciesMap.size,
    memory: {
      ...memory,
      history: memoryHistory,
    },
    update: updateController
      ? updateController.getState()
      : {
          status: 'unsupported',
          version: null,
          percent: null,
          error: null,
          manualOnly: process.platform === 'darwin',
        },
    slots: slotsSnapshot,
    streamFarm: streamFarm && streamMode === 'full' ? streamFarm.getPublicState() : null,
  };
  if (includeConfig) {
    // Keep the durable listing history in the main process. The renderer only edits rules.
    state.config = {
      ...config,
      gameAutomation: Object.fromEntries(ACCOUNT_IDS.map(id => {
        const { market, chase } = config.gameAutomation[id];
        return [id, { market, chase }];
      })),
    };
  }
  return state;
}

function isMainWindowPresentable() {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized(),
  );
}

function flushStateBroadcast() {
  statePushTimer = null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Nobody can see a minimized/hidden dashboard; send one fresh snapshot when it returns.
  if (!IS_SMOKE_TEST && !isMainWindowPresentable()) {
    stateBroadcastDeferred = true;
    return;
  }
  stateBroadcastDeferred = false;
  lastStateBroadcastAt = Date.now();
  const includeConfig = typeof lastSentConfigRevision === 'undefined'
    ? true
    : lastSentConfigRevision !== configRevision;
  const payload = buildPublicState({ includeConfig });
  if (typeof lastSentConfigRevision !== 'undefined' && typeof configRevision !== 'undefined') {
    lastSentConfigRevision = configRevision;
  }
  mainWindow.webContents.send('client:state-changed', payload);
  if (typeof updateTrayStatus === 'function') updateTrayStatus();
}

function scheduleStateBroadcast(delayMs = 120) {
  if (statePushTimer) return;
  // Coalesce bursts from four accounts into at most one dashboard render per interval.
  const sinceLast = Date.now() - lastStateBroadcastAt;
  const waitMs = Math.max(delayMs, STATE_BROADCAST_MIN_INTERVAL_MS - sinceLast, 0);
  statePushTimer = setTimeout(flushStateBroadcast, waitMs);
}

function flushDeferredStateBroadcast() {
  if (stateBroadcastDeferred) scheduleStateBroadcast(0);
}

function isMainWindowFocused() {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized() &&
    (typeof mainWindow.isFocused === 'function' ? mainWindow.isFocused() : true),
  );
}

function getAllActiveViews() {
  const views = [];
  for (const runtime of slots.values()) {
    if (runtime?.view) views.push(runtime.view);
  }
  return views;
}

function syncPerformancePolicies(cfg = (configStore.peek ? configStore.peek() : configStore.get())) {
  applyFpsAndThrottlePolicy(slots, cfg, {
    windowFocused: isMainWindowFocused(),
    windowHidden: !isMainWindowPresentable(),
    viewMode,
    buildFrameRateThrottleScript,
    buildProfilePerformancePolicyScript,
  });
}

function canHideToTray() {
  const tray = trayController?.getTray();
  return Boolean(tray && !tray.isDestroyed?.());
}

let trayLabels = null;
function updateTrayStatus() {
  if (!trayController) return;
  if (!trayLabels) {
    const bundle = getMainLocaleBundles()[resolveMainLocaleCode()];
    trayLabels = {
      title: bundle['app.title'], active: bundle['tray.active'],
      showHide: bundle['tray.showHide'], quit: bundle['tray.quit'],
      dashboard: bundle['nav.dashboard'], grid: bundle['nav.grid'],
      startAll: bundle['dashboard.startAll'], hibernateFarms: bundle['dashboard.hibernateFarms'],
      trimRam: bundle['diagnostics.trimBtn'],
    };
  }
  let activeCount = 0;
  for (const runtime of slots.values()) {
    if (
      runtime?.view &&
      !runtime.view.webContents?.isDestroyed?.() &&
      runtime.status !== 'hibernated' &&
      runtime.status !== 'crashed' &&
      runtime.status !== 'failed'
    ) {
      activeCount += 1;
    }
  }
  trayController.update({
    labels: trayLabels,
    activeCount,
    totalSlots: ACCOUNT_IDS.length,
    totalMB: memorySnapshot.totalMB,
  });
}

let mainLocaleBundles = null;
let shellLocale = null;

function getMainLocaleBundles() {
  if (!mainLocaleBundles) {
    const names = require('./ui/locales/index.json');
    mainLocaleBundles = Object.fromEntries(
      Object.keys(names).map((code) => [code, require(`./ui/locales/${code}.json`)]),
    );
  }
  return mainLocaleBundles;
}

function resolveMainLocaleCode() {
  if (shellLocale) return shellLocale;
  const bundles = getMainLocaleBundles();
  const supported = Object.keys(bundles);
  const raw = String(
    (typeof app?.getLocale === 'function' ? app.getLocale() : '') || 'en',
  ).trim();
  if (!raw) return 'en';
  const exact = supported.find((code) => code.toLowerCase() === raw.toLowerCase());
  if (exact) return exact;
  const base = raw.split(/[-_]/)[0].toLowerCase();
  const byPrefix = supported.find((code) => code.split(/[-_]/)[0].toLowerCase() === base);
  return byPrefix || 'en';
}

function formatMainLocale(key, params = {}, fallback = '') {
  const bundles = getMainLocaleBundles();
  const locale = resolveMainLocaleCode();
  const template = bundles[locale]?.[key] ?? bundles.en?.[key] ?? fallback;
  return String(template).replace(/\{(\w+)\}/g, (_match, name) => (
    params[name] !== undefined && params[name] !== null ? String(params[name]) : ''
  ));
}

const MAIN_POPUP_TYPE_SLUGS = new Set([
  'security-challenge',
  'cookie-consent',
  'welcome',
  'unknown',
  'popup-action-required',
]);

function formatPopupActionDescription(popupType, description) {
  const rawDesc = typeof description === 'string' ? description.trim() : '';
  const lowerDesc = rawDesc.toLowerCase();
  if (rawDesc && !MAIN_POPUP_TYPE_SLUGS.has(lowerDesc)) {
    return rawDesc;
  }
  const rawType = typeof popupType === 'string' ? popupType.trim() : '';
  const code = (rawType || lowerDesc).toLowerCase();
  if (code === 'security-challenge') {
    return formatMainLocale(
      'streams.pauseReason.challenge',
      {},
      'platform verification challenge detected',
    );
  }
  return formatMainLocale(
    'streams.fail.popup-action-required',
    {},
    'a popup or verification challenge requires manual action',
  );
}

function checkStreamAlertNotifications() {
  if (!streamFarm) return;
  const summary = streamFarm.getSummaryState?.();
  if (!summary?.accounts) return;
  for (const [slotId, platforms] of Object.entries(summary.accounts)) {
    for (const [platform, info] of Object.entries(platforms || {})) {
      const key = `${slotId}:${platform}`;
      const alertState = info?.enabled && info?.hasError ? info.status : null;
      if (alertState && lastStreamAlerts.get(key) !== alertState) {
        lastStreamAlerts.set(key, alertState);
        notificationManager.notify({
          category: 'streamAlert',
          slotId, platform,
          title: formatMainLocale('streams.notif.popupTitle', { account: slotDisplayLabel(slotId) }),
          body: formatMainLocale(platform === 'kick' ? 'streams.platformKick' : 'streams.platformTwitch') +
            ' · ' + formatMainLocale('streams.status.' + alertState, {}, formatMainLocale('streams.status.error')),
          viewMode: 'streams',
          icon: STATION_ICON,
        });
      } else if (!alertState) {
        lastStreamAlerts.delete(key);
      }
    }
  }
}

function activateDesktopTarget({ viewMode: targetView, slotId = null, platform, fromTray = false }) {
  const nextMode = targetView || slotId || 'dashboard';
  if (quitLifecycle.isQuitting() ||
      !['dashboard', 'grid', 'automation', 'market', 'streams', 'settings', ...ACCOUNT_IDS].includes(nextMode)) return;
  const reopening = !mainWindow || mainWindow.isDestroyed();
  if (reopening) createMainWindow();
  else showDashboardWindow();
  setViewModeInternal(nextMode);
  const action = fromTray
    ? { trayNavigation: true }
    : { notificationTarget: platform ? { slotId, platform } : { slotId } };
  // A new shell subscribes before its first state request. Only the most recent
  // click belongs to that request. Ordinary broadcasts must never steal focus.
  if (!shellHasRequestedState) {
    openingNavigation = { viewMode: nextMode, action };
    return;
  }
  mainWindow.webContents.send('client:state-changed', { ...buildPublicState(), ...action });
}

const notificationManager = createNotificationManager({
  Notification,
  configGetter: () => (configStore.peek ? configStore.peek() : configStore.get()),
  onActivate: activateDesktopTarget,
});

const staggeredStarter = createStaggeredSlotStarter({
  accountIds: ACCOUNT_IDS,
  delayMs: 1200,
  startSlot: (id) => ensureSlotViewStarted(id, true),
  onSlotStarted: () => {
    syncViewsLayout();
    scheduleStateBroadcast(50);
  },
});

memoryMonitor = createMemoryMonitor({
  app,
  fs,
  path,
  ACCOUNT_IDS,
  slots,
  getStreamFarm: () => streamFarm,
  getMainWindow: () => mainWindow,
  getConfig: () => (configStore.peek ? configStore.peek() : configStore.get()),
  isWindowPresentable: isMainWindowPresentable,
  canReloadSlot: (_slotId, runtime) => {
    const wc = runtime?.view?.webContents;
    if (!wc || wc.isDestroyed?.()) return false;
    const currentUrl = wc.getURL();
    if (!currentUrl) return false;
    const cfg = configStore.peek ? configStore.peek() : configStore.get();
    if (gameOriginFromUrl(currentUrl) !== gameOriginFromUrl(cfg.gameUrl)) return false;
    if (runtime.authPopupOpen) return false;
    return true;
  },
  onRamGuardAction: ({ action, totalMB, thresholdMB }) => {
    const cfgNow = configStore.peek ? configStore.peek() : configStore.get();
    if (action === 'trim') {
      const cdpPressure = getProfileDefaults(resolveProfileName(cfgNow)).cdpPressure;
      void memoryMonitor.trimMemory({ cdpPressure });
    } else if (action === 'hibernate-farms') {
      staggeredStarter.cancel();
      for (const id of ACCOUNT_IDS) {
        if (id !== 'main' && slots.get(id)?.view) hibernateSlot(id);
      }
      if (!['dashboard', 'automation', 'market', 'streams', 'stream', 'settings', 'grid'].includes(viewMode)) {
        viewMode = 'main';
        activeSlot = 'main';
      }
      syncViewsLayout();
      scheduleStateBroadcast(40);
    } else if (action === 'notify') {
      if (typeof Notification === 'function' && Notification?.isSupported?.()) {
        try {
          const n = notificationManager.createNotice({
            title: formatMainLocale('notification.memoryTitle'),
            body: formatMainLocale('notification.memoryBody', {
              total: Math.round(totalMB), threshold: Math.round(thresholdMB),
            }),
            icon: STATION_ICON,
          }, { viewMode: 'dashboard', slotId: null });
          n.show?.();
        } catch {}
      }
    }
  },
  onWatchdogReload: (_slotId, runtime) => {
    const wc = runtime?.view?.webContents;
    if (wc && !wc.isDestroyed?.()) {
      wc.reload();
    }
  },
});

function setViewModeInternal(mode) {
  const allowed = new Set(['dashboard', 'grid', 'automation', 'market', 'streams', 'settings', ...ACCOUNT_IDS]);
  if (!allowed.has(mode)) {
    throw new Error(`Unsupported view mode: ${mode}`);
  }
  if (viewMode === 'market' && mode !== 'market') {
    stopMarketPreviews();
  }
  // Leaving the account viewer refreshes only the corresponding Lite watcher.
  if (viewMode === 'stream') {
    if (attachedStreamViewer && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(attachedStreamViewer); } catch {}
      attachedStreamViewer = null;
      attachedStreamViewerBoundsKey = null;
    }
    streamFarm?.closeViewer();
  }
  viewMode = mode;
  if (ACCOUNT_IDS.includes(mode)) {
    activeSlot = mode;
    ensureSlotViewStarted(mode);
  } else if (mode === 'grid') {
    const anyRunning = ACCOUNT_IDS.some((id) => {
      const rt = slots.get(id);
      return rt.view && !rt.view.webContents.isDestroyed();
    });
    if (!anyRunning) {
      ensureSlotViewStarted('main');
    }
  }
  syncViewsLayout();
}

function cancelGridHide(runtime) {
  if (!runtime.gridHideTimer) return;
  clearTimeout(runtime.gridHideTimer);
  runtime.gridHideTimer = null;
}

function detachNativeView(runtime) {
  if (!runtime.attached) return;
  mainWindow.contentView.removeChildView(runtime.view);
  runtime.attached = false;
}

function finishGridHide(runtime, cfg) {
  cancelGridHide(runtime);
  detachNativeView(runtime);
  // The detached view retains its bounds until the next layout or resize.
  scheduleHiddenTrim(runtime, { config: cfg });
}

function syncViewsLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const cfg = configStore.peek ? configStore.peek() : configStore.get();

  const runningSlots = [];
  for (const [slotId, runtime] of slots.entries()) {
    // A crashed or failed page renders blank; keep it detached so the placeholder with its
    // Restart button (and the automatic-retry note) is visible instead.
    if (
      runtime.view &&
      !runtime.view.webContents.isDestroyed() &&
      runtime.status !== 'crashed' &&
      runtime.status !== 'failed'
    ) {
      runningSlots.push(slotId);
    }
  }

  const layout = computeViewLayout({
    viewMode,
    stageBounds,
    overlayOpen,
    runningSlots,
    gap: 4,
    gridLayout: cfg.gridLayout,
    gridFocusSlot: cfg.gridFocusSlot,
    gridPairSlots: cfg.gridPairSlots,
  });

  const transientGrid = viewMode === 'grid' && (cfg.gridLayout === '1x2' || overlayOpen) && normalizeRect(stageBounds) !== null;
  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    if (!runtime.view || runtime.view.webContents.isDestroyed()) continue;
    const plan = layout[slotId];
    if (!overlayOpen) {
      runtime.lastLayout = plan.visible && plan.bounds ? plan : null;
    }
    if (plan.visible && plan.bounds) {
      // Size hidden panes before attaching. A returning pane must never paint
      // at its previous Focus or pair bounds, even for one compositor frame.
      // Window resizes fire this many times per second; skip unchanged native bounds.
      const { x, y, width, height } = plan.bounds;
      const boundsKey = `${x},${y},${width},${height}`;
      if (runtime.appliedBoundsKey !== boundsKey) {
        runtime.view.setBounds(plan.bounds);
        runtime.appliedBoundsKey = boundsKey;
      }
      if (runtime.gridHideTimer || !runtime.attached) {
        const returning = Boolean(runtime.gridHideTimer);
        cancelGridHide(runtime);
        if (!runtime.attached) {
          mainWindow.contentView.addChildView(runtime.view);
          runtime.attached = true;
        }
        runtime.view.setVisible(true);
        if (!returning) restoreVisibleSlot(runtime);
      }
    } else if (runtime.attached || runtime.gridHideTimer) {
      // Dialogs require immediate native detachment. A briefly covered game
      // can still keep its current power policy just like a quick pair switch.
      if (!transientGrid || !runningSlots.includes(slotId) || (overlayOpen && !runtime.lastLayout)) {
        if (!runtime.gridHideTimer) runtime.view.setVisible(false);
        finishGridHide(runtime, cfg);
      } else if (!runtime.gridHideTimer) {
        const view = runtime.view;
        if (isMainWindowPresentable()) setSlotBackgroundThrottling(runtime, false);
        view.setVisible(false);
        if (overlayOpen) detachNativeView(runtime);
        const timer = setTimeout(() => {
          if (runtime.gridHideTimer !== timer) return;
          runtime.gridHideTimer = null;
          if (!mainWindow || mainWindow.isDestroyed() || runtime.view !== view || view.webContents.isDestroyed()) return;
          const current = configStore.peek();
          finishGridHide(runtime, current);
          syncPerformancePolicies(current);
        }, GRID_HIDE_DELAY_MS);
        runtime.gridHideTimer = timer;
      }
    }
  }

  syncStreamViewerLayout();
  syncPerformancePolicies(cfg);
  updateTrayStatus();
}

// The stream farm's interactive viewer (Twitch/Kick sign-in, checking a stream) takes the
// stage while the 'stream' view is open; the farm's own players stay hidden and offscreen.
function syncStreamViewerLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const viewer = streamFarm?.getViewer() ?? null;
  const stage = normalizeRect(stageBounds);
  const wanted = viewMode === 'stream' && !overlayOpen && stage && viewer && viewer.status !== 'failed' ? viewer.view : null;
  if (attachedStreamViewer && attachedStreamViewer !== wanted) {
    try {
      mainWindow.contentView.removeChildView(attachedStreamViewer);
    } catch {}
    attachedStreamViewer = null;
    attachedStreamViewerBoundsKey = null;
  }
  if (wanted) {
    if (attachedStreamViewer !== wanted) {
      mainWindow.contentView.addChildView(wanted);
      attachedStreamViewer = wanted;
      attachedStreamViewerBoundsKey = null;
    }
    const { x, y, width, height } = stage;
    const boundsKey = `${x},${y},${width},${height}`;
    if (attachedStreamViewerBoundsKey !== boundsKey) {
      wanted.setBounds(stage);
      attachedStreamViewerBoundsKey = boundsKey;
    }
  }
}

function isAllowedAuthPopupUrl(urlString, gameOrigin) {
  try {
    const parsed = new URL(urlString);
    let configuredOrigin = null;
    try {
      configuredOrigin = new URL(gameOrigin).origin;
    } catch {}
    if (parsed.origin === configuredOrigin) return true;
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const allowedDomains = [
      'google.com',
      'googleusercontent.com',
      'gstatic.com',
      'discord.com',
      'discordapp.com',
      'cloudflare.com',
      'apple.com',
    ];
    return allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function dispatchAutoCaptureThrows(slotId, runtime, collectNew = true) {
  const state = runtime.autoCapture;
  if (!state.enabled) return;
  const now = Date.now();
  if (runtime.autoCaptureQueue.length) {
    runtime.autoCaptureQueue = filterAutoCaptureQueue(state, runtime.autoCaptureQueue, now);
  }
  if (collectNew) runtime.autoCaptureQueue.push(...collectAutoCaptureThrows(state, now));
  scheduleAutoCaptureRecheck(slotId, runtime, now);
  logAutoCaptureStats(slotId, runtime, now);
  // A few throws (at different bodies) may be in flight; each waits for a battle event, the
  // inventory delta, its body leaving the ground, or the confirmation timeout.
  if (runtime.autoCaptureDispatchTimer || !runtime.autoCaptureQueue.length) return;
  if (runtime.autoCaptureInFlight.size >= AUTO_CAPTURE_MAX_IN_FLIGHT) return;

  const request = runtime.autoCaptureQueue.shift();
  const webContents = runtime.view?.webContents;
  const continueLater = (delayMs) => {
    runtime.autoCaptureDispatchTimer = setTimeout(() => {
      runtime.autoCaptureDispatchTimer = null;
      dispatchAutoCaptureThrows(slotId, runtime);
    }, delayMs);
    runtime.autoCaptureDispatchTimer.unref?.();
  };
  if (!webContents || webContents.isDestroyed() || !isOfficialPokeIdleUrl(webContents.getURL())) {
    resolveAutoCaptureThrow(state, request.requestId, false);
    continueLater(250);
    return;
  }

  try {
    webContents.send('game:ball-throw', { ...request, socketRevision: runtime.socketRevision });
  } catch (error) {
    resolveAutoCaptureThrow(state, request.requestId, false);
    console.error(`[Auto Capture] Failed to queue throw for ${slotId}:`, error);
    continueLater(250);
    return;
  }
  markAutoCaptureThrowSent(state, request.requestId, now);
  if (runtime.chase?.options.enabled && runtime.chase.active) {
    runtime.chase.noteTargetAttempt(now);
  }

  // A socket write is not proof that the game threw the ball. If nothing confirms this
  // throw in time, release the ball; the body is retried only if it is still on the ground.
  const timer = setTimeout(() => {
    if (runtime.autoCaptureInFlight.get(request.requestId) !== timer) return;
    runtime.autoCaptureInFlight.delete(request.requestId);
    timeoutAutoCaptureThrow(state, request.requestId);
    dispatchAutoCaptureThrows(slotId, runtime);
  }, AUTO_CAPTURE_CONFIRM_TIMEOUT_MS);
  timer.unref?.();
  runtime.autoCaptureInFlight.set(request.requestId, timer);
  continueLater(AUTO_CAPTURE_SEND_GAP_MS);
}

// Forgets settled in-flight throws (confirmed or rejected) so new throws can go out.
function settleAutoCaptureInFlight(runtime, requestIds) {
  let released = false;
  for (const requestId of requestIds) {
    const timer = runtime.autoCaptureInFlight.get(requestId);
    if (timer === undefined) continue;
    clearTimeout(timer);
    runtime.autoCaptureInFlight.delete(requestId);
    released = true;
  }
  return released;
}

function scheduleAutoCaptureRecheck(slotId, runtime, now = Date.now()) {
  const delayMs = nextAutoCaptureRecheckDelay(runtime.autoCapture, now);
  if (delayMs === null) {
    if (runtime.autoCaptureRecheckTimer) {
      clearTimeout(runtime.autoCaptureRecheckTimer);
      runtime.autoCaptureRecheckTimer = null;
    }
    return;
  }
  if (runtime.autoCaptureRecheckTimer) return;
  runtime.autoCaptureRecheckTimer = setTimeout(() => {
    runtime.autoCaptureRecheckTimer = null;
    dispatchAutoCaptureThrows(slotId, runtime);
  }, delayMs);
  runtime.autoCaptureRecheckTimer.unref?.();
}

function logAutoCaptureStats(slotId, runtime, now = Date.now()) {
  const stats = autoCaptureStatsSnapshot(runtime.autoCapture);
  if (!stats.bodies) return;
  if (!runtime.autoCaptureStatsLoggedAt) {
    runtime.autoCaptureStatsLoggedAt = now;
    return;
  }
  if (now - runtime.autoCaptureStatsLoggedAt < AUTO_CAPTURE_STATS_LOG_MS) return;
  const signature = JSON.stringify(stats);
  if (signature === runtime.autoCaptureStatsLogged) return;
  runtime.autoCaptureStatsLoggedAt = now;
  runtime.autoCaptureStatsLogged = signature;
  console.info(
    `[Auto Capture] ${slotId}: thrown at ${stats.thrown} of ${stats.bodies} bodies, ` +
    `${stats.missed} left untried (${stats.noBall} without balls), ${stats.timeouts} unconfirmed throws.`,
  );
}

function cancelAutoCaptureDispatch(runtime, { keepSent = false } = {}) {
  if (runtime.autoCaptureDispatchTimer) {
    clearTimeout(runtime.autoCaptureDispatchTimer);
    runtime.autoCaptureDispatchTimer = null;
  }
  if (runtime.autoCaptureRecheckTimer) {
    clearTimeout(runtime.autoCaptureRecheckTimer);
    runtime.autoCaptureRecheckTimer = null;
  }
  // Switching controllers can cancel queued throws, but a ball that already
  // left the client still owns its encounter until confirmation or timeout.
  if (!keepSent) {
    for (const [requestId, timer] of runtime.autoCaptureInFlight) {
      clearTimeout(timer);
      resolveAutoCaptureThrow(runtime.autoCapture, requestId, false);
    }
    runtime.autoCaptureInFlight.clear();
  }
  for (const request of runtime.autoCaptureQueue) {
    resolveAutoCaptureThrow(runtime.autoCapture, request.requestId, false);
  }
  runtime.autoCaptureQueue = [];
}

function clearAutoSwitchXpRequest(runtime) {
  const state = runtime.autoSwitchXp;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  state.pendingSlug = null;
  state.pendingRequestId = null;
  state.pendingUntil = 0;
  state.awaitingAck = false;
  state.retryCount = 0;
  state.retryAfter = 0;
}

function clearAutoSwitchXpDeferredTimer(state) {
  if (state.deferTimer) {
    clearTimeout(state.deferTimer);
    state.deferTimer = null;
  }
}

function clearAutoSwitchXpTimers(runtime) {
  clearAutoSwitchXpRequest(runtime);
  const state = runtime.autoSwitchXp;
  clearAutoSwitchXpDeferredTimer(state);
  if (state.reevaluateTimer) {
    clearInterval(state.reevaluateTimer);
    state.reevaluateTimer = null;
  }
}

function resetAutoSwitchXpEvaluation(state) {
  state.bestSlug = null;
  state.scoutSignature = null;
  state.minorSignature = null;
  state.signatureCache = null;
  state.lastEvaluatedAt = 0;
  state.lastScoutError = null;
}

function scheduleAutoSwitchXpDeferredEvaluation(slotId, runtime, delayMs) {
  const state = runtime.autoSwitchXp;
  if (state.deferTimer) return;
  state.deferTimer = setTimeout(() => {
    state.deferTimer = null;
    void applyAutoSwitchXp(slotId, runtime);
  }, Math.max(1000, delayMs));
  state.deferTimer.unref?.();
}

function getAutoSwitchXpSignatures(runtime) {
  // runtime.player is replaced on every state packet, but battle packets leave it intact;
  // only rebuild the JSON signatures when the snapshot (or its inputs) actually changed.
  const state = runtime.autoSwitchXp;
  const effectiveAutoPotion = resolveEffectiveAutoPotion(runtime);
  const cache = state.signatureCache;
  if (
    cache &&
    cache.player === runtime.player &&
    cache.catalogVersion === sharedCatalog.version &&
    cache.pokedexRevision === state.pokedexRevision &&
    cache.effectiveAutoPotion === effectiveAutoPotion
  ) {
    return cache.signatures;
  }
  const signatures = buildAutoSwitchXpSignatures(
    runtime.player,
    sharedCatalog.version,
    state.pokedexRevision,
    { effectiveAutoPotion },
  );
  state.signatureCache = {
    player: runtime.player,
    catalogVersion: sharedCatalog.version,
    pokedexRevision: state.pokedexRevision,
    effectiveAutoPotion,
    signatures,
  };
  return signatures;
}

function scheduleAutoSwitchXpRetry(slotId, runtime, delayMs) {
  const state = runtime.autoSwitchXp;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    void applyAutoSwitchXp(slotId, runtime);
  }, Math.max(100, delayMs));
  state.retryTimer.unref?.();
}

function scheduleAutoSwitchXpConfirmationTimeout(slotId, runtime, requestId, delay = AUTO_SWITCH_XP_CONFIRM_TIMEOUT_MS) {
  const state = runtime.autoSwitchXp;
  state.pendingUntil = Date.now() + delay;
  state.awaitingAck = true;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    // Only a lost result still pointing at this request is worth resending. A late
    // hunt-select-result or a state packet clears pendingRequestId first.
    if (state.pendingRequestId !== requestId) return;
    state.pendingSlug = null;
    state.pendingRequestId = null;
    void applyAutoSwitchXp(slotId, runtime);
  }, delay);
  state.retryTimer.unref?.();
}

function scheduleAutoSwitchXpAcceptedTimeout(slotId, runtime, requestId, delay = AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS) {
  const state = runtime.autoSwitchXp;
  state.pendingUntil = Date.now() + delay;
  state.awaitingAck = false;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (state.pendingRequestId !== requestId) return;
    if (String(state.pendingSlug) !== String(state.bestSlug)) {
      // Re-evaluate the newer destination even if no more game packets arrive.
      state.pendingSlug = null;
      state.pendingRequestId = null;
      void applyAutoSwitchXp(slotId, runtime);
      return;
    }
    const targetSlug = String(state.pendingSlug ?? '');
    const huntSlug = String(runtime.player?.huntSlug ?? '');
    if (!targetSlug || huntSlug === targetSlug) {
      // The hunt is already selected. The field zone may still be catching up, but resending
      // the same hunt would not help, so release the in-flight request and let the next state
      // packet clear or continue the field-zone wait.
      state.pendingSlug = null;
      state.pendingRequestId = null;
      return;
    }
    // The socket accepted the packet but the player state never changed. Treat it as a lost
    // switch and retry through the normal bounded attempt/cooldown path.
    state.pendingSlug = null;
    state.pendingRequestId = null;
    console.warn(
      `[Auto Switch XP] The game accepted a hunt switch for ${slotId}, but the route did not change; retrying.`,
    );
    void applyAutoSwitchXp(slotId, runtime);
  }, delay);
  state.retryTimer.unref?.();
}

function handleAutoSwitchXpHuntSelectResult(slotId, runtime, report) {
  const state = runtime.autoSwitchXp;
  if (state.pendingRequestId !== report.requestId) return false;
  if (report.sent === true && state.awaitingAck === false) return true;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (report.sent === true) {
    // The socket accepted the packet. Keep the pending slug until huntSlug/currentZone
    // shows the switch; a duplicate send during that window is what caused the cooldown.
    // If the state never follows, the accepted timeout recovers with a bounded retry.
    scheduleAutoSwitchXpAcceptedTimeout(slotId, runtime, report.requestId);
    return true;
  }

  state.pendingSlug = null;
  state.pendingRequestId = null;
  console.warn(`[Auto Switch XP] The game socket rejected a hunt switch for ${slotId}.`);
  scheduleAutoSwitchXpRetry(slotId, runtime, AUTO_SWITCH_XP_RETRY_MS);
  return true;
}

function ensureAutoSwitchXpReevaluation(slotId, runtime) {
  const state = runtime.autoSwitchXp;
  if (state.reevaluateTimer || !state.enabled) return;
  // Polls for coalesced/forced refreshes while no game packets arrive; it does not force
  // a full Route Scout run every minute anymore.
  state.reevaluateTimer = setInterval(() => {
    void applyAutoSwitchXp(slotId, runtime);
  }, AUTO_SWITCH_XP_POLL_MS);
  state.reevaluateTimer.unref?.();
}

function isAtPokemonCenter(player) {
  return Boolean(player?.noCentro && !player?.casa?.dentro);
}

function slotServerNow(runtime, localNow = Date.now()) {
  const offset = Number(runtime?.serverClockOffsetMs);
  return Number.isFinite(offset) ? localNow - offset : localNow;
}

async function applyAutoSwitchXp(slotId, runtime) {
  const state = runtime.autoSwitchXp;
  if (!state.enabled) return { status: 'disabled', enabled: false };
  if (runtime.chase?.options.enabled) return { status: 'queued', enabled: true };

  const webContents = runtime.view?.webContents;
  if (!webContents || webContents.isDestroyed() || runtime.status !== 'running') {
    ensureAutoSwitchXpReevaluation(slotId, runtime);
    return { status: 'queued', enabled: true };
  }
  const currentUrl = webContents.getURL();
  if (!isOfficialPokeIdleUrl(currentUrl)) {
    const configuredUrl = (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null) || runtime.url;
    if (configuredUrl && !isOfficialPokeIdleUrl(configuredUrl)) {
      state.enabled = false;
      clearAutoSwitchXpTimers(runtime);
      return { status: 'wrong-game', enabled: false };
    }
    ensureAutoSwitchXpReevaluation(slotId, runtime);
    return { status: 'queued', enabled: true };
  }

  ensureAutoSwitchXpReevaluation(slotId, runtime);
  if (!runtime.welcome || !runtime.player) return { status: 'queued', enabled: true };
  if (!Number.isFinite(Number(runtime.player.level))) {
    // A partial estado can arrive without the trainer level. Route accessibility treats a
    // missing level as locked, but sending a hunt change from that snapshot is still wrong.
    return { status: 'queued', enabled: true };
  }

  const { major, minor } = getAutoSwitchXpSignatures(runtime);
  const now = Date.now();
  const sinceLastEvaluation = now - state.lastEvaluatedAt;
  const needsEvaluation = (
    state.scoutSignature !== major ||
    sinceLastEvaluation >= AUTO_SWITCH_XP_FORCED_REFRESH_MS ||
    (state.minorSignature !== minor && sinceLastEvaluation >= AUTO_SWITCH_XP_MIN_REEVALUATE_MS)
  );
  if (state.scoutSignature !== major) {
    state.retryCount = 0;
    state.retryAfter = 0;
  }
  if (!needsEvaluation && state.minorSignature !== minor) {
    scheduleAutoSwitchXpDeferredEvaluation(
      slotId,
      runtime,
      AUTO_SWITCH_XP_MIN_REEVALUATE_MS - sinceLastEvaluation,
    );
  }
  if (needsEvaluation) {
    const prepared = prepareSlotScout({
      slotId,
      rankingMode: 'xp',
      accessibleOnly: true,
      includeBountyBoard: false,
    });
    if (!prepared.request) {
      if (prepared.reason === 'no-pokemon') return { status: 'no-pokemon', enabled: true };
      return { status: 'queued', enabled: true };
    }
    state.scoutReqSeq = (state.scoutReqSeq || 0) + 1;
    const reqSeq = state.scoutReqSeq;
    const evalRes = await evaluateAutoScoutAsync({
      scoutWorker,
      coalesceKey: `auto-xp:${slotId}`,
      slotId,
      runtime,
      sharedCatalog,
      request: {
        slotId: prepared.request.slotId,
        catalogVersion: prepared.request.catalogVersion,
        trainerLevel: prepared.request.trainerLevel,
        partner: prepared.request.partner,
        player: runtime.player,
        telemetry: runtime.telemetry?.peekZones ? runtime.telemetry.peekZones() : (runtime.telemetry?.toJSON?.() ?? {}),
        preferences: prepared.request.preferences,
        includeBountyBoard: false,
        slimForUi: false,
      },
      runSync: () => evaluatePreparedSlotScout(prepared.request),
    });
    if (evalRes.stale || state.scoutReqSeq !== reqSeq) {
      // Ignore superseded and stale epoch/view/welcomeRevision results without touching lastScoutError.
      return { status: 'queued', enabled: Boolean(state.enabled) };
    }
    if (!state.enabled || runtime.status !== 'running') {
      return { status: state.enabled ? 'queued' : 'disabled', enabled: Boolean(state.enabled) };
    }
    const wcAfter = runtime.view?.webContents;
    if (!wcAfter || wcAfter.isDestroyed() || !isOfficialPokeIdleUrl(wcAfter.getURL())) {
      return { status: 'queued', enabled: Boolean(state.enabled) };
    }

    const scout = evalRes.result;
    if (!scout || !scout.ready) {
      if (scout?.reason === 'no-pokemon') return { status: 'no-pokemon', enabled: true };
      if (scout?.reason === 'error') {
        // Remember the failing inputs so the (expensive) evaluation is not retried on
        // every game packet; it re-runs when the inputs change or on the next refresh.
        if (state.lastScoutError !== scout.error) {
          console.error(`[Auto Switch XP] Route Scout failed for ${slotId}: ${scout.error}`);
        }
        state.lastScoutError = scout.error;
        state.bestSlug = null;
        state.scoutSignature = major;
        state.minorSignature = minor;
        state.lastEvaluatedAt = Date.now();
        clearAutoSwitchXpRequest(runtime);
        return { status: 'scout-error', enabled: true, error: scout.error };
      }
      return { status: 'queued', enabled: true };
    }

    const bestRoute = resolveBestXpRoute(scout.report);
    const nextSlug = bestRoute?.slug ?? null;
    if (nextSlug !== state.bestSlug && !state.pendingSlug) clearAutoSwitchXpRequest(runtime);
    state.bestSlug = nextSlug;
    state.scoutSignature = major;
    state.minorSignature = minor;
    state.lastEvaluatedAt = Date.now();
    state.lastScoutError = null;
    clearAutoSwitchXpDeferredTimer(state);
  } else if (state.lastScoutError) {
    return { status: 'scout-error', enabled: true, error: state.lastScoutError };
  }

  if (!state.bestSlug) {
    clearAutoSwitchXpRequest(runtime);
    return { status: 'no-route', enabled: true };
  }
  // The Center can keep the previous hunt slug while the player is being healed, so the
  // current field zone has to agree before a matching slug counts as an arrival.
  const huntSlug = String(runtime.player.huntSlug ?? '');
  const currentZone = String(runtime.currentZone ?? '');
  const atCenterOrPvp = currentZone === 'Pokemon Center' ||
    currentZone === 'PvP' ||
    isAtPokemonCenter(runtime.player);
  const inProtectedArea = Boolean(
    runtime.player?.safari?.dentro ||
    runtime.player?.torre ||
    runtime.player?.boss?.arena ||
    runtime.player?.mistico ||
    runtime.player?.casa?.dentro ||
    currentZone === 'PvP' ||
    currentZone === 'House',
  );
  if (inProtectedArea) {
    clearAutoSwitchXpRequest(runtime);
    return { status: 'pending', enabled: true };
  }
  // Scout can pick a different destination during travel, including on return
  // from Chase. Let that trip settle before requesting another hunt.
  if (state.pendingSlug && state.pendingSlug !== state.bestSlug) {
    if (atCenterOrPvp || huntSlug !== state.pendingSlug || (currentZone && currentZone !== huntSlug)) {
      return { status: 'pending', enabled: true };
    }
    clearAutoSwitchXpRequest(runtime);
  }
  if (huntSlug === state.bestSlug) {
    if (!atCenterOrPvp && (currentZone === '' || currentZone === state.bestSlug)) {
      clearAutoSwitchXpRequest(runtime);
      return { status: 'already-best', enabled: true, slug: state.bestSlug };
    }
    // The hunt is already selected; wait for the field to follow instead of sending the
    // same hunt.change again while the client catches up.
    return { status: 'pending', enabled: true };
  }
  if (String(state.pendingSlug) === state.bestSlug) {
    return { status: 'pending', enabled: true };
  }

  const actionNow = Date.now();
  if (Number(state.retryAfter) > actionNow) {
    return { status: 'pending', enabled: true };
  }
  state.retryAfter = 0;
  const serverNow = actionNow - (Number(runtime?.serverClockOffsetMs) || 0);
  const lockDelayMs = getHuntSwitchLockDelayMs(
    runtime.player,
    serverNow,
    [state.combatFreeAt, state.huntSwitchFreeAt],
  );
  if (lockDelayMs > 0) {
    clearAutoSwitchXpRequest(runtime);
    scheduleAutoSwitchXpRetry(slotId, runtime, lockDelayMs + 250);
    return { status: 'pending', enabled: true };
  }
  if (Number(state.retryCount) >= AUTO_SWITCH_XP_MAX_ATTEMPTS) {
    state.retryCount = 0;
    state.retryAfter = actionNow + AUTO_SWITCH_XP_RETRY_COOLDOWN_MS;
    scheduleAutoSwitchXpRetry(slotId, runtime, AUTO_SWITCH_XP_RETRY_COOLDOWN_MS);
    return { status: 'pending', enabled: true };
  }

  const activeWc = runtime.view?.webContents;
  if (!activeWc || activeWc.isDestroyed() || runtime.status !== 'running') {
    return { status: 'queued', enabled: true };
  }
  const requestId = ++runtime.nextGameRequestId;
  state.pendingSlug = state.bestSlug;
  state.pendingRequestId = requestId;
  state.retryCount = (Number(state.retryCount) || 0) + 1;
  try {
    activeWc.send('game:hunt-select', {
      requestId,
      slug: state.bestSlug,
      socketRevision: runtime.socketRevision,
    });
  } catch (error) {
    clearAutoSwitchXpRequest(runtime);
    console.error(`[Auto Switch XP] Failed to queue a hunt switch for ${slotId}:`, error);
    return { status: 'unavailable', enabled: true };
  }

  scheduleAutoSwitchXpConfirmationTimeout(slotId, runtime, requestId);
  return { status: 'sent', enabled: true, slug: state.bestSlug };
}

function clearAutoBattlePassTimer(state) {
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

function clearAutoRestockTimer(state) {
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.followUpTimer) {
    clearTimeout(state.followUpTimer);
    state.followUpTimer = null;
  }
}

function cancelAutoRestockActions(runtime) {
  const state = runtime.autoRestock;
  clearAutoRestockTimer(state);
  state.pending = null;
  state.awaitingStock = [];
  state.lastAttemptSignature = null;
  for (const [requestId, request] of runtime.automationRequests) {
    if (request.owner === 'auto-restock') runtime.automationRequests.delete(requestId);
  }
}

function changeRestockOptions(runtime) {
  invalidateAutoRestockScoutCache(runtime);
  const state = runtime.autoRestock;
  state.scoutReqSeq = (state.scoutReqSeq || 0) + 1;
  state.lastPlanInputs = null;
  if (state.pending) {
    // Drop the unsent tail. Keep the current request and its original deadline.
    state.pending.packets.length = state.pending.index + 1;
    state.pending.signature = null;
  }
}

function clearAutomationActions(runtime) {
  clearAutoBattlePassTimer(runtime.autoBattlePass);
  runtime.autoBattlePass.pending = null;
  runtime.autoBattlePass.timeouts = null;
  runtime.autoBattlePass.pendingExternalRequestId = null;
  cancelAutoRestockActions(runtime);
  for (const [requestId, request] of runtime.automationRequests) {
    if (request.owner === 'auto-battle-pass') {
      runtime.automationRequests.delete(requestId);
    }
  }
}

function changeChaseOptions(runtime, next) {
  const { chase, autoSwitchXp: xp } = runtime;
  const wasEnabled = chase.options.enabled;
  chase.options = next;
  const trip = chase.pending;
  if (!next.enabled || !wasEnabled) chase.reset();
  if (next.enabled === wasEnabled) return;

  // A mode change cannot recall a hunt already sent to the game. Transfer its
  // request ID and original deadline so neither mode issues the same move twice.
  const now = Date.now();
  xp.scoutReqSeq = (xp.scoutReqSeq || 0) + 1;
  if (next.enabled) {
    if (xp.pendingSlug && xp.pendingUntil > now) {
      chase.allowTransition(xp.pendingSlug, now);
      chase.pending = { slug: xp.pendingSlug, requestId: xp.pendingRequestId, awaitingAck: xp.awaitingAck,
        until: xp.pendingUntil, slugMatchedAt: null, priority: null };
    }
    clearAutoSwitchXpTimers(runtime);
  } else if (xp.enabled) {
    if (trip && trip.until > now) {
      xp.pendingSlug = trip.slug;
      xp.pendingRequestId = trip.requestId;
      const schedule = trip.awaitingAck ? scheduleAutoSwitchXpConfirmationTimeout : scheduleAutoSwitchXpAcceptedTimeout;
      schedule(runtime.id, runtime, trip.requestId, trip.until - now);
    }
    void applyAutoSwitchXp(runtime.id, runtime);
  }
}

function resetSlotGameSession(runtime, { reconnect = false } = {}) {
  if (runtime.gameAutomationTimer) clearInterval(runtime.gameAutomationTimer);
  runtime.gameAutomationTimer = null;
  runtime.marketPublisher?.reset();
  runtime.market?.disconnect();
  runtime.chase?.reset();
  runtime.sessionEpoch = (runtime.sessionEpoch || 0) + 1;
  if (runtime.currentZone) {
    runtime.telemetry.finalizeVisit(computeSlotExtraSpawns(runtime));
    scheduleTelemetrySave();
  }
  runtime.stateStore.reset();
  runtime.socketRevision = null;
  runtime.welcome = null;
  runtime.player = null;
  runtime.currentZone = null;
  runtime.serverClockOffsetMs = 0;
  runtime.sceneState = { tag: null, min: 0 };
  runtime.pokemonById?.clear?.();
  const hadPokemonList = (
    (typeof EMPTY_POKEMON_LIST !== 'undefined' && runtime.pokemonListSource !== EMPTY_POKEMON_LIST) ||
    runtime.pokemonListActiveId !== null
  );
  if (typeof EMPTY_POKEMON_LIST !== 'undefined') runtime.pokemonListSource = EMPTY_POKEMON_LIST;
  runtime.pokemonListActiveId = null;
  if (hadPokemonList) {
    runtime.pokemonListRevision = (runtime.pokemonListRevision || 0) + 1;
  }
  runtime.pokemonListSummary = null;
  runtime.activePokemonSummary = null;
  runtime.activePokemonSource = null;
  runtime.extraSpawnCache = null;
  invalidateAutoRestockScoutCache(runtime);
  // A socket reconnect does not end this document's session. Keep its totals
  // and the existing purchase confirmation deadlines. Discard old dispatches
  // so a late acknowledgement cannot advance a queue on the new connection.
  if (!reconnect) runtime.sessionSummary.reset();
  cancelAutoCaptureDispatch(runtime);
  resetAutoCaptureGameState(runtime.autoCapture, { keepStats: reconnect });
  if (!reconnect) clearAutomationActions(runtime);
  clearAutoSwitchXpTimers(runtime);
  resetAutoSwitchXpEvaluation(runtime.autoSwitchXp);
  runtime.autoSwitchXp.combatFreeAt = 0;
  runtime.autoSwitchXp.huntSwitchFreeAt = 0;
  runtime.autoRestock.lastPlanInputs = null;
  runtime.autoRestock.lastPlannedAt = 0;
  runtime.autoRestock.lastWarning = null;
  runtime.autoBattlePass.lastSeenPass = undefined;
  runtime.automationRequests.clear();
}

function sendAutomationPacket(slotId, runtime, packet, request) {
  const webContents = runtime.view?.webContents;
  if (
    !webContents ||
    webContents.isDestroyed() ||
    runtime.status !== 'running' ||
    !isOfficialPokeIdleUrl(webContents.getURL())
  ) return null;

  const requestId = ++runtime.nextGameRequestId;
  runtime.automationRequests.set(requestId, {
    ...request,
    packetType: packet.t,
  });
  try {
    webContents.send('game:automation-packet', { requestId, packet, socketRevision: runtime.socketRevision });
  } catch (error) {
    runtime.automationRequests.delete(requestId);
    console.error(`[Automation] Failed to queue ${packet.t} for ${slotId}:`, error);
    return null;
  }
  return requestId;
}

function scheduleAutoBattlePassRetry(slotId, runtime, delayMs) {
  const state = runtime.autoBattlePass;
  clearAutoBattlePassTimer(state);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    applyAutoBattlePass(slotId, runtime);
  }, delayMs);
  state.retryTimer.unref?.();
}

function scheduleAutoBattlePassConfirmationTimeout(slotId, runtime, requestId) {
  const state = runtime.autoBattlePass;
  clearAutoBattlePassTimer(state);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (!state.pending || state.pending.requestId !== requestId) return;
    const pending = state.pending;
    if (state.pendingExternalRequestId != null) {
      runtime.automationRequests.delete(state.pendingExternalRequestId);
    }
    state.pendingExternalRequestId = null;
    reportAutoBattlePassSendResult(state, requestId, false);
    const previous = state.timeouts;
    const count = previous?.day === pending.day && previous.track === pending.track ? previous.count + 1 : 1;
    state.timeouts = { day: pending.day, track: pending.track, count };
    if (!state.enabled) return;
    console.warn(
      `[Auto Redeem Pass] No confirmation for day ${pending.day} ${pending.track} claim. ` +
      (count === 1 ? 'Retrying once.' : 'Waiting for updated pass data.'),
    );
    scheduleAutoBattlePassRetry(slotId, runtime, count === 1 ? 2000 : AUTO_BATTLE_PASS_POLL_MS);
  }, AUTO_BATTLE_PASS_CONFIRM_TIMEOUT_MS);
  state.retryTimer.unref?.();
}

function applyAutoBattlePass(slotId, runtime) {
  const state = runtime.autoBattlePass;
  if (!state.enabled) return { status: 'disabled', enabled: false };
  if (!runtime.player || !runtime.welcome) return { status: 'queued', enabled: true };

  const completed = reportAutoBattlePassCompletion(state, runtime.player);
  if (completed) {
    clearAutoBattlePassTimer(state);
    if (state.pendingExternalRequestId != null) {
      runtime.automationRequests.delete(state.pendingExternalRequestId);
    }
    state.pendingExternalRequestId = null;
  }
  if (state.pending) {
    if (!state.retryTimer) {
      if (state.pending.sent) {
        scheduleAutoBattlePassConfirmationTimeout(slotId, runtime, state.pending.requestId);
      } else {
        const pendingRequestId = state.pending.requestId;
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          if (state.pending?.requestId === pendingRequestId && !state.pending.sent) {
            if (state.pendingExternalRequestId != null) {
              runtime.automationRequests.delete(state.pendingExternalRequestId);
            }
            state.pendingExternalRequestId = null;
            reportAutoBattlePassSendResult(state, pendingRequestId, false);
          }
          applyAutoBattlePass(slotId, runtime);
        }, 5000);
        state.retryTimer.unref?.();
      }
    }
    return { status: 'pending', enabled: true };
  }

  const webContents = runtime.view?.webContents;
  if (!webContents || webContents.isDestroyed() || runtime.status !== 'running') {
    return { status: 'queued', enabled: true };
  }
  if (!isOfficialPokeIdleUrl(webContents.getURL())) {
    const configuredUrl = (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null) || runtime.url;
    if (configuredUrl && !isOfficialPokeIdleUrl(configuredUrl)) {
      state.enabled = false;
      clearAutoBattlePassTimer(state);
      if (state.pendingExternalRequestId != null) {
        runtime.automationRequests.delete(state.pendingExternalRequestId);
      }
      state.pendingExternalRequestId = null;
      state.pending = null;
      return { status: 'wrong-game', enabled: false };
    }
    return { status: 'queued', enabled: true };
  }

  const action = chooseAutoBattlePassRedeemAction(state, runtime.player, slotServerNow(runtime));
  if (!action) {
    scheduleAutoBattlePassRetry(slotId, runtime, AUTO_BATTLE_PASS_POLL_MS);
    return { status: 'up-to-date', enabled: true };
  }

  const requestId = sendAutomationPacket(slotId, runtime, action.packet, {
    owner: 'auto-battle-pass',
    localRequestId: action.requestId,
  });
  if (requestId == null) {
    reportAutoBattlePassSendResult(state, action.requestId, false);
    scheduleAutoBattlePassRetry(slotId, runtime, 2000);
    return { status: 'queued', enabled: true };
  }

  state.pendingExternalRequestId = requestId;
  scheduleAutoBattlePassConfirmationTimeout(slotId, runtime, action.requestId);
  return { status: 'redeeming', enabled: true, track: action.track };
}

function scheduleAutoRestockRetry(slotId, runtime, delayMs) {
  const state = runtime.autoRestock;
  clearAutoRestockTimer(state);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (state.pending?.requestId != null) {
      runtime.automationRequests.delete(state.pending.requestId);
    }
    state.pending = null;
    state.lastAttemptSignature = null;
    void applyAutoRestock(slotId, runtime);
  }, delayMs);
  state.retryTimer.unref?.();
}

function scheduleAutoRestockCooldown(slotId, runtime, delayMs) {
  const state = runtime.autoRestock;
  clearAutoRestockTimer(state);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    state.lastAttemptSignature = null;
    void applyAutoRestock(slotId, runtime);
  }, delayMs);
  state.retryTimer.unref?.();
}

function dispatchNextAutoRestockPacket(slotId, runtime) {
  const state = runtime.autoRestock;
  const pending = state.pending;
  if (!pending) return;
  // Stock, funds or in-game preferences can change between socket replies.
  // Discard only the unsent tail and retain every dispatched purchase guard.
  if (pending.index > 0 && pending.index < pending.packets.length) {
    const { player } = runtime;
    if (!player || pending.gold !== (player.gold ?? player.coins ?? player.ouro) ||
        !isDeepStrictEqual(pending.items, player.items) || !isDeepStrictEqual(pending.balls, player.balls) ||
        !isDeepStrictEqual(pending.automation, player.automation)) {
      state.pending = null;
      state.lastPlanInputs = null;
      state.lastAttemptSignature = null;
      scheduleAutoRestockRetry(slotId, runtime, 300);
      return;
    }
  }
  if (pending.index >= pending.packets.length) {
    clearAutoRestockTimer(state);
    state.pending = null;
    state.lastAttemptSignature = pending.signature;
    scheduleAutoRestockCooldown(slotId, runtime, 15 * 60_000);
    state.followUpTimer = setTimeout(() => {
      state.followUpTimer = null;
      void applyAutoRestock(slotId, runtime);
    }, 300);
    state.followUpTimer.unref?.();
    return;
  }

  const packet = pending.packets[pending.index];
  const requestId = sendAutomationPacket(slotId, runtime, packet, {
    owner: 'auto-restock',
  });
  if (requestId == null) {
    state.pending = null;
    state.lastAttemptSignature = null;
    scheduleAutoRestockRetry(slotId, runtime, 2000);
    return;
  }

  pending.requestId = requestId;
  if (packet.t === 'shop.buy') {
    const inventory = packet.kind === 'ball' ? 'balls' : 'items';
    const stock = Number(runtime.player[inventory]?.[packet.id]) || 0;
    state.awaitingStock.push({
      cost: pending.orderCosts[pending.index], batch: pending.batch,
      requestId, inventory, id: packet.id, stock, until: Date.now() + AUTO_RESTOCK_RETRY_MS,
    });
  }
  scheduleAutoRestockRetry(slotId, runtime, AUTO_RESTOCK_RETRY_MS);
}

function reconcileRestockOrders(runtime, now = Date.now()) {
  // A socket write can precede the inventory delta. A settings change or a
  // different plan signature must not spend that same balance again.
  const { player, autoRestock: state, market } = runtime;
  state.awaitingStock = state.awaitingStock.filter(order => {
    if (Number(player[order.inventory]?.[order.id]) > order.stock) {
      // Inventory can arrive in a different order than the socket writes.
      // Deduct each delivery once from the same starting balance.
      order.batch.expectedGold -= order.cost;
      market.reserveDeliveredShopOrder(Number(player.gold ?? player.coins ?? player.ouro), order.batch.expectedGold, order.cost);
      state.lastAttemptSignature = null;
      return false;
    }
    return now < order.until;
  });
}

function invalidateAutoRestockScoutCache(runtime) {
  const state = runtime.autoRestock;
  state.scoutRoute = null;
  state.scoutRouteCacheKey = null;
  state.scoutRouteUpdatedAt = null;
}

async function getAutoRestockRoute(slotId, runtime, now = Date.now()) {
  const state = runtime.autoRestock;
  const cacheKey = JSON.stringify([
    sharedCatalog.version,
    runtime.currentZone,
    runtime.player?.activeId,
    runtime.player?.level,
    runtime.autoSwitchXp?.pokedexRevision,
    resolveEffectiveAutoPotion(runtime),
  ]);
  if (
    state.scoutRouteUpdatedAt !== null &&
    state.scoutRouteCacheKey === cacheKey &&
    now >= state.scoutRouteUpdatedAt &&
    now - state.scoutRouteUpdatedAt < AUTO_RESTOCK_SCOUT_CACHE_MS
  ) {
    return state.scoutRoute;
  }

  const prepared = prepareSlotScout({
    slotId,
    rankingMode: 'xp',
    accessibleOnly: true,
    includeBountyBoard: false,
  });
  if (!prepared.request) {
    return state.scoutRoute ?? null;
  }
  const evalRes = await evaluateAutoScoutAsync({
    scoutWorker,
    coalesceKey: `auto-restock:${slotId}`,
    slotId,
    runtime,
    sharedCatalog,
    request: {
      slotId: prepared.request.slotId,
      catalogVersion: prepared.request.catalogVersion,
      trainerLevel: prepared.request.trainerLevel,
      partner: prepared.request.partner,
      player: runtime.player,
      telemetry: runtime.telemetry?.peekZones ? runtime.telemetry.peekZones() : (runtime.telemetry?.toJSON?.() ?? {}),
      preferences: prepared.request.preferences,
      includeBountyBoard: false,
      slimForUi: false,
    },
    runSync: () => evaluatePreparedSlotScout(prepared.request),
  });
  if (evalRes.stale) {
    return { stale: true, route: null };
  }
  const scout = evalRes.result;
  state.scoutRoute = scout?.ready ? resolveBestXpRoute(scout.report) : null;
  state.scoutRouteCacheKey = cacheKey;
  state.scoutRouteUpdatedAt = now;
  return state.scoutRoute;
}

function autoRestockNeedsPlanning(runtime, now = Date.now()) {
  // Planning runs on every state packet otherwise. Inputs are compared by identity: the
  // player state store keeps unchanged nested objects (items, balls, party, automation).
  const state = runtime.autoRestock;
  const player = runtime.player;
  if (!player) return false;
  if (state.awaitingStock?.length) reconcileRestockOrders(runtime, now);
  if (state.pending) return false;
  const inputs = state.lastPlanInputs;
  const enabledChanged = !inputs ||
    inputs.enabled?.refillPotions !== state.enabled?.refillPotions ||
    inputs.enabled?.refillPokeballs !== state.enabled?.refillPokeballs ||
    inputs.enabled?.refillRevives !== state.enabled?.refillRevives;
  const changed = (
    enabledChanged ||
    inputs.items !== player.items ||
    inputs.balls !== player.balls ||
    inputs.gold !== (player.gold ?? player.coins ?? player.ouro) ||
    inputs.marketReserve !== runtime.market?.unreflectedCost?.gold ||
    inputs.pokemons !== player.pokemons ||
    inputs.automation !== player.automation ||
    inputs.worldRules !== runtime.welcome?.worldRules ||
    now - state.lastPlannedAt >= AUTO_RESTOCK_REPLAN_MS
  );
  if (!changed) return false;
  state.lastPlanInputs = {
    enabled: { ...state.enabled },
    items: player.items,
    balls: player.balls,
    gold: player.gold ?? player.coins ?? player.ouro,
    marketReserve: runtime.market?.unreflectedCost?.gold,
    pokemons: player.pokemons,
    automation: player.automation,
    worldRules: runtime.welcome?.worldRules,
  };
  state.lastPlannedAt = now;
  return true;
}

function autoBattlePassNeedsUpdate(runtime) {
  // Without this, every state packet re-armed the 60 s poll timer. Only re-check when the
  // pass state changed or nothing is scheduled; the poll covers level/day changes.
  const state = runtime.autoBattlePass;
  if (!state.enabled || !runtime.player) return false;
  const pass = runtime.player.passe;
  if (pass !== state.lastSeenPass) {
    state.lastSeenPass = pass;
    return true;
  }
  return !state.pending && !state.retryTimer;
}

async function applyAutoRestock(slotId, runtime) {
  const state = runtime.autoRestock;
  if (!runtime.player || !runtime.welcome) return { status: 'queued', enabled: true };
  if (state.awaitingStock?.length) reconcileRestockOrders(runtime);
  if (state.pending || state.awaitingStock?.length) return { status: 'restocking', enabled: true };

  const webContents = runtime.view?.webContents;
  if (!webContents || webContents.isDestroyed() || runtime.status !== 'running') {
    return { status: 'queued', enabled: true };
  }
  if (!isOfficialPokeIdleUrl(webContents.getURL())) {
    const configuredUrl = (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null) || runtime.url;
    if (configuredUrl && !isOfficialPokeIdleUrl(configuredUrl)) {
      state.enabled = {
        refillPotions: false,
        refillPokeballs: false,
        refillRevives: false,
      };
      cancelAutoRestockActions(runtime);
      return { status: 'wrong-game', enabled: false };
    }
    return { status: 'queued', enabled: true };
  }

  const summary = runtime.sessionSummary.snapshot();
  const hasDefeatRate = summary?.defeats > 0 && Number.isFinite(summary.rates?.defeats);
  let route = null;
  if (state.enabled.refillPokeballs && !hasDefeatRate) {
    const capturedEpoch = runtime.sessionEpoch || 0;
    const capturedView = runtime.view;
    const reqSeq = (state.scoutReqSeq || 0) + 1;
    state.scoutReqSeq = reqSeq;
    const routeResult = await getAutoRestockRoute(slotId, runtime);
    if (
      state.scoutReqSeq !== reqSeq ||
      (routeResult && typeof routeResult === 'object' && routeResult.stale) ||
      runtime.view !== capturedView ||
      (runtime.sessionEpoch || 0) !== capturedEpoch ||
      runtime.status !== 'running' ||
      !runtime.player ||
      !runtime.welcome ||
      state.pending || state.awaitingStock?.length ||
      !state.enabled.refillPokeballs
    ) {
      return {
        status: 'queued',
        enabled: Boolean(
          state.enabled.refillPotions || state.enabled.refillPokeballs || state.enabled.refillRevives,
        ),
      };
    }
    const wcAfter = runtime.view?.webContents;
    if (!wcAfter || wcAfter.isDestroyed() || !isOfficialPokeIdleUrl(wcAfter.getURL())) {
      return {
        status: 'queued',
        enabled: Boolean(
          state.enabled.refillPotions || state.enabled.refillPokeballs || state.enabled.refillRevives,
        ),
      };
    }
    route = routeResult;
  }
  // Market can commit gold while the route calculation is in flight.
  // Wait for that purchase to resolve so a shop debit cannot confirm it.
  if (runtime.market?.pending?.listing?.moeda === 'gold') {
    scheduleAutoRestockRetry(slotId, runtime, 1000);
    return { status: 'queued', enabled: true };
  }
  const { player } = runtime;
  const gold = player.gold ?? player.coins ?? player.ouro;
  const marketReserve = runtime.market?.unreflectedCost?.gold || 0;
  const plan = planAutoRestock({
    player: marketReserve ? { ...player, gold: Math.max(0, gold - marketReserve) } : player,
    itemCatalog: runtime.welcome.worldRules.itemCatalog,
    ballCatalog: runtime.welcome.worldRules.ballCatalog,
    defeatsPerHour: summary?.defeats > 0 ? summary.rates.defeats : undefined,
    route,
    refillPotions: state.enabled.refillPotions,
    refillPokeballs: state.enabled.refillPokeballs,
    refillRevives: state.enabled.refillRevives,
    ensureBasicRevive: true,
  });

  const packets = [...plan.orders];
  const currentAutomation = runtime.player.automation ?? {};
  const automationChanged = Object.entries(plan.automationPacket).some(([key, value]) => (
    key !== 't' && JSON.stringify(currentAutomation[key]) !== JSON.stringify(value)
  ));
  if (automationChanged) packets.push(plan.automationPacket);

  const signaturePayload = {
    enabled: state.enabled,
    pokemon: plan.pokemon,
    packets,
  };
  if (packets.length === 0) {
    signaturePayload.gold = runtime.player.gold ?? runtime.player.coins ?? runtime.player.ouro ?? 0;
  }
  const signature = JSON.stringify(signaturePayload);
  if (state.lastAttemptSignature === signature) {
    return { status: 'up-to-date', enabled: true };
  }
  if (packets.length === 0) {
    if (plan.revive && plan.revive.stock < 1) {
      if (state.lastWarning !== 'insufficient-funds') {
        console.warn(`[Auto Restock] Could not buy a basic Revive for ${slotId}; insufficient gold.`);
        if (typeof notificationManager !== 'undefined') {
          const label = typeof slotDisplayLabel === 'function' ? slotDisplayLabel(slotId) : slotId;
          notificationManager.notify({
            category: 'restockWarning',
            slotId,
            title: formatMainLocale('automation.restockWarning', { account: label }),
            body: formatMainLocale('automation.restockInsufficient'),
            viewMode: 'automation',
            icon: typeof STATION_ICON !== 'undefined' ? STATION_ICON : undefined,
          });
        }
      }
      state.lastWarning = 'insufficient-funds';
      state.lastAttemptSignature = signature;
      return { status: 'insufficient-funds', enabled: true, plan };
    }
    if (!plan.revive) {
      // The base item catalog arrives from the page shortly after the welcome packet.
      if (runtime.welcome.worldRules.baseItemCatalogLoaded === false) {
        requestCatalogExtraction(runtime);
        return { status: 'queued', enabled: true };
      }
      if (state.lastWarning !== 'missing-basic-revive') {
        console.warn(`[Auto Restock] The basic Revive is missing from the item catalog for ${slotId}.`);
        if (typeof notificationManager !== 'undefined') {
          const label = typeof slotDisplayLabel === 'function' ? slotDisplayLabel(slotId) : slotId;
          notificationManager.notify({
            category: 'restockWarning',
            slotId,
            title: formatMainLocale('automation.restockWarning', { account: label }),
            body: formatMainLocale('automation.restockMissing'),
            viewMode: 'automation',
            icon: typeof STATION_ICON !== 'undefined' ? STATION_ICON : undefined,
          });
        }
      }
      requestCatalogExtraction(runtime);
      state.lastWarning = 'missing-basic-revive';
      state.lastAttemptSignature = signature;
      return { status: 'missing-basic-revive', enabled: true, plan };
    }
    state.lastWarning = null;
    return { status: 'up-to-date', enabled: true };
  }
  state.lastWarning = null;
  clearAutoRestockTimer(state);
  state.pending = {
    packets, index: 0, requestId: null, signature,
    gold, batch: { expectedGold: gold - marketReserve }, orderCosts: plan.orderCosts,
    items: player.items, balls: player.balls,
    automation: player.automation,
  };
  dispatchNextAutoRestockPacket(slotId, runtime);
  return { status: 'restocking', enabled: true, plan };
}

function handleAutomationPacketResult(slotId, runtime, report) {
  const request = runtime.automationRequests.get(report.requestId);
  if (!request) return;
  if (report.packetType !== request.packetType && report.packetType !== null) return;
  runtime.automationRequests.delete(report.requestId);
  if (request.owner === 'chase') {
    if (!report.sent) console.warn('[Pokédex Chase] Weekly Top Catch request failed', slotId);
    return;
  }
  if (request.owner === 'market') {
    const prevReadFailed = runtime.market.readFailed;
    runtime.market.report(report);
    if (runtime.market.readFailed !== prevReadFailed) scheduleMarketUpdate(runtime);
    return;
  }

  if (request.owner === 'auto-battle-pass') {
    if (runtime.autoBattlePass.pendingExternalRequestId !== report.requestId) return;
    reportAutoBattlePassSendResult(
      runtime.autoBattlePass,
      request.localRequestId,
      report.sent === true,
    );
    if (report.sent !== true) {
      clearAutoBattlePassTimer(runtime.autoBattlePass);
      runtime.autoBattlePass.pendingExternalRequestId = null;
      console.warn(`[Auto Redeem Pass] The game socket rejected a claim for ${slotId}.`);
      if (runtime.autoBattlePass.enabled) scheduleAutoBattlePassRetry(slotId, runtime, 2000);
    }
    return;
  }

  if (request.owner === 'auto-restock') {
    const state = runtime.autoRestock;
    if (state.pending?.requestId !== report.requestId) return;
    if (report.sent !== true) {
      state.awaitingStock = state.awaitingStock.filter(order => order.requestId !== report.requestId);
      clearAutoRestockTimer(state);
      state.pending = null;
      state.lastAttemptSignature = null;
      console.warn(`[Auto Restock] The game socket rejected ${request.packetType} for ${slotId}.`);
      scheduleAutoRestockRetry(slotId, runtime, 2000);
      return;
    }
    clearAutoRestockTimer(state);
    state.pending.requestId = null;
    state.pending.index += 1;
    dispatchNextAutoRestockPacket(slotId, runtime);
  }
}

function applyAutoCapturePacket(slotId, packetType, payload, refresh = false) {
  const runtime = slots.get(slotId);
  if (!runtime || !payload || typeof payload !== 'object') return;

  if (packetType === 'batalha') {
    updateAutoCaptureBattle(runtime.autoCapture, payload);
    const confirmedRequestIds = [];
    for (const event of Array.isArray(payload.ev) ? payload.ev : []) {
      const kind = event?.k ?? event?.t;
      if (kind !== 'bola' && kind !== 'capturado' && kind !== 'fugiu') continue;
      // Only events naming the field slot are trusted: with several throws in flight an
      // unlabelled capture/flee event cannot be matched to one of them.
      const rawSlot = event.slot ?? event.s;
      if (rawSlot === null || rawSlot === undefined || rawSlot === '') continue;
      const eventSlot = Number(rawSlot);
      if (!Number.isSafeInteger(eventSlot)) continue;
      const body = runtime.autoCapture.mobs.get(eventSlot);
      if (body?.dead) body.finished = true;
      const requestId = findAutoCaptureThrowBySlot(runtime.autoCapture, eventSlot);
      if (requestId != null) {
        if (confirmAutoCaptureThrow(runtime.autoCapture, requestId)) {
          confirmedRequestIds.push(requestId);
        }
      } else if (kind === 'bola') {
        recordExternalAutoCaptureBall(runtime.autoCapture, eventSlot, event.ballId);
      }
    }
    settleAutoCaptureInFlight(runtime, confirmedRequestIds);
    dispatchAutoCaptureThrows(slotId, runtime);
    return;
  }

  if (packetType === 'welcome' || packetType === 'estado') {
    const rawState = packetType === 'welcome'
      ? payload.state ?? payload.estado
      : payload.state ?? payload.estado;
    if (rawState && runtime.player) {
      const confirmedRequestIds = updateAutoCapturePlayer(
        runtime.autoCapture,
        runtime.player,
        runtime.welcome?.worldRules?.ballCatalog,
      );
      if (Array.isArray(confirmedRequestIds)) settleAutoCaptureInFlight(runtime, confirmedRequestIds);
    }
  }

  if (packetType === 'campo.init' || packetType === 'campo') {
    const reset = packetType === 'campo.init' && !refresh;
    if (reset) cancelAutoCaptureDispatch(runtime);
    const endedSlots = updateAutoCaptureField(runtime.autoCapture, payload, { reset, refresh });
    // A body that leaves the ground right after a throw was hit (caught or fled).
    if (Array.isArray(endedSlots) && endedSlots.length) {
      settleAutoCaptureInFlight(runtime, settleThrowsForEndedSlots(runtime.autoCapture, endedSlots));
    }
  }

  dispatchAutoCaptureThrows(slotId, runtime);
}

function redactUrlForLog(urlString) {
  try {
    const url = new URL(urlString);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '(invalid URL)';
  }
}

function createSlotWindowOpenHandler(partition, gameOrigin) {
  return ({ url }) => {
    if (!url || url === 'about:blank' || isAllowedAuthPopupUrl(url, gameOrigin)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: mainWindow || undefined,
          autoHideMenuBar: true,
          webPreferences: {
            partition,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  };
}

function configureSlotSessionPermissions(slotSession) {
  if (!slotSession || permissionConfiguredSessions.has(slotSession)) return;
  permissionConfiguredSessions.add(slotSession);
  const isAllowed = (_webContents, permission) => !DENIED_SLOT_PERMISSIONS.has(permission);
  slotSession.setPermissionCheckHandler(isAllowed);
  slotSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(isAllowed(_webContents, permission));
  });
}

// The stream farm watches Twitch/Kick inside the account's own partition, so the platform
// login made while linking the account in-game is reused and accounts stay isolated.
function prepareSlotSessionForStreams(slotId) {
  if (!ACCOUNT_IDS.includes(slotId)) throw new Error(`Unknown account slot: ${slotId}`);
  const partition = partitionNameForSlot(slotId);
  const slotSession = session.fromPartition(partition);
  managedSlotSessions.set(slotSession, partition);
  configureSessionUserAgent(slotSession, USER_AGENTS);
  configureSlotSessionPermissions(slotSession);
  return partition;
}

function clearSlotRecovery(runtime, { resetAttempts = false } = {}) {
  const recovery = runtime.recovery;
  if (recovery.timer) {
    clearTimeout(recovery.timer);
    recovery.timer = null;
  }
  if (resetAttempts) {
    recovery.attempts = 0;
    recovery.crashTimes = [];
  }
}

// Unattended farming sessions should survive a renderer crash (often out-of-memory with
// four accounts) or a temporary network outage. Crash loops stop after a few attempts and
// wait for a manual restart; failed loads keep retrying with a capped backoff.
function scheduleSlotRecovery(slotId, runtime, reason) {
  const recovery = runtime.recovery;
  const view = runtime.view;
  if (recovery.timer || !view) return false;
  const now = Date.now();
  if (reason === 'crashed') {
    recovery.crashTimes = recovery.crashTimes.filter((at) => now - at < SLOT_CRASH_WINDOW_MS);
    recovery.crashTimes.push(now);
    if (recovery.crashTimes.length > SLOT_MAX_CRASHES_PER_WINDOW) {
      console.error(
        `[Recovery] ${slotId} crashed ${recovery.crashTimes.length} times in 10 minutes; ` +
        'waiting for a manual restart.',
      );
      notificationManager.notify({
        category: 'slotCrash',
        slotId,
        title: formatMainLocale('notification.crashTitle', { account: slotDisplayLabel(slotId) }),
        body: formatMainLocale('notification.crashBody', { reload: formatMainLocale('stage.restartBtn') }),
        viewMode: slotId,
        icon: STATION_ICON,
      });
      return false;
    }
  }
  const delayMs = SLOT_RECOVERY_DELAYS_MS[Math.min(recovery.attempts, SLOT_RECOVERY_DELAYS_MS.length - 1)];
  recovery.attempts += 1;
  console.warn(
    `[Recovery] ${slotId} ${reason}; reloading in ${Math.round(delayMs / 1000)} s ` +
    `(attempt ${recovery.attempts}).`,
  );
  recovery.timer = setTimeout(() => {
    recovery.timer = null;
    if (runtime.view !== view || view.webContents.isDestroyed()) return;
    if (runtime.status !== 'crashed' && runtime.status !== 'failed') return;
    view.webContents.loadURL(configStore.get().gameUrl).catch(() => {});
    scheduleStateBroadcast(80);
  }, delayMs);
  recovery.timer.unref?.();
  return true;
}

function ensureSlotViewStarted(slotId, retryFailed = false) {
  if (!ACCOUNT_IDS.includes(slotId)) {
    throw new Error(`Unknown account slot: ${slotId}`);
  }
  const runtime = slots.get(slotId);
  if (runtime.view && !runtime.view.webContents.isDestroyed()) {
    if (retryFailed && (runtime.status === 'failed' || runtime.status === 'crashed')) {
      clearSlotRecovery(runtime, { resetAttempts: true });
      runtime.view.webContents.loadURL(configStore.get().gameUrl).catch(() => {});
    }
    return runtime;
  }

  const cfg = configStore.get();
  const partition = partitionNameForSlot(slotId);
  const slotSession = session.fromPartition(partition);
  managedSlotSessions.set(slotSession, partition);
  configureSessionUserAgent(slotSession, USER_AGENTS);
  configureSlotSessionPermissions(slotSession);

  const gameOrigin = gameOriginFromUrl(cfg.gameUrl);
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: path.join(__dirname, 'game-preload.js'),
      additionalArguments: [
        `--pokeidle-slot=${slotId}`,
        `--pokeidle-origin=${gameOrigin}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: Boolean(cfg.lowRamMode),
      spellcheck: false,
    },
  });
  view.setBackgroundColor?.(resolveThemeChromeColors(cfg.theme).bg);
  attachWebContentsUserAgentPolicy(view.webContents, USER_AGENTS);
  attachShortcutForwarder(view.webContents, (command) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // DOM focus alone cannot move keyboard input out of a WebContentsView.
    if (command === 'toggle-scout' || command === 'open-palette') mainWindow.webContents.focus();
    mainWindow.webContents.send('client:shortcut', command);
  });

  cancelGridHide(runtime);
  runtime.view = view;
  runtime.gameOrigin = gameOrigin;
  runtime.attached = false;
  runtime.authPopupCount = 0;
  runtime.authPopupOpen = false;
  runtime.lastLayout = null;
  runtime.appliedBackgroundThrottling = Boolean(cfg.lowRamMode);
  runtime.appliedBoundsKey = null;
  runtime.status = 'loading';
  runtime.url = cfg.gameUrl;
  view.webContents.setAudioMuted(runtime.muted);

  view.webContents.setWindowOpenHandler(createSlotWindowOpenHandler(partition, gameOrigin));

  // Events can still arrive from a view that was closed (hibernate, URL change) while a new
  // view already serves this slot; they must not touch the new session.
  const isCurrentView = () => runtime.view === view;

  if (typeof view.webContents.on === 'function') {
    view.webContents.on('did-create-window', (popupWindow) => {
      if (!isCurrentView() || !popupWindow || popupWindow.isDestroyed?.()) return;
      runtime.authPopupCount = (runtime.authPopupCount || 0) + 1;
      runtime.authPopupOpen = true;
      let settled = false;
      const releasePopup = () => {
        if (settled) return;
        settled = true;
        if (!isCurrentView()) return;
        runtime.authPopupCount = Math.max(0, (runtime.authPopupCount || 0) - 1);
        runtime.authPopupOpen = runtime.authPopupCount > 0;
      };
      if (typeof popupWindow.once === 'function') {
        popupWindow.once('closed', releasePopup);
      } else if (typeof popupWindow.on === 'function') {
        popupWindow.on('closed', releasePopup);
      }
      if (popupWindow.isDestroyed?.()) {
        releasePopup();
      }
    });
  }

  // A session ends only when the view loads a new top-level document (first load, reload,
  // login redirect). `did-start-loading` cannot be used for this: it also fires when an
  // iframe (Cloudflare Turnstile, sign-in widgets, ads) starts loading inside a running
  // game page, which wiped the session summary and in-flight automation with no new
  // welcome packet to start them again.
  view.webContents.on('did-start-navigation', (details, url, isInPlace, isMainFrame) => {
    if (!isCurrentView()) return;
    const navigation = extractNavDetails(details, url, isInPlace, isMainFrame);
    if (!navigation.isMainFrame || navigation.isSameDocument) return;
    const wasDetached = runtime.status === 'crashed' || runtime.status === 'failed';
    clearSlotRecovery(runtime);
    runtime.status = 'loading';
    resetSlotGameSession(runtime);
    if (wasDetached) syncViewsLayout();
    scheduleStateBroadcast(80);
  });

  view.webContents.on('did-finish-load', () => {
    if (!isCurrentView() || runtime.status === 'failed' || runtime.status === 'crashed') return;
    runtime.status = runtime.welcome && runtime.player ? 'running' : 'loading';
    runtime.url = view.webContents.getURL() || cfg.gameUrl;
    view.webContents.setAudioMuted(runtime.muted);
    const currentCfg = configStore.peek ? configStore.peek() : configStore.get();
    sendPerformancePolicy(runtime, slotId, view.webContents, currentCfg, {
      force: true,
      windowFocused: isMainWindowFocused(),
      windowHidden: !isMainWindowPresentable(),
      viewMode,
      buildFrameRateThrottleScript,
      buildProfilePerformancePolicyScript,
    });
    if (!runtime.attached && !runtime.gridHideTimer) {
      scheduleHiddenTrim(runtime, { config: currentCfg });
    }
    if (sharedCatalog.speciesMap.size === 0 || sharedItemCatalog.items.length === 0) {
      requestCatalogExtraction(runtime);
    }
    applyAutoBattlePass(slotId, runtime);
    void applyAutoRestock(slotId, runtime);
    void applyAutoSwitchXp(slotId, runtime);
    scheduleStateBroadcast(80);
  });

  view.webContents.on('did-stop-loading', () => {
    if (!isCurrentView()) return;
    if (runtime.status === 'loading') {
      runtime.status = 'running';
      runtime.url = view.webContents.getURL() || cfg.gameUrl;
      applyAutoBattlePass(slotId, runtime);
      void applyAutoRestock(slotId, runtime);
      void applyAutoSwitchXp(slotId, runtime);
      scheduleStateBroadcast(80);
    }
  });

  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isCurrentView() || !isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED on redirects
    console.warn(
      `[Slot] ${slotId} failed to load ${redactUrlForLog(validatedUrl)}: ${errorDescription} (${errorCode}).`,
    );
    cancelHiddenTrim(runtime);
    runtime.status = 'failed';
    runtime.lastLayout = null;
    syncViewsLayout();
    scheduleSlotRecovery(slotId, runtime, 'failed');
    scheduleStateBroadcast(120);
  });

  view.webContents.on('render-process-gone', (_event, details) => {
    if (!isCurrentView()) return;
    console.error(
      `[Slot] ${slotId} renderer exited: ${details?.reason || 'unknown'} (exit code ${details?.exitCode ?? '?'}).`,
    );
    cancelHiddenTrim(runtime);
    runtime.status = 'crashed';
    runtime.lastLayout = null;
    // The page and its socket are gone; drop the stale game state and pending automation.
    resetSlotGameSession(runtime);
    syncViewsLayout();
    scheduleSlotRecovery(slotId, runtime, 'crashed');
    scheduleStateBroadcast(50);
  });

  view.webContents.on('unresponsive', () => {
    if (isCurrentView()) console.warn(`[Slot] ${slotId} is not responding.`);
  });
  view.webContents.on('responsive', () => {
    if (isCurrentView()) console.info(`[Slot] ${slotId} is responding again.`);
  });

  view.webContents.loadURL(cfg.gameUrl).catch(() => {});
  syncViewsLayout();
  scheduleStateBroadcast(50);
  return runtime;
}

function hibernateSlot(slotId) {
  staggeredStarter.cancel();
  const runtime = slots.get(slotId);
  if (!runtime) return;
  cancelGridHide(runtime);
  cancelHiddenTrim(runtime);
  runtime.lastLayout = null;
  resetSlotGameSession(runtime);
  clearSlotRecovery(runtime, { resetAttempts: true });
  if (runtime.view) {
    if (mainWindow && !mainWindow.isDestroyed() && runtime.attached) {
      try {
        mainWindow.contentView.removeChildView(runtime.view);
      } catch {}
    }
    if (!runtime.view.webContents.isDestroyed()) {
      runtime.view.webContents.close();
    }
  }
  runtime.view = null;
  runtime.attached = false;
  runtime.authPopupCount = 0;
  runtime.authPopupOpen = false;
  runtime.status = 'hibernated';
  runtime.pid = null;
  runtime.appliedBackgroundThrottling = null;
  runtime.appliedBoundsKey = null;
  scoutWorker.forgetWorld(slotId);
  runtime.stateStore = createPlayerStateStore();
  if ([...slots.values()].every((slot) => slot.status === 'hibernated')) {
    clearCombatMemo();
  }
  streamFarm?.hibernateSlot(slotId);
  if (viewMode === 'stream' && !streamFarm?.getViewer()) viewMode = 'streams';
  syncViewsLayout();
  scheduleStateBroadcast(40);
}

function normalizeWelcomeZone(rawZone) {
  if (!rawZone || typeof rawZone !== 'object') return null;
  const rawSpawns = Array.isArray(rawZone.spawns ?? rawZone.species ?? rawZone.especies)
    ? (rawZone.spawns ?? rawZone.species ?? rawZone.especies)
    : [];
  return {
    slug: rawZone.slug,
    name: rawZone.name ?? rawZone.nome ?? rawZone.slug ?? '',
    area: rawZone.area ?? null,
    region: rawZone.region ?? rawZone.regiao ?? null,
    level: Number(rawZone.level ?? rawZone.nivel) || 1,
    totalSpawns: rawZone.totalSpawns ?? null,
    spawns: rawSpawns.map((entry) => ({
      pokeId: Number(entry?.pokeId),
      weight: Number(entry?.weight ?? entry?.points ?? entry?.pontos) || 0,
    })),
  };
}

function decodeGamePacket(packet) {
  if (!packet || typeof packet !== 'object') return null;
  let payload = packet.payload;
  if (!payload || typeof payload !== 'object') {
    if (typeof packet.rawPayload !== 'string') return null;
    try {
      payload = JSON.parse(packet.rawPayload);
    } catch {
      console.warn(`[Game Bridge] Invalid JSON in ${packet.packetType} packet for ${packet.slotId}.`);
      return null;
    }
  }
  if (!hasValidGameCollections(packet.packetType, payload)) {
    console.warn(`[Game Bridge] Invalid ${packet.packetType} payload for ${packet.slotId}.`);
    return null;
  }
  return payload === packet.payload ? packet : { ...packet, payload };
}

function optionalArray(value) {
  return value == null || Array.isArray(value);
}

function hasValidGameCollections(type, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (type === 'topCatch') return payload.t === 'topCatch' && Array.isArray(payload.e);
  if (type === 'market') return payload.t === 'market' && (payload.aba !== 'item' || Array.isArray(payload.linhas));
  if (type === 'erro') return payload.t === 'erro';
  if (type === 'batalha') return optionalArray(payload.ev);
  if (type === 'campo' || type === 'campo.init') {
    return optionalArray(payload.mobs) && optionalArray(payload.fora) && optionalArray(payload.removedSlots);
  }
  if (type !== 'welcome' && type !== 'estado') return false;
  if (type === 'welcome' && !optionalArray(payload.ballCatalog ?? payload.catalogoBolas)) return false;
  const state = payload.state ?? payload.estado;
  if (state == null) return true;
  if (typeof state !== 'object' || Array.isArray(state)) return false;
  return optionalArray(state.pokemons) && (state.pokemons ?? []).every(member => member?.id != null) &&
    optionalArray(state.updatedPokemons ?? state.pkMud) && optionalArray(state.removedPokemonIds ?? state.pkFora) &&
    optionalArray(state.removedPokedexKeys ?? state.dexFora) && optionalArray(state.automation?.ballIds);
}

function handleGamePacket({ slotId, packetType, payload }, socketRevision) {
  const runtime = slots.get(slotId);
  if (!runtime || !payload || typeof payload !== 'object') return;
  if (packetType === 'topCatch') {
    if (!runtime.chase.options.enabled || !gameAutomationReady(runtime)) return;
    const now = Date.now();
    const weekly = runtime.chase.syncWeek(slotServerNow(runtime, now), now, runtime.player.topCatch);
    if (weekly.receive(payload)) updateChase(runtime);
    return;
  }
  if (packetType === 'market') {
    if ((runtime.market.pending || runtime.market.watch || runtime.market.discardedReads.size) &&
        gameAutomationReady(runtime)) {
      const now = Date.now();
      const shopBusy = runtime.autoRestock.awaitingStock.some(order => now < order.until);
      runtime.market.receive(payload, runtime.player, slotServerNow(runtime, now), now, shopBusy);
      scheduleMarketUpdate(runtime);
    }
    return;
  }
  if (packetType === 'erro') {
    const prevReadFailed = runtime.market.readFailed;
    runtime.market.onError(payload.chave);
    if (runtime.market.readFailed !== prevReadFailed) scheduleMarketUpdate(runtime);
    return;
  }

  if (packetType === 'batalha') {
    streamFarm?.handleGameEvents(slotId, payload.ev);
    const shiny = detectShinyCaptureEvent(payload.ev);
    if (shiny) {
      const speciesText = shiny.name || `#${shiny.speciesId ?? '?'}`;
      notificationManager.notify({
        category: 'shinyCatch',
        slotId,
        title: formatMainLocale('notification.captureTitle', { species: speciesText }),
        body: formatMainLocale('notification.captureBody', { account: slotDisplayLabel(slotId), species: speciesText }),
        viewMode: slotId,
        icon: STATION_ICON,
      });
    }
    const summaryChanged = runtime.sessionSummary.recordEvents(payload.ev, {
      ballCatalog: runtime.welcome?.worldRules?.ballCatalog,
      itemPrices: runtime.welcome?.worldRules?.itemPrices,
    });
    if (Array.isArray(payload.ev)) {
      const serverNow = slotServerNow(runtime);
      const eventNow = Date.now();
      for (const event of payload.ev) {
        runtime.market.onEvent(event);
        if (runtime.chase.options.enabled) {
          runtime.chase.onEvent(event, eventNow, serverNow, runtime.player?.topCatch);
        }
        if (!runtime.autoSwitchXp) continue;
        const kind = event?.k ?? event?.t;
        if (kind === 'ataque') {
          const zone = String(runtime.currentZone ?? '');
          if (zone !== 'Pokemon Center' && zone !== 'PvP' && !isAtPokemonCenter(runtime.player)) {
            runtime.autoSwitchXp.combatFreeAt = Math.max(runtime.autoSwitchXp.combatFreeAt || 0, serverNow + 3000);
          }
        } else if ((kind === 'hunt' || kind === 'safariEntrou') && Number.isFinite(Number(event?.trocaLivreEm))) {
          runtime.autoSwitchXp.huntSwitchFreeAt = Math.max(runtime.autoSwitchXp.huntSwitchFreeAt || 0, Number(event.trocaLivreEm));
        }
      }
    }
    // Apply the whole batch, including combat locks, before the next throw.
    if (runtime.chase.options.enabled && payload.ev?.some(event => event?.k === 'topCatchNova')) {
      updateChase(runtime);
    }
    applyAutoCapturePacket(slotId, packetType, payload);
    if (summaryChanged) scheduleStateBroadcast(SESSION_SUMMARY_BROADCAST_DELAY_MS);
    return;
  }

  if (packetType === 'welcome') {
    if (runtime.recovery) runtime.recovery.attempts = 0;
    if (runtime.welcome) resetSlotGameSession(runtime, { reconnect: true });
    runtime.socketRevision = socketRevision;
    const items = payload.mercado?.catalogo;
    for (const item of Array.isArray(items) ? items : []) {
      if (Number.isSafeInteger(item?.id) && item.id > 0) {
        runtime.market.catalog.set(item.id, String(item.nome ?? item.name ?? '').slice(0, 100));
      }
    }
    runtime.extraSpawnCache = null;
    runtime.sceneState = { tag: null, min: 0 };
    runtime.welcomeRevision += 1;
    runtime.autoRestock.lastPlanInputs = null;
    runtime.autoBattlePass.lastSeenPass = undefined;
    invalidateAutoRestockScoutCache(runtime);
    const rawZones = Array.isArray(payload.zones ?? payload.hunts)
      ? (payload.zones ?? payload.hunts)
      : [];
    const baseWelcome = welcomeInterner.intern({
      zones: rawZones.map(normalizeWelcomeZone).filter(Boolean),
      worldRules: {
        typeChart: payload.typeChart ?? payload.tabelaTipos,
        zoneTypeAmplification: payload.zoneTypeAmplification ?? payload.ampliacaoHunt,
        wildHpMultiplier: payload.wildHpMultiplier ?? payload.multHpSelvagem,
        wildDamageMultiplier: payload.wildDamageMultiplier ?? payload.multDanoSelvagem,
        boostTypes: payload.boostTypes ?? payload.tiposBoost,
        ballCatalog: payload.ballCatalog ?? payload.catalogoBolas,
        captureRules: payload.captureRules ?? payload.captura,
        shinyRate: payload.shinyRate ?? payload.chanceShiny,
        shinyLooks: payload.shinyLooks,
        bikes: payload.bikes ?? payload.bicicletas,
      },
    });
    runtime.welcome = createSlotCatalogView(
      baseWelcome,
      payload.itemCatalog ?? payload.itensNossos ?? [],
    );
    refreshSlotItemCatalog(runtime);
    // Same-page reconnects retain totals. Resolve earlier throws even if the
    // player is now idle and no further battle events arrive.
    runtime.sessionSummary.reconcileBallPrices(runtime.welcome.worldRules.ballCatalog);
    const rawState = payload.state ?? payload.estado;
    if (rawState) {
      if (Number.isFinite(Number(rawState.servidorAgora))) {
        runtime.serverClockOffsetMs = Date.now() - Number(rawState.servidorAgora);
      }
      runtime.sessionSummary.start();
      const prevExtras = computeSlotExtraSpawns(runtime);
      runtime.player = runtime.stateStore({ ...rawState, full: true });
      runtime.autoSwitchXp.pokedexRevision += 1;
      runtime.telemetry.setActivePartner(runtime.player?.activeId, prevExtras);
    }
    if (runtime.player) runtime.status = 'running';
    syncGameAutomation(runtime);
    streamFarm?.handleGameState(slotId);
    applyAutoBattlePass(slotId, runtime);
    void applyAutoRestock(slotId, runtime);
    void applyAutoSwitchXp(slotId, runtime);
    applyAutoCapturePacket(slotId, packetType, payload);
    scheduleStateBroadcast(100);
    return;
  }

  if (packetType === 'estado') {
    const rawState = payload.state ?? payload.estado;
    if (rawState && Number.isFinite(Number(rawState.servidorAgora))) {
      runtime.serverClockOffsetMs = Date.now() - Number(rawState.servidorAgora);
    }
    if (rawState && (runtime.player || rawState.full || rawState.cheio || Array.isArray(rawState.pokemons))) {
      // No-op once started; covers sessions whose welcome arrived without a player state.
      runtime.sessionSummary.start();
      const previousPlayer = runtime.player;
      const prevLevel = previousPlayer?.level;
      const prevActive = runtime.player?.activeId;
      const prevExtras = computeSlotExtraSpawns(runtime);
      runtime.player = runtime.stateStore(rawState);
      if (runtime.welcome) runtime.status = 'running';
      runtime.market.onState(rawState, runtime.player);
      const chaseWasEnabled = runtime.chase.options.enabled;
      updateChase(runtime);
      streamFarm?.handleGameState(slotId);
      if (runtime.player?.activeId !== prevActive) {
        invalidateAutoRestockScoutCache(runtime);
      }
      if (
        ((rawState.full || rawState.cheio) && rawState.pokedex) ||
        rawState.updatedPokedex ||
        rawState.dexMud ||
        rawState.removedPokedexKeys ||
        rawState.dexFora
      ) {
        runtime.autoSwitchXp.pokedexRevision += 1;
      }
      runtime.telemetry.setActivePartner(runtime.player?.activeId, prevExtras);
      if (autoBattlePassNeedsUpdate(runtime)) applyAutoBattlePass(slotId, runtime);
      if (autoRestockNeedsPlanning(runtime)) void applyAutoRestock(slotId, runtime);
      if (!chaseWasEnabled && runtime.autoSwitchXp.enabled) void applyAutoSwitchXp(slotId, runtime);
      if (runtime.player?.activeId !== prevActive) {
        scheduleTelemetrySave();
      }
      if (runtime.player?.level !== prevLevel || runtime.player?.activeId !== prevActive) {
        scheduleStateBroadcast(100);
      } else {
        scheduleStateBroadcast(1500);
      }
    }
    applyAutoCapturePacket(slotId, packetType, payload);
    return;
  }

  if (packetType === 'campo.init') {
    const sceneTag = Number.isInteger(payload.sl) ? payload.sl : null;
    if (sceneTag !== null && sceneTag < (runtime.sceneState?.min || 0)) return;
    const nextZone = (payload.center || payload.centro)
      ? 'Pokemon Center'
      : payload.pvp
        ? 'PvP'
        : (payload.casa != null || payload.house != null)
          ? 'House'
          : (payload.slug || null);
    const refresh = sceneTag !== null && sceneTag === runtime.sceneState?.tag && nextZone === runtime.currentZone;
    if (runtime.sceneState) {
      runtime.sceneState.tag = sceneTag;
      if (sceneTag !== null) runtime.sceneState.min = sceneTag;
    }
    invalidateAutoRestockScoutCache(runtime);
    runtime.telemetry.enterZone(payload, Date.now(), { refresh, extraSpawns: computeSlotExtraSpawns(runtime) });
    runtime.currentZone = nextZone;
    const chaseWasEnabled = runtime.chase.options.enabled;
    updateChase(runtime);
    scheduleTelemetrySave();
    if (!chaseWasEnabled && runtime.autoSwitchXp.enabled) void applyAutoSwitchXp(slotId, runtime);
    applyAutoCapturePacket(slotId, packetType, payload, refresh);
    scheduleStateBroadcast(150);
    return;
  }

  if (packetType === 'campo') {
    const packetSceneTag = Number.isInteger(payload.sl) ? payload.sl : null;
    if (packetSceneTag !== (runtime.sceneState?.tag ?? null)) return;
    runtime.telemetry.recordFieldTick(payload, () => computeSlotExtraSpawns(runtime));
    applyAutoCapturePacket(slotId, packetType, payload);
  }
}

function requestCatalogExtraction(runtime) {
  const webContents = runtime?.view?.webContents;
  if (!webContents || webContents.isDestroyed()) return;
  try {
    webContents.send('game:request-catalog');
  } catch {
    // The view may be navigating; the next welcome or did-finish-load retries.
  }
}

function hasHealItemInStock(runtime) {
  const inventory = runtime?.player?.items;
  if (!inventory || typeof inventory !== 'object') return false;
  const catalog = runtime?.welcome?.worldRules?.itemCatalog ?? [];
  return catalog.some((item) => {
    if (item?.category !== 'heal') return false;
    const id = Number(item.id);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    const count = Number(inventory[id] ?? inventory[String(id)] ?? 0);
    return Number.isFinite(count) && count > 0;
  });
}

function resolveEffectiveAutoPotion(runtime) {
  return runtime?.player?.automation?.autoPotion === true && hasHealItemInStock(runtime);
}

function prepareSlotScout(params = {}) {
  const slotId = ACCOUNT_IDS.includes(params.slotId) ? params.slotId : activeSlot;
  const runtime = slots.get(slotId);

  if (!runtime || runtime.status === 'hibernated') {
    return { ready: false, reason: 'not-started', slotId, trainerLevel: null };
  }
  if (!runtime.welcome || !runtime.player) {
    return { ready: false, reason: 'waiting-game', slotId, trainerLevel: null };
  }
  if (sharedCatalog.speciesMap.size === 0) {
    requestCatalogExtraction(runtime);
    return { ready: false, reason: 'catalog-loading', slotId, trainerLevel: runtime.player.level ?? null };
  }

  const pokemons = Array.isArray(runtime.player.pokemons) ? runtime.player.pokemons : [];
  const requestedId = params.partnerId ?? params.pokemonId;
  const targetPartner = (requestedId != null && requestedId !== ''
    ? pokemons.find((p) => String(p.id) === String(requestedId))
    : null) || pokemons.find((p) => String(p.id) === String(runtime.player.activeId)) || null;

  if (!targetPartner) {
    return {
      ready: false,
      reason: 'no-pokemon',
      slotId,
      trainerLevel: runtime.player.level ?? null,
    };
  }

  const rawDayType = runtime.player?.seasonalDay?.type ?? runtime.player?.diaSazonal?.tipo;
  const dailyElement = ELEMENT_TYPES.includes(rawDayType) ? rawDayType : null;

  return {
    ready: true,
    runtime,
    request: {
      slotId,
      catalogVersion: sharedCatalog.version,
      trainerLevel: runtime.player.level ?? null,
      partner: targetPartner,
      includeBountyBoard: params.includeBountyBoard !== false,
      context: {
        speciesCatalog: sharedCatalog.speciesMap,
        zones: runtime.welcome.zones,
        worldRules: runtime.welcome.worldRules,
        player: runtime.player,
        fieldTelemetry: runtime.telemetry,
      },
      preferences: {
        // Model potion healing only when the game's own auto-potion is enabled and the
        // player actually has a healing item in stock.
        autoPotion: resolveEffectiveAutoPotion(runtime),
        rankingMode: ['xp', 'gold', 'shiny', 'shards'].includes(params.rankingMode)
          ? params.rankingMode
          : 'xp',
        accessibleOnly: params.accessibleOnly !== false,
        region: typeof params.region === 'string' ? params.region : '',
        dailyElement,
      },
    },
  };
}

// Synchronous path used by automation (results are needed immediately). Automation passes
// includeBountyBoard: false, which skips the most expensive part of the evaluation.
function evaluateSlotScout(params = {}) {
  const prepared = prepareSlotScout(params);
  if (!prepared.request) return prepared;
  return evaluatePreparedSlotScout(prepared.request);
}

// Asynchronous path for the Route Scout drawer: runs on a worker thread so opening or
// refreshing the drawer never freezes the window or the embedded game views.
function evaluateSlotScoutForUi(params = {}) {
  const prepared = prepareSlotScout(params);
  if (!prepared.request) return Promise.resolve(prepared);
  const { runtime, request } = prepared;
  const runSync = () => slimScoutResultForUi(evaluatePreparedSlotScout(request));
  return scoutWorker.evaluate({
    coalesceKey: 'ui',
    catalog: {
      revision: sharedCatalog.revision,
      version: sharedCatalog.version,
      getSpecies: () => [...sharedCatalog.speciesMap.values()],
    },
    world: {
      slotId: request.slotId,
      revision: runtime.welcomeRevision,
      zones: runtime.welcome.zones,
      worldRules: runtime.welcome.worldRules,
    },
    request: {
      slotId: request.slotId,
      catalogVersion: request.catalogVersion,
      trainerLevel: request.trainerLevel,
      partner: request.partner,
      player: runtime.player,
      telemetry: runtime.telemetry.peekZones ? runtime.telemetry.peekZones() : runtime.telemetry.toJSON(),
      preferences: request.preferences,
      includeBountyBoard: request.includeBountyBoard,
      slimForUi: true,
    },
    runSync,
  });
}

// Saving or resetting a different game URL recreates every open view so the preload gets
// the matching origin; hibernated slots simply use the new URL on their next start.
function restartSlotViewsForGameUrl(gameUrl) {
  staggeredStarter.cancel();
  sharedCatalog.speciesMap.clear();
  sharedCatalog.version = null;
  sharedCatalog.revision++;
  sharedItemCatalog.items = [];
  sharedItemCatalog.revision++;
  welcomeInterner.clear();
  clearCombatMemo();
  const isOfficial = isOfficialPokeIdleUrl(gameUrl);
  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    if (!isOfficial) {
      runtime.captureAll = false;
      runtime.autoCapture.enabled = false;
      cancelAutoCaptureDispatch(runtime);
    }
    if (runtime.view && !runtime.view.webContents.isDestroyed()) {
      cancelGridHide(runtime);
      cancelHiddenTrim(runtime);
      runtime.lastLayout = null;
      resetSlotGameSession(runtime);
      clearSlotRecovery(runtime, { resetAttempts: true });
      if (runtime.attached && mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.contentView.removeChildView(runtime.view);
        } catch {}
      }
      runtime.view.webContents.close();
      runtime.view = null;
      runtime.attached = false;
      runtime.authPopupCount = 0;
      runtime.authPopupOpen = false;
      runtime.status = 'loading';
      scoutWorker.forgetWorld(slotId);
      ensureSlotViewStarted(slotId);
    }
    runtime.url = gameUrl;
  }
  streamFarm?.scheduleSync(50);
  syncViewsLayout();
}

function syncSlotMuteDefaults(config) {
  for (const slotId of ACCOUNT_IDS) {
    if (typeof config.mutedBySlot?.[slotId] === 'boolean') continue;
    const runtime = slots.get(slotId);
    if (!runtime) continue;
    runtime.muted = slotId === 'main' ? false : Boolean(config.muteFarmsByDefault);
    if (runtime.view && !runtime.view.webContents.isDestroyed()) {
      runtime.view.webContents.setAudioMuted(runtime.muted);
    }
  }
}

function registerIpcHandlers() {
  const isMainFrame = (event, contents) => Boolean(
    contents && !contents.isDestroyed() && event?.sender === contents &&
    event.senderFrame && event.senderFrame === contents.mainFrame
  );
  const isSlotFrame = (event, runtime) => isMainFrame(event, runtime?.view?.webContents) &&
    event.senderFrame.origin === runtime.gameOrigin;
  const fromAnySlot = (event) => [...slots.values()].some(runtime => isSlotFrame(event, runtime));

  // Dashboard channels: refuse game views, auth popups, and any other renderer.
  const handleShellIpc = (channel, handler) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!mainWindow || mainWindow.isDestroyed() || !isMainFrame(event, mainWindow.webContents)) {
        throw new Error(`Refused ${channel} from an unexpected renderer.`);
      }
      return handler(event, ...args);
    });
  };

  ipcMain.handle('game:needs-catalog', (event, pageVersion) => {
    if (!fromAnySlot(event)) throw new Error('Refused game:needs-catalog from an unexpected renderer.');
    const reqVersion = typeof pageVersion === 'string' ? pageVersion.trim() : '';
    if (reqVersion && reqVersion !== 'live' && sharedCatalog.version && sharedCatalog.version !== reqVersion) {
      return { species: true, items: true };
    }
    const hasRevive = sharedItemCatalog.items.some((item) => Number(item.id) === 205 || item.category === 'revive');
    return { species: sharedCatalog.speciesMap.size === 0, items: sharedItemCatalog.items.length === 0 || !hasRevive };
  });

  ipcMain.on('game:item-catalog', (event, data) => {
    // Only account views run the catalog extractor; ignore anything else.
    if (!fromAnySlot(event) || !data || !Array.isArray(data.items)) return;
    const items = data.items.filter((item) => (
      item &&
      typeof item === 'object' &&
      Number.isSafeInteger(Number(item.id)) &&
      Number(item.id) > 0
    ));
    if (items.length === 0) return;
    sharedItemCatalog.items = items;
    sharedItemCatalog.revision += 1;
    let sessionSummaryChanged = false;
    for (const [slotId, runtime] of slots) {
      if (!runtime.welcome) continue;
      sessionSummaryChanged = refreshSlotItemCatalog(runtime) || sessionSummaryChanged;
      invalidateAutoRestockScoutCache(runtime);
      // Plans made with the incomplete catalog (e.g. "no basic Revive") must not stick.
      runtime.autoRestock.lastPlanInputs = null;
      runtime.autoRestock.lastAttemptSignature = null;
      runtime.autoRestock.lastWarning = null;
      if (runtime.player) void applyAutoRestock(slotId, runtime);
      if (runtime.autoSwitchXp.enabled) {
        runtime.autoSwitchXp.scoutSignature = null;
        void applyAutoSwitchXp(slotId, runtime);
      }
    }
    if (sharedCatalog.speciesMap.size > 0) {
      try {
        saveCatalogCache(CATALOG_CACHE_PATH, {
          version: sharedCatalog.version || 'live',
          species: [...sharedCatalog.speciesMap.values()],
          items: sharedItemCatalog.items,
        });
      } catch (error) {
        console.warn('[Catalog Cache] Failed to save item catalog cache:', error);
      }
    }
    if (sessionSummaryChanged) scheduleStateBroadcast(80);
  });

  ipcMain.on('game:catalog', (event, data) => {
    if (!fromAnySlot(event)) return;
    if (!data || !Array.isArray(data.species) || data.species.length === 0) return;
    sharedCatalog.version = data.version || 'live';
    sharedCatalog.revision += 1;
    sharedCatalog.speciesMap.clear();
    clearCombatMemo();
    for (const sp of data.species) {
      if (sp && Number.isFinite(Number(sp.pokeId))) {
        sharedCatalog.speciesMap.set(Number(sp.pokeId), sp);
      }
    }
    try {
      saveCatalogCache(CATALOG_CACHE_PATH, {
        version: sharedCatalog.version,
        species: [...sharedCatalog.speciesMap.values()],
        items: sharedItemCatalog.items,
      });
    } catch (error) {
      console.warn('[Catalog Cache] Failed to save catalog cache:', error);
    }
    for (const [slotId, runtime] of slots) {
      invalidateAutoRestockScoutCache(runtime);
      if (runtime.autoSwitchXp.enabled) {
        runtime.autoSwitchXp.scoutSignature = null;
        void applyAutoSwitchXp(slotId, runtime);
      }
    }
    scheduleStateBroadcast(80);
  });

  ipcMain.on('game:packet', (event, packet) => {
    // Only accept packets from the slot's current view. This also drops frames that were
    // still queued when a slot was hibernated, which would otherwise resurrect its state.
    const runtime = slots.get(packet?.slotId);
    if (!isSlotFrame(event, runtime)) return;
    const welcome = packet.packetType === 'welcome';
    if (!packet.socketRevision || (!welcome && packet.socketRevision !== runtime.socketRevision)) return;
    const decoded = decodeGamePacket(packet);
    if (decoded) {
      handleGamePacket(decoded, packet.socketRevision);
    } else if (welcome && runtime.welcome) {
      // The observer already retired the old connection. Wait for a valid
      // welcome before attributing any further state or actions to a player.
      resetSlotGameSession(runtime, { reconnect: true });
      scheduleStateBroadcast(80);
    }
  });

  ipcMain.on('game:disconnected', (event, report) => {
    const runtime = slots.get(report?.slotId);
    if (!isSlotFrame(event, runtime) || !runtime.socketRevision ||
        report.socketRevision !== runtime.socketRevision) return;
    resetSlotGameSession(runtime, { reconnect: true });
    scheduleStateBroadcast(80);
  });

  ipcMain.on('game:hunt-select-result', (event, report) => {
    if (!report || !ACCOUNT_IDS.includes(report.slotId) || !Number.isSafeInteger(report.requestId)) return;
    const runtime = slots.get(report.slotId);
    if (!isSlotFrame(event, runtime)) return;
    if (runtime.autoSwitchXp.pendingRequestId === report.requestId) {
      handleAutoSwitchXpHuntSelectResult(report.slotId, runtime, report);
    } else if (runtime.chase.pending?.requestId === report.requestId) {
      const trip = runtime.chase.pending;
      if (report.sent !== true) {
        runtime.chase.fail(Date.now(), { rejected: true });
      } else if (trip.awaitingAck) {
        // XP handed the move to Chase during its shorter socket acknowledgement window.
        trip.awaitingAck = false;
        trip.until = Date.now() + AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS;
      }
    }
  });

  ipcMain.on('game:automation-packet-result', (event, report) => {
    if (
      !report ||
      !ACCOUNT_IDS.includes(report.slotId) ||
      !Number.isSafeInteger(report.requestId) ||
      typeof report.sent !== 'boolean'
    ) return;
    const runtime = slots.get(report.slotId);
    if (!isSlotFrame(event, runtime)) return;
    handleAutomationPacketResult(report.slotId, runtime, report);
  });

  ipcMain.on('game:ball-throw-result', (event, report) => {
    if (!report || !ACCOUNT_IDS.includes(report.slotId) || !Number.isSafeInteger(report.requestId) ||
        typeof report.sent !== 'boolean') return;
    const runtime = slots.get(report.slotId);
    if (!isSlotFrame(event, runtime)) return;
    const resolved = reportAutoCaptureSendResult(
      runtime.autoCapture,
      report.requestId,
      report.sent === true,
    );
    if (report.sent === true) {
      // A battle event or inventory delta may have arrived before the preload reported
      // acceptance. If that early confirmation was just settled, free the in-flight place.
      if (!runtime.autoCapture.pending.has(report.requestId) &&
          settleAutoCaptureInFlight(runtime, [report.requestId])) {
        dispatchAutoCaptureThrows(report.slotId, runtime);
      }
      return;
    }
    if (resolved) {
      console.warn(`[Auto Capture] The game socket rejected a throw for ${report.slotId}.`);
    }
    if (settleAutoCaptureInFlight(runtime, [report.requestId]) && !runtime.autoCaptureDispatchTimer) {
      runtime.autoCaptureDispatchTimer = setTimeout(() => {
        runtime.autoCaptureDispatchTimer = null;
        dispatchAutoCaptureThrows(report.slotId, runtime);
      }, 250);
      runtime.autoCaptureDispatchTimer.unref?.();
    }
  });

  handleShellIpc('client:get-locales', () => {
    const names = require('./ui/locales/index.json');
    return { names, bundles: getMainLocaleBundles() };
  });
  handleShellIpc('client:set-locale', (_event, code) => {
    if (typeof code !== 'string' || !Object.hasOwn(getMainLocaleBundles(), code)) throw new Error('Unsupported locale');
    if (code === shellLocale) return;
    shellLocale = code;
    trayLabels = null;
    updateTrayStatus();
  });
  handleShellIpc('client:get-state', () => {
    const state = buildPublicState();
    shellHasRequestedState = true;
    if (openingNavigation?.viewMode === state.viewMode) Object.assign(state, openingNavigation.action);
    openingNavigation = null;
    return state;
  });
  handleShellIpc('client:get-market-items', (_event, slotId, welcomeRevision) => {
    if (!ACCOUNT_IDS.includes(slotId)) throw new Error('Unknown account');
    const runtime = slots.get(slotId);
    if (welcomeRevision != null && welcomeRevision !== runtime.welcomeRevision) return [];
    // End the previous account's preview even if this catalog takes time to load.
    if (viewMode === 'market') stopMarketPreviews(runtime);
    return [...runtime.market.catalog];
  });
  handleShellIpc('client:watch-market', (_event, {
    slotId, itemId, currency, force, summaryRevision, welcomeRevision,
  } = {}) => {
    if (viewMode !== 'market' || !ACCOUNT_IDS.includes(slotId)) return;
    const runtime = slots.get(slotId);
    if (welcomeRevision != null && welcomeRevision !== runtime.welcomeRevision) return;
    const valid = runtime.market.catalog.has(itemId) && ['gold', 'gems'].includes(currency);
    stopMarketPreviews(valid ? runtime : null);
    if (!valid) return null;
    const pair = runtime.market.watch;
    if (force === true || !pair || pair.itemId !== itemId || pair.currency !== currency) {
      runtime.market.watchPair({ itemId, currency }, { force: force === true });
      syncGameAutomation(runtime);
    }
    return runtime.marketPublisher.message(runtime, true, summaryRevision);
  });
  handleShellIpc('client:set-game-automation', (_event, { slotId, kind, options } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId) || !['market', 'chase'].includes(kind)) {
      throw new Error('Invalid automation setting');
    }
    const runtime = slots.get(slotId);
    let next;
    if (kind === 'market') {
      // Fills, verification pauses and other edits can race a renderer save.
      // Stopping always applies to the latest rules, never the editor's copy.
      const current = runtime.market.options;
      if (options?.stop === true) {
        next = { ...current, enabled: false };
      } else {
        if (options?.welcomeRevision !== runtime.welcomeRevision ||
            options.connected !== Boolean(runtime.welcome && runtime.player) ||
            !isDeepStrictEqual(options.expected, current)) {
          return { ...buildPublicState(), marketConflict: true };
        }
        next = normalizeMarket(options);
      }
    } else {
      const current = runtime.chase.options;
      if (options?.stop === true) {
        next = normalizeChase({ ...current, enabled: false });
      } else {
        // A delayed goal or Smart Mode edit must not restart a finished run.
        if (options?.welcomeRevision !== runtime.welcomeRevision ||
            options.connected !== Boolean(runtime.welcome && runtime.player) ||
            !isDeepStrictEqual(options.expected, current)) {
          return { ...buildPublicState(), chaseConflict: true };
        }
        next = normalizeChase({ ...options, run: current.run });
      }
    }
    if (next.enabled && !isOfficialPokeIdleUrl(configStore.peek().gameUrl)) return null;
    saveGameAutomation(slotId, { [kind]: next });
    if (kind === 'market') {
      runtime.market.configure(next);
    } else {
      changeChaseOptions(runtime, next);
    }
    syncGameAutomation(runtime);
    if (kind === 'chase') {
      if (runtime.autoCapture.enabled) dispatchAutoCaptureThrows(slotId, runtime);
      else cancelAutoCaptureDispatch(runtime, { keepSent: true });
    }
    scheduleStateBroadcast(40);
    return buildPublicState();
  });
  handleShellIpc('client:get-pokemon-list', (_event, slotId) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    return {
      slotId,
      ...getPokemonListSnapshot(slots.get(slotId)),
    };
  });
  handleShellIpc('client:set-auto-capture', async (_event, { slotId, enabled } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Auto Capture state must be a boolean');
    }

    const runtime = slots.get(slotId);
    if (enabled && !isOfficialPokeIdleUrl(configStore.get().gameUrl)) {
      return { status: 'wrong-game', enabled: false };
    }

    runtime.captureAll = enabled;
    runtime.autoCapture.enabled = enabled || runtime.chase.options.enabled;
    if (!enabled) {
      if (!runtime.autoCapture.enabled) cancelAutoCaptureDispatch(runtime, { keepSent: true });
      return { status: 'disabled', enabled: false };
    }

    const webContents = runtime.view?.webContents;
    if (
      !webContents ||
      webContents.isDestroyed() ||
      runtime.status !== 'running' ||
      !isOfficialPokeIdleUrl(webContents.getURL())
    ) {
      return { status: 'queued', enabled: true };
    }

    dispatchAutoCaptureThrows(slotId, runtime);
    return { status: 'enabled', enabled: true };
  });
  handleShellIpc('client:set-auto-switch-xp', (_event, { slotId, enabled } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Auto Switch XP state must be a boolean');
    }

    const runtime = slots.get(slotId);
    if (enabled && !isOfficialPokeIdleUrl(configStore.get().gameUrl)) {
      return { status: 'wrong-game', enabled: false };
    }

    const state = runtime.autoSwitchXp;
    state.enabled = enabled;
    if (!enabled) {
      clearAutoSwitchXpTimers(runtime);
      return { status: 'disabled', enabled: false };
    }
    state.scoutSignature = null;
    ensureAutoSwitchXpReevaluation(slotId, runtime);
    return applyAutoSwitchXp(slotId, runtime);
  });
  handleShellIpc('client:set-auto-redeem-pass', (_event, { slotId, enabled } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Auto Redeem Pass state must be a boolean');
    }

    const runtime = slots.get(slotId);
    if (enabled && !isOfficialPokeIdleUrl(configStore.get().gameUrl)) {
      return { status: 'wrong-game', enabled: false };
    }

    const state = runtime.autoBattlePass;
    state.enabled = enabled;
    if (!enabled) {
      // Stop polling, but keep a dispatched claim until confirmed or expired.
      if (!state.pending) clearAutoBattlePassTimer(state);
      return { status: 'disabled', enabled: false };
    }
    return applyAutoBattlePass(slotId, runtime);
  });
  handleShellIpc('client:set-auto-restock', async (_event, { slotId, kind, enabled } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    if (!['refillPotions', 'refillPokeballs', 'refillRevives'].includes(kind)) {
      throw new TypeError(`Unsupported Auto Restock option: ${kind}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Auto Restock state must be a boolean');
    }

    const runtime = slots.get(slotId);
    if (enabled && !isOfficialPokeIdleUrl(configStore.get().gameUrl)) {
      return { status: 'wrong-game', enabled: false };
    }

    const state = runtime.autoRestock;
    state.enabled[kind] = enabled;
    changeRestockOptions(runtime);
    const result = await applyAutoRestock(slotId, runtime);
    return { ...result, enabled: state.enabled[kind] };
  });
  handleShellIpc('client:set-auto-restock-options', async (_event, { slotId, options } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    const kinds = ['refillPotions', 'refillPokeballs', 'refillRevives'];
    if (
      !options ||
      typeof options !== 'object' ||
      kinds.some((kind) => typeof options[kind] !== 'boolean')
    ) {
      throw new TypeError('Auto Restock options must specify all three boolean settings');
    }

    const runtime = slots.get(slotId);
    const enabled = kinds.some((kind) => options[kind]);
    if (enabled && !isOfficialPokeIdleUrl(configStore.get().gameUrl)) {
      return { status: 'wrong-game', enabled: false };
    }

    runtime.autoRestock.enabled = Object.fromEntries(
      kinds.map((kind) => [kind, options[kind]]),
    );
    changeRestockOptions(runtime);
    const result = await applyAutoRestock(slotId, runtime);
    return { ...result, enabled };
  });

  handleShellIpc('client:set-view-mode', (_event, mode) => {
    setViewModeInternal(mode);
    return buildPublicState();
  });

  handleShellIpc('client:set-viewport-bounds', (_event, rect) => {
    stageBounds = rect;
    syncViewsLayout();
  });

  handleShellIpc('client:set-overlay-open', (_event, open) => {
    overlayOpen = Boolean(open);
    syncViewsLayout();
  });

  handleShellIpc('client:slot-action', async (_event, { slotId, action } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    const runtime = slots.get(slotId);
    if (action === 'start') {
      ensureSlotViewStarted(slotId, true);
    } else if (action === 'hibernate') {
      hibernateSlot(slotId);
    } else if (action === 'reload') {
      clearSlotRecovery(runtime, { resetAttempts: true });
      if (runtime.view && !runtime.view.webContents.isDestroyed()) {
        const cfg = configStore.get();
        const currentUrl = runtime.view.webContents.getURL();
        const onGameOrigin = currentUrl && gameOriginFromUrl(currentUrl) === gameOriginFromUrl(cfg.gameUrl);
        if (onGameOrigin) {
          runtime.view.webContents.reload();
        } else {
          runtime.view.webContents.loadURL(cfg.gameUrl).catch(() => {});
        }
      } else {
        ensureSlotViewStarted(slotId);
      }
    } else if (action === 'toggle-mute') {
      runtime.muted = !runtime.muted;
      if (runtime.view && !runtime.view.webContents.isDestroyed()) {
        runtime.view.webContents.setAudioMuted(runtime.muted);
      }
      const saved = configStore.get();
      updateConfigWithRevision({
        mutedBySlot: { ...saved.mutedBySlot, [slotId]: runtime.muted },
      });
    } else if (action === 'clear-cache') {
      const slotSession = session.fromPartition(partitionNameForSlot(slotId));
      await slotSession.clearCache();
    } else {
      throw new Error(`Unsupported slot action: ${action}`);
    }
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:start-all-slots', () => {
    staggeredStarter.startAll(activeSlot);
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:hibernate-farm-slots', () => {
    staggeredStarter.cancel();
    for (const slotId of ACCOUNT_IDS) {
      if (slotId !== 'main') {
        hibernateSlot(slotId);
      }
    }
    if (viewMode !== 'dashboard' && viewMode !== 'automation' && viewMode !== 'market' && viewMode !== 'streams' && viewMode !== 'stream' && viewMode !== 'settings' && viewMode !== 'grid') {
      viewMode = 'main';
      activeSlot = 'main';
    }
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:save-config', (_event, partialConfig) => {
    const previous = configStore.get();
    const updated = updateConfigWithRevision({ ...partialConfig, gameAutomation: previous.gameAutomation });
    if (updated.gameUrl !== previous.gameUrl) restartSlotViewsForGameUrl(updated.gameUrl);
    if (updated.theme !== previous.theme) {
      applyThemeToChrome(mainWindow, getAllActiveViews(), updated.theme);
    }
    syncSlotMuteDefaults(updated);
    syncPerformancePolicies(updated);
    memoryMonitor.syncBackgroundPoll(updated);
    scheduleStateBroadcast(40);
    return buildPublicState();
  });

  handleShellIpc('client:reset-config', () => {
    const previous = configStore.get();
    const updated = resetConfigWithRevision();
    if (updated.gameUrl !== previous.gameUrl) restartSlotViewsForGameUrl(updated.gameUrl);
    if (updated.theme !== previous.theme) {
      applyThemeToChrome(mainWindow, getAllActiveViews(), updated.theme);
    }
    syncSlotMuteDefaults(updated);
    syncPerformancePolicies(updated);
    memoryMonitor.syncBackgroundPoll(updated);
    scheduleStateBroadcast(40);
    return buildPublicState();
  });

  handleShellIpc('client:open-path', async (_event, target) => {
    let dirPath = APP_DATA_DIR;
    if (ACCOUNT_IDS.includes(target)) {
      dirPath = partitionDiskPath(target);
      fs.mkdirSync(dirPath, { recursive: true });
    }
    const errorMessage = await shell.openPath(dirPath);
    if (errorMessage) throw new Error(errorMessage);
  });

  handleShellIpc('client:evaluate-scout', (_event, params) => evaluateSlotScoutForUi(params));

  const requireStreamFarm = () => {
    if (!streamFarm) throw new Error('The stream farm is not ready yet.');
    return streamFarm;
  };
  handleShellIpc('client:stream-farm-set-options', (_event, payload) => {
    const { slotId, platform, options } = payload || {};
    const result = requireStreamFarm().setOptions(slotId, platform, options);
    scheduleStateBroadcast(40);
    return result;
  });
  handleShellIpc('client:stream-farm-set-global', (_event, options = {}) => {
    const result = requireStreamFarm().setGlobalOptions(options || {});
    scheduleStateBroadcast(40);
    return result;
  });
  handleShellIpc('client:stream-farm-redeem', async (_event, payload) => {
    const { slotId, platform, type } = payload || {};
    const result = await requireStreamFarm().redeemNow(slotId, platform, type);
    scheduleStateBroadcast(40);
    return result;
  });
  handleShellIpc('client:stream-farm-reload', (_event, payload) => {
    const { slotId, platform } = payload || {};
    const result = requireStreamFarm().reloadStreams(slotId, platform);
    scheduleStateBroadcast(40);
    return result;
  });
  handleShellIpc('client:stream-farm-open-viewer', (_event, payload) => {
    const { slotId, platform } = payload || {};
    if (attachedStreamViewer && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(attachedStreamViewer); } catch {}
      attachedStreamViewer = null;
      attachedStreamViewerBoundsKey = null;
    }
    requireStreamFarm().openViewer(slotId, platform);
    if (viewMode === 'market') stopMarketPreviews();
    viewMode = 'stream';
    syncViewsLayout();
    return buildPublicState();
  });
  handleShellIpc('client:stream-farm-close-viewer', () => {
    if (attachedStreamViewer && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(attachedStreamViewer); } catch {}
      attachedStreamViewer = null;
      attachedStreamViewerBoundsKey = null;
    }
    requireStreamFarm().closeViewer();
    if (viewMode === 'stream') viewMode = 'streams';
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:get-diagnostics', () => {
    const diag = memoryMonitor.getDiagnostics();
    memorySnapshot = {
      totalMB: diag.totalMB,
      sharedMB: diag.sharedMB,
      slotsMB: diag.slotsMB,
      streamsMB: diag.streamsMB,
      bySlot: diag.bySlot,
      byStream: diag.byStream,
      history: memoryMonitor.getHistory(),
    };
    memorySnapshotAt = Date.now();
    memoryMonitor?.evaluatePolicies?.(diag);
    if (typeof updateTrayStatus === 'function') updateTrayStatus();
    return {
      ...diag,
      processes: diag.processes.map((proc) => ({ ...proc, cpuPercent: proc.cpuPct })),
      history: memorySnapshot.history,
      version: pkg.version,
      platform: process.platform,
      arch: process.arch,
      memory: memorySnapshot,
      slots: Object.fromEntries(ACCOUNT_IDS.map((id) => {
        const rt = slots.get(id);
        return [id, {
          status: rt?.status || 'hibernated',
          connected: Boolean(rt?.welcome && rt?.player),
          pid: rt?.pid || null,
          memoryMB: diag.bySlot?.[id] ?? null,
        }];
      })),
    };
  });
  handleShellIpc('client:get-storage-usage', () => memoryMonitor.getStorageUsage(APP_DATA_DIR, ACCOUNT_IDS));
  handleShellIpc('client:trim-memory', async () => {
    const cfg = configStore.peek ? configStore.peek() : configStore.get();
    const cdpPressure = getProfileDefaults(resolveProfileName(cfg)).cdpPressure;
    const result = await memoryMonitor.trimMemory({ cdpPressure });
    return { ok: true, ...result };
  });
  handleShellIpc('client:clear-all-caches', async () => {
    const clearedSlots = [];
    for (const slotId of ACCOUNT_IDS) {
      const slotSession = session.fromPartition(partitionNameForSlot(slotId));
      await slotSession.clearCache();
      clearedSlots.push(slotId);
    }
    return { ok: true, clearedSlots, cleared: clearedSlots };
  });
  handleShellIpc('client:capture-stage-frame', async () => {
    const stage = normalizeRect(stageBounds);
    if (!stage) return null;
    const visibleEntries = [];
    for (const [slotId, runtime] of slots.entries()) {
      if (
        runtime?.view &&
        !runtime.view.webContents?.isDestroyed?.() &&
        runtime.lastLayout?.visible &&
        runtime.lastLayout?.bounds
      ) {
        const b = runtime.lastLayout.bounds;
        visibleEntries.push({
          slotId,
          view: runtime.view,
          bounds: {
            x: Math.max(0, b.x - stage.x),
            y: Math.max(0, b.y - stage.y),
            width: b.width,
            height: b.height,
          },
        });
      }
    }
    if (visibleEntries.length === 0) return null;
    const frame = await captureStageFrame(mainWindow, visibleEntries, { maxWidth: 960, timeoutMs: 150 });
    if (!frame) return null;
    frame.width = stage.width;
    frame.height = stage.height;
    return frame;
  });
  handleShellIpc('client:set-grid-layout', (_event, payload = {}) => {
    const patch = {};
    if (payload && typeof payload === 'object') {
      const nextGridLayout = payload.gridLayout !== undefined ? payload.gridLayout : payload.layout;
      const nextFocusSlot = payload.gridFocusSlot !== undefined ? payload.gridFocusSlot : payload.focusSlot;
      const nextPairSlots = payload.gridPairSlots !== undefined ? payload.gridPairSlots : payload.pairSlots;
      if (nextGridLayout !== undefined) patch.gridLayout = nextGridLayout;
      if (nextFocusSlot !== undefined) patch.gridFocusSlot = nextFocusSlot;
      if (nextPairSlots !== undefined) patch.gridPairSlots = nextPairSlots;
    }
    const current = configStore.peek();
    if (Object.keys(patch).some(key => !isDeepStrictEqual(patch[key], current[key]))) {
      updateConfigWithRevision(patch);
      syncViewsLayout();
      scheduleStateBroadcast(40);
    }
    return buildPublicState();
  });
  handleShellIpc('client:set-theme-overlay', (_event, theme) => {
    const resolvedTheme = typeof theme === 'string' && theme.trim()
      ? theme.trim()
      : (configStore.peek ? configStore.peek() : configStore.get()).theme;
    applyThemeToChrome(mainWindow, getAllActiveViews(), resolvedTheme);
    return {
      ok: true,
      theme: resolvedTheme,
    };
  });
  handleShellIpc('client:check-for-updates', () => {
    if (!updateController) {
      return {
        status: 'unsupported',
        version: null,
        percent: null,
        error: null,
        manualOnly: process.platform === 'darwin',
      };
    }
    return updateController.checkNow();
  });
  handleShellIpc('client:install-update', () => {
    if (!updateController || updateController.getState().status !== 'downloaded') {
      return { ok: false, reason: 'not-ready' };
    }
    quitLifecycle.markQuitting();
    let started = false;
    try {
      started = updateController.installNow();
      return started ? { ok: true } : { ok: false, reason: 'not-ready' };
    } finally {
      // A rejected restart leaves the current window and its tray policy live.
      if (!started) quitLifecycle.reset();
    }
  });
}

function resolveSafeWindowBounds(savedBounds = {}) {
  const width = savedBounds.width || 1440;
  const height = savedBounds.height || 900;
  if (!Number.isFinite(savedBounds.x) || !Number.isFinite(savedBounds.y)) {
    return { width, height };
  }
  try {
    const displays = screen.getAllDisplays();
    const visible = displays.some((d) => {
      const area = d.workArea || d.bounds;
      if (!area) return false;
      const overlapX = Math.min(savedBounds.x + width, area.x + area.width) - Math.max(savedBounds.x, area.x);
      const overlapY = Math.min(savedBounds.y + height, area.y + area.height) - Math.max(savedBounds.y, area.y);
      return overlapX >= 120 && overlapY >= 80;
    });
    if (visible) {
      return { width, height, x: savedBounds.x, y: savedBounds.y };
    }
  } catch {
    // Fall back to centered window when screen metrics are unavailable.
  }
  return { width, height };
}

function showDashboardWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow() {
  const cfg = configStore.get();
  const safeBounds = resolveSafeWindowBounds(cfg.windowBounds);
  lastSentConfigRevision = 0;

  const chromeOptions = buildWindowChromeOptions({
    platform: process.platform,
    theme: cfg.theme,
    safeBounds,
    preloadPath: path.join(__dirname, 'shell-preload.js'),
    appIconPath: STATION_ICON,
    title: pkg.productName,
  });
  mainWindow = new BrowserWindow(chromeOptions);
  shellHasRequestedState = false;
  // Shell keyboard shortcuts (including Mod+R blocking and editable-input guards) are
  // handled directly by modules/shortcuts.js; only slot WebContentsViews forward via IPC.

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = null;
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
      try {
        updateConfigWithRevision({ windowBounds: mainWindow.getBounds() });
      } catch {}
    }, 500);
  };

  const onPresentabilityChange = () => {
    syncPerformancePolicies();
    memoryMonitor.syncBackgroundPoll();
    flushDeferredStateBroadcast();
    if (viewMode === 'market') {
      for (const runtime of slots.values()) scheduleMarketUpdate(runtime);
    }
  };
  const onVisibilityHide = () => {
    syncPerformancePolicies();
    memoryMonitor.syncBackgroundPoll();
  };
  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);
  mainWindow.on('focus', onPresentabilityChange);
  mainWindow.on('blur', onVisibilityHide);
  mainWindow.on('minimize', () => {
    onVisibilityHide();
    const cfgNow = configStore.peek ? configStore.peek() : configStore.get();
    if (cfgNow.minimizeToTray && !IS_SMOKE_TEST && canHideToTray() && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
  });
  mainWindow.on('hide', onVisibilityHide);
  mainWindow.on('restore', onPresentabilityChange);
  mainWindow.on('show', onPresentabilityChange);
  mainWindow.on('close', (event) => {
    const cfgNow = configStore.peek ? configStore.peek() : configStore.get();
    if (canHideToTray() && quitLifecycle.shouldHideOnClose({ closeToTray: cfgNow.closeToTray, isSmokeTest: IS_SMOKE_TEST })) {
      event.preventDefault();
      mainWindow.hide();
      onVisibilityHide();
      return;
    }
    // Save a pending (debounced) window position before the window goes away.
    if (!boundsSaveTimer) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    if (mainWindow.isMinimized() || mainWindow.isMaximized()) return;
    try {
      updateConfigWithRevision({ windowBounds: mainWindow.getBounds() });
    } catch {}
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    openingNavigation = null;
    attachedStreamViewer = null;
    attachedStreamViewerBoundsKey = null;
    overlayOpen = false;
    stageBounds = null;
    if (viewMode === 'stream') viewMode = 'streams';
    clearTimeout(statePushTimer);
    statePushTimer = null;
    staggeredStarter.cancel();
    memoryMonitor.stopBackgroundPoll();
    // Close Lite workers and temporary reward windows so the app can quit or reopen cleanly.
    if (process.platform === 'darwin') streamFarm?.pause();
    else streamFarm?.dispose();
    // Fully tear the slots down (timers, automation, scout cache) so a window re-created on
    // macOS 'activate' starts from a clean state instead of destroyed views.
    for (const slotId of ACCOUNT_IDS) {
      if (slots.get(slotId)?.view) hibernateSlot(slotId);
    }
  });

  // The dashboard is a local page: never navigate it away (e.g. a file dropped onto the
  // window) and open any external link in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.on('did-finish-load', () => {
    lastSentConfigRevision = 0;
  });

  mainWindow.webContents.once('did-finish-load', () => {
    showDashboardWindow();
    streamFarm?.resume();
    if (IS_SMOKE_TEST) {
      void runSmokeVerification({
        app,
        mainWindow,
        sharedCatalog,
        slots,
        resolveCycleDateKey,
        handleGamePacket,
        pkg,
      });
    } else if (cfg.autoStartAll) {
      staggeredStarter.startAll(activeSlot);
      scheduleStateBroadcast(100);
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html')).catch((error) => {
    console.error('[Main] Could not open the dashboard:', error);
    if (!IS_SMOKE_TEST) dialog.showErrorBox(pkg.productName, error.message);
    app.exit(1);
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow();
      return;
    }
    showDashboardWindow();
  });

  app.on('web-contents-created', (_event, contents) => {
    try {
      contents.on('will-attach-webview', (event) => event.preventDefault());
      const partition = contents && managedSlotSessions.get(contents.session);
      if (partition) {
        attachWebContentsUserAgentPolicy(contents, USER_AGENTS);
        // Auth popups apply the same popup filter as the account view that opened them;
        // account views replace this handler with their own in ensureSlotViewStarted().
        contents.setWindowOpenHandler(createSlotWindowOpenHandler(
          partition,
          gameOriginFromUrl(configStore.get().gameUrl),
        ));
      }
    } catch {
      // Ignore destroyed or special DevTools contents.
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.setIcon(STATION_ICON);
    initSlots();
    if (!IS_SMOKE_TEST) {
      const cachedCatalog = loadCatalogCache(CATALOG_CACHE_PATH);
      if (cachedCatalog) {
        sharedCatalog.version = cachedCatalog.version;
        sharedCatalog.revision += 1;
        sharedCatalog.speciesMap.clear();
        for (const sp of cachedCatalog.species) {
          if (sp && Number.isFinite(Number(sp.pokeId))) {
            sharedCatalog.speciesMap.set(Number(sp.pokeId), sp);
          }
        }
        if (Array.isArray(cachedCatalog.items) && cachedCatalog.items.length > 0) {
          sharedItemCatalog.items = cachedCatalog.items;
          sharedItemCatalog.revision += 1;
        }
      }
    }
    registerIpcHandlers();
    streamFarm = createStreamFarm({
      BrowserWindow,
      WebContentsView,
      accountIds: ACCOUNT_IDS,
      prepareSession: prepareSlotSessionForStreams,
      getPlayer: (slotId) => slots.get(slotId)?.player ?? null,
      getConfig: () => (configStore.peek ? configStore.peek() : configStore.get()).streamFarm,
      updateConfig: (streamFarmConfig) => updateConfigWithRevision({ streamFarm: streamFarmConfig }),
      isAllowed: () => isOfficialPokeIdleUrl((configStore.peek ? configStore.peek() : configStore.get()).gameUrl),
      isSlotHibernated: (slotId) => slots.get(slotId)?.status === 'hibernated',
      onViewerChange: () => {
        syncStreamViewerLayout();
        scheduleStateBroadcast(40);
      },
      onPopupActionRequired: ({ slotId, platform, channel, popupType, description }) => {
        const account = slotDisplayLabel(slotId);
        const platformName = formatMainLocale(
          platform === 'kick' ? 'streams.platformKick' : 'streams.platformTwitch',
          {},
          platform === 'kick' ? 'Kick' : 'Twitch',
        );
        const reason = formatPopupActionDescription(popupType, description);
        const channelLabel = channel || platformName;
        notificationManager.notify({
          category: 'popupBlocker',
          slotId, platform,
          title: formatMainLocale(
            'streams.notif.popupTitle',
            { account },
            `${formatMainLocale('streams.title', {}, 'Stream Farm')} (${account})`,
          ),
          body: formatMainLocale(
            'streams.notif.popupBody',
            { platform: platformName, channel: channelLabel, description: reason },
            `${platformName} · ${channelLabel}: ${reason}`,
          ),
          viewMode: 'streams',
          icon: STATION_ICON,
        });
      },
      onChange: () => {
        checkStreamAlertNotifications();
        scheduleStateBroadcast(400);
      },
      openExternal: (url) => shell.openExternal(url).catch(() => {}),
      dataDir: APP_DATA_DIR,
      logger: console,
    });
    if (!IS_SMOKE_TEST) streamFarm.start();
    if (!IS_SMOKE_TEST) {
      trayController = createTrayController({
        Tray,
        Menu,
        nativeImage,
        iconPngPath: STATION_ICON,
        iconIcoPath: path.join(__dirname, '..', 'field-station', 'art', 'icons', 'station.ico'),
        platform: process.platform,
        onToggleWindow: () => {
          if (!mainWindow || mainWindow.isDestroyed()) {
            createMainWindow();
            return;
          }
          if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
            mainWindow.hide();
            syncPerformancePolicies();
            memoryMonitor.syncBackgroundPoll();
          } else {
            showDashboardWindow();
          }
        },
        onNavigate: (viewMode) => activateDesktopTarget({ viewMode, fromTray: true }),
        onStartAll: () => {
          staggeredStarter.startAll(activeSlot);
          syncViewsLayout();
          scheduleStateBroadcast(40);
        },
        onHibernateFarms: () => {
          staggeredStarter.cancel();
          for (const slotId of ACCOUNT_IDS) {
            if (slotId !== 'main') hibernateSlot(slotId);
          }
          if (!['dashboard', 'automation', 'market', 'streams', 'stream', 'settings', 'grid'].includes(viewMode)) {
            viewMode = 'main';
            activeSlot = 'main';
          }
          syncViewsLayout();
          scheduleStateBroadcast(40);
        },
        onTrimRam: () => {
          const cfg = configStore.peek ? configStore.peek() : configStore.get();
          const cdpPressure = getProfileDefaults(resolveProfileName(cfg)).cdpPressure;
          void memoryMonitor.trimMemory({ cdpPressure });
        },
        onQuit: () => {
          quitLifecycle.markQuitting();
          app.quit();
        },
      });
      updateTrayStatus();
    }
    createMainWindow();
    if (!IS_SMOKE_TEST && process.platform === 'win32' && app.isPackaged) {
      // A pending activation may be delivered synchronously during registration.
      notificationManager.registerWindowsActivation(ACCOUNT_IDS);
    }
    if (!IS_SMOKE_TEST) {
      updateController = createAutoUpdater({
        app,
        updater: autoUpdater,
        logger: console,
        platform: process.platform,
        autoCheck: true,
        onStatus: (status) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('client:update-status', status);
          }
          scheduleStateBroadcast(50);
          if (status.status === 'downloaded') {
            notificationManager.notify({
              category: 'updateReady',
              title: formatMainLocale('settings.notifUpdateReady'),
              body: status.version ? formatMainLocale('update.ready', { version: status.version })
                : formatMainLocale('notification.restart'),
              viewMode: 'settings',
              icon: STATION_ICON,
            });
          }
        },
      });
    }
    memoryMonitor.syncBackgroundPoll();

    // Periodic memory monitor update: 5s on memory-displaying views, 20s elsewhere.
    let memoryTickCount = 0;
    memoryTickTimer = setInterval(() => {
      if (!isMainWindowPresentable()) return;
      memoryTickCount += 1;
      if (viewMode === 'dashboard' || viewMode === 'streams' || memoryTickCount % 4 === 0) {
        scheduleStateBroadcast(50);
      }
    }, 5000);
    memoryTickTimer.unref();

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createMainWindow();
      } else {
        showDashboardWindow();
      }
    });
  });

  app.on('before-quit', () => {
    quitLifecycle.markQuitting();
    staggeredStarter.cancel();
    if (memoryTickTimer) {
      clearInterval(memoryTickTimer);
      memoryTickTimer = null;
    }
    memoryMonitor?.stopBackgroundPoll();
    trayController?.destroy();
    trayController = null;
    updateController?.dispose();
    updateController = null;
    streamFarm?.dispose();
    for (const runtime of slots.values()) {
      runtime.telemetry.finalizeVisit(computeSlotExtraSpawns(runtime));
    }
    flushTelemetrySnapshots();
    scoutWorker.dispose();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
