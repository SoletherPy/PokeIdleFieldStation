'use strict';

const { getProfileDefaults, resolveProfileName } = require('./performance-profiles');
const {
  resolveCycleDateKey: defaultResolveCycleDateKey,
  resolveActiveBountyEffects: defaultResolveActiveBountyEffects,
  bountyExtraSpawnCount: defaultBountyExtraSpawnCount,
} = require('./scout');

const DEFAULT_TRIM_DELAY_MS = 20_000;
const DEFAULT_STAGGER_DELAY_MS = 2_500;

async function runHiddenTrimActions(runtime, { cdpPressure = true, logger = console } = {}) {
  if (!runtime || runtime.attached || runtime.status === 'crashed' || runtime.status === 'failed') return false;
  const wc = runtime.view?.webContents;
  if (!wc || wc.isDestroyed?.()) return false;

  try {
    wc.send?.('client:trim-memory');
  } catch (error) {
    logger?.warn?.('[SlotTrim] Failed to send trim-memory:', error);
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
      // View may have closed/re-attached or debugger is unavailable.
    } finally {
      if (attachedHere) {
        try {
          if (wc.debugger.isAttached?.()) wc.debugger.detach?.();
        } catch {}
      }
    }
  }
  return true;
}

function applyHiddenTrim(runtime, options = {}) {
  const wc = runtime?.view?.webContents;
  if (!wc || wc.isDestroyed?.()) return false;
  try {
    wc.setImageAnimationPolicy?.('noAnimation');
  } catch {}
  try {
    wc.send?.('client:hidden-state', true);
  } catch {}
  if (options.immediateDeepTrim === true) {
    void runHiddenTrimActions(runtime, options);
  }
  return true;
}

function cancelHiddenTrim(runtime, { clearTimeoutFn = clearTimeout } = {}) {
  if (runtime?.hiddenTrimTimer) {
    clearTimeoutFn(runtime.hiddenTrimTimer);
    runtime.hiddenTrimTimer = null;
  }
}

function scheduleHiddenTrim(runtime, options = {}) {
  if (!runtime?.view || runtime.view.webContents?.isDestroyed?.()) return false;
  if (runtime.status === 'crashed' || runtime.status === 'failed') return false;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;

  applyHiddenTrim(runtime);
  cancelHiddenTrim(runtime, { clearTimeoutFn });

  const defaults = getProfileDefaults(resolveProfileName(options.config));
  const delayMs = Number.isFinite(Number(options.trimDelayMs))
    ? Math.max(0, Number(options.trimDelayMs))
    : (Number.isFinite(Number(defaults.trimDelayMs)) ? defaults.trimDelayMs : DEFAULT_TRIM_DELAY_MS);
  const cdpPressure = typeof options.cdpPressure === 'boolean'
    ? options.cdpPressure
    : defaults.cdpPressure;
  const logger = options.logger || console;

  const timer = setTimeoutFn(() => {
    if (runtime.hiddenTrimTimer === timer) {
      runtime.hiddenTrimTimer = null;
    }
    void runHiddenTrimActions(runtime, { cdpPressure, logger });
  }, delayMs);
  timer?.unref?.();
  runtime.hiddenTrimTimer = timer;
  return true;
}

function restoreVisibleSlot(runtime, options = {}) {
  cancelHiddenTrim(runtime, { clearTimeoutFn: options.clearTimeoutFn || clearTimeout });
  const wc = runtime?.view?.webContents;
  if (!wc || wc.isDestroyed?.()) return false;
  try {
    wc.setImageAnimationPolicy?.('allow');
  } catch {}
  try {
    wc.send?.('client:hidden-state', false);
  } catch {}
  return true;
}

function extractBountySlotSnapshot(slot) {
  if (!slot || typeof slot !== 'object') return null;
  const rawCandidates = slot.candidateIds ?? slot.speciesIds ?? slot.lista;
  const candidates = Array.isArray(rawCandidates) ? rawCandidates.slice() : null;
  return {
    candidatesRef: rawCandidates,
    candidates,
    activeSpeciesId: slot.activeSpeciesId ?? slot.selectedPokeId ?? slot.pk,
    category: slot.category ?? slot.bonus,
    stars: slot.stars ?? slot.est,
  };
}

function bountySlotMatches(prev, slot) {
  if (!slot || typeof slot !== 'object') return prev === null;
  if (!prev) return false;
  const activeSpeciesId = slot.activeSpeciesId ?? slot.selectedPokeId ?? slot.pk;
  const category = slot.category ?? slot.bonus;
  const stars = slot.stars ?? slot.est;
  if (
    prev.activeSpeciesId !== activeSpeciesId ||
    prev.category !== category ||
    prev.stars !== stars
  ) {
    return false;
  }
  const rawCandidates = slot.candidateIds ?? slot.speciesIds ?? slot.lista;
  if (prev.candidatesRef === rawCandidates) {
    if (!Array.isArray(rawCandidates)) return true;
    if (!prev.candidates || prev.candidates.length !== rawCandidates.length) return false;
    for (let i = 0; i < rawCandidates.length; i += 1) {
      if (prev.candidates[i] !== rawCandidates[i]) return false;
    }
    return true;
  }
  if (!Array.isArray(rawCandidates) || !prev.candidates) {
    return prev.candidates === null && !Array.isArray(rawCandidates) && prev.candidatesRef === rawCandidates;
  }
  if (prev.candidates.length !== rawCandidates.length) return false;
  for (let i = 0; i < rawCandidates.length; i += 1) {
    if (prev.candidates[i] !== rawCandidates[i]) return false;
  }
  return true;
}

// Scalar/reference-equality replacement for computeSlotExtraSpawns (zero JSON.stringify).
function computeSlotExtraSpawns(runtime, deps = {}) {
  if (!runtime?.player || !runtime?.welcome || !runtime.currentZone) return 0;

  const resolveCycleDateKey = deps.resolveCycleDateKey || defaultResolveCycleDateKey;
  const resolveActiveBountyEffects = deps.resolveActiveBountyEffects || defaultResolveActiveBountyEffects;
  const bountyExtraSpawnCount = deps.bountyExtraSpawnCount || defaultBountyExtraSpawnCount;

  const automation = runtime.player.automation ?? {};
  const cache = runtime.extraSpawnCache;
  const cycleDateKey = resolveCycleDateKey();

  const bountyBoard = automation.bounties ?? automation.prey ?? null;
  const boardDateKey = bountyBoard?.dateKey ?? bountyBoard?.day ?? bountyBoard?.dia;
  const unlockedSlots = automation.secondBountySlot
    ?? automation.secondPreyCard
    ?? automation.preyCartela2;
  const rawBountySlots = bountyBoard?.slots ?? bountyBoard?.cards ?? bountyBoard?.cartelas;
  const bountySlots = Array.isArray(rawBountySlots) ? rawBountySlots : [];
  const slot0 = bountySlots[0] ?? null;
  const slot1 = bountySlots[1] ?? null;

  if (
    cache &&
    cache.zone === runtime.currentZone &&
    cache.welcome === runtime.welcome &&
    cache.cycleDateKey === cycleDateKey &&
    cache.automation === automation &&
    cache.bountyBoard === bountyBoard &&
    cache.boardDateKey === boardDateKey &&
    cache.unlockedSlots === unlockedSlots &&
    bountySlotMatches(cache.slot0, slot0) &&
    bountySlotMatches(cache.slot1, slot1)
  ) {
    return cache.value;
  }

  const slot0Snap = extractBountySlotSnapshot(slot0);
  const slot1Snap = extractBountySlotSnapshot(slot1);
  const zones = runtime.welcome.zones || [];
  const zone = zones.find((z) => z && z.slug === runtime.currentZone);
  let value = 0;

  if (zone && Array.isArray(zone.spawns)) {
    const effects = resolveActiveBountyEffects(runtime.player);
    if (effects.length > 0) {
      let extras = 0;
      const countedSpawns = new Set();
      for (const entry of zone.spawns) {
        const id = Number(entry?.pokeId);
        const weight = Number(entry?.weight ?? entry?.points ?? entry?.pontos ?? 1);
        if (!(weight > 0) || countedSpawns.has(id)) continue;
        countedSpawns.add(id);
        extras += bountyExtraSpawnCount(effects, id);
      }
      value = Math.min(5, extras);
    }
  }

  runtime.extraSpawnCache = {
    zone: runtime.currentZone,
    welcome: runtime.welcome,
    cycleDateKey,
    automation,
    bountyBoard,
    boardDateKey,
    unlockedSlots,
    slot0: slot0Snap,
    slot1: slot1Snap,
    value,
  };
  return value;
}

async function evaluateAutoScoutAsync({
  scoutWorker,
  coalesceKey,
  slotId,
  runtime,
  sharedCatalog,
  request,
  runSync,
}) {
  if (!scoutWorker || !runtime || !request) {
    return { status: 'unavailable', stale: true, result: null };
  }
  const capturedEpoch = runtime.sessionEpoch || 0;
  const capturedView = runtime.view;
  const capturedWelcomeRevision = runtime.welcomeRevision;

  const result = await scoutWorker.evaluate({
    coalesceKey,
    catalog: {
      revision: sharedCatalog.revision,
      version: sharedCatalog.version,
      getSpecies: () => [...sharedCatalog.speciesMap.values()],
    },
    world: {
      slotId,
      revision: runtime.welcomeRevision,
      zones: runtime.welcome?.zones || [],
      worldRules: runtime.welcome?.worldRules || {},
    },
    request,
    runSync,
  });

  if (!result || result.reason === 'superseded') {
    return { status: 'superseded', stale: true, result: result || null };
  }

  const viewChanged = runtime.view !== capturedView || runtime.view?.webContents?.isDestroyed?.();
  const epochChanged = (runtime.sessionEpoch || 0) !== capturedEpoch;
  const worldChanged = runtime.welcomeRevision !== capturedWelcomeRevision;
  if (viewChanged || epochChanged || worldChanged) {
    return { status: 'stale', stale: true, result };
  }

  return { status: 'ok', stale: false, result };
}

function createStaggeredSlotStarter({
  accountIds = [],
  startSlot,
  onSlotStarted = () => {},
  delayMs = DEFAULT_STAGGER_DELAY_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let pendingTimers = [];
  let generation = 0;

  function cancel() {
    generation += 1;
    for (const timer of pendingTimers) {
      clearTimeoutFn(timer);
    }
    pendingTimers = [];
  }

  function startAll(prioritySlot = 'main') {
    cancel();
    if (!Array.isArray(accountIds) || accountIds.length === 0 || typeof startSlot !== 'function') {
      return [];
    }
    const ordered = accountIds.includes(prioritySlot)
      ? [prioritySlot, ...accountIds.filter((id) => id !== prioritySlot)]
      : [...accountIds];

    const currentGen = generation;
    const startedNow = [];
    startSlot(ordered[0]);
    onSlotStarted(ordered[0]);
    startedNow.push(ordered[0]);

    const spacing = Math.max(0, Number(delayMs) || 0);
    for (let i = 1; i < ordered.length; i += 1) {
      const slotId = ordered[i];
      const timer = setTimeoutFn(() => {
        pendingTimers = pendingTimers.filter((t) => t !== timer);
        if (generation !== currentGen) return;
        startSlot(slotId);
        onSlotStarted(slotId);
      }, spacing * i);
      timer?.unref?.();
      pendingTimers.push(timer);
    }
    return startedNow;
  }

  return {
    startAll,
    cancel,
    pendingCount() {
      return pendingTimers.length;
    },
  };
}

module.exports = {
  DEFAULT_TRIM_DELAY_MS,
  DEFAULT_STAGGER_DELAY_MS,
  applyHiddenTrim,
  cancelHiddenTrim,
  scheduleHiddenTrim,
  restoreVisibleSlot,
  runHiddenTrimActions,
  computeSlotExtraSpawns,
  evaluateAutoScoutAsync,
  createStaggeredSlotStarter,
};
