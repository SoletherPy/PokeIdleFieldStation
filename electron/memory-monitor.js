'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');

const HISTORY_RING_CAPACITY = 40;
const MIN_WATCHDOG_CHECKS = 3;
const WATCHDOG_DAILY_CAP = 6;
const WATCHDOG_DAY_MS = 24 * 60 * 60_000;
const DEFAULT_BACKGROUND_POLL_MS = 45_000;
const MIN_BACKGROUND_POLL_MS = 30_000;
const MAX_BACKGROUND_POLL_MS = 60_000;

function collectFramePids(wc, onPid) {
  if (!wc) return;
  try {
    if (wc.isDestroyed?.()) return;
    const mainPid = wc.getOSProcessId?.();
    if (mainPid) onPid(mainPid);
    for (const frame of wc.mainFrame?.framesInSubtree ?? []) {
      const subPid = frame?.osProcessId;
      if (subPid) onPid(subPid);
    }
  } catch {
    // Ignore views destroyed mid-collection.
  }
}

function classifyNonAttributionRole(proc, shellPid) {
  if (shellPid && proc?.pid === shellPid) return 'shell';
  const type = String(proc?.type || '');
  if (type === 'Browser') return 'main';
  if (type === 'GPU') return 'gpu';
  if (type === 'Utility') {
    const service = `${proc?.serviceName || ''} ${proc?.name || ''}`.toLowerCase();
    if (service.includes('network')) return 'network';
    return 'utility';
  }
  return type ? type.toLowerCase() : 'utility';
}

function collectProcessBreakdown({
  app,
  ACCOUNT_IDS = [],
  slots = null,
  streamFarm = null,
  mainWindow = null,
  now = Date.now,
} = {}) {
  const collectedAt = typeof now === 'function' ? now() : Number(now) || Date.now();
  const bySlot = Object.fromEntries(ACCOUNT_IDS.map((id) => [id, 0]));
  const byStream = Object.fromEntries(ACCOUNT_IDS.map((id) => [id, {}]));

  const pidToSlot = new Map();
  const pidToStream = new Map();

  if (slots && typeof slots.entries === 'function') {
    for (const [slotId, runtime] of slots.entries()) {
      if (!(slotId in bySlot)) bySlot[slotId] = 0;
      if (runtime?.view?.webContents && !runtime.view.webContents.isDestroyed?.()) {
        const pid = runtime.view.webContents.getOSProcessId?.() || null;
        runtime.pid = pid;
        collectFramePids(runtime.view.webContents, (p) => {
          if (!pidToSlot.has(p)) pidToSlot.set(p, slotId);
        });
      } else if (runtime) {
        runtime.pid = null;
      }
    }
  }

  for (const entry of streamFarm?.listWebContents?.() ?? []) {
    if (!entry?.webContents) continue;
    const target = {
      slotId: entry.slotId, platform: entry.platform || 'unknown',
      mode: entry.viewer ? 'viewer' : entry.broker ? 'broker' : 'lite',
    };
    if (target.slotId && !byStream[target.slotId]) byStream[target.slotId] = {};
    if (target.slotId && target.platform && byStream[target.slotId][target.platform] === undefined) {
      byStream[target.slotId][target.platform] = 0;
    }
    collectFramePids(entry.webContents, (p) => {
      if (!pidToStream.has(p)) pidToStream.set(p, target);
    });
  }

  let shellPid = null;
  try {
    if (mainWindow && !mainWindow.isDestroyed?.() && mainWindow.webContents && !mainWindow.webContents.isDestroyed?.()) {
      shellPid = mainWindow.webContents.getOSProcessId?.() || null;
    }
  } catch {
    shellPid = null;
  }

  // A missing subprocess reading makes its subtotal incomplete. Preserve
  // measured zeroes and keep the other categories independently usable.
  const add = (sum, n) => sum == null || n == null ? null : sum + n;
  const toMB = kb => kb == null ? null : Math.round(kb / 1024);
  let sharedKB = 0;
  let slotsKB = 0;
  let streamsKB = 0;
  const processes = [];

  try {
    const metrics = app?.getAppMetrics?.() ?? [];
    for (const proc of metrics) {
      const { privateBytes, workingSetSize } = proc.memory ?? {};
      const kb = Number.isFinite(privateBytes) && privateBytes > 0 ? privateBytes
        : Number.isFinite(workingSetSize) && workingSetSize >= 0 ? workingSetSize
        : privateBytes === 0 ? 0 : null;
      const memoryMB = toMB(kb);
      const rawCpu = proc.cpu?.percentCPUUsage;
      const cpuPct = Number.isFinite(rawCpu) ? Math.round(rawCpu * 10) / 10 : null;

      const ownerSlot = pidToSlot.get(proc.pid) ?? null;
      const ownerStream = ownerSlot ? null : (pidToStream.get(proc.pid) ?? null);

      let role;
      let slotId = null;
      let platform = null;

      if (ownerSlot) {
        role = 'slot';
        slotId = ownerSlot;
        bySlot[ownerSlot] = add(bySlot[ownerSlot], memoryMB);
        slotsKB = add(slotsKB, kb);
      } else if (ownerStream) {
        role = 'stream';
        slotId = ownerStream.slotId ?? null;
        platform = ownerStream.platform ?? null;
        if (slotId) {
          byStream[slotId] ??= {};
          if (platform) {
            byStream[slotId][platform] = add(byStream[slotId][platform], memoryMB);
          }
        }
        streamsKB = add(streamsKB, kb);
      } else {
        role = classifyNonAttributionRole(proc, shellPid);
        sharedKB = add(sharedKB, kb);
      }

      processes.push({
        pid: proc.pid,
        type: proc.type || 'Unknown',
        role,
        slotId,
        platform,
        ...(ownerStream ? { mode: ownerStream.mode } : {}),
        memoryMB,
        cpuPct,
      });
    }
  } catch {
    // A partial enumeration cannot establish totals during shutdown.
    processes.length = 0;
  }
  if (!processes.length) {
    sharedKB = slotsKB = streamsKB = null;
    for (const id of pidToSlot.values()) bySlot[id] = null;
    for (const { slotId, platform } of pidToStream.values()) {
      if (slotId) byStream[slotId][platform] = null;
    }
  }

  return {
    collectedAt,
    totalMB: toMB(add(add(slotsKB, streamsKB), sharedKB)),
    sharedMB: toMB(sharedKB),
    slotsMB: toMB(slotsKB),
    streamsMB: toMB(streamsKB),
    bySlot,
    byStream,
    processes,
  };
}

function isCacheDirectoryName(name) {
  const lower = String(name || '').toLowerCase();
  return (
    lower === 'cache' ||
    lower === 'code cache' ||
    lower === 'gpucache' ||
    lower === 'dawncache' ||
    lower === 'dawngraphitecache' ||
    lower === 'dawnwebgpucache' ||
    lower === 'cachestorage' ||
    lower.endsWith('cache')
  );
}

async function walkDirBytes(dirPath, fsPromises, pathMod, inCacheDir = false) {
  let totalBytes = 0;
  let cacheBytes = 0;
  let entries;
  try {
    entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { totalBytes: 0, cacheBytes: 0 };
  }

  for (const entry of entries) {
    const fullPath = pathMod.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const childInCache = inCacheDir || isCacheDirectoryName(entry.name);
      const sub = await walkDirBytes(fullPath, fsPromises, pathMod, childInCache);
      totalBytes += sub.totalBytes;
      cacheBytes += sub.cacheBytes;
    } else if (entry.isFile()) {
      try {
        const stat = await fsPromises.stat(fullPath);
        const size = Number(stat?.size) || 0;
        totalBytes += size;
        if (inCacheDir) cacheBytes += size;
      } catch {
        // File vanished during walk.
      }
    }
  }
  return { totalBytes, cacheBytes };
}

async function getStorageUsage(dataDir, accountIds = [], fsImpl = defaultFs, pathImpl = defaultPath) {
  const fsPromises = fsImpl.promises;
  const bySlot = {};
  if (!dataDir || !fsPromises) {
    for (const slotId of accountIds) {
      bySlot[slotId] = { totalBytes: 0, cacheBytes: 0 };
    }
    return { dataDir: dataDir || '', totalBytes: 0, bySlot };
  }

  const rootTotals = await walkDirBytes(dataDir, fsPromises, pathImpl, false);
  for (const slotId of accountIds) {
    const partDir = pathImpl.join(dataDir, 'Partitions', `pokeidle-${slotId}`);
    bySlot[slotId] = await walkDirBytes(partDir, fsPromises, pathImpl, false);
  }

  const logsUsage = await walkDirBytes(pathImpl.join(dataDir, 'logs'), fsPromises, pathImpl, false);
  let telemetryBytes = 0;
  try {
    const st = await fsPromises.stat(pathImpl.join(dataDir, 'field-telemetry.json'));
    telemetryBytes = Number(st?.size) || 0;
  } catch {
    telemetryBytes = 0;
  }

  return {
    dataDir,
    totalBytes: rootTotals.totalBytes,
    bySlot,
    logsBytes: logsUsage.totalBytes,
    telemetryBytes,
  };
}

function createRamGuard({ onAction = null, logger = console, now = () => Date.now() } = {}) {
  let lastTriggeredAt = 0;

  function evaluate(snapshot, config = {}) {
    const guardCfg = config?.ramGuard && typeof config.ramGuard === 'object'
      ? config.ramGuard
      : (config || {});
    const action = ['notify', 'trim', 'hibernate-farms'].includes(guardCfg.action)
      ? guardCfg.action
      : 'notify';
    const thresholdMB = Math.max(512, Number(guardCfg.thresholdMB) || 2500);
    const totalMB = Number(snapshot?.totalMB) || 0;
    const cooldownMs = Math.max(0, (Number(guardCfg.cooldownSec) || 300) * 1000);

    if (guardCfg.enabled !== true) {
      return { triggered: false, reason: 'disabled', action, totalMB, thresholdMB };
    }
    if (totalMB < thresholdMB) {
      return { triggered: false, reason: 'below-threshold', action, totalMB, thresholdMB };
    }

    const currentNow = now();
    if (lastTriggeredAt > 0 && (currentNow - lastTriggeredAt) < cooldownMs) {
      return { triggered: false, reason: 'cooldown', action, totalMB, thresholdMB };
    }

    lastTriggeredAt = currentNow;
    try {
      onAction?.({ action, totalMB, thresholdMB, triggeredAt: currentNow, snapshot });
    } catch (error) {
      logger?.warn?.('[RAM Guard] Action handler failed:', error);
    }
    return { triggered: true, action, totalMB, thresholdMB };
  }

  return {
    evaluate,
    reset() {
      lastTriggeredAt = 0;
    },
    getState() {
      return { lastTriggeredAt };
    },
  };
}

function createWatchdog({
  canReloadSlot = () => true,
  onReload = null,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const slotStates = new Map();

  function getOrCreateSlotState(slotId) {
    let entry = slotStates.get(slotId);
    if (!entry) {
      entry = {
        breachStartAt: null,
        consecutiveChecks: 0,
        lastReloadAt: 0,
        reloadHistory: [],
      };
      slotStates.set(slotId, entry);
    }
    return entry;
  }

  function resetBreach(entry) {
    entry.breachStartAt = null;
    entry.consecutiveChecks = 0;
  }

  function evaluate({ slots, snapshot, config = {} } = {}) {
    const wdCfg = config?.watchdog && typeof config.watchdog === 'object'
      ? config.watchdog
      : (config || {});

    if (wdCfg.enabled !== true) {
      for (const entry of slotStates.values()) resetBreach(entry);
      return [];
    }
    if (!slots || typeof slots.entries !== 'function') return [];

    const maxSlotMB = Math.max(512, Number(wdCfg.maxSlotMB) || 1000);
    const sustainedMs = Math.max(60_000, (Number(wdCfg.sustainedSec) || 300) * 1000);
    const cooldownMs = Math.max(60 * 60_000, (Number(wdCfg.cooldownMin) || 60) * 60_000);
    const currentNow = now();
    const results = [];

    for (const [slotId, runtime] of slots.entries()) {
      const entry = getOrCreateSlotState(slotId);
      const isHidden = !runtime?.attached;
      const wc = runtime?.view?.webContents;
      const isAlive = Boolean(runtime?.view && wc && !wc.isDestroyed?.());
      const slotMB = Number(snapshot?.bySlot?.[slotId]) || 0;

      if (!isHidden || !isAlive || slotMB < maxSlotMB) {
        resetBreach(entry);
        continue;
      }

      if (entry.breachStartAt === null) {
        entry.breachStartAt = currentNow;
      }
      entry.consecutiveChecks += 1;

      if (entry.consecutiveChecks < MIN_WATCHDOG_CHECKS) {
        continue;
      }
      if ((currentNow - entry.breachStartAt) < sustainedMs) {
        continue;
      }
      if (!canReloadSlot(slotId, runtime)) {
        continue;
      }
      if (entry.lastReloadAt > 0 && (currentNow - entry.lastReloadAt) < cooldownMs) {
        continue;
      }

      entry.reloadHistory = entry.reloadHistory.filter((ts) => (currentNow - ts) < WATCHDOG_DAY_MS);
      if (entry.reloadHistory.length >= WATCHDOG_DAILY_CAP) {
        continue;
      }

      entry.lastReloadAt = currentNow;
      entry.reloadHistory.push(currentNow);
      resetBreach(entry);

      try {
        onReload?.(slotId, runtime, { slotMB, maxSlotMB, at: currentNow });
      } catch (error) {
        logger?.warn?.(`[Watchdog] Reload failed for ${slotId}:`, error);
      }

      results.push({
        slotId,
        slotMB,
        maxSlotMB,
        triggered: true,
        at: currentNow,
      });
    }

    return results;
  }

  return {
    evaluate,
    getSlotState(slotId) {
      const entry = slotStates.get(slotId);
      return entry
        ? {
            breachStartAt: entry.breachStartAt,
            consecutiveChecks: entry.consecutiveChecks,
            lastReloadAt: entry.lastReloadAt,
            reloadCount24h: entry.reloadHistory.length,
          }
        : null;
    },
    getState() {
      const out = {};
      for (const [slotId, entry] of slotStates.entries()) {
        out[slotId] = {
          breachStartAt: entry.breachStartAt,
          consecutiveChecks: entry.consecutiveChecks,
          lastReloadAt: entry.lastReloadAt,
          reloadCount24h: entry.reloadHistory.length,
        };
      }
      return out;
    },
    reset() {
      slotStates.clear();
    },
  };
}

async function trimMemory({
  slots = null,
  mainWindow = null,
  cdpPressure = true,
  collectSnapshot = null,
  delayMs = 150,
  logger = console,
} = {}) {
  const beforeSnap = typeof collectSnapshot === 'function' ? collectSnapshot() : null;
  const beforeMB = beforeSnap?.totalMB ?? null;
  const trimmed = [];

  try {
    if (mainWindow && !mainWindow.isDestroyed?.() && mainWindow.webContents && !mainWindow.webContents.isDestroyed?.()) {
      mainWindow.webContents.send?.('client:trim-memory');
      trimmed.push('shell');
    }
  } catch (error) {
    logger?.warn?.('[Memory] Failed to send trim-memory to shell:', error);
  }

  if (slots && typeof slots.entries === 'function') {
    for (const [slotId, runtime] of slots.entries()) {
      const wc = runtime?.view?.webContents;
      if (!runtime || runtime.attached || !wc || wc.isDestroyed?.()) continue;
      if (runtime.status === 'crashed' || runtime.status === 'failed') continue;
      try {
        wc.send?.('client:trim-memory');
        trimmed.push(slotId);
      } catch (error) {
        logger?.warn?.(`[Memory] Failed to send trim-memory to ${slotId}:`, error);
      }

      if (cdpPressure && wc.debugger && !wc.debugger.isAttached?.()) {
        let attachedHere = false;
        try {
          wc.debugger.attach?.('1.3');
          attachedHere = true;
          await Promise.resolve(
            wc.debugger.sendCommand?.('Memory.simulatePressureNotification', { level: 'critical' }),
          );
        } catch {
          // Ignore CDP pressure errors (view navigating/closing or unsupported).
        } finally {
          if (attachedHere) {
            try {
              if (wc.debugger.isAttached?.()) wc.debugger.detach?.();
            } catch {}
          }
        }
      }
    }
  }

  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const afterSnap = typeof collectSnapshot === 'function' ? collectSnapshot() : null;
  const afterMB = afterSnap?.totalMB ?? null;
  return {
    beforeMB,
    afterMB,
    freedMB: beforeMB == null || afterMB == null ? null : Math.max(0, beforeMB - afterMB),
    trimmed,
  };
}

function createMemoryMonitor({
  app,
  fs = defaultFs,
  path = defaultPath,
  ACCOUNT_IDS = [],
  slots = null,
  getStreamFarm = () => null,
  getMainWindow = () => null,
  getConfig = () => ({}),
  isWindowPresentable = () => true,
  onRamGuardAction = null,
  onWatchdogReload = null,
  canReloadSlot = () => true,
  logger = console,
  now = () => Date.now(),
  backgroundPollMs = DEFAULT_BACKGROUND_POLL_MS,
} = {}) {
  const history = [];
  let lastSnapshot = null;
  let backgroundTimer = null;

  const ramGuard = createRamGuard({
    onAction: onRamGuardAction,
    logger,
    now,
  });

  const watchdog = createWatchdog({
    canReloadSlot,
    onReload: onWatchdogReload,
    logger,
    now,
  });

  function collectMemorySnapshot() {
    const breakdown = collectProcessBreakdown({
      app,
      ACCOUNT_IDS,
      slots,
      streamFarm: getStreamFarm?.() ?? null,
      mainWindow: getMainWindow?.() ?? null,
      now,
    });

    history.push({
      t: breakdown.collectedAt,
      totalMB: breakdown.totalMB,
      slotsMB: breakdown.slotsMB,
      streamsMB: breakdown.streamsMB,
    });
    if (history.length > HISTORY_RING_CAPACITY) {
      history.splice(0, history.length - HISTORY_RING_CAPACITY);
    }

    lastSnapshot = {
      ...breakdown,
      history: history.map((sample) => ({ ...sample })),
    };
    return lastSnapshot;
  }

  function evaluatePolicies(snapshot = lastSnapshot || collectMemorySnapshot()) {
    const config = getConfig?.() || {};
    const guardResult = ramGuard.evaluate(snapshot, config);
    const watchdogResults = watchdog.evaluate({ slots, snapshot, config });
    return { guardResult, watchdogResults };
  }

  function getDiagnostics() {
    const snap = collectMemorySnapshot();
    return {
      ...snap,
      ramGuard: ramGuard.getState(),
      watchdog: watchdog.getState(),
    };
  }

  function runBackgroundTick() {
    const config = getConfig?.() || {};
    const guardEnabled = config?.ramGuard?.enabled === true;
    const watchdogEnabled = config?.watchdog?.enabled === true;
    if (!guardEnabled && !watchdogEnabled) {
      stopBackgroundPoll();
      return null;
    }
    if (isWindowPresentable?.()) {
      return null;
    }
    // Silent background sample: zero UI IPC broadcasts while hidden/minimized.
    const snap = collectMemorySnapshot();
    return evaluatePolicies(snap);
  }

  function startBackgroundPoll(customIntervalMs = backgroundPollMs) {
    if (backgroundTimer) return;
    const interval = Math.max(
      MIN_BACKGROUND_POLL_MS,
      Math.min(MAX_BACKGROUND_POLL_MS, Number(customIntervalMs) || DEFAULT_BACKGROUND_POLL_MS),
    );
    backgroundTimer = setInterval(runBackgroundTick, interval);
    backgroundTimer.unref?.();
  }

  function stopBackgroundPoll() {
    if (!backgroundTimer) return;
    clearInterval(backgroundTimer);
    backgroundTimer = null;
  }

  function syncBackgroundPoll(config = getConfig?.() || {}) {
    const needed = !isWindowPresentable?.() &&
      (config?.ramGuard?.enabled === true || config?.watchdog?.enabled === true);
    if (needed) startBackgroundPoll();
    else stopBackgroundPoll();
  }

  function getHistory() {
    return history.map((sample) => ({ ...sample }));
  }

  return {
    collectMemorySnapshot,
    getDiagnostics,
    getHistory,
    evaluatePolicies,
    ramGuard,
    watchdog,
    startBackgroundPoll,
    stopBackgroundPoll,
    syncBackgroundPoll,
    runBackgroundTick,
    getStorageUsage: (dataDir, accountIds = ACCOUNT_IDS) => getStorageUsage(dataDir, accountIds, fs, path),
    trimMemory: (opts = {}) => trimMemory({
      slots,
      mainWindow: getMainWindow?.() ?? null,
      collectSnapshot: collectMemorySnapshot,
      logger,
      ...opts,
    }),
  };
}

module.exports = {
  HISTORY_RING_CAPACITY,
  MIN_WATCHDOG_CHECKS,
  WATCHDOG_DAILY_CAP,
  collectProcessBreakdown,
  getStorageUsage,
  createRamGuard,
  createWatchdog,
  trimMemory,
  createMemoryMonitor,
};
