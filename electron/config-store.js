'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeStreamFarmConfig } = require('./stream-farm/planner');

const APP_SLUG = 'PokeIdleFarmManager';
const DEFAULT_GAME_URL = 'https://pokeidle.io/app';

const ACCOUNT_SLOTS = Object.freeze([
  { id: 'main', name: 'Main', role: 'Main account' },
  { id: 'farm-1', name: 'Farm 1', role: 'Farm account 1' },
  { id: 'farm-2', name: 'Farm 2', role: 'Farm account 2' },
  { id: 'farm-3', name: 'Farm 3', role: 'Farm account 3' },
]);

const ACCOUNT_IDS = Object.freeze(ACCOUNT_SLOTS.map((slot) => slot.id));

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

function defaultClientConfig() {
  return {
    gameUrl: DEFAULT_GAME_URL,
    autoStartAll: false,
    lowRamMode: true,
    farmFpsCap: 15,
    muteFarmsByDefault: true,
    mutedBySlot: {},
    accounts: ACCOUNT_SLOTS.map((slot) => ({ ...slot })),
    windowBounds: { width: 1440, height: 900 },
    streamFarm: normalizeStreamFarmConfig({}, ACCOUNT_SLOTS.map((slot) => slot.id)),
  };
}

function clampInt(value, min, max, fallback) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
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
  if (Number.isFinite(Number(boundsSource.x)) && Number.isFinite(Number(boundsSource.y))) {
    windowBounds.x = Math.round(Number(boundsSource.x));
    windowBounds.y = Math.round(Number(boundsSource.y));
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

  return {
    gameUrl,
    autoStartAll: typeof source.autoStartAll === 'boolean' ? source.autoStartAll : defaults.autoStartAll,
    lowRamMode: typeof source.lowRamMode === 'boolean' ? source.lowRamMode : defaults.lowRamMode,
    farmFpsCap: clampInt(source.farmFpsCap, 5, 60, defaults.farmFpsCap),
    muteFarmsByDefault: typeof source.muteFarmsByDefault === 'boolean' ? source.muteFarmsByDefault : defaults.muteFarmsByDefault,
    mutedBySlot,
    accounts,
    windowBounds,
    streamFarm: normalizeStreamFarmConfig(source.streamFarm, ACCOUNT_SLOTS.map((slot) => slot.id)),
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
      const merged = {
        ...current,
        ...(partial && typeof partial === 'object' ? partial : {}),
        windowBounds: {
          ...current.windowBounds,
          ...(partial?.windowBounds && typeof partial.windowBounds === 'object' ? partial.windowBounds : {}),
        },
      };
      return save(normalizeClientConfig(merged));
    },
    reset() {
      // Stream farm choices are account automation, not display settings; keep them.
      return save(normalizeClientConfig({ windowBounds: current.windowBounds, streamFarm: current.streamFarm }));
    },
  };
}

module.exports = {
  APP_SLUG,
  DEFAULT_GAME_URL,
  ACCOUNT_SLOTS,
  ACCOUNT_IDS,
  resolveAppDataDir,
  isValidGameUrl,
  defaultClientConfig,
  normalizeClientConfig,
  createConfigStore,
};
