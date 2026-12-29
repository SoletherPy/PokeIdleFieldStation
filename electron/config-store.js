'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeStreamFarmConfig } = require('./stream-farm/planner');
const { normalizeMarket } = require('./market-sniping');
const { normalizeChase } = require('./pokedex-chase');

const APP_SLUG = 'PokeIdleFarmManager';
const DEFAULT_GAME_URL = 'https://pokeidle.io/app';

const VALID_THEMES = Object.freeze(['lookout', 'midnight', 'pine-contrast', 'amber-dusk']);
const VALID_MOTION_MODES = Object.freeze(['full', 'subtle', 'off']);
const VALID_HERO_CYCLES = Object.freeze(['auto', 'dusk', 'night', 'dawn', 'day', 'static']);
const VALID_PERFORMANCE_PROFILES = Object.freeze(['performance', 'balanced', 'ultra-eco']);
const VALID_GRID_LAYOUTS = Object.freeze(['2x2', 'focus', '1x2']);
const VALID_RAM_GUARD_ACTIONS = Object.freeze(['notify', 'trim', 'hibernate-farms']);

const ACCOUNT_SLOTS = Object.freeze([
  { id: 'main', name: 'Main', role: 'Main account' },
  { id: 'farm-1', name: 'Farm 1', role: 'Farm account 1' },
  { id: 'farm-2', name: 'Farm 2', role: 'Farm account 2' },
  { id: 'farm-3', name: 'Farm 3', role: 'Farm account 3' },
]);

const ACCOUNT_IDS = Object.freeze(ACCOUNT_SLOTS.map((slot) => slot.id));

function normalizeGameAutomation(raw) {
  return Object.fromEntries(ACCOUNT_IDS.map(id => {
    const account = raw?.[id];
    return [id, {
      market: normalizeMarket(account?.market),
      chase: normalizeChase(account?.chase),
      submitted: Array.isArray(account?.submitted)
        ? account.submitted.filter(value => Number.isSafeInteger(value) && value > 0) : [],
      lastBuy: Number.isSafeInteger(account?.lastBuy) ? account.lastBuy : 0,
    }];
  }));
}

function resolveAppDataDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (env && typeof env.POKEIDLE_DATA_DIR === 'string' && env.POKEIDLE_DATA_DIR.trim()) {
    return path.resolve(env.POKEIDLE_DATA_DIR.trim());
  }
  let base;
  if (platform === 'win32') {
    base = env.APPDATA || homeDir;
  } else if (platform === 'darwin') {
    base = path.join(homeDir, 'Library', 'Application Support');
  } else {
    base = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  }
  return path.join(base, APP_SLUG);
}

function isValidGameUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
  } catch {
    return false;
  }
}

function defaultUnfocusedFpsCap(performanceProfile) {
  if (performanceProfile === 'performance') return 0;
  if (performanceProfile === 'ultra-eco') return 1;
  return 5;
}

function defaultFarmFpsCap(performanceProfile) {
  if (performanceProfile === 'performance') return 30;
  if (performanceProfile === 'ultra-eco') return 5;
  return 15;
}

function defaultMotionMode(performanceProfile) {
  if (performanceProfile === 'ultra-eco') return 'subtle';
  return 'full';
}

function defaultClientConfig() {
  return {
    gameUrl: DEFAULT_GAME_URL,
    autoStartAll: false,
    lowRamMode: true,
    performanceProfile: 'balanced',
    unfocusedFpsCap: 5,
    hardwareAcceleration: true,
    farmFpsCap: 15,
    muteFarmsByDefault: true,
    mutedBySlot: {},
    theme: 'lookout',
    motionMode: 'full',
    heroCycle: 'auto',
    gridLayout: '2x2',
    gridFocusSlot: 'main',
    gridPairSlots: ['main', 'farm-1'],
    minimizeToTray: false,
    closeToTray: false,
    ramGuard: {
      enabled: false,
      thresholdMB: 2500,
      action: 'notify',
      cooldownSec: 300,
    },
    watchdog: {
      enabled: false,
      maxSlotMB: 1000,
      sustainedSec: 300,
      cooldownMin: 60,
    },
    notifications: {
      enabled: false,
      slotCrash: true,
      popupBlocker: true,
      streamAlert: true,
      restockWarning: true,
      updateReady: true,
      shinyCatch: false,
    },
    accounts: ACCOUNT_SLOTS.map((slot) => ({ ...slot })),
    windowBounds: { width: 1440, height: 900 },
    streamFarm: normalizeStreamFarmConfig({}, ACCOUNT_SLOTS.map((slot) => slot.id)),
    gameAutomation: normalizeGameAutomation(),
  };
}

function parseOptionalCoord(value) {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && !value.trim())
  ) {
    return null;
  }
  const num = Math.round(Number(value));
  return Number.isFinite(num) ? num : null;
}

function clampInt(value, min, max, fallback) {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && !value.trim())
  ) {
    return fallback;
  }
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeUnfocusedFpsCap(value, profileDefault) {
  if (value === undefined || value === null || typeof value === 'boolean') {
    return profileDefault;
  }
  if (typeof value === 'string' && !value.trim()) {
    return profileDefault;
  }
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return profileDefault;
  if (num === 0) return 0;
  return clampInt(num, 1, 30, profileDefault);
}

function normalizeGridPairSlots(rawPair, defaultsPair) {
  const seen = [];
  if (Array.isArray(rawPair)) {
    for (const id of rawPair) {
      if (ACCOUNT_IDS.includes(id) && !seen.includes(id)) {
        seen.push(id);
        if (seen.length === 2) break;
      }
    }
  }
  if (seen.length === 2) return seen;
  for (const fallbackId of [...defaultsPair, ...ACCOUNT_IDS]) {
    if (!seen.includes(fallbackId)) {
      seen.push(fallbackId);
      if (seen.length === 2) break;
    }
  }
  return seen;
}

function normalizeClientConfig(raw = {}, legacyRaw = null) {
  const defaults = defaultClientConfig();
  const source = raw && typeof raw === 'object' ? raw : {};
  const legacy = legacyRaw && typeof legacyRaw === 'object' ? legacyRaw : {};

  const candidateUrl = String(source.gameUrl ?? source.game_url ?? legacy.game_url ?? defaults.gameUrl).trim();
  const gameUrl = isValidGameUrl(candidateUrl) ? candidateUrl : defaults.gameUrl;

  const rawAccounts = Array.isArray(source.accounts)
    ? source.accounts
    : Array.isArray(legacy.accounts)
      ? legacy.accounts
      : [];

  const accounts = ACCOUNT_SLOTS.map((slot, index) => {
    const byId = rawAccounts.find((item) => item && typeof item === 'object' && item.id === slot.id);
    const byIndex = rawAccounts[index];
    const candidate = byId ?? (byIndex?.id == null ? byIndex : null) ?? {};
    const trimmed = String(candidate.name ?? slot.name).trim().slice(0, 80);
    return {
      id: slot.id,
      name: trimmed || slot.name,
      role: slot.role,
    };
  });

  const boundsSource = source.windowBounds && typeof source.windowBounds === 'object' ? source.windowBounds : {};
  const windowBounds = {
    width: clampInt(boundsSource.width, 900, 7680, defaults.windowBounds.width),
    height: clampInt(boundsSource.height, 600, 4320, defaults.windowBounds.height),
  };
  const boundX = parseOptionalCoord(boundsSource.x);
  const boundY = parseOptionalCoord(boundsSource.y);
  if (boundX !== null && boundY !== null) {
    windowBounds.x = boundX;
    windowBounds.y = boundY;
  }

  const rawMutedBySlot = source.mutedBySlot && typeof source.mutedBySlot === 'object'
    ? source.mutedBySlot
    : {};
  const mutedBySlot = {};
  for (const slot of ACCOUNT_SLOTS) {
    if (typeof rawMutedBySlot[slot.id] === 'boolean') {
      mutedBySlot[slot.id] = rawMutedBySlot[slot.id];
    }
  }

  const performanceProfile = VALID_PERFORMANCE_PROFILES.includes(source.performanceProfile)
    ? source.performanceProfile
    : (source.lowRamMode === false ? 'performance' : 'balanced');
  const lowRamMode = performanceProfile !== 'performance';
  const unfocusedFpsCap = normalizeUnfocusedFpsCap(
    source.unfocusedFpsCap,
    defaultUnfocusedFpsCap(performanceProfile),
  );

  const rawRamGuard = source.ramGuard && typeof source.ramGuard === 'object' ? source.ramGuard : {};
  const ramGuard = {
    enabled: typeof rawRamGuard.enabled === 'boolean' ? rawRamGuard.enabled : defaults.ramGuard.enabled,
    thresholdMB: clampInt(rawRamGuard.thresholdMB, 512, 32768, defaults.ramGuard.thresholdMB),
    action: VALID_RAM_GUARD_ACTIONS.includes(rawRamGuard.action) ? rawRamGuard.action : defaults.ramGuard.action,
    cooldownSec: clampInt(rawRamGuard.cooldownSec, 30, 3600, defaults.ramGuard.cooldownSec),
  };

  const rawWatchdog = source.watchdog && typeof source.watchdog === 'object' ? source.watchdog : {};
  const watchdog = {
    enabled: typeof rawWatchdog.enabled === 'boolean' ? rawWatchdog.enabled : defaults.watchdog.enabled,
    maxSlotMB: clampInt(rawWatchdog.maxSlotMB, 512, 8192, defaults.watchdog.maxSlotMB),
    sustainedSec: clampInt(rawWatchdog.sustainedSec, 60, 3600, defaults.watchdog.sustainedSec),
    cooldownMin: clampInt(rawWatchdog.cooldownMin, 60, 1440, defaults.watchdog.cooldownMin),
  };

  const rawNotifications = source.notifications && typeof source.notifications === 'object'
    ? source.notifications
    : {};
  const notifications = {
    enabled: typeof rawNotifications.enabled === 'boolean' ? rawNotifications.enabled : defaults.notifications.enabled,
    slotCrash: typeof rawNotifications.slotCrash === 'boolean' ? rawNotifications.slotCrash : defaults.notifications.slotCrash,
    popupBlocker: typeof rawNotifications.popupBlocker === 'boolean' ? rawNotifications.popupBlocker : defaults.notifications.popupBlocker,
    streamAlert: typeof rawNotifications.streamAlert === 'boolean' ? rawNotifications.streamAlert : defaults.notifications.streamAlert,
    restockWarning: typeof rawNotifications.restockWarning === 'boolean' ? rawNotifications.restockWarning : defaults.notifications.restockWarning,
    updateReady: typeof rawNotifications.updateReady === 'boolean' ? rawNotifications.updateReady : defaults.notifications.updateReady,
    shinyCatch: typeof rawNotifications.shinyCatch === 'boolean' ? rawNotifications.shinyCatch : defaults.notifications.shinyCatch,
  };

  return {
    gameUrl,
    autoStartAll: typeof source.autoStartAll === 'boolean' ? source.autoStartAll : defaults.autoStartAll,
    lowRamMode,
    performanceProfile,
    unfocusedFpsCap,
    hardwareAcceleration: typeof source.hardwareAcceleration === 'boolean'
      ? source.hardwareAcceleration
      : defaults.hardwareAcceleration,
    farmFpsCap: clampInt(source.farmFpsCap, 5, 60, defaultFarmFpsCap(performanceProfile)),
    muteFarmsByDefault: typeof source.muteFarmsByDefault === 'boolean' ? source.muteFarmsByDefault : defaults.muteFarmsByDefault,
    mutedBySlot,
    theme: VALID_THEMES.includes(source.theme) ? source.theme : defaults.theme,
    motionMode: VALID_MOTION_MODES.includes(source.motionMode) ? source.motionMode : defaultMotionMode(performanceProfile),
    heroCycle: VALID_HERO_CYCLES.includes(source.heroCycle) ? source.heroCycle : defaults.heroCycle,
    gridLayout: VALID_GRID_LAYOUTS.includes(source.gridLayout) ? source.gridLayout : defaults.gridLayout,
    gridFocusSlot: ACCOUNT_IDS.includes(source.gridFocusSlot) ? source.gridFocusSlot : defaults.gridFocusSlot,
    gridPairSlots: normalizeGridPairSlots(source.gridPairSlots, defaults.gridPairSlots),
    minimizeToTray: typeof source.minimizeToTray === 'boolean' ? source.minimizeToTray : defaults.minimizeToTray,
    closeToTray: typeof source.closeToTray === 'boolean' ? source.closeToTray : defaults.closeToTray,
    ramGuard,
    watchdog,
    notifications,
    accounts,
    windowBounds,
    streamFarm: normalizeStreamFarmConfig(source.streamFarm, ACCOUNT_SLOTS.map((slot) => slot.id)),
    gameAutomation: normalizeGameAutomation(source.gameAutomation),
  };
}

function createConfigStore(dataDir = resolveAppDataDir()) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'client-config.json');
  const legacyConfigPath = path.join(dataDir, 'config.json');

  function readJsonIfExists(filePath) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!(error instanceof SyntaxError)) throw error;
      const backupPath = `${filePath}.corrupt-${Date.now()}`;
      fs.renameSync(filePath, backupPath);
      console.warn(`[Config] Invalid JSON in ${path.basename(filePath)} was moved to ${backupPath}:`, error);
      return null;
    }
  }

  function save(config) {
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, configPath);
    current = config;
    return structuredClone(current);
  }

  let current = (() => {
    const stored = readJsonIfExists(configPath);
    if (stored) return normalizeClientConfig(stored);
    const legacy = readJsonIfExists(legacyConfigPath);
    return normalizeClientConfig({}, legacy);
  })();

  return {
    dataDir,
    configPath,
    peek() {
      return current;
    },
    get() {
      return structuredClone(current);
    },
    update(partial = {}) {
      if (partial && partial.gameUrl !== undefined && !isValidGameUrl(String(partial.gameUrl))) {
        throw new Error('Enter a valid game URL starting with https:// or http://.');
      }
      const patch = partial && typeof partial === 'object' ? partial : {};
      const merged = {
        ...current,
        ...patch,
        windowBounds: {
          ...current.windowBounds,
          ...(patch.windowBounds && typeof patch.windowBounds === 'object' ? patch.windowBounds : {}),
        },
        ramGuard: {
          ...current.ramGuard,
          ...(patch.ramGuard && typeof patch.ramGuard === 'object' ? patch.ramGuard : {}),
        },
        watchdog: {
          ...current.watchdog,
          ...(patch.watchdog && typeof patch.watchdog === 'object' ? patch.watchdog : {}),
        },
        notifications: {
          ...current.notifications,
          ...(patch.notifications && typeof patch.notifications === 'object' ? patch.notifications : {}),
        },
      };

      const hasProfile = patch.performanceProfile !== undefined;
      const hasLowRam = patch.lowRamMode !== undefined;
      if (hasProfile && !hasLowRam) {
        const nextProfile = VALID_PERFORMANCE_PROFILES.includes(patch.performanceProfile)
          ? patch.performanceProfile
          : current.performanceProfile;
        merged.performanceProfile = nextProfile;
        merged.lowRamMode = nextProfile !== 'performance';
      } else if (hasLowRam && !hasProfile) {
        const nextLowRam = typeof patch.lowRamMode === 'boolean' ? patch.lowRamMode : current.lowRamMode;
        merged.lowRamMode = nextLowRam;
        merged.performanceProfile = nextLowRam ? 'balanced' : 'performance';
      } else if (hasProfile && hasLowRam) {
        const nextProfile = VALID_PERFORMANCE_PROFILES.includes(patch.performanceProfile)
          ? patch.performanceProfile
          : (patch.lowRamMode === false ? 'performance' : 'balanced');
        merged.performanceProfile = nextProfile;
        merged.lowRamMode = nextProfile !== 'performance';
      }

      if (merged.performanceProfile !== current.performanceProfile) {
        if (patch.unfocusedFpsCap === undefined) delete merged.unfocusedFpsCap;
        if (patch.farmFpsCap === undefined) delete merged.farmFpsCap;
        if (patch.motionMode === undefined && !(merged.performanceProfile === 'ultra-eco' && current.motionMode === 'off')) {
          delete merged.motionMode;
        }
      }

      return save(normalizeClientConfig(merged));
    },
    reset() {
      // Preserve per-account automation and purchase history across display resets.
      return save(normalizeClientConfig({
        windowBounds: current.windowBounds, streamFarm: current.streamFarm, gameAutomation: current.gameAutomation,
      }));
    },
  };
}

module.exports = {
  APP_SLUG,
  DEFAULT_GAME_URL,
  ACCOUNT_SLOTS,
  ACCOUNT_IDS,
  VALID_THEMES,
  VALID_MOTION_MODES,
  VALID_HERO_CYCLES,
  VALID_PERFORMANCE_PROFILES,
  VALID_GRID_LAYOUTS,
  VALID_RAM_GUARD_ACTIONS,
  resolveAppDataDir,
  isValidGameUrl,
  defaultClientConfig,
  normalizeClientConfig,
  createConfigStore,
};
