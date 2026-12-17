'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CATALOG_CACHE_FILENAME = 'catalog-cache.json';
const DEFAULT_LIVE_CACHE_TTL_MS = 15 * 60_000;
const MAX_INTERNED_WELCOMES = 8;

const SHARED_WORLD_RULE_KEYS = Object.freeze([
  'typeChart',
  'zoneTypeAmplification',
  'wildHpMultiplier',
  'wildDamageMultiplier',
  'boostTypes',
  'ballCatalog',
  'captureRules',
  'shinyRate',
  'shinyLooks',
  'bikes',
]);

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i], seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key], seen);
    }
  }
  return Object.freeze(value);
}

function canUseCachedCatalog(entry, expectedVersion = undefined, now = Date.now(), options = {}) {
  if (!entry || typeof entry !== 'object') return false;
  if (!Array.isArray(entry.species) || entry.species.length === 0) return false;
  const version = typeof entry.version === 'string' ? entry.version.trim() : '';
  if (!version) return false;

  if (expectedVersion !== undefined && expectedVersion !== null) {
    if (version !== String(expectedVersion)) return false;
  }

  if (version === 'live') {
    const liveTtlMs = Number.isFinite(Number(options?.liveTtlMs)) && Number(options.liveTtlMs) >= 0
      ? Number(options.liveTtlMs)
      : DEFAULT_LIVE_CACHE_TTL_MS;
    const savedAt = Number(entry.savedAt);
    if (!Number.isFinite(savedAt) || savedAt <= 0) return false;
    if (now < savedAt) return false;
    return (now - savedAt) <= liveTtlMs;
  }

  return true;
}

function loadCatalogCache(filePath, options = {}) {
  const fsImpl = options.fs || fs;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  try {
    const raw = fsImpl.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!canUseCachedCatalog(parsed, options.expectedVersion, now, options)) {
      return null;
    }
    return {
      version: String(parsed.version),
      savedAt: Number(parsed.savedAt) || 0,
      species: parsed.species,
      items: Array.isArray(parsed.items) ? parsed.items : null,
    };
  } catch {
    return null;
  }
}

function saveCatalogCache(filePath, payload, options = {}) {
  if (!filePath || !payload || !Array.isArray(payload.species) || payload.species.length === 0) {
    return false;
  }
  const fsImpl = options.fs || fs;
  const now = typeof options === 'number'
    ? options
    : (Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now());
  const version = typeof payload.version === 'string' && payload.version.trim()
    ? payload.version.trim()
    : 'live';
  const record = {
    version,
    savedAt: Number.isFinite(Number(payload.savedAt)) ? Number(payload.savedAt) : now,
    species: payload.species,
    ...(Array.isArray(payload.items) && payload.items.length > 0 ? { items: payload.items } : {}),
  };

  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fsImpl.writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, 'utf8');
  fsImpl.renameSync(tmpPath, filePath);
  return true;
}

function pickSharedWorldRules(worldRules = {}) {
  const shared = {};
  for (const key of SHARED_WORLD_RULE_KEYS) {
    if (worldRules && Object.prototype.hasOwnProperty.call(worldRules, key)) {
      shared[key] = worldRules[key];
    }
  }
  return shared;
}

function createWelcomeInterner({ maxEntries = MAX_INTERNED_WELCOMES } = {}) {
  const entries = new Map();

  function intern(rawWelcome) {
    const zones = Array.isArray(rawWelcome?.zones) ? rawWelcome.zones : [];
    const worldRules = pickSharedWorldRules(rawWelcome?.worldRules || {});
    const signature = JSON.stringify({ zones, worldRules });

    const existing = entries.get(signature);
    if (existing) {
      // Refresh LRU order.
      entries.delete(signature);
      entries.set(signature, existing);
      return existing;
    }

    const baseWelcome = deepFreeze({
      zones,
      worldRules,
    });
    const record = Object.freeze({
      signature,
      zones: baseWelcome.zones,
      worldRules: baseWelcome.worldRules,
    });

    entries.set(signature, record);
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      entries.delete(oldestKey);
    }
    return record;
  }

  return {
    intern,
    internWelcome: intern,
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

function createSlotCatalogView(baseWelcome, ownItems = []) {
  const zones = Array.isArray(baseWelcome?.zones) ? baseWelcome.zones : [];
  const baseRules = baseWelcome?.worldRules && typeof baseWelcome.worldRules === 'object'
    ? baseWelcome.worldRules
    : {};
  const ownItemCatalog = Array.isArray(ownItems) ? ownItems : [];
  return {
    zones,
    worldRules: {
      ...baseRules,
      ownItemCatalog,
      itemCatalog: [],
      itemPrices: {},
      baseItemCatalogLoaded: false,
    },
  };
}

module.exports = {
  CATALOG_CACHE_FILENAME,
  DEFAULT_LIVE_CACHE_TTL_MS,
  SHARED_WORLD_RULE_KEYS,
  deepFreeze,
  canUseCachedCatalog,
  loadCatalogCache,
  saveCatalogCache,
  createWelcomeInterner,
  createSlotCatalogView,
};
