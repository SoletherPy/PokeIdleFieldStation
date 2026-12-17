'use strict';

// Per-channel balance time series for Stream Farm. Stores compact [atMs, balance, spentOffset]
// tuples in a 7-day ring buffer, compensates post-redemption balance drops so redemptions never
// skew earn rates negative or zero, computes rolling pts/h and "counted" status, and detects
// platform-wide rate drops in Lite mode. Pure Node CommonJS module (node:fs, node:path only).

const fs = require('node:fs');
const path = require('node:path');

const HISTORY_FILE = 'stream-farm-history.json';
const SAMPLE_INTERVAL_MS = 5 * 60_000;
const RETENTION_MS = 7 * 24 * 3_600_000;
const MAX_SAMPLES_PER_CHANNEL = 2016;
const MAX_CHANNELS_PER_PLATFORM = 60;
const RATE_WINDOW_MS = 30 * 60_000;
const COUNTED_WARMUP_MS = 12 * 60_000;
const RATE_DROP_FALLBACK_MS = 25 * 60_000;
const STALE_BALANCE_MAX_AGE_MS = 60 * 60_000;

const CHANGE_SAMPLE_MIN_INTERVAL_MS = 60_000;
const MIN_RATE_SPAN_MS = 4 * 60_000;
const MIN_COUNTED_SPAN_MS = 8 * 60_000;
const MAX_STEP_GAIN = 600;

function cleanKey(value) {
  return String(value ?? '').trim();
}

function cleanPlatform(value) {
  return String(value ?? '').trim().toLowerCase();
}

function cleanLogin(value) {
  return String(value ?? '').trim().toLowerCase();
}

function sanitizeSamples(rawSamples, cutoff = -Infinity) {
  if (!Array.isArray(rawSamples)) return [];
  const cleaned = [];
  let sorted = true;
  let prevAt = -Infinity;
  for (const item of rawSamples) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const at = Number(item[0]);
    const balance = Number(item[1]);
    if (!Number.isFinite(at) || !Number.isFinite(balance)) continue;
    const roundedAt = Math.round(at);
    if (roundedAt < cutoff) continue;
    const roundedBalance = Math.round(balance);
    const spentOffset = Math.max(0, Math.round(Number(item[2]) || 0));
    if (roundedAt < prevAt) sorted = false;
    prevAt = roundedAt;
    cleaned.push([roundedAt, roundedBalance, spentOffset]);
  }
  if (!sorted) {
    cleaned.sort((left, right) => left[0] - right[0]);
  }
  if (cleaned.length > MAX_SAMPLES_PER_CHANNEL) {
    return cleaned.slice(cleaned.length - MAX_SAMPLES_PER_CHANNEL);
  }
  return cleaned;
}

function enforceChannelCap(platformMap, protectedLogin = null) {
  const keys = Object.keys(platformMap);
  if (keys.length <= MAX_CHANNELS_PER_PLATFORM) return false;
  const entries = keys.map((login) => {
    const entry = platformMap[login];
    const lastSampleAt = entry?.samples?.length ? entry.samples[entry.samples.length - 1][0] : 0;
    const updatedAt = Math.max(Number(entry?.updatedAt) || 0, lastSampleAt);
    return { login, updatedAt };
  });
  entries.sort((left, right) => left.updatedAt - right.updatedAt);
  let evicted = false;
  let excess = keys.length - MAX_CHANNELS_PER_PLATFORM;
  for (const candidate of entries) {
    if (excess <= 0) break;
    if (candidate.login === protectedLogin) continue;
    delete platformMap[candidate.login];
    evicted = true;
    excess -= 1;
  }
  return evicted;
}

function createBalanceHistory({
  dataDir = null,
  saveDebounceMs = 15_000,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const historyPath = dataDir ? path.join(dataDir, HISTORY_FILE) : null;
  const debounceMs = Math.max(0, Number.isFinite(Number(saveDebounceMs)) ? Math.round(Number(saveDebounceMs)) : 15_000);
  let saveTimer = null;
  let asyncSaveInFlight = false;
  let asyncSaveQueued = false;
  let disposed = false;
  let dirty = false;
  let writeGeneration = 0;
  let tmpCounter = 0;

  const store = loadStore();

  function loadStore() {
    const empty = { version: 1, channels: {} };
    if (!historyPath) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      const rawChannels = parsed && typeof parsed === 'object'
        ? (parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : null)
        : null;
      if (!rawChannels) return empty;
      const cutoff = Math.round(Number(now()) || 0) - RETENTION_MS;
      const channels = {};
      for (const [rawSlot, rawPlatforms] of Object.entries(rawChannels)) {
        const slot = cleanKey(rawSlot);
        if (!slot || !rawPlatforms || typeof rawPlatforms !== 'object') continue;
        for (const [rawPlat, rawLogins] of Object.entries(rawPlatforms)) {
          const plat = cleanPlatform(rawPlat);
          if (!plat || !rawLogins || typeof rawLogins !== 'object') continue;
          const platformMap = {};
          for (const [rawLogin, rawEntry] of Object.entries(rawLogins)) {
            const login = cleanLogin(rawLogin);
            if (!login) continue;
            const rawSamples = Array.isArray(rawEntry)
              ? rawEntry
              : (rawEntry && typeof rawEntry === 'object' ? rawEntry.samples : null);
            const samples = sanitizeSamples(rawSamples, cutoff);
            const pendingSpend = !Array.isArray(rawEntry) && rawEntry && typeof rawEntry === 'object'
              ? Math.max(0, Math.round(Number(rawEntry.pendingSpend) || 0))
              : 0;
            const pendingSpendAt = !Array.isArray(rawEntry) && rawEntry && typeof rawEntry === 'object'
              ? Math.max(0, Math.round(Number(rawEntry.pendingSpendAt) || 0))
              : 0;
            if (!samples.length && !pendingSpend) continue;
            const lastAt = samples.length ? samples[samples.length - 1][0] : 0;
            const updatedAt = !Array.isArray(rawEntry) && rawEntry && typeof rawEntry === 'object'
              ? Math.max(lastAt, Math.round(Number(rawEntry.updatedAt) || 0))
              : lastAt;
            platformMap[login] = {
              samples,
              pendingSpend,
              pendingSpendAt,
              updatedAt,
            };
          }
          enforceChannelCap(platformMap);
          if (Object.keys(platformMap).length) {
            channels[slot] ??= {};
            channels[slot][plat] = platformMap;
          }
        }
      }
      return { version: 1, channels };
    } catch {
      return empty;
    }
  }

  function nextTmpPath() {
    tmpCounter += 1;
    return `${historyPath}.${process.pid}.${tmpCounter}.tmp`;
  }

  async function flushAsync() {
    if (!historyPath || disposed) return;
    if (asyncSaveInFlight) {
      asyncSaveQueued = true;
      return;
    }
    asyncSaveInFlight = true;
    const generation = writeGeneration;
    const payload = `${JSON.stringify(store)}\n`;
    const tmp = nextTmpPath();
    try {
      await fs.promises.mkdir(path.dirname(historyPath), { recursive: true });
      await fs.promises.writeFile(tmp, payload, 'utf8');
      if (!disposed && generation === writeGeneration) {
        await fs.promises.rename(tmp, historyPath);
        if (generation === writeGeneration) dirty = false;
      } else {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      logger.warn?.('[Stream Farm] Could not save balance history:', error);
    } finally {
      asyncSaveInFlight = false;
      if (asyncSaveQueued && !disposed) {
        asyncSaveQueued = false;
        void flushAsync();
      }
    }
  }

  function scheduleSave() {
    dirty = true;
    if (!historyPath || saveTimer || disposed) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushAsync();
    }, debounceMs);
    saveTimer.unref?.();
  }

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    asyncSaveQueued = false;
    if (!historyPath) {
      dirty = false;
      return;
    }
    writeGeneration += 1;
    const tmp = nextTmpPath();
    try {
      fs.mkdirSync(path.dirname(historyPath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(store)}\n`, 'utf8');
      fs.renameSync(tmp, historyPath);
      dirty = false;
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      logger.warn?.('[Stream Farm] Could not save balance history:', error);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    asyncSaveQueued = false;
    if (dirty) {
      flush();
    }
  }

  function platformMapFor(slotId, platform, { create = false } = {}) {
    const slot = cleanKey(slotId);
    const plat = cleanPlatform(platform);
    if (!slot || !plat) return null;
    if (!create) return store.channels[slot]?.[plat] ?? null;
    store.channels[slot] ??= {};
    store.channels[slot][plat] ??= {};
    return store.channels[slot][plat];
  }

  function pruneEntrySamples(entry, currentAt) {
    const samples = entry.samples;
    if (!samples.length) return false;
    const cutoff = currentAt - RETENTION_MS;
    let dropCount = 0;
    while (dropCount < samples.length && samples[dropCount][0] < cutoff) {
      dropCount += 1;
    }
    let mutated = false;
    if (dropCount > 0) {
      samples.splice(0, dropCount);
      mutated = true;
    }
    if (samples.length > MAX_SAMPLES_PER_CHANNEL) {
      samples.splice(0, samples.length - MAX_SAMPLES_PER_CHANNEL);
      mutated = true;
    }
    return mutated;
  }

  function recordBalance(slotId, platform, login, balance, at = now(), { force = false } = {}) {
    const channel = cleanLogin(login);
    if (!channel || typeof balance !== 'number' || !Number.isFinite(balance)) return false;
    const platformMap = platformMapFor(slotId, platform, { create: true });
    if (!platformMap) return false;

    const sampleAt = Number.isFinite(Number(at)) ? Math.round(Number(at)) : Math.round(now());
    const roundedBalance = Math.round(balance);

    let entry = platformMap[channel];
    let created = false;
    if (!entry) {
      entry = {
        samples: [],
        pendingSpend: 0,
        pendingSpendAt: 0,
        updatedAt: sampleAt,
      };
      platformMap[channel] = entry;
      created = true;
    }

    let mutated = pruneEntrySamples(entry, sampleAt);
    const samples = entry.samples;

    if (entry.pendingSpend > 0 && entry.pendingSpendAt > 0 && (sampleAt - entry.pendingSpendAt) > STALE_BALANCE_MAX_AGE_MS) {
      entry.pendingSpend = 0;
      entry.pendingSpendAt = 0;
      mutated = true;
    }

    let recorded = false;
    if (samples.length === 0) {
      // Without a prior baseline sample there is no pre-spend balance to diff against.
      entry.pendingSpend = 0;
      entry.pendingSpendAt = 0;
      samples.push([sampleAt, roundedBalance, 0]);
      recorded = true;
    } else {
      const last = samples[samples.length - 1];
      const lastAt = last[0];
      const lastBalance = last[1];
      const elapsed = sampleAt - lastAt;
      const balanceChanged = roundedBalance !== lastBalance;
      const hasPendingSpend = entry.pendingSpend > 0;

      const shouldRecord = (
        force === true ||
        elapsed >= SAMPLE_INTERVAL_MS ||
        (balanceChanged && elapsed >= CHANGE_SAMPLE_MIN_INTERVAL_MS) ||
        (balanceChanged && hasPendingSpend)
      );

      if (shouldRecord) {
        const shouldFoldSpend = hasPendingSpend && (balanceChanged || elapsed >= CHANGE_SAMPLE_MIN_INTERVAL_MS);
        const spentOffset = shouldFoldSpend ? entry.pendingSpend : 0;
        if (shouldFoldSpend) {
          entry.pendingSpend = 0;
          entry.pendingSpendAt = 0;
        }

        if (balanceChanged && hasPendingSpend && sampleAt <= lastAt) {
          samples.push([lastAt, roundedBalance, spentOffset]);
        } else {
          samples.push([sampleAt, roundedBalance, spentOffset]);
          if (sampleAt < lastAt) {
            samples.sort((left, right) => left[0] - right[0]);
          }
        }

        if (samples.length > MAX_SAMPLES_PER_CHANNEL) {
          samples.splice(0, samples.length - MAX_SAMPLES_PER_CHANNEL);
        }
        recorded = true;
      }
    }

    entry.updatedAt = Math.max(entry.updatedAt || 0, sampleAt);
    const evicted = created ? enforceChannelCap(platformMap, channel) : false;

    if (recorded || mutated || evicted) {
      scheduleSave();
    }
    return recorded;
  }

  function recordSpend(slotId, platform, login, cost, at = now()) {
    const channel = cleanLogin(login);
    const amount = Math.max(0, Math.round(Number(cost) || 0));
    if (!channel || amount <= 0) return false;
    const platformMap = platformMapFor(slotId, platform, { create: true });
    if (!platformMap) return false;

    const spendAt = Number.isFinite(Number(at)) ? Math.round(Number(at)) : Math.round(now());
    let entry = platformMap[channel];
    let created = false;
    if (!entry) {
      entry = {
        samples: [],
        pendingSpend: 0,
        pendingSpendAt: 0,
        updatedAt: spendAt,
      };
      platformMap[channel] = entry;
      created = true;
    }

    if (entry.pendingSpend > 0 && entry.pendingSpendAt > 0 && (spendAt - entry.pendingSpendAt) > STALE_BALANCE_MAX_AGE_MS) {
      entry.pendingSpend = 0;
    }
    entry.pendingSpend = (entry.pendingSpend || 0) + amount;
    entry.pendingSpendAt = spendAt;
    entry.updatedAt = Math.max(entry.updatedAt || 0, spendAt);

    if (created) {
      enforceChannelCap(platformMap, channel);
    }
    scheduleSave();
    return true;
  }

  function getSamples(slotId, platform, login) {
    const channel = cleanLogin(login);
    if (!channel) return [];
    const platformMap = platformMapFor(slotId, platform);
    const entry = platformMap?.[channel];
    if (!entry || !Array.isArray(entry.samples)) return [];
    return entry.samples.map(([at, balance, spentOffset = 0]) => [at, balance, spentOffset]);
  }

  function findMostRecentBefore(samples, thresholdAt) {
    for (let i = samples.length - 1; i >= 0; i -= 1) {
      if (samples[i][0] < thresholdAt) return samples[i];
    }
    return null;
  }

  function getChannelMetrics(
    slotId,
    platform,
    login,
    { now: currentNow = now(), watchingSince = null, windowMs = RATE_WINDOW_MS } = {},
  ) {
    const empty = {
      ptsPerHour: null,
      counted: null,
      gainedWindow: 0,
      spanMs: 0,
      sampleCount: 0,
      lastBalance: null,
      lastAt: null,
    };
    const channel = cleanLogin(login);
    if (!channel) return empty;
    const platformMap = platformMapFor(slotId, platform);
    const entry = platformMap?.[channel];
    if (!entry || !entry.samples.length) return empty;

    const evalNow = Number.isFinite(Number(currentNow)) ? Math.round(Number(currentNow)) : Math.round(now());
    const evalWindowMs = Math.max(0, Number.isFinite(Number(windowMs)) ? Math.round(Number(windowMs)) : RATE_WINDOW_MS);
    const rawWatchAt = watchingSince == null ? NaN : Number(watchingSince);
    const watchAt = Number.isFinite(rawWatchAt) && rawWatchAt > 0 ? Math.round(rawWatchAt) : null;

    const eligible = entry.samples.filter((sample) => sample[0] <= evalNow);
    if (!eligible.length) return empty;

    const latestOverall = eligible[eligible.length - 1];
    const lastBalance = latestOverall[1];
    const lastAt = latestOverall[0];

    const windowStart = evalNow - evalWindowMs;
    const minBaselineAt = Math.max(
      windowStart - SAMPLE_INTERVAL_MS * 2,
      watchAt !== null ? watchAt - SAMPLE_INTERVAL_MS : -Infinity,
    );

    let windowSamples;
    if (watchAt !== null && watchAt > windowStart) {
      const inSession = eligible.filter((sample) => sample[0] >= watchAt);
      if (inSession.length > 0) {
        const baseline = findMostRecentBefore(eligible, watchAt);
        windowSamples = baseline && baseline[0] >= minBaselineAt
          ? [baseline, ...inSession]
          : inSession;
      } else {
        windowSamples = [];
      }
    } else {
      const inWindow = eligible.filter((sample) => sample[0] >= windowStart);
      if (inWindow.length > 0 && inWindow[0][0] > windowStart) {
        const baseline = findMostRecentBefore(eligible, windowStart);
        windowSamples = baseline && baseline[0] >= minBaselineAt
          ? [baseline, ...inWindow]
          : inWindow;
      } else {
        windowSamples = inWindow;
      }
    }

    let gainedWindow = 0;
    for (let i = 1; i < windowSamples.length; i += 1) {
      const prev = windowSamples[i - 1];
      const curr = windowSamples[i];
      if (watchAt !== null && curr[0] < watchAt) continue;
      const effectiveDelta = (curr[1] - prev[1]) + (curr[2] || 0);
      if (effectiveDelta > 0 && effectiveDelta <= MAX_STEP_GAIN) {
        gainedWindow += effectiveDelta;
      }
    }

    const sampleCount = windowSamples.length;
    const spanMs = sampleCount >= 2
      ? Math.max(0, windowSamples[sampleCount - 1][0] - windowSamples[0][0])
      : 0;
    const ptsPerHour = spanMs >= MIN_RATE_SPAN_MS
      ? Math.round((gainedWindow * 3_600_000) / spanMs)
      : null;

    let counted = null;
    if (watchAt !== null && (evalNow - watchAt) >= COUNTED_WARMUP_MS && spanMs >= MIN_COUNTED_SPAN_MS) {
      counted = gainedWindow > 0;
    }

    return {
      ptsPerHour,
      counted,
      gainedWindow,
      spanMs,
      sampleCount,
      lastBalance,
      lastAt,
    };
  }

  function shouldTriggerRateDropFallback(slotId, platform, watchedStreams, { now: currentNow = now() } = {}) {
    if (!Array.isArray(watchedStreams) || !watchedStreams.length) return false;
    const evalNow = Number.isFinite(Number(currentNow)) ? Math.round(Number(currentNow)) : Math.round(now());
    const qualifying = watchedStreams.filter((stream) => {
      if (!stream || stream.live !== true || !cleanLogin(stream.login)) return false;
      const watchAt = Number(stream.watchingSince);
      return Number.isFinite(watchAt) && watchAt > 0 && (evalNow - watchAt) >= RATE_DROP_FALLBACK_MS;
    });
    if (!qualifying.length) return false;
    return qualifying.every((stream) => (
      getChannelMetrics(slotId, platform, stream.login, {
        now: evalNow,
        watchingSince: stream.watchingSince,
        windowMs: RATE_DROP_FALLBACK_MS,
      }).counted === false
    ));
  }

  return {
    recordBalance,
    recordSpend,
    getChannelMetrics,
    shouldTriggerRateDropFallback,
    getSamples,
    flush,
    dispose,
  };
}

module.exports = {
  HISTORY_FILE,
  SAMPLE_INTERVAL_MS,
  RETENTION_MS,
  MAX_SAMPLES_PER_CHANNEL,
  MAX_CHANNELS_PER_PLATFORM,
  RATE_WINDOW_MS,
  COUNTED_WARMUP_MS,
  RATE_DROP_FALLBACK_MS,
  STALE_BALANCE_MAX_AGE_MS,
  createBalanceHistory,
};
