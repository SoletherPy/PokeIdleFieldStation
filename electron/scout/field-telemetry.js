'use strict';

const SPAWN_BURST_GAP_MS = 1500;
const MIN_BURST_SAMPLES = 3;
const MIN_MODE_FREQUENCY = 2;
const LIVE_WAVE_FLUSH_MS = 600_000;
const MIN_VISIT_DURATION_SEC = 60;
const MIN_OBSERVED_PACE_SEC = 600;

/**
 * Identifies non-wild ambient entities in PokeIdle field packets
 * (training dummies, trainers, nurse, TM stands, depot).
 */
function isAmbientFieldNpc(entity) {
  return Boolean(
    !entity ||
    entity.bn ||
    entity.ti !== undefined ||
    entity.cura ||
    entity.tm ||
    entity.depot ||
    entity.tr,
  );
}

function estimateSpawnWaveCount(burstSamples) {
  if (!Array.isArray(burstSamples) || burstSamples.length < MIN_BURST_SAMPLES) {
    return null;
  }

  const frequencyByCount = new Map();
  for (const sample of burstSamples) {
    if (Number.isFinite(sample) && sample > 0) {
      frequencyByCount.set(sample, (frequencyByCount.get(sample) ?? 0) + 1);
    }
  }
  if (frequencyByCount.size === 0) {
    return null;
  }

  const [dominantCount, occurrences] = [...frequencyByCount.entries()].sort(
    (left, right) => (right[1] - left[1]) || (right[0] - left[0]),
  )[0];

  return occurrences >= MIN_MODE_FREQUENCY ? dominantCount : null;
}

function toPartnerKey(partnerOrId) {
  if (partnerOrId && typeof partnerOrId === 'object') {
    return partnerOrId.id ? String(partnerOrId.id) : null;
  }
  return partnerOrId ? String(partnerOrId) : null;
}

function sanitizeZoneRecord(rawRecord) {
  if (!rawRecord || typeof rawRecord !== 'object') {
    return {};
  }

  const record = {};
  const layout = rawRecord.layout ?? rawRecord.map ?? rawRecord.mapa;
  if (typeof layout === 'string' && layout) {
    record.layout = layout;
  }

  const layoutAt = rawRecord.layoutAt ?? rawRecord.mapAt ?? rawRecord.mapaEm;
  if (Number.isFinite(Number(layoutAt))) {
    record.layoutAt = Number(layoutAt);
  }

  const rawWave = rawRecord.wave ?? rawRecord.onda;
  if (rawWave && typeof rawWave === 'object') {
    const count = Number(rawWave.count ?? rawWave.size ?? rawWave.n);
    if (Number.isFinite(count) && count > 0) {
      const rawObserved = Number(rawWave.observedCount ?? rawWave.observedSize ?? rawWave.vista ?? count);
      const rawExtras = Number(rawWave.extraSpawns ?? rawWave.extras ?? 0);
      const waveLayout = rawWave.layout ?? rawWave.map ?? rawWave.mapa ?? null;
      const recordedAt = rawWave.recordedAt ?? rawWave.at ?? rawWave.em ?? null;

      record.wave = {
        count,
        observedCount: Number.isFinite(rawObserved) ? rawObserved : count,
        extraSpawns: Number.isFinite(rawExtras) ? Math.max(0, Math.floor(rawExtras)) : 0,
        layout: waveLayout,
        recordedAt: Number.isFinite(Number(recordedAt)) ? Number(recordedAt) : null,
      };
    }
  }

  const rawPace = rawRecord.pace ?? rawRecord.ritmo;
  if (rawPace && typeof rawPace === 'object') {
    const paceByPartner = Object.create(null);
    for (const [partnerKey, stats] of Object.entries(rawPace)) {
      if (!stats || typeof stats !== 'object') {
        continue;
      }
      const clears = Number(stats.clears ?? stats.kills ?? stats.abates) || 0;
      const seconds = Number(stats.seconds ?? stats.seg) || 0;
      if (clears > 0 && seconds > 0) {
        paceByPartner[partnerKey] = { clears, seconds };
      }
    }
    if (Object.keys(paceByPartner).length > 0) {
      record.pace = paceByPartner;
    }
  }

  return record;
}

function hydrateInitialZones(initialSnapshot) {
  const hydrated = Object.create(null);
  if (!initialSnapshot || typeof initialSnapshot !== 'object') {
    return hydrated;
  }
  const source = initialSnapshot.zones ?? initialSnapshot.hunts ?? {};
  if (!source || typeof source !== 'object') {
    return hydrated;
  }

  for (const [slug, rawRecord] of Object.entries(source)) {
    if (slug && rawRecord && typeof rawRecord === 'object') {
      hydrated[slug] = sanitizeZoneRecord(rawRecord);
    }
  }
  return hydrated;
}

/**
 * Passively tracks spawn wave sizes and real clear rates per partner
 * from observed field packets.
 */
function createFieldTelemetry(initialSnapshot = null) {
  const zones = hydrateInitialZones(initialSnapshot);
  let activePartnerKey = null;
  let activeVisit = null;

  function ensureZoneRecord(slug) {
    if (!zones[slug] || typeof zones[slug] !== 'object') {
      zones[slug] = {};
    }
    return zones[slug];
  }

  function registerSpawnTick(visit, timestamp) {
    if (
      visit.lastSpawnAt != null &&
      timestamp - visit.lastSpawnAt > SPAWN_BURST_GAP_MS &&
      visit.pendingBurst > 0
    ) {
      visit.burstHistory.push(visit.pendingBurst);
      if (visit.burstHistory.length > 256) {
        visit.burstHistory.shift();
      }
      visit.pendingBurst = 0;
    }
    visit.pendingBurst += 1;
    visit.lastSpawnAt = timestamp;
  }

  function commitVisitWave(visit, extraSpawns = 0, timestamp = Date.now()) {
    const allBursts = visit.pendingBurst > 0
      ? [...visit.burstHistory, visit.pendingBurst]
      : visit.burstHistory;

    const observedCount = estimateSpawnWaveCount(allBursts);
    if (observedCount == null) {
      return false;
    }

    const clampedExtras = Number.isFinite(Number(extraSpawns))
      ? Math.max(0, Math.floor(Number(extraSpawns)))
      : 0;
    const baseWaveCount = observedCount - clampedExtras;
    if (baseWaveCount <= 0) {
      return false;
    }

    const record = ensureZoneRecord(visit.slug);
    record.wave = {
      count: baseWaveCount,
      observedCount,
      extraSpawns: clampedExtras,
      layout: visit.layout ?? null,
      recordedAt: timestamp,
    };
    return true;
  }

  function finalizeVisit(extraSpawns = 0, timestamp = Date.now()) {
    if (!activeVisit) {
      return;
    }

    const durationSec = (timestamp - activeVisit.enteredAt) / 1000;
    if (durationSec >= MIN_VISIT_DURATION_SEC && activeVisit.clears > 0) {
      const record = ensureZoneRecord(activeVisit.slug);
      if (!record.pace || typeof record.pace !== 'object') {
        record.pace = Object.create(null);
      }
      const partnerKey = activeVisit.partnerKey || '?';
      if (!record.pace[partnerKey]) {
        record.pace[partnerKey] = { clears: 0, seconds: 0 };
      }
      record.pace[partnerKey].clears += activeVisit.clears;
      record.pace[partnerKey].seconds += durationSec;
    }

    commitVisitWave(activeVisit, extraSpawns, timestamp);
    activeVisit = null;
  }

  function setActivePartner(partnerOrId, extraSpawns = 0, timestamp = Date.now()) {
    const nextKey = toPartnerKey(partnerOrId);
    if (nextKey === activePartnerKey) {
      return;
    }

    const previousVisit = activeVisit;
    finalizeVisit(extraSpawns, timestamp);
    activePartnerKey = nextKey;

    if (previousVisit?.slug) {
      activeVisit = {
        slug: previousVisit.slug,
        layout: previousVisit.layout,
        partnerKey: activePartnerKey,
        enteredAt: timestamp,
        waveWindowStartedAt: timestamp,
        clears: 0,
        slotStates: new Map(previousVisit.slotStates),
        burstHistory: [],
        pendingBurst: 0,
        lastSpawnAt: null,
      };
    }
  }

  function enterZone(packet, timestamp = Date.now(), { refresh = false, extraSpawns = 0 } = {}) {
    const isNonCombatArea = Boolean(
      packet?.center ||
      packet?.centro ||
      packet?.pvp ||
      packet?.house != null ||
      packet?.casa != null,
    );
    const sameVisit = refresh && activeVisit && !isNonCombatArea && activeVisit.slug === packet?.slug;
    if (!sameVisit) finalizeVisit(extraSpawns, timestamp);
    if (!packet?.slug || isNonCombatArea) {
      return;
    }

    const layoutName = packet.layout ?? packet.map ?? packet.mapa ?? null;
    if (layoutName) {
      const record = ensureZoneRecord(packet.slug);
      record.layout = layoutName;
      record.layoutAt = timestamp;
    }

    // Full snapshots replace slot membership. A refresh keeps the visit's
    // pace window and counts only newly observed clears.
    const slotStates = new Map();
    for (const entity of (packet.mobs ?? [])) {
      if (isAmbientFieldNpc(entity)) continue;
      if (sameVisit && entity.x && activeVisit.slotStates.get(entity.s)) activeVisit.clears += 1;
      slotStates.set(entity.s, !entity.x);
    }
    if (sameVisit) {
      if (layoutName) activeVisit.layout = layoutName;
      activeVisit.slotStates = slotStates;
      return;
    }
    activeVisit = {
      slug: packet.slug,
      layout: layoutName,
      partnerKey: activePartnerKey,
      enteredAt: timestamp,
      waveWindowStartedAt: timestamp,
      clears: 0,
      slotStates,
      burstHistory: [],
      pendingBurst: 0,
      lastSpawnAt: null,
    };
  }

  function recordFieldTick(packet, extraSpawns = 0, timestamp = Date.now()) {
    if (!activeVisit || !packet) {
      return;
    }

    for (const entity of (packet.mobs ?? [])) {
      if (isAmbientFieldNpc(entity)) {
        continue;
      }
      const wasAlive = activeVisit.slotStates.get(entity.s);
      if (entity.x) {
        if (wasAlive) {
          activeVisit.clears += 1;
        }
        activeVisit.slotStates.set(entity.s, false);
      } else if (!activeVisit.slotStates.has(entity.s) || !wasAlive) {
        activeVisit.slotStates.set(entity.s, true);
        registerSpawnTick(activeVisit, timestamp);
      }
    }

    for (const despawnedSlot of (packet.removedSlots ?? packet.fora ?? [])) {
      activeVisit.slotStates.delete(despawnedSlot);
    }

    if (timestamp - activeVisit.waveWindowStartedAt >= LIVE_WAVE_FLUSH_MS) {
      const resolvedExtras = typeof extraSpawns === 'function' ? extraSpawns() : extraSpawns;
      commitVisitWave(activeVisit, resolvedExtras, timestamp);
      activeVisit.waveWindowStartedAt = timestamp;
      activeVisit.burstHistory = [];
      activeVisit.pendingBurst = 0;
      activeVisit.lastSpawnAt = null;
    }
  }

  function getZoneLayout(slug) {
    const record = zones[slug];
    if (!record?.layout) {
      return null;
    }
    return {
      layout: record.layout,
      recordedAt: record.layoutAt ?? null,
    };
  }

  function getZoneWaveCount(slug) {
    const record = zones[slug];
    const wave = record?.wave;
    if (!wave || !(wave.count > 0)) {
      return null;
    }
    if (wave.layout && record.layout && wave.layout !== record.layout) {
      return null;
    }
    return {
      count: wave.count,
      recordedAt: wave.recordedAt ?? null,
    };
  }

  function getObservedClearsPerHour(slug, partnerOrId) {
    const partnerKey = toPartnerKey(partnerOrId) || '?';
    const pace = zones[slug]?.pace?.[partnerKey];
    if (!pace || pace.seconds < MIN_OBSERVED_PACE_SEC) {
      return null;
    }
    return (pace.clears * 3600) / pace.seconds;
  }

  function peekZones() {
    return { zones };
  }

  function toJSON() {
    return JSON.parse(JSON.stringify({ zones }));
  }

  return {
    setActivePartner,
    enterZone,
    recordFieldTick,
    finalizeVisit,
    getZoneLayout,
    getZoneWaveCount,
    getObservedClearsPerHour,
    peekZones,
    toJSON,
  };
}

module.exports = {
  SPAWN_BURST_GAP_MS,
  MIN_BURST_SAMPLES,
  isAmbientFieldNpc,
  estimateSpawnWaveCount,
  createFieldTelemetry,
};
