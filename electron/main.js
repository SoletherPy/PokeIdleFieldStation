'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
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
const AUTO_SWITCH_XP_RETRY_MS = 1000;
const AUTO_SWITCH_XP_CONFIRM_TIMEOUT_MS = 5000;
const AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS = 15_000;
const AUTO_CAPTURE_CONFIRM_TIMEOUT_MS = 2500;
// Throws at different bodies can be in flight together; a short gap keeps bursts gentle.
const AUTO_CAPTURE_MAX_IN_FLIGHT = 3;
const AUTO_CAPTURE_SEND_GAP_MS = 150;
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
const { startAutoUpdate } = require('./auto-update');
const {
  createAutoCaptureState,
  resetAutoCaptureGameState,
  updateAutoCapturePlayer,
  updateAutoCaptureField,
  updateAutoCaptureBattle,
  collectAutoCaptureThrows,
  nextAutoCaptureRecheckDelay,
  isAutoCaptureThrowCurrent,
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
  chooseAutoBattlePassRedeemAction,
  reportAutoBattlePassSendResult,
  reportAutoBattlePassCompletion,
} = require('./auto-battle-pass');
const { planAutoRestock } = require('./auto-restock');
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

let mainWindow = null;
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
  totalMB: 0,
  sharedMB: 0,
  streamsMB: 0,
  bySlot: Object.fromEntries(ACCOUNT_IDS.map((id) => [id, 0])),
};
let memorySnapshotAt = 0;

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

function computeSlotExtraSpawns(runtime) {
  if (!runtime?.player || !runtime?.welcome || !runtime.currentZone) return 0;
  const automation = runtime.player.automation ?? {};
  const cache = runtime.extraSpawnCache;
  const cycleDateKey = resolveCycleDateKey();

  // Bounty edits can mutate the automation object in place, so the cache hit must also
  // compare the serialized board rather than trusting object identity alone.
  const bountyBoard = automation.bounties ?? automation.prey ?? null;
  const unlockedSlots = automation.secondBountySlot
    ?? automation.secondPreyCard
    ?? automation.preyCartela2;
  const rawBountySlots = bountyBoard?.slots ?? bountyBoard?.cards ?? bountyBoard?.cartelas;
  const bountySlots = Array.isArray(rawBountySlots) ? rawBountySlots : [];
  const bountySignature = JSON.stringify([
    bountyBoard?.dateKey ?? bountyBoard?.day ?? bountyBoard?.dia,
    [0, 1].map((index) => {
      const slot = bountySlots[index];
      if (!slot || typeof slot !== 'object') return null;
      return [
        slot.candidateIds ?? slot.speciesIds ?? slot.lista,
        slot.activeSpeciesId ?? slot.selectedPokeId ?? slot.pk,
        slot.category ?? slot.bonus,
        slot.stars ?? slot.est,
      ];
    }),
  ]);

  if (
    cache &&
    cache.zone === runtime.currentZone &&
    cache.cycleDateKey === cycleDateKey &&
    cache.automation === automation &&
    cache.bountySignature === bountySignature &&
    cache.unlockedSlots === unlockedSlots
  ) {
    return cache.value;
  }

  const zone = (runtime.welcome.zones || []).find((z) => z && z.slug === runtime.currentZone);
  if (!zone || !Array.isArray(zone.spawns)) {
    runtime.extraSpawnCache = {
      zone: runtime.currentZone, cycleDateKey, automation, unlockedSlots, bountySignature, value: 0,
    };
    return 0;
  }
  const effects = resolveActiveBountyEffects(runtime.player);
  if (effects.length === 0) {
    runtime.extraSpawnCache = {
      zone: runtime.currentZone, cycleDateKey, automation, unlockedSlots, bountySignature, value: 0,
    };
    return 0;
  }
  let extras = 0;
  for (const entry of zone.spawns) {
    extras += bountyExtraSpawnCount(effects, Number(entry?.pokeId));
  }
  const value = Math.min(5, extras);
  runtime.extraSpawnCache = {
    zone: runtime.currentZone, cycleDateKey, automation, unlockedSlots, bountySignature, value,
  };
  return value;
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
    autoPotionPreference: false,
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

function initSlots() {
  const cfg = configStore.get();
  const telemetrySnapshots = loadStoredTelemetrySnapshots();
  for (const slotId of ACCOUNT_IDS) {
    slots.set(slotId, createInitialSlotRuntime(slotId, cfg, telemetrySnapshots[slotId] || null));
  }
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
    xp: Number.isFinite(Number(pk.xp)) ? Number(pk.xp) : null,
    xpToNextLevel: Number.isFinite(Number(pk.xpProximo)) ? Number(pk.xpProximo) : null,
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

function collectMemorySnapshot() {
  const bySlot = Object.fromEntries(ACCOUNT_IDS.map((id) => [id, 0]));
  let totalKB = 0;
  let slotsKB = 0;

  const pidToSlot = new Map();
  const streamPids = new Set();
  let streamsKB = 0;
  const addFramePids = (wc, targetSetOrMap, value = null) => {
    try {
      const pid = wc.getOSProcessId();
      if (pid) {
        if (targetSetOrMap instanceof Set) targetSetOrMap.add(pid);
        else targetSetOrMap.set(pid, value);
      }
      for (const frame of wc.mainFrame?.framesInSubtree ?? []) {
        const subPid = frame?.osProcessId;
        if (subPid) {
          if (targetSetOrMap instanceof Set) targetSetOrMap.add(subPid);
          else if (!targetSetOrMap.has(subPid)) targetSetOrMap.set(subPid, value);
        }
      }
    } catch {}
  };

  for (const entry of streamFarm?.listWebContents() ?? []) {
    addFramePids(entry.webContents, streamPids);
  }
  for (const [slotId, runtime] of slots.entries()) {
    if (runtime.view && !runtime.view.webContents.isDestroyed()) {
      const pid = runtime.view.webContents.getOSProcessId();
      runtime.pid = pid || null;
      addFramePids(runtime.view.webContents, pidToSlot, slotId);
    } else {
      runtime.pid = null;
    }
  }

  try {
    const metrics = app.getAppMetrics();
    for (const proc of metrics) {
      const kb = Number(proc?.memory?.workingSetSize) || 0;
      totalKB += kb;
      const ownerSlot = pidToSlot.get(proc.pid);
      if (ownerSlot) {
        bySlot[ownerSlot] += Math.round(kb / 1024);
        slotsKB += kb;
      } else if (streamPids.has(proc.pid)) {
        streamsKB += kb;
      }
    }
  } catch {
    // Ignore if app metrics are unavailable during shutdown.
  }

  return {
    totalMB: Math.round(totalKB / 1024),
    sharedMB: Math.max(0, Math.round((totalKB - slotsKB - streamsKB) / 1024)),
    streamsMB: Math.round(streamsKB / 1024),
    bySlot,
  };
}

function getMemorySnapshot(now = Date.now()) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized?.()) {
    return memorySnapshot;
  }
  if (now - memorySnapshotAt >= MEMORY_SNAPSHOT_INTERVAL_MS) {
    memorySnapshot = collectMemorySnapshot();
    memorySnapshotAt = now;
  }
  return memorySnapshot;
}

function buildPublicState() {
  const config = configStore.peek ? configStore.peek() : configStore.get();
  const memory = getMemorySnapshot();
  const slotsSnapshot = {};

  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    const player = runtime.player;
    updatePokemonListRevision(runtime);
    slotsSnapshot[slotId] = {
      id: slotId,
      status: runtime.status,
      muted: runtime.muted,
      url: runtime.url,
      connected: Boolean(runtime.welcome && runtime.player),
      trainerLevel: Number.isFinite(Number(player?.level)) ? Number(player.level) : null,
      trainerXp: Number.isFinite(Number(player?.xp)) ? Number(player.xp) : null,
      trainerXpToNextLevel: Number.isFinite(Number(player?.xpProximo)) ? Number(player.xpProximo) : null,
      sessionSummary: runtime.sessionSummary.snapshot(),
      activePokemon: runtime.activePokemonSummary,
      pokemonListRevision: runtime.pokemonListRevision,
      currentZone: runtime.currentZone,
      recovering: Boolean(runtime.recovery?.timer),
      autoCapture: runtime.autoCapture.enabled ? autoCaptureStatsSnapshot(runtime.autoCapture) : null,
    };
  }

  return {
    version: pkg.version,
    dataDirectory: APP_DATA_DIR,
    config,
    viewMode,
    activeSlot,
    catalogLoaded: sharedCatalog.speciesMap.size > 0,
    catalogSize: sharedCatalog.speciesMap.size,
    memory,
    slots: slotsSnapshot,
    streamFarm: streamFarm ? streamFarm.getPublicState() : null,
  };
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
  mainWindow.webContents.send('client:state-changed', buildPublicState());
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

function farmFrameRateCap(slotId, config) {
  if (slotId === 'main' || viewMode !== 'grid' || !config.lowRamMode) return 0;
  const configuredCap = Number(config.farmFpsCap) || 15;
  return Math.max(1, Math.min(60, configuredCap));
}

function sendPerformancePolicy(runtime, slotId, webContents, config, force = false) {
  const fpsCap = farmFrameRateCap(slotId, config);
  const windowHidden = typeof isMainWindowPresentable === 'function' ? !isMainWindowPresentable() : false;
  const ultraSaver = !runtime.attached || windowHidden;
  const lowRamMode = config.lowRamMode === true;
  const policyKey = `${fpsCap}:${lowRamMode}:${ultraSaver}`;
  if (
    !force &&
    runtime.performancePolicyWebContents === webContents &&
    runtime.appliedPerformancePolicyKey === policyKey
  ) {
    return;
  }
  runtime.performancePolicyWebContents = webContents;
  runtime.appliedPerformancePolicyKey = policyKey;
  try {
    const scripts = [
      buildFrameRateThrottleScript(fpsCap),
      buildProfilePerformancePolicyScript({ lowRamMode, ultraSaver }),
    ];
    webContents.send('client:performance-policy', {
      script: scripts.join('\n'),
    });
  } catch (error) {
    console.warn(`[Performance] Failed to update the profile policy for ${slotId}:`, error);
  }
}

function applyFpsAndThrottlePolicy(cfg = (configStore.peek ? configStore.peek() : configStore.get())) {
  const backgroundThrottling = Boolean(cfg.lowRamMode);
  for (const [slotId, runtime] of slots.entries()) {
    if (!runtime.view || runtime.view.webContents.isDestroyed()) continue;
    const wc = runtime.view.webContents;
    if (runtime.appliedBackgroundThrottling !== backgroundThrottling) {
      wc.setBackgroundThrottling(backgroundThrottling);
      runtime.appliedBackgroundThrottling = backgroundThrottling;
    }
    sendPerformancePolicy(runtime, slotId, wc, cfg);
  }
}

function syncViewsLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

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
  });

  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    if (!runtime.view || runtime.view.webContents.isDestroyed()) continue;
    const plan = layout[slotId];
    if (plan.visible && plan.bounds) {
      if (!runtime.attached) {
        mainWindow.contentView.addChildView(runtime.view);
        runtime.attached = true;
        runtime.view.setVisible(true);
        runtime.appliedBoundsKey = null;
      }
      // Window resizes fire this many times per second; skip unchanged native bounds.
      const { x, y, width, height } = plan.bounds;
      const boundsKey = `${x},${y},${width},${height}`;
      if (runtime.appliedBoundsKey !== boundsKey) {
        runtime.view.setBounds(plan.bounds);
        runtime.appliedBoundsKey = boundsKey;
      }
    } else if (runtime.attached) {
      runtime.view.setVisible(false);
      mainWindow.contentView.removeChildView(runtime.view);
      runtime.attached = false;
      runtime.appliedBoundsKey = null;
    }
  }

  syncStreamViewerLayout();
  applyFpsAndThrottlePolicy();
}

// The stream farm's interactive viewer (Twitch/Kick sign-in, checking a stream) takes the
// stage while the 'stream' view is open; the farm's own players stay hidden and offscreen.
function syncStreamViewerLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const viewer = streamFarm?.getViewer() ?? null;
  const stage = normalizeRect(stageBounds);
  const wanted = viewMode === 'stream' && !overlayOpen && stage && viewer ? viewer.view : null;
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
    runtime.autoCaptureQueue = runtime.autoCaptureQueue.filter(request => {
      if (isAutoCaptureThrowCurrent(state, request, now)) return true;
      resolveAutoCaptureThrow(state, request.requestId, false);
      return false;
    });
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
    webContents.send('game:ball-throw', request);
  } catch (error) {
    resolveAutoCaptureThrow(state, request.requestId, false);
    console.error(`[Auto Capture] Failed to queue throw for ${slotId}:`, error);
    continueLater(250);
    return;
  }
  markAutoCaptureThrowSent(state, request.requestId, now);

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

function cancelAutoCaptureDispatch(runtime) {
  if (runtime.autoCaptureDispatchTimer) {
    clearTimeout(runtime.autoCaptureDispatchTimer);
    runtime.autoCaptureDispatchTimer = null;
  }
  if (runtime.autoCaptureRecheckTimer) {
    clearTimeout(runtime.autoCaptureRecheckTimer);
    runtime.autoCaptureRecheckTimer = null;
  }
  for (const [requestId, timer] of runtime.autoCaptureInFlight) {
    clearTimeout(timer);
    resolveAutoCaptureThrow(runtime.autoCapture, requestId, false);
  }
  runtime.autoCaptureInFlight.clear();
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
    applyAutoSwitchXp(slotId, runtime);
  }, Math.max(1000, delayMs));
  state.deferTimer.unref?.();
}

function getAutoSwitchXpSignatures(runtime) {
  // runtime.player is replaced on every state packet, but battle packets leave it intact;
  // only rebuild the JSON signatures when the snapshot (or its inputs) actually changed.
  const state = runtime.autoSwitchXp;
  const effectiveAutoPotion = resolveAutoPotionPreference(runtime) && hasHealItemInStock(runtime);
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
    applyAutoSwitchXp(slotId, runtime);
  }, Math.max(100, delayMs));
  state.retryTimer.unref?.();
}

function scheduleAutoSwitchXpConfirmationTimeout(slotId, runtime, requestId) {
  const state = runtime.autoSwitchXp;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    // Only a lost result still pointing at this request is worth resending. A late
    // hunt-select-result or a state packet clears pendingRequestId first.
    if (state.pendingRequestId !== requestId) return;
    state.pendingSlug = null;
    state.pendingRequestId = null;
    applyAutoSwitchXp(slotId, runtime);
  }, AUTO_SWITCH_XP_CONFIRM_TIMEOUT_MS);
  state.retryTimer.unref?.();
}

function scheduleAutoSwitchXpAcceptedTimeout(slotId, runtime, requestId) {
  const state = runtime.autoSwitchXp;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (state.pendingRequestId !== requestId) return;
    if (String(state.pendingSlug) !== String(state.bestSlug)) {
      // A newer evaluation already picked another target; let the normal path handle it.
      state.pendingSlug = null;
      state.pendingRequestId = null;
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
    applyAutoSwitchXp(slotId, runtime);
  }, AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS);
  state.retryTimer.unref?.();
}

function handleAutoSwitchXpHuntSelectResult(slotId, runtime, report) {
  const state = runtime.autoSwitchXp;
  if (state.pendingRequestId !== report.requestId) return false;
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
    applyAutoSwitchXp(slotId, runtime);
  }, AUTO_SWITCH_XP_POLL_MS);
  state.reevaluateTimer.unref?.();
}

function isAtPokemonCenter(player) {
  return Boolean(player?.noCentro && !player?.casa?.dentro);
}

function resolveAutoPotionPreference(runtime) {
  // The dashboard switch is an explicit opt-in for the optimistic potion model. When it is
  // off, automation follows the game's own auto-potion setting instead of assuming potions.
  if (runtime?.autoPotionPreference === true) return true;
  return runtime?.player?.automation?.autoPotion === true;
}

function slotServerNow(runtime, localNow = Date.now()) {
  const offset = Number(runtime?.serverClockOffsetMs);
  return Number.isFinite(offset) ? localNow - offset : localNow;
}

function applyAutoSwitchXp(slotId, runtime) {
  const state = runtime.autoSwitchXp;
  if (!state.enabled) return { status: 'disabled', enabled: false };

  const webContents = runtime.view?.webContents;
  if (!webContents || webContents.isDestroyed() || runtime.status !== 'running') {
    ensureAutoSwitchXpReevaluation(slotId, runtime);
    return { status: 'queued', enabled: true };
  }
  const currentUrl = webContents.getURL();
  if (!isOfficialPokeIdleUrl(currentUrl)) {
    const configuredUrl = runtime.url || (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null);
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
  const serverNow = now - (Number(runtime?.serverClockOffsetMs) || 0);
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
    const scout = evaluateSlotScout({
      slotId,
      autoPotion: resolveAutoPotionPreference(runtime),
      rankingMode: 'xp',
      accessibleOnly: true,
      includeBountyBoard: false,
    });
    if (!scout.ready) {
      if (scout.reason === 'no-pokemon') return { status: 'no-pokemon', enabled: true };
      if (scout.reason === 'error') {
        // Remember the failing inputs so the (expensive) evaluation is not retried on
        // every game packet; it re-runs when the inputs change or on the next refresh.
        if (state.lastScoutError !== scout.error) {
          console.error(`[Auto Switch XP] Route Scout failed for ${slotId}: ${scout.error}`);
        }
        state.lastScoutError = scout.error;
        state.bestSlug = null;
        state.scoutSignature = major;
        state.minorSignature = minor;
        state.lastEvaluatedAt = now;
        clearAutoSwitchXpRequest(runtime);
        return { status: 'scout-error', enabled: true, error: scout.error };
      }
      return { status: 'queued', enabled: true };
    }

    const bestRoute = resolveBestXpRoute(scout.report);
    const nextSlug = bestRoute?.slug ?? null;
    if (nextSlug !== state.bestSlug) clearAutoSwitchXpRequest(runtime);
    state.bestSlug = nextSlug;
    state.scoutSignature = major;
    state.minorSignature = minor;
    state.lastEvaluatedAt = now;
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
  if (Number(state.retryAfter) > now) {
    return { status: 'pending', enabled: true };
  }
  state.retryAfter = 0;
  if (Number(state.retryCount) >= AUTO_SWITCH_XP_MAX_ATTEMPTS) {
    state.retryCount = 0;
    state.retryAfter = now + AUTO_SWITCH_XP_RETRY_COOLDOWN_MS;
    scheduleAutoSwitchXpRetry(slotId, runtime, AUTO_SWITCH_XP_RETRY_COOLDOWN_MS);
    return { status: 'pending', enabled: true };
  }

  const requestId = ++runtime.nextGameRequestId;
  state.pendingSlug = state.bestSlug;
  state.pendingRequestId = requestId;
  state.retryCount = (Number(state.retryCount) || 0) + 1;
  try {
    webContents.send('game:hunt-select', {
      requestId,
      slug: state.bestSlug,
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
  state.lastAttemptSignature = null;
  for (const [requestId, request] of runtime.automationRequests) {
    if (request.owner === 'auto-restock') runtime.automationRequests.delete(requestId);
  }
}

function clearAutomationActions(runtime) {
  clearAutoBattlePassTimer(runtime.autoBattlePass);
  runtime.autoBattlePass.pending = null;
  runtime.autoBattlePass.pendingExternalRequestId = null;
  cancelAutoRestockActions(runtime);
  for (const [requestId, request] of runtime.automationRequests) {
    if (request.owner === 'auto-battle-pass') {
      runtime.automationRequests.delete(requestId);
    }
  }
}

function resetSlotGameSession(runtime) {
  if (runtime.currentZone) {
    runtime.telemetry.finalizeVisit(computeSlotExtraSpawns(runtime));
    scheduleTelemetrySave();
  }
  runtime.stateStore.reset();
  runtime.welcome = null;
  runtime.player = null;
  runtime.currentZone = null;
  runtime.serverClockOffsetMs = 0;
  runtime.sceneState = { tag: null, min: 0 };
  runtime.pokemonById?.clear?.();
  if (typeof EMPTY_POKEMON_LIST !== 'undefined') runtime.pokemonListSource = EMPTY_POKEMON_LIST;
  runtime.pokemonListActiveId = null;
  runtime.pokemonListSummary = null;
  runtime.activePokemonSummary = null;
  runtime.activePokemonSource = null;
  runtime.extraSpawnCache = null;
  invalidateAutoRestockScoutCache(runtime);
  runtime.sessionSummary.reset();
  cancelAutoCaptureDispatch(runtime);
  resetAutoCaptureGameState(runtime.autoCapture);
  clearAutomationActions(runtime);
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
    webContents.send('game:automation-packet', { requestId, packet });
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
    console.warn(
      `[Auto Redeem Pass] No confirmation for day ${pending.day} ${pending.track} claim; ` +
      'the previous send may still be in flight, so it will be retried once.',
    );
    scheduleAutoBattlePassRetry(slotId, runtime, 2000);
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
    const configuredUrl = runtime.url || (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null);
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
    applyAutoRestock(slotId, runtime);
  }, delayMs);
  state.retryTimer.unref?.();
}

function scheduleAutoRestockCooldown(slotId, runtime, delayMs) {
  const state = runtime.autoRestock;
  clearAutoRestockTimer(state);
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    state.lastAttemptSignature = null;
    applyAutoRestock(slotId, runtime);
  }, delayMs);
  state.retryTimer.unref?.();
}

function dispatchNextAutoRestockPacket(slotId, runtime) {
  const state = runtime.autoRestock;
  const pending = state.pending;
  if (!pending) return;
  if (pending.index >= pending.packets.length) {
    clearAutoRestockTimer(state);
    state.pending = null;
    state.lastAttemptSignature = pending.signature;
    scheduleAutoRestockCooldown(slotId, runtime, 15 * 60_000);
    state.followUpTimer = setTimeout(() => {
      state.followUpTimer = null;
      applyAutoRestock(slotId, runtime);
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
  scheduleAutoRestockRetry(slotId, runtime, AUTO_RESTOCK_RETRY_MS);
}

function invalidateAutoRestockScoutCache(runtime) {
  const state = runtime.autoRestock;
  state.scoutRoute = null;
  state.scoutRouteCacheKey = null;
  state.scoutRouteUpdatedAt = null;
}

function getAutoRestockRoute(slotId, runtime, now = Date.now()) {
  const state = runtime.autoRestock;
  const cacheKey = JSON.stringify([
    sharedCatalog.version,
    runtime.currentZone,
    runtime.player?.activeId,
    runtime.player?.level,
    runtime.autoSwitchXp?.pokedexRevision,
  ]);
  if (
    state.scoutRouteUpdatedAt !== null &&
    state.scoutRouteCacheKey === cacheKey &&
    now >= state.scoutRouteUpdatedAt &&
    now - state.scoutRouteUpdatedAt < AUTO_RESTOCK_SCOUT_CACHE_MS
  ) {
    return state.scoutRoute;
  }

  const scout = evaluateSlotScout({
    slotId,
    autoPotion: resolveAutoPotionPreference(runtime),
    rankingMode: 'xp',
    accessibleOnly: true,
    includeBountyBoard: false,
  });
  state.scoutRoute = scout.ready ? resolveBestXpRoute(scout.report) : null;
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

function applyAutoRestock(slotId, runtime) {
  const state = runtime.autoRestock;
  if (!runtime.player || !runtime.welcome) return { status: 'queued', enabled: true };
  if (state.pending) return { status: 'restocking', enabled: true };

  const webContents = runtime.view?.webContents;
  if (!webContents || webContents.isDestroyed() || runtime.status !== 'running') {
    return { status: 'queued', enabled: true };
  }
  if (!isOfficialPokeIdleUrl(webContents.getURL())) {
    const configuredUrl = runtime.url || (typeof configStore !== 'undefined' ? (configStore.peek ? configStore.peek() : configStore.get()).gameUrl : null);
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
  const route = state.enabled.refillPokeballs && !hasDefeatRate
    ? getAutoRestockRoute(slotId, runtime)
    : null;
  const plan = planAutoRestock({
    player: runtime.player,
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
  state.pending = { packets, index: 0, requestId: null, signature };
  dispatchNextAutoRestockPacket(slotId, runtime);
  return { status: 'restocking', enabled: true, plan };
}

function handleAutomationPacketResult(slotId, runtime, report) {
  const request = runtime.automationRequests.get(report.requestId);
  if (!request) return;
  if (report.packetType !== request.packetType && report.packetType !== null) return;
  runtime.automationRequests.delete(report.requestId);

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
      scheduleAutoBattlePassRetry(slotId, runtime, 2000);
    }
    return;
  }

  if (request.owner === 'auto-restock') {
    const state = runtime.autoRestock;
    if (state.pending?.requestId !== report.requestId) return;
    if (report.sent !== true) {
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

function applyAutoCapturePacket(slotId, packetType, payload) {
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
    if (packetType === 'campo.init') cancelAutoCaptureDispatch(runtime);
    const endedSlots = updateAutoCaptureField(runtime.autoCapture, payload, {
      reset: packetType === 'campo.init',
    });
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
  attachWebContentsUserAgentPolicy(view.webContents, USER_AGENTS);

  runtime.view = view;
  runtime.gameOrigin = gameOrigin;
  runtime.attached = false;
  runtime.appliedBackgroundThrottling = Boolean(cfg.lowRamMode);
  runtime.appliedBoundsKey = null;
  runtime.status = 'loading';
  runtime.url = cfg.gameUrl;
  view.webContents.setAudioMuted(runtime.muted);

  view.webContents.setWindowOpenHandler(createSlotWindowOpenHandler(partition, gameOrigin));

  // Events can still arrive from a view that was closed (hibernate, URL change) while a new
  // view already serves this slot; they must not touch the new session.
  const isCurrentView = () => runtime.view === view;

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
    sendPerformancePolicy(runtime, slotId, view.webContents, configStore.get(), true);
    if (sharedCatalog.speciesMap.size === 0 || sharedItemCatalog.items.length === 0) {
      requestCatalogExtraction(runtime);
    }
    applyAutoBattlePass(slotId, runtime);
    applyAutoRestock(slotId, runtime);
    applyAutoSwitchXp(slotId, runtime);
    scheduleStateBroadcast(80);
  });

  view.webContents.on('did-stop-loading', () => {
    if (!isCurrentView()) return;
    if (runtime.status === 'loading') {
      runtime.status = 'running';
      runtime.url = view.webContents.getURL() || cfg.gameUrl;
      applyAutoBattlePass(slotId, runtime);
      applyAutoRestock(slotId, runtime);
      applyAutoSwitchXp(slotId, runtime);
      scheduleStateBroadcast(80);
    }
  });

  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isCurrentView() || !isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED on redirects
    console.warn(
      `[Slot] ${slotId} failed to load ${redactUrlForLog(validatedUrl)}: ${errorDescription} (${errorCode}).`,
    );
    runtime.status = 'failed';
    syncViewsLayout();
    scheduleSlotRecovery(slotId, runtime, 'failed');
    scheduleStateBroadcast(120);
  });

  view.webContents.on('render-process-gone', (_event, details) => {
    if (!isCurrentView()) return;
    console.error(
      `[Slot] ${slotId} renderer exited: ${details?.reason || 'unknown'} (exit code ${details?.exitCode ?? '?'}).`,
    );
    runtime.status = 'crashed';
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
  const runtime = slots.get(slotId);
  if (!runtime) return;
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
  runtime.status = 'hibernated';
  runtime.pid = null;
  runtime.appliedBackgroundThrottling = null;
  runtime.appliedBoundsKey = null;
  scoutWorker.forgetWorld(slotId);
  runtime.stateStore = createPlayerStateStore();
  if ([...slots.values()].every((slot) => slot.status === 'hibernated')) {
    clearCombatMemo();
  }
  streamFarm?.scheduleSync(50);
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
  if (type === 'batalha') return optionalArray(payload.ev);
  if (type === 'campo' || type === 'campo.init') return optionalArray(payload.mobs) && optionalArray(payload.fora);
  if (type !== 'welcome' && type !== 'estado') return false;
  if (type === 'welcome' && !optionalArray(payload.ballCatalog ?? payload.catalogoBolas)) return false;
  const state = payload.state ?? payload.estado;
  if (state == null) return true;
  if (typeof state !== 'object' || Array.isArray(state)) return false;
  return optionalArray(state.pokemons) && (state.pokemons ?? []).every(member => member?.id != null) &&
    optionalArray(state.updatedPokemons ?? state.pkMud) && optionalArray(state.removedPokemonIds ?? state.pkFora) &&
    optionalArray(state.removedPokedexKeys ?? state.dexFora) && optionalArray(state.automation?.ballIds);
}

function handleGamePacket({ slotId, packetType, payload }) {
  const runtime = slots.get(slotId);
  if (!runtime || !payload || typeof payload !== 'object') return;

  if (packetType === 'batalha') {
    streamFarm?.handleGameEvents(slotId, payload.ev);
    const summaryChanged = runtime.sessionSummary.recordEvents(payload.ev, {
      ballCatalog: runtime.welcome?.worldRules?.ballCatalog,
      itemPrices: runtime.welcome?.worldRules?.itemPrices,
    });
    if (Array.isArray(payload.ev) && runtime.autoSwitchXp) {
      const serverNow = slotServerNow(runtime);
      for (const event of payload.ev) {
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
    applyAutoCapturePacket(slotId, packetType, payload);
    if (summaryChanged) scheduleStateBroadcast(SESSION_SUMMARY_BROADCAST_DELAY_MS);
    return;
  }

  if (packetType === 'welcome') {
    if (runtime.recovery) runtime.recovery.attempts = 0;
    runtime.extraSpawnCache = null;
    runtime.sceneState = { tag: null, min: 0 };
    runtime.welcomeRevision += 1;
    runtime.autoRestock.lastPlanInputs = null;
    runtime.autoBattlePass.lastSeenPass = undefined;
    invalidateAutoRestockScoutCache(runtime);
    const rawZones = Array.isArray(payload.zones ?? payload.hunts)
      ? (payload.zones ?? payload.hunts)
      : [];
    runtime.welcome = {
      zones: rawZones.map(normalizeWelcomeZone).filter(Boolean),
      worldRules: {
        typeChart: payload.typeChart ?? payload.tabelaTipos,
        zoneTypeAmplification: payload.zoneTypeAmplification ?? payload.ampliacaoHunt,
        wildHpMultiplier: payload.wildHpMultiplier ?? payload.multHpSelvagem,
        wildDamageMultiplier: payload.wildDamageMultiplier ?? payload.multDanoSelvagem,
        boostTypes: payload.boostTypes ?? payload.tiposBoost,
        ballCatalog: payload.ballCatalog ?? payload.catalogoBolas,
        ownItemCatalog: payload.itemCatalog ?? payload.itensNossos ?? [],
        itemCatalog: [],
        itemPrices: {},
        baseItemCatalogLoaded: false,
        captureRules: payload.captureRules ?? payload.captura,
        shinyRate: payload.shinyRate ?? payload.chanceShiny,
        shinyLooks: payload.shinyLooks,
        bikes: payload.bikes ?? payload.bicicletas,
      },
    };
    refreshSlotItemCatalog(runtime);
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
    streamFarm?.handleGameState(slotId);
    applyAutoBattlePass(slotId, runtime);
    applyAutoRestock(slotId, runtime);
    applyAutoSwitchXp(slotId, runtime);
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
      if (autoRestockNeedsPlanning(runtime)) applyAutoRestock(slotId, runtime);
      if (runtime.autoSwitchXp.enabled) applyAutoSwitchXp(slotId, runtime);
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
    if (runtime.sceneState) {
      runtime.sceneState.tag = sceneTag;
      if (sceneTag !== null) runtime.sceneState.min = sceneTag;
    }
    invalidateAutoRestockScoutCache(runtime);
    runtime.telemetry.finalizeVisit(computeSlotExtraSpawns(runtime));
    runtime.currentZone = (payload.center || payload.centro)
      ? 'Pokemon Center'
      : payload.pvp
        ? 'PvP'
        : (payload.casa != null || payload.house != null)
          ? 'House'
          : (payload.slug || null);
    runtime.telemetry.enterZone(payload);
    scheduleTelemetrySave();
    if (runtime.autoSwitchXp.enabled) applyAutoSwitchXp(slotId, runtime);
    applyAutoCapturePacket(slotId, packetType, payload);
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
        // Default off: only model infinite potion healing when the caller asked for it and
        // the player actually has a healing item in stock.
        autoPotion: params.autoPotion === true && hasHealItemInStock(runtime),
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
  sharedCatalog.speciesMap.clear();
  sharedCatalog.version = null;
  sharedCatalog.revision++;
  sharedItemCatalog.items = [];
  sharedItemCatalog.revision++;
  clearCombatMemo();
  const isOfficial = isOfficialPokeIdleUrl(gameUrl);
  for (const slotId of ACCOUNT_IDS) {
    const runtime = slots.get(slotId);
    if (!isOfficial) {
      runtime.autoCapture.enabled = false;
      cancelAutoCaptureDispatch(runtime);
    }
    if (runtime.view && !runtime.view.webContents.isDestroyed()) {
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

  ipcMain.handle('game:needs-catalog', (event) => {
    if (!fromAnySlot(event)) throw new Error('Refused game:needs-catalog from an unexpected renderer.');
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
      if (runtime.player) applyAutoRestock(slotId, runtime);
      if (runtime.autoSwitchXp.enabled) {
        runtime.autoSwitchXp.scoutSignature = null;
        applyAutoSwitchXp(slotId, runtime);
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
    for (const [slotId, runtime] of slots) {
      invalidateAutoRestockScoutCache(runtime);
      if (runtime.autoSwitchXp.enabled) {
        runtime.autoSwitchXp.scoutSignature = null;
        applyAutoSwitchXp(slotId, runtime);
      }
    }
    scheduleStateBroadcast(80);
  });

  ipcMain.on('game:packet', (event, packet) => {
    // Only accept packets from the slot's current view. This also drops frames that were
    // still queued when a slot was hibernated, which would otherwise resurrect its state.
    const runtime = slots.get(packet?.slotId);
    if (!isSlotFrame(event, runtime)) return;
    const decoded = decodeGamePacket(packet);
    if (decoded) handleGamePacket(decoded);
  });

  ipcMain.on('game:hunt-select-result', (event, report) => {
    if (!report || !ACCOUNT_IDS.includes(report.slotId) || !Number.isSafeInteger(report.requestId)) return;
    const runtime = slots.get(report.slotId);
    if (!isSlotFrame(event, runtime)) return;
    if (runtime.autoSwitchXp.pendingRequestId === report.requestId) {
      handleAutoSwitchXpHuntSelectResult(report.slotId, runtime, report);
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
    const bundles = Object.fromEntries(Object.keys(names).map(code => [code, require(`./ui/locales/${code}.json`)]));
    return { names, bundles };
  });
  handleShellIpc('client:get-state', () => buildPublicState());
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

    runtime.autoCapture.enabled = enabled;
    if (!enabled) {
      cancelAutoCaptureDispatch(runtime);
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
  handleShellIpc('client:set-auto-potion', (_event, { slotId, enabled } = {}) => {
    if (!ACCOUNT_IDS.includes(slotId)) {
      throw new Error(`Unknown account slot: ${slotId}`);
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Auto-potion model state must be a boolean');
    }

    const runtime = slots.get(slotId);
    runtime.autoPotionPreference = enabled;
    invalidateAutoRestockScoutCache(runtime);
    runtime.autoSwitchXp.scoutSignature = null;
    runtime.autoSwitchXp.minorSignature = null;
    runtime.autoSwitchXp.signatureCache = null;
    if (runtime.autoSwitchXp.enabled) applyAutoSwitchXp(slotId, runtime);
    return { status: 'ok', enabled };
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
      clearAutoBattlePassTimer(state);
      state.pending = null;
      if (state.pendingExternalRequestId != null) {
        runtime.automationRequests.delete(state.pendingExternalRequestId);
      }
      state.pendingExternalRequestId = null;
      return { status: 'disabled', enabled: false };
    }
    return applyAutoBattlePass(slotId, runtime);
  });
  handleShellIpc('client:set-auto-restock', (_event, { slotId, kind, enabled } = {}) => {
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
    invalidateAutoRestockScoutCache(runtime);
    cancelAutoRestockActions(runtime);
    const result = applyAutoRestock(slotId, runtime);
    return { ...result, enabled: state.enabled[kind] };
  });
  handleShellIpc('client:set-auto-restock-options', (_event, { slotId, options } = {}) => {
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
    invalidateAutoRestockScoutCache(runtime);
    cancelAutoRestockActions(runtime);
    const result = applyAutoRestock(slotId, runtime);
    return { ...result, enabled };
  });

  handleShellIpc('client:set-view-mode', (_event, mode) => {
    const allowed = new Set(['dashboard', 'grid', 'automation', 'streams', 'settings', ...ACCOUNT_IDS]);
    if (!allowed.has(mode)) {
      throw new Error(`Unsupported view mode: ${mode}`);
    }
    // Leaving the stream viewer closes it (and reloads signed-out players).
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
      configStore.update({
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
    for (const slotId of ACCOUNT_IDS) {
      ensureSlotViewStarted(slotId, true);
    }
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:hibernate-farm-slots', () => {
    for (const slotId of ACCOUNT_IDS) {
      if (slotId !== 'main') {
        hibernateSlot(slotId);
      }
    }
    if (viewMode !== 'dashboard' && viewMode !== 'automation' && viewMode !== 'streams' && viewMode !== 'stream' && viewMode !== 'settings' && viewMode !== 'grid') {
      viewMode = 'main';
      activeSlot = 'main';
    }
    syncViewsLayout();
    return buildPublicState();
  });

  handleShellIpc('client:save-config', (_event, partialConfig) => {
    const previous = configStore.get();
    const updated = configStore.update(partialConfig);
    if (updated.gameUrl !== previous.gameUrl) restartSlotViewsForGameUrl(updated.gameUrl);
    syncSlotMuteDefaults(updated);
    applyFpsAndThrottlePolicy();
    scheduleStateBroadcast(40);
    return buildPublicState();
  });

  handleShellIpc('client:reset-config', () => {
    const previous = configStore.get();
    const updated = configStore.reset();
    if (updated.gameUrl !== previous.gameUrl) restartSlotViewsForGameUrl(updated.gameUrl);
    syncSlotMuteDefaults(updated);
    applyFpsAndThrottlePolicy();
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

async function runSmokeVerification() {
  const rendererErrors = [];
  mainWindow.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') rendererErrors.push(message);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    rendererErrors.push(`render-process-gone:${details?.reason || 'unknown'}`);
  });

  try {
    // Seed a synthetic species catalog + live game telemetry into 'main' slot for full Route Scout + Bounty E2E check
    sharedCatalog.version = 'smoke-test';
    sharedCatalog.revision += 1;
    sharedCatalog.speciesMap.clear();
    sharedCatalog.speciesMap.set(6, {
      pokeId: 6,
      name: 'Charizard',
      looktype: 106,
      type1: 'FIRE',
      type2: 'FLYING',
      baseHp: 78,
      baseAtk: 84,
      baseDef: 78,
      baseSpAtk: 109,
      baseSpDef: 85,
      baseSpeed: 100,
      priceNpc: 12000,
      huntLevel: 100,
      evolveLevel: 0,
      evolvesToId: 0,
      catchTier: 100,
      attacks: [
        { name: 'Flamethrower', type: 'FIRE', category: 'SPECIAL', power: 90, cooldownMs: 12000, learnLevel: 1 },
      ],
    });
    sharedCatalog.speciesMap.set(3, {
      pokeId: 3,
      name: 'Venusaur',
      looktype: 103,
      type1: 'GRASS',
      type2: 'POISON',
      baseHp: 80,
      baseAtk: 82,
      baseDef: 83,
      baseSpAtk: 100,
      baseSpDef: 100,
      baseSpeed: 80,
      priceNpc: 10000,
      huntLevel: 80,
      evolveLevel: 0,
      evolvesToId: 0,
      catchTier: 100,
      attacks: [
        { name: 'Vine Whip', type: 'GRASS', category: 'PHYSICAL', power: 45, cooldownMs: 10000, learnLevel: 1 },
      ],
    });

    const mainRt = slots.get('main');
    mainRt.status = 'running';
    const todayKey = resolveCycleDateKey();
    handleGamePacket({
      slotId: 'main',
      packetType: 'welcome',
      payload: {
        hunts: [
          { slug: 'viridian_grove', nome: 'Viridian Grove', area: 'kanto', nivel: 80, especies: [{ pokeId: 3, pontos: 10 }] },
        ],
        tabelaTipos: { FIRE: { GRASS: 2 }, GRASS: { FIRE: 0.5 } },
        ampliacaoHunt: 1.5,
        multHpSelvagem: 5,
        multDanoSelvagem: 1.8,
        catalogoBolas: [{ id: 1, nome: 'Ultra Ball', catchRate: 2, priceGold: 10, compravel: true }],
        estado: {
          level: 150,
          xp: 1000,
          xpProximo: 2000,
          activeId: 'pk-char',
          pokemons: [
            {
              id: 'pk-char',
              speciesId: 6,
              nome: 'Charizard',
              level: 150,
              xp: 500,
              xpProximo: 900,
              potencia: 2,
              quality: 1.125,
              ivs: { hp: 32, atk: 32, def: 32, spAtk: 32, spDef: 32, speed: 32 },
              stats: { hp: 450, atk: 500, def: 420, spAtk: 820, spDef: 440, speed: 480 },
            },
          ],
          automation: {
            prey: {
              dia: todayKey,
              cartelas: [{ lista: [3], pk: 3, bonus: 'dano', est: 4, n: [1, 0, 0] }, null],
            },
          },
        },
      },
    });
    handleGamePacket({
      slotId: 'main',
      packetType: 'campo.init',
      payload: { slug: 'viridian_grove', mapa: 'kanto_forest_1', mobs: [] },
    });
    handleGamePacket({
      slotId: 'main',
      packetType: 'batalha',
      payload: {
        ev: [
          { k: 'morte', quem: 'selvagem', xpTreinador: 120, xpPokemon: 80, ouro: 25 },
          { k: 'capturado', pokemon: { speciesId: 25 } },
          { k: 'bola', ballId: 1 },
        ],
      },
    });

    const report = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40; i += 1) {
        if (document.querySelectorAll('#dashboard-accounts .account-card').length === 4) break;
        await wait(50);
      }
      for (let i = 0; i < 20; i += 1) {
        if (document.querySelectorAll('[data-card-slot="main"] .session-metric').length === 5) break;
        await wait(50);
      }
      const state = await window.pokeidleClient.getState();
      const cardCount = document.querySelectorAll('#dashboard-accounts .account-card').length;
      const sessionMetricCount = document.querySelectorAll('[data-card-slot="main"] .session-metric').length;
      const sessionSummary = state?.slots?.main?.sessionSummary;
      const langSelect = document.getElementById('language');
      const langOptions = langSelect?.options?.length || 0;
      const brandText = document.querySelector('.brand-title')?.textContent?.trim() || '';

      // Open Route Scout drawer and verify live route cards + Bounty Board tab render
      document.getElementById('toggle-scout-drawer')?.click();
      for (let i = 0; i < 30; i += 1) {
        if (document.querySelector('.scout-featured-card')) break;
        await wait(50);
      }
      const scoutDrawerOpen = !document.getElementById('scout-drawer')?.hidden;
      const featuredRouteTitle = document.querySelector('.scout-featured-card .scout-featured-route-title')?.textContent?.trim() || '';
      const routeCards = document.querySelectorAll('.scout-route-list .scout-route-card').length;
      const routeEmblems = document.querySelectorAll('.scout-route-list .route-emblem svg path').length;
      const featuredEmblem = Boolean(document.querySelector('.scout-featured-card .route-emblem svg path'));

      // Switch to Bounties tab
      document.querySelector('[data-scout-mode="bounties"]')?.click();
      for (let i = 0; i < 20; i += 1) {
        if (document.querySelector('.bounty-candidate strong')) break;
        await wait(50);
      }
      const bountySlotsRendered = document.querySelectorAll('.bounty-slot-card').length;
      const bountyCandidate = document.querySelector('.bounty-candidate strong')?.textContent;

      // Switch locale to pt-BR and back to en
      langSelect.value = 'pt-BR';
      langSelect.dispatchEvent(new Event('change'));
      await wait(100);
      const ptSettingsLabel = document.querySelector('[data-view="settings"] .nav-label')?.textContent?.trim() || '';
      langSelect.value = 'en';
      langSelect.dispatchEvent(new Event('change'));
      await wait(80);

      // Verify Automation and Settings navigation
      document.querySelector('[data-view="automation"]')?.click();
      await wait(60);
      const automationVisible = !document.getElementById('automation-panel')?.hidden;
      const automationActive = document.querySelector('[data-view="automation"]')?.getAttribute('aria-current') === 'page';
      const automationOptionCount = document.querySelectorAll('#automation-panel [data-automation-option]').length;
      const automationAccountCount = document.querySelectorAll('#automation-account option').length;
      const autoSwitchOption = document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]');
      const automationAccountSelect = document.getElementById('automation-account');
      autoSwitchOption?.click();
      await wait(80);
      if (automationAccountSelect) {
        automationAccountSelect.value = 'farm-1';
        automationAccountSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const farmSwitchOption = document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]');
      const farmSwitchIsolated = farmSwitchOption?.checked === false;
      if (automationAccountSelect) {
        automationAccountSelect.value = 'main';
        automationAccountSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const accountPreferencesIsolated = farmSwitchIsolated &&
        document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]')?.checked === true;

      document.querySelector('[data-view="settings"]')?.click();
      await wait(60);
      const settingsVisible = !document.getElementById('settings-panel')?.hidden;

      document.querySelector('[data-view="streams"]')?.click();
      await wait(80);
      const streamsVisible = !document.getElementById('streams-panel')?.hidden;
      const streamCards = document.querySelectorAll('#stream-accounts .stream-account').length;
      const streamPlatforms = document.querySelectorAll('#stream-accounts [data-stream-platform]').length;
      document.querySelector('[data-view="settings"]')?.click();
      await wait(40);

      return {
        ok: Boolean(
          state &&
          cardCount === 4 &&
          sessionMetricCount === 5 &&
          sessionSummary?.trainerXp === 120 &&
          sessionSummary?.pokemonXp === 80 &&
          sessionSummary?.netProfit === 15 &&
          sessionSummary?.defeats === 1 &&
          sessionSummary?.captures === 1 &&
          langOptions >= 3 &&
          scoutDrawerOpen &&
          featuredRouteTitle.includes('Viridian Grove') &&
          routeCards === 1 &&
          routeEmblems === routeCards && featuredEmblem &&
          bountySlotsRendered === 2 && bountyCandidate === 'Venusaur' &&
          ptSettingsLabel === 'Configurações' &&
          automationVisible &&
          automationActive &&
          automationOptionCount === 10 &&
          automationAccountCount === 4 &&
          accountPreferencesIsolated &&
          settingsVisible &&
          streamsVisible && streamCards === 4 && streamPlatforms === 8
        ),
        version: state?.version,
        cardCount,
        sessionMetricCount,
        sessionSummary,
        langOptions,
        brandText,
        scoutDrawerOpen,
        featuredRouteTitle,
        routeCards,
        routeEmblems,
        featuredEmblem,
        bountySlotsRendered,
        bountyCandidate,
        ptSettingsLabel,
        automationVisible,
        automationActive,
        automationOptionCount,
        automationAccountCount,
        accountPreferencesIsolated,
        settingsVisible,
        streamsVisible,
        streamCards,
        streamPlatforms,
      };
    })()`);
    report.rendererErrors = rendererErrors;
    report.dashboardVisible = mainWindow.isVisible();
    report.windowTitle = mainWindow.getTitle();
    report.ok &&= report.dashboardVisible && report.windowTitle === pkg.productName &&
      report.brandText === 'Field Station' && rendererErrors.length === 0;
    process.stdout.write(`SMOKE_REPORT:${JSON.stringify(report)}\n`);
    process.exitCode = report && report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`SMOKE_ERROR:${err?.stack || err}\n`);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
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

  mainWindow = new BrowserWindow({
    ...safeBounds,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: pkg.productName,
    backgroundColor: '#10191e',
    autoHideMenuBar: true,
    icon: STATION_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try {
        configStore.update({ windowBounds: mainWindow.getBounds() });
      } catch {}
    }, 500);
  };

  const onPresentabilityChange = () => {
    applyFpsAndThrottlePolicy();
    flushDeferredStateBroadcast();
  };
  const onVisibilityHide = () => {
    applyFpsAndThrottlePolicy();
  };
  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);
  mainWindow.on('minimize', onVisibilityHide);
  mainWindow.on('hide', onVisibilityHide);
  mainWindow.on('restore', onPresentabilityChange);
  mainWindow.on('show', onPresentabilityChange);
  mainWindow.on('close', () => {
    // Save a pending (debounced) window position before the window goes away.
    if (!boundsSaveTimer) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    if (mainWindow.isMinimized() || mainWindow.isMaximized()) return;
    try {
      configStore.update({ windowBounds: mainWindow.getBounds() });
    } catch {}
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    attachedStreamViewer = null;
    attachedStreamViewerBoundsKey = null;
    overlayOpen = false;
    stageBounds = null;
    if (viewMode === 'stream') viewMode = 'streams';
    clearTimeout(statePushTimer);
    statePushTimer = null;
    // The stream farm's hidden players are windows too: stop them so the app can quit (and
    // so a window re-created on macOS 'activate' starts cleanly).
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

  mainWindow.webContents.once('did-finish-load', () => {
    showDashboardWindow();
    streamFarm?.resume();
    if (IS_SMOKE_TEST) {
      void runSmokeVerification();
    } else if (cfg.autoStartAll) {
      for (const slotId of ACCOUNT_IDS) ensureSlotViewStarted(slotId);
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

  app.commandLine?.appendSwitch?.('disk-cache-size', String(64 * 1024 * 1024));
  app.commandLine?.appendSwitch?.('media-cache-size', String(24 * 1024 * 1024));

  app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.setIcon(STATION_ICON);
    initSlots();
    registerIpcHandlers();
    streamFarm = createStreamFarm({
      BrowserWindow,
      WebContentsView,
      accountIds: ACCOUNT_IDS,
      prepareSession: prepareSlotSessionForStreams,
      getPlayer: (slotId) => slots.get(slotId)?.player ?? null,
      getConfig: () => (configStore.peek ? configStore.peek() : configStore.get()).streamFarm,
      updateConfig: (streamFarmConfig) => configStore.update({ streamFarm: streamFarmConfig }),
      isAllowed: () => isOfficialPokeIdleUrl((configStore.peek ? configStore.peek() : configStore.get()).gameUrl),
      isSlotHibernated: (slotId) => slots.get(slotId)?.status === 'hibernated',
      onChange: () => scheduleStateBroadcast(400),
      openExternal: (url) => shell.openExternal(url).catch(() => {}),
      dataDir: APP_DATA_DIR,
      logger: console,
    });
    if (!IS_SMOKE_TEST) streamFarm.start();
    createMainWindow();
    if (!IS_SMOKE_TEST) startAutoUpdate(app, autoUpdater);

    // Periodic memory monitor update: 5s on memory-displaying views, 20s elsewhere.
    let memoryTickCount = 0;
    setInterval(() => {
      if (!isMainWindowPresentable()) return;
      memoryTickCount += 1;
      if (viewMode === 'dashboard' || viewMode === 'streams' || memoryTickCount % 4 === 0) {
        scheduleStateBroadcast(50);
      }
    }, 5000).unref();

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createMainWindow();
      } else {
        showDashboardWindow();
      }
    });
  });

  app.on('before-quit', () => {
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
