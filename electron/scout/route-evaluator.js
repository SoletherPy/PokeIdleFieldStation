'use strict';

const {
  ELEMENT_TYPES,
  REGION_CATALOG,
  BATTLE_CONSTANTS,
  PACING_MODEL,
  BOUNTY_CATEGORIES,
  MAX_EXTRA_SPAWNS,
  EGG_SHARD_DROP_TABLE,
  RANKING_METRICS,
} = require('./constants');
const HUNT_TIMING_DATA = require('./hunt-timing-data.json');
const {
  normalizeRankingMode,
  readZoneLevel,
  readZoneTitle,
  readZoneSpawns,
  readSpawnWeight,
  lookupSpecies,
  extractSpeciesTypes,
  resolveZoneRegion,
} = require('./state-store');
const {
  createTypeMatchupLookup,
  clampMovePower,
  applySpeedIvFlatReduction,
  buildPartnerMoveSet,
  calculateHitDamage,
  computeWildBaseStats,
  sampleWildCombatHp,
  pickBasicStrikeType,
  estimateIncomingWildThreat,
  computeTravelSeconds,
  simulateCombatSecondsPerDefeat,
  blendExtraSpawnInterval,
} = require('./combat-sim');
const {
  experienceForLevel,
  zoneCoinsPerDefeat,
  eggShardChanceForZone,
  resolveCycleDateKey,
  computeDailyElementFactor,
  hasUnderdogSeasonalShield,
  resolveGymPodiumBonus,
  resolveEquippedBike,
  applyBikeToLayoutTiming,
  getBountyBonusAmount,
  resolveUnlockedBountySlotCount,
  normalizePlayerBountyBoard,
  resolveActiveBountyEffects,
  bountyAttackFactor,
  bountyIncomingDamageFactor,
  bountyCaptureFactor,
  bountyExtraSpawnCount,
  computeBestiaryPointsByType,
  computeBestiaryDamageFactor,
  resolveExperienceMultipliers,
  resolveCaptureConfiguration,
  computeCorpseCaptureChance,
  speciesHasShinyVariant,
} = require('./rewards');

// ---- Exact memoisation for the combat simulator ------------------------------------------
// simulateCombatSecondsPerDefeat() is pure and accounts for ~80% of Route Scout CPU time.
// The same (partner, wild species, zone level, travel time) inputs recur constantly: the
// on-foot vs. bike comparison, every Bounty Board batch re-simulating the same zones, and
// periodic automation re-evaluations. Keys are built from the exact numeric inputs
// (Number -> String is round-trip exact), so cached results are bit-identical.
const COMBAT_MEMO_LIMIT = 30_000;
const HP_DISTRIBUTION_MEMO_LIMIT = 10_000;
const combatMemo = new Map();
const hpDistributionMemo = new Map();

function rememberBounded(map, key, value, limit) {
  if (map.size >= limit) {
    let toDrop = Math.ceil(limit / 10);
    for (const staleKey of map.keys()) {
      map.delete(staleKey);
      toDrop -= 1;
      if (toDrop <= 0) break;
    }
  }
  map.set(key, value);
  return value;
}

function getWildHpDistribution(species, zoneLevel, wildHpScale) {
  const baseHp = species?.baseHp ?? 0;
  const key = `${typeof baseHp}:${baseHp}|${zoneLevel}|${typeof wildHpScale}:${wildHpScale}`;
  const cached = hpDistributionMemo.get(key);
  if (cached) return cached;
  return rememberBounded(
    hpDistributionMemo,
    key,
    { key, samples: sampleWildCombatHp(species, zoneLevel, wildHpScale) },
    HP_DISTRIBUTION_MEMO_LIMIT,
  );
}

function buildCombatMovesKey(preparedMoves, basicStrike, globalGapSec, hpEntry) {
  let key = `${hpEntry.key}#${globalGapSec}#${basicStrike.damage}:${basicStrike.cooldownSec}`;
  for (const entry of preparedMoves) key += `#${entry.damage}:${entry.cooldownSec}`;
  return key;
}

function simulateCombatCached(movesKey, preparedMoves, basicStrike, globalGapSec, hpEntry, travelSec) {
  const key = `${movesKey}@${travelSec}`;
  const cached = combatMemo.get(key);
  if (cached !== undefined) return cached;
  return rememberBounded(
    combatMemo,
    key,
    simulateCombatSecondsPerDefeat(preparedMoves, basicStrike, globalGapSec, hpEntry.samples, travelSec),
    COMBAT_MEMO_LIMIT,
  );
}

function clearCombatMemo() {
  combatMemo.clear();
  hpDistributionMemo.clear();
}

function zoneHasSimulatableSpawns(zone, speciesCatalog) {
  for (const entry of readZoneSpawns(zone)) {
    if (readSpawnWeight(entry) > 0 && lookupSpecies(speciesCatalog, entry.pokeId)) return true;
  }
  return false;
}

function createBaselineLayoutTiming() {
  const seconds = PACING_MODEL.baselineSecondsPerClear;
  const stationarySeconds = seconds * PACING_MODEL.defaultStationaryShare;
  return {
    seconds,
    aoeSeconds: seconds,
    stationarySeconds,
    stationaryAoeSeconds: stationarySeconds,
    waveCount: PACING_MODEL.defaultWaveCount,
    bounds: [seconds, seconds],
    cadenceOrigin: 'baseline',
    layoutName: null,
  };
}

function resolveZoneLayoutTiming(zone, layoutCatalog, readObservedLayout) {
  if (!layoutCatalog || (
    !layoutCatalog.layouts &&
    !layoutCatalog.maps &&
    !layoutCatalog.mapas &&
    !layoutCatalog.fallbackBounds &&
    !layoutCatalog.range &&
    !layoutCatalog.faixa
  )) {
    return createBaselineLayoutTiming();
  }

  const layoutsMap = layoutCatalog.layouts ?? layoutCatalog.maps ?? layoutCatalog.mapas ?? {};
  const rawVariance = Number(layoutCatalog.variance);
  const variance = Number.isFinite(rawVariance) ? rawVariance : PACING_MODEL.layoutVariance;
  const aoeGain = Number(layoutCatalog.aoeGain ?? layoutCatalog.ganhoAoe ?? layoutCatalog.aoeSpeedup) || 1;
  const deriveAoeSec = (sec, entry) => {
    const explicit = Number(entry?.sAoe ?? entry?.aoeSeconds);
    return explicit > 0 ? explicit : sec / aoeGain;
  };
  const deriveStationary = (sec, bikeSec, ratio) => (
    Number(bikeSec) > 0
      ? Math.min(sec, Math.max(0, 2 * Number(bikeSec) - sec))
      : sec * (ratio ?? PACING_MODEL.defaultStationaryShare)
  );

  const observed = readObservedLayout?.(zone.slug) ?? null;
  const observedName = typeof observed === 'string'
    ? observed
    : (observed?.layout ?? observed?.map ?? observed?.mapa ?? null);
  const observedAt = observed && typeof observed === 'object'
    ? Number(observed.recordedAt ?? observed.layoutAt)
    : NaN;
  const changedType = layoutCatalog.changedRoutes?.[zone.slug]
    ?? layoutCatalog.trocados?.[zone.slug]
    ?? null;
  const changedRoutesAt = layoutCatalog.changedRoutesAt ?? layoutCatalog.trocadosEm;
  const changedAt = changedType && changedRoutesAt
    ? Date.parse(`${changedRoutesAt}T00:00:00-03:00`)
    : Date.parse(layoutCatalog.generatedAt ?? layoutCatalog.geradoEm ?? '');
  const observedIsCurrent = Boolean(
    observedName &&
    Number.isFinite(observedAt) &&
    (!Number.isFinite(changedAt) || observedAt >= changedAt),
  );
  const observedKey = observedName && (
    layoutsMap[observedName] ? observedName : String(observedName).trim().toLowerCase().replace(/[\s-]+/g, '_')
  );
  const observedEntry = observedKey ? layoutsMap[observedKey] : null;

  const makeMapTiming = (entry, layoutName, cadenceOrigin) => {
    const seconds = Number(entry.s ?? entry.seconds);
    const aoeSeconds = deriveAoeSec(seconds, entry);
    return {
      seconds,
      aoeSeconds,
      stationarySeconds: deriveStationary(
        seconds,
        entry.sBike ?? entry.bikeSeconds,
        layoutCatalog.bikeFixedShare ?? layoutCatalog.fixoBike ?? layoutCatalog.stationaryShare,
      ),
      stationaryAoeSeconds: deriveStationary(
        aoeSeconds,
        entry.sAoeBike ?? entry.aoeBikeSeconds,
        layoutCatalog.bikeAoeFixedShare ?? layoutCatalog.fixoBikeAoe ?? layoutCatalog.stationaryShareAoe,
      ),
      waveCount: entry.onda ?? entry.waveCount ?? entry.waveSize ?? layoutCatalog.waveCount ?? PACING_MODEL.defaultWaveCount,
      bounds: [seconds * (1 - variance), seconds * (1 + variance)],
      cadenceOrigin,
      layoutName,
    };
  };

  if (observedIsCurrent && observedEntry) {
    return makeMapTiming(observedEntry, observedKey, 'observed-map');
  }

  if (changedType) {
    const range = layoutCatalog.rangesByType?.[changedType]
      ?? layoutCatalog.faixasPorTipo?.[changedType];
    if (range) {
      return makeRangeTiming(range, layoutCatalog, changedType, 'route-type-range', variance);
    }
  }

  const mappedName = layoutCatalog.zones?.[zone.slug]
    ?? layoutCatalog.hunts?.[zone.slug];
  const mappedKey = mappedName && (
    layoutsMap[mappedName] ? mappedName : String(mappedName).trim().toLowerCase().replace(/[\s-]+/g, '_')
  );
  if (mappedKey && layoutsMap[mappedKey]) {
    return makeMapTiming(layoutsMap[mappedKey], mappedKey, 'hunt-map-data');
  }

  if (observedEntry) {
    return makeMapTiming(observedEntry, observedKey, 'observed-map');
  }

  return makeRangeTiming(
    layoutCatalog.rangesByType?.[changedType]
      ?? layoutCatalog.faixasPorTipo?.[changedType]
      ?? layoutCatalog.range
      ?? layoutCatalog.faixa
      ?? layoutCatalog.fallbackBounds,
    layoutCatalog,
    null,
    'hunt-global-range',
    variance,
  );
}

function makeRangeTiming(range, layoutCatalog, type, cadenceOrigin, variance = PACING_MODEL.layoutVariance) {
  const source = range ?? {};
  const seconds = Number(source.median ?? source.mediana ?? PACING_MODEL.baselineSecondsPerClear);
  const low = Number(source.low ?? source.p10 ?? seconds);
  const high = Number(source.high ?? source.p90 ?? seconds);
  const aoeGain = Number(layoutCatalog.aoeGain ?? layoutCatalog.ganhoAoe ?? layoutCatalog.aoeSpeedup) || 1;
  const aoeSeconds = seconds / aoeGain;
  const rawFixedBikeShare = Number(
    layoutCatalog.bikeFixedShare ?? layoutCatalog.fixoBike ?? layoutCatalog.stationaryShare,
  );
  const fixedBikeShare = Number.isFinite(rawFixedBikeShare)
    ? rawFixedBikeShare
    : PACING_MODEL.defaultStationaryShare;
  const rawFixedBikeAoeShare = Number(
    layoutCatalog.bikeAoeFixedShare ?? layoutCatalog.fixoBikeAoe ?? layoutCatalog.stationaryShareAoe,
  );
  const fixedBikeAoeShare = Number.isFinite(rawFixedBikeAoeShare)
    ? rawFixedBikeAoeShare
    : fixedBikeShare;
  const typeRange = type ? layoutCatalog.rangesByType?.[type] ?? layoutCatalog.faixasPorTipo?.[type] : null;
  const waveCount = source.waveCount ?? source.onda ?? typeRange?.waveCount ?? typeRange?.onda
    ?? layoutCatalog.waveCount ?? layoutCatalog.onda ?? PACING_MODEL.defaultWaveCount;
  return {
    seconds,
    aoeSeconds,
    stationarySeconds: seconds * fixedBikeShare,
    stationaryAoeSeconds: aoeSeconds * fixedBikeAoeShare,
    waveCount,
    bounds: [
      low * (1 - variance),
      high * (1 + variance),
    ],
    cadenceOrigin,
    layoutName: null,
  };
}

function findDominantZoneSpawn(zone) {
  return readZoneSpawns(zone).reduce(
    (dominant, current) => (
      !dominant || readSpawnWeight(current) > readSpawnWeight(dominant) ? current : dominant
    ),
    null,
  );
}

function simulateZonePerformance(zone, partner, partnerMoves, matchupLookup, context, activeModifiers) {
  const weightedSpawns = readZoneSpawns(zone)
    .map((entry) => ({
      species: lookupSpecies(context.speciesCatalog, entry.pokeId),
      weightPoints: readSpawnWeight(entry),
    }))
    .filter((entry) => entry.species && entry.weightPoints > 0);

  const totalSpawnWeight = weightedSpawns.reduce((sum, entry) => sum + entry.weightPoints, 0);
  if (!(totalSpawnWeight > 0)) {
    return null;
  }

  const zoneLevel = readZoneLevel(zone);
  const region = resolveZoneRegion(zone);
  const baseTiming = resolveZoneLayoutTiming(zone, context.layoutCatalog, context.getZoneLayout);
  const layoutTiming = applyBikeToLayoutTiming(baseTiming, activeModifiers.bike?.speedBonus);

  const wildElementFilter = (types) => (activeModifiers.underdogShield ? [] : types);
  const globalGapSec = applySpeedIvFlatReduction(BATTLE_CONSTANTS.partnerGlobalGapMs, partner.ivs?.speed) / 1000;
  const basicCooldownSec = applySpeedIvFlatReduction(BATTLE_CONSTANTS.basicStrikeCooldownMs, partner.ivs?.speed) / 1000;
  const partnerBaseScale = (partner.podiumFactor ?? 1) * (partner.moraleFactor ?? 1);

  const activeBounties = activeModifiers.bounties ?? [];
  const bestiaryPoints = activeModifiers.bestiary ?? null;
  const captureConfig = activeModifiers.capture ?? null;
  const explicitCaptureBracket = context.layoutCatalog?.captureBrackets?.[zone.slug]
    ?? context.layoutCatalog?.catchTiers?.[zone.slug]
    ?? context.layoutCatalog?.captureTiers?.[zone.slug]
    ?? context.layoutCatalog?.tetosDeCaptura?.[zone.slug];
  const wildHpScale = context.worldRules?.wildHpMultiplier
    ?? context.worldRules?.multHpSelvagem
    ?? 5;

  let extraSpawns = 0;
  let matchingBounty = null;
  let peakBestiaryPct = 0;
  let combatDurationSec = 0;
  let incomingDps = 0;
  let peakWildHit = 0;
  let xpPerDefeat = 0;
  let coinsPerDefeat = 0;
  let weightedEffectiveness = 0;
  let captureProbability = 0;
  let shinyProbability = 0;
  let signatureMove = null;
  let highestWeightedHit = -1;

  const speciesEncounters = [];
  const defenderSummaries = [];
  const countedSpawns = activeBounties.length ? new Set() : null;

  for (const { species, weightPoints } of weightedSpawns) {
    const share = weightPoints / totalSpawnWeight;
    const defenderTypes = extractSpeciesTypes(species);
    const wildStats = computeWildBaseStats(species, zoneLevel);

    const bountyDamage = bountyAttackFactor(activeBounties, species.pokeId);
    const bestiaryDamage = computeBestiaryDamageFactor(bestiaryPoints, defenderTypes);
    peakBestiaryPct = Math.max(peakBestiaryPct, (bestiaryDamage - 1) * 100);

    if (!matchingBounty) {
      matchingBounty = activeBounties.find((entry) => entry.pokeId === species.pokeId) ?? null;
    }
    if (countedSpawns && !countedSpawns.has(species.pokeId)) {
      countedSpawns.add(species.pokeId);
      extraSpawns += bountyExtraSpawnCount(activeBounties, species.pokeId);
    }

    const outgoingScale = partnerBaseScale
      * computeDailyElementFactor(activeModifiers.dailyElement, partner.types, wildElementFilter(defenderTypes))
      * bountyDamage
      * bestiaryDamage;

    const preparedMoves = partnerMoves.map((move) => {
      const isPhysical = move.category !== 'SPECIAL';
      const damage = outgoingScale * calculateHitDamage(
        partner.level,
        clampMovePower(move.power),
        isPhysical ? partner.stats.atk : partner.stats.spAtk,
        isPhysical ? wildStats.def : wildStats.spDef,
        partner.types.includes(move.type),
        matchupLookup(move.type, defenderTypes[0], defenderTypes[1]),
      );
      return {
        damage,
        cooldownSec: move.cooldownMs / 1000,
        move,
      };
    });

    for (const entry of preparedMoves) {
      if (entry.damage * share > highestWeightedHit) {
        highestWeightedHit = entry.damage * share;
        signatureMove = entry.move;
      }
    }

    const basicType = pickBasicStrikeType(partner.types, matchupLookup, defenderTypes);
    const basicStrike = {
      damage: outgoingScale * calculateHitDamage(
        partner.level,
        BATTLE_CONSTANTS.basicStrikePower,
        partner.stats.atk,
        wildStats.def,
        true,
        matchupLookup(basicType, defenderTypes[0], defenderTypes[1]),
      ),
      cooldownSec: basicCooldownSec,
    };

    const hpDistribution = getWildHpDistribution(species, zoneLevel, wildHpScale);
    const movesKey = buildCombatMovesKey(preparedMoves, basicStrike, globalGapSec, hpDistribution);
    const speciesCombatSec = simulateCombatCached(
      movesKey,
      preparedMoves,
      basicStrike,
      globalGapSec,
      hpDistribution,
      layoutTiming.seconds,
    );

    if (!Number.isFinite(speciesCombatSec)) {
      combatDurationSec = Infinity;
      break;
    }

    combatDurationSec += share * speciesCombatSec;
    speciesEncounters.push({
      share,
      movesKey,
      preparedMoves,
      basicStrike,
      hpDistribution,
    });

    const bountyDefense = bountyIncomingDamageFactor(activeBounties, species.pokeId);
    const wildDailyScale = computeDailyElementFactor(
      activeModifiers.dailyElement,
      wildElementFilter(defenderTypes),
      partner.types,
    );
    const threat = estimateIncomingWildThreat(
      species,
      zoneLevel,
      partner,
      matchupLookup,
      context.worldRules,
      wildDailyScale * bountyDefense,
    );

    incomingDps += share * threat.incomingDps;
    peakWildHit = Math.max(peakWildHit, threat.peakSingleHit);

    const defeatXp = typeof context.customRewards?.xpPerDefeat === 'function'
      ? context.customRewards.xpPerDefeat(zone, zoneLevel, species)
      : experienceForLevel(zoneLevel);
    const defeatCoins = typeof context.customRewards?.coinsPerDefeat === 'function'
      ? context.customRewards.coinsPerDefeat(zone, zoneLevel, species)
      : zoneCoinsPerDefeat(zoneLevel);

    xpPerDefeat += share * defeatXp;
    coinsPerDefeat += share * defeatCoins;

    if (captureConfig) {
      const bountyCatch = bountyCaptureFactor(activeBounties, species.pokeId);
      const baseCatch = computeCorpseCaptureChance(
        species,
        explicitCaptureBracket,
        captureConfig,
        context.speciesCatalog,
      );
      const effectiveCatch = Math.min(
        captureConfig.formula.maxChance,
        baseCatch * captureConfig.captureMultiplier * bountyCatch,
      );
      captureProbability += share * effectiveCatch;

      if (region !== 'outland' && speciesHasShinyVariant(species.pokeId, captureConfig.shinySprites)) {
        shinyProbability += (
          share *
          effectiveCatch *
          captureConfig.baseShinyChance *
          captureConfig.shinyMultiplier
        );
      }
    }

    defenderSummaries.push({ share, defenderTypes });
  }

  extraSpawns = Math.min(MAX_EXTRA_SPAWNS, extraSpawns);
  const shardProbability = eggShardChanceForZone(zone, captureConfig?.lootMultiplier ?? 1);

  for (const { share, defenderTypes } of defenderSummaries) {
    const moveEffectiveness = signatureMove
      ? matchupLookup(signatureMove.type, defenderTypes[0], defenderTypes[1])
      : 1;
    weightedEffectiveness += share * moveEffectiveness;
  }

  const dominantSpawn = findDominantZoneSpawn(zone);
  const iconPokeId = dominantSpawn?.pokeId ?? null;
  const iconSpecies = iconPokeId != null ? lookupSpecies(context.speciesCatalog, iconPokeId) : null;

  const zoneHeader = {
    zone,
    slug: zone.slug,
    title: readZoneTitle(zone),
    iconPokeId,
    looktype: iconSpecies?.looktype ?? null,
    level: zoneLevel,
    region,
    accessible: (Number.isFinite(Number(context.player?.level)) ? Number(context.player.level) : 0) >= zoneLevel,
    cadenceOrigin: layoutTiming.cadenceOrigin,
    layoutName: layoutTiming.layoutName,
    signatureMove: signatureMove ? { name: signatureMove.name, type: signatureMove.type } : null,
    typeMultiplier: weightedEffectiveness,
    captureChance: captureConfig ? captureProbability : null,
    shinyChance: captureConfig ? shinyProbability : null,
    shardChance: shardProbability,
    captureBracket: explicitCaptureBracket ?? null,
    hasExplicitBracket: explicitCaptureBracket != null,
  };

  // Fixed-point convergence between combat duration (cooldowns ticking while walking) and walk shortening.
  const fullTravelSec = layoutTiming.seconds;
  const minTravelFloorSec = computeTravelSeconds(layoutTiming.seconds, Infinity);
  if (Number.isFinite(combatDurationSec) && combatDurationSec > 0.02 && fullTravelSec - minTravelFloorSec > 0.02) {
    const combatAtMinTravel = speciesEncounters.reduce(
      (sum, encounter) => sum + encounter.share * simulateCombatCached(
        encounter.movesKey,
        encounter.preparedMoves,
        encounter.basicStrike,
        globalGapSec,
        encounter.hpDistribution,
        minTravelFloorSec,
      ),
      0,
    );

    if (Number.isFinite(combatAtMinTravel)) {
      const interpolateCombat = (travelProbe) => (
        combatDurationSec +
        ((travelProbe - fullTravelSec) * (combatAtMinTravel - combatDurationSec)) /
        (minTravelFloorSec - fullTravelSec)
      );

      let lowBound = minTravelFloorSec;
      let highBound = fullTravelSec;
      for (let step = 0; step < 30; step += 1) {
        const midpoint = (lowBound + highBound) / 2;
        if (computeTravelSeconds(layoutTiming.seconds, interpolateCombat(midpoint)) >= midpoint) {
          lowBound = midpoint;
        } else {
          highBound = midpoint;
        }
      }
      combatDurationSec = interpolateCombat((lowBound + highBound) / 2);
    }
  }

  if (!Number.isFinite(combatDurationSec)) {
    return {
      ...zoneHeader,
      defeatable: false,
      failureReason: 'immune-or-stalled',
      partnerXpPerHour: 0,
      trainerXpPerHour: 0,
      coinsPerHour: 0,
      clearsPerHour: 0,
      capturesPerHour: 0,
      shiniesPerHour: 0,
      shardsPerHour: 0,
    };
  }

  const hasAoeDisc = Boolean(partner.tmAoe);
  const baseLayoutSec = hasAoeDisc ? layoutTiming.aoeSeconds : layoutTiming.seconds;
  const [aoeLowTargets, aoeHighTargets] = hasAoeDisc ? PACING_MODEL.aoeTargetBounds : [1, 1];
  const observedWave = context.getZoneWaveCount?.(zone.slug)?.count ?? null;
  const waveCount = observedWave
    ?? layoutTiming.waveCount
    ?? (Number(zone.totalSpawns) || totalSpawnWeight);

  const computeClearIntervalSec = (travelBaselineSec, targetsHit = hasAoeDisc ? PACING_MODEL.aoeTargetsPerHit : 1) => {
    const effectiveFightSec = combatDurationSec / targetsHit;
    const effectiveTravelSec = computeTravelSeconds(travelBaselineSec, effectiveFightSec);
    return blendExtraSpawnInterval(
      effectiveTravelSec + effectiveFightSec,
      extraSpawns,
      waveCount,
      effectiveFightSec,
      effectiveTravelSec,
    );
  };

  const uninterruptedClearsPerHour = 3600 / computeClearIntervalSec(baseLayoutSec);

  const partnerCombatHp = partner.maxHp ?? Math.max(
    BATTLE_CONSTANTS.minCombatHp,
    Math.round(partner.stats.hp * BATTLE_CONSTANTS.combatHpScale),
  );
  const damageTakenPerClear = incomingDps * combatDurationSec;
  const lethalSingleHit = peakWildHit >= partnerCombatHp;
  const clearsBeforeFaint = activeModifiers.autoPotion
    ? (lethalSingleHit ? partnerCombatHp / peakWildHit : 999)
    : partnerCombatHp / Math.max(1e-6, damageTakenPerClear);

  const faintDowntimeSec = PACING_MODEL.faintRecoverySec
    + PACING_MODEL.faintReturnTiles * PACING_MODEL.trainerSecondsPerTile;
  const activeStreakSec = clearsBeforeFaint * (
    uninterruptedClearsPerHour > 0 ? 3600 / uninterruptedClearsPerHour : 0
  );
  const fieldUptimeRatio = activeStreakSec / (activeStreakSec + faintDowntimeSec);
  const faintsPerHour = clearsBeforeFaint >= 999 ? 0 : 3600 / (activeStreakSec + faintDowntimeSec);
  const clearsPerHour = uninterruptedClearsPerHour * fieldUptimeRatio;

  const aoeLayoutRatio = layoutTiming.seconds > 0 ? baseLayoutSec / layoutTiming.seconds : 1;
  const clearsPerHourBounds = [
    (3600 / computeClearIntervalSec(layoutTiming.bounds[1] * aoeLayoutRatio, aoeLowTargets)) * fieldUptimeRatio,
    (3600 / computeClearIntervalSec(layoutTiming.bounds[0] * aoeLayoutRatio, aoeHighTargets)) * fieldUptimeRatio,
  ];
  const observedClearsPerHour = context.getObservedClearsPerHour?.(zone.slug, partner.id) ?? null;

  const partnerXpScale = activeModifiers.xpMultipliers?.partner ?? 1;
  const trainerXpScale = activeModifiers.xpMultipliers?.trainer ?? 1;
  const normalizedBountyCategory = matchingBounty
    ? (matchingBounty.category ?? matchingBounty.bonus)
    : null;

  return {
    ...zoneHeader,
    defeatable: true,
    clearDurationSec: combatDurationSec,
    clearsPerHour,
    clearsPerHourBounds,
    observedClearsPerHour,
    faintsPerHour,
    lethalSingleHit,
    aoeProfile: hasAoeDisc
      ? { targetsPerHit: PACING_MODEL.aoeTargetsPerHit, estimated: combatDurationSec > 0.02 }
      : null,
    activeBounty: matchingBounty
      ? {
          category: normalizedBountyCategory,
          stars: matchingBounty.stars,
          amount: matchingBounty.amount ?? matchingBounty.value ?? 0,
          slotIndex: matchingBounty.slotIndex ?? matchingBounty.cardIndex ?? 0,
          estimated: normalizedBountyCategory === 'spawn',
        }
      : null,
    extraSpawns,
    waveCount,
    waveObserved: observedWave != null,
    bestiaryBonusPct: peakBestiaryPct,
    peakHitFraction: peakWildHit / partnerCombatHp,
    damageTakenPerClear,
    xpPerDefeat,
    coinsPerDefeat,
    partnerXpPerHour: clearsPerHour * xpPerDefeat * partnerXpScale,
    trainerXpPerHour: clearsPerHour * xpPerDefeat * trainerXpScale,
    coinsPerHour: clearsPerHour * coinsPerDefeat,
    capturesPerHour: clearsPerHour * captureProbability,
    shiniesPerHour: clearsPerHour * shinyProbability,
    shardsPerHour: clearsPerHour * shardProbability,
  };
}

function buildEvaluationContext(partner, rawContext = {}) {
  const speciesCatalog = rawContext.speciesCatalog ?? rawContext.speciesMap ?? null;
  const zones = rawContext.zones ?? rawContext.hunts ?? [];
  const allZones = rawContext.allZones ?? rawContext.allHunts ?? zones;
  const player = rawContext.player ?? {};
  const worldRules = rawContext.worldRules ?? rawContext.consts ?? {};
  const layoutCatalog = rawContext.layoutCatalog ?? rawContext.pacing ?? HUNT_TIMING_DATA;
  const telemetry = rawContext.fieldTelemetry ?? rawContext.geoTracker ?? null;

  return {
    speciesCatalog,
    zones,
    allZones,
    player,
    worldRules,
    layoutCatalog,
    customRewards: rawContext.customRewards ?? null,
    timestamp: rawContext.timestamp ?? rawContext.now,
    getZoneLayout: rawContext.getZoneLayout
      ?? (telemetry ? (slug) => telemetry.getZoneLayout(slug) : null),
    getZoneWaveCount: rawContext.getZoneWaveCount
      ?? (telemetry ? (slug) => telemetry.getZoneWaveCount(slug) : null),
    getObservedClearsPerHour: rawContext.getObservedClearsPerHour
      ?? (telemetry ? (slug, id) => telemetry.getObservedClearsPerHour(slug, id ?? partner?.id) : null),
  };
}

function evaluateRoutes(partner, rawContext = {}, preferences = {}) {
  if (!partner || typeof partner !== 'object') {
    throw new Error('A valid partner Pokemon is required for route evaluation.');
  }

  const context = buildEvaluationContext(partner, rawContext);
  const timestamp = preferences.timestamp ?? context.timestamp ?? Date.now();
  const species = lookupSpecies(context.speciesCatalog, partner.speciesId);

  if (!species) {
    const label = partner.name ?? partner.nome ?? 'unknown';
    throw new Error(`Species ${partner.speciesId} (${label}) is missing from the species catalog.`);
  }
  if (!partner.stats || typeof partner.stats !== 'object') {
    throw new Error('Partner combat stats are required for route simulation.');
  }

  const rawDailyType = preferences.dailyElement !== undefined
    ? preferences.dailyElement
    : (context.player?.seasonalDay?.type ?? context.player?.diaSazonal?.tipo);
  const dailyElement = ELEMENT_TYPES.includes(rawDailyType) ? rawDailyType : null;

  const underdogShield = Boolean(dailyElement) && (
    preferences.underdogShield !== undefined
      ? Boolean(preferences.underdogShield)
      : hasUnderdogSeasonalShield(context.player)
  );

  const bike = preferences.bike !== undefined
    ? preferences.bike
    : resolveEquippedBike(context.player, context.worldRules);
  const bounties = preferences.bounties !== undefined
    ? preferences.bounties
    : resolveActiveBountyEffects(context.player, timestamp);
  const bestiary = preferences.bestiary !== undefined
    ? preferences.bestiary
    : computeBestiaryPointsByType(context.player, context.allZones, context.speciesCatalog);
  const xpMultipliers = preferences.xpMultipliers
    ?? resolveExperienceMultipliers(context.player, context.worldRules, timestamp);
  const capture = preferences.capture !== undefined
    ? preferences.capture
    : resolveCaptureConfiguration(context.player, context.worldRules, context.allZones, timestamp);

  const autoPotion = preferences.autoPotion === true;
  const accessibleOnly = preferences.accessibleOnly !== false;
  const rankingMode = normalizeRankingMode(preferences.rankingMode);

  const rawPartnerTypes = Array.isArray(partner.types) && partner.types.length > 0
    ? partner.types
    : Array.isArray(partner.tipos) && partner.tipos.length > 0
      ? partner.tipos
      : extractSpeciesTypes(species);
  const partnerTypes = rawPartnerTypes.map((typeName) => String(typeName).toUpperCase());

  const gymPodium = resolveGymPodiumBonus(partnerTypes, context.player);
  const demoralized = Boolean(partner.demoralized ?? partner.desmoralizado);

  const preparedPartner = {
    ...partner,
    name: partner.name ?? partner.nome ?? species.name ?? `#${partner.speciesId}`,
    level: partner.level ?? 1,
    types: partnerTypes,
    looktype: partner.looktype ?? species.looktype ?? null,
    stats: partner.stats,
    podiumFactor: gymPodium?.multiplier ?? 1,
    moraleFactor: demoralized ? 0.9 : 1,
  };

  const matchupLookup = createTypeMatchupLookup(context.worldRules);
  const moves = buildPartnerMoveSet(preparedPartner, species);
  const clock = typeof performance !== 'undefined' ? performance : Date;
  const startedAtMs = clock.now();

  const activeModifiers = {
    autoPotion,
    rankingMode,
    accessibleOnly,
    dailyElement,
    underdogShield,
    bike,
    bounties,
    bestiary,
    xpMultipliers,
    capture,
  };
  const dismountedModifiers = bike ? { ...activeModifiers, bike: null } : null;

  const evaluatedRoutes = [];
  let evaluatedZoneCount = 0;
  const trainerLevel = Number.isFinite(Number(context.player?.level))
    ? Number(context.player.level)
    : 0;
  for (const zone of (context.zones ?? [])) {
    if (accessibleOnly && !(trainerLevel >= readZoneLevel(zone))) {
      // Locked zones are discarded below when accessibleOnly is set, so skip their (most
      // expensive, high-HP) combat simulation and only keep the zone count accurate.
      if (zoneHasSimulatableSpawns(zone, context.speciesCatalog)) evaluatedZoneCount += 1;
      continue;
    }
    let route = simulateZonePerformance(
      zone,
      preparedPartner,
      moves,
      matchupLookup,
      context,
      activeModifiers,
    );

    if (route && dismountedModifiers && route.defeatable && route.clearDurationSec > 0.02) {
      const onFootRoute = simulateZonePerformance(
        zone,
        preparedPartner,
        moves,
        matchupLookup,
        context,
        dismountedModifiers,
      );
      if (onFootRoute && onFootRoute.clearsPerHour > route.clearsPerHour) {
        route = { ...onFootRoute, betterDismounted: true };
      }
    }

    if (route) {
      evaluatedRoutes.push(route);
      evaluatedZoneCount += 1;
    }
  }

  const metricField = RANKING_METRICS[rankingMode] ?? 'partnerXpPerHour';
  evaluatedRoutes.sort(
    (left, right) => (
      (right[metricField] - left[metricField]) ||
      (right.partnerXpPerHour - left.partnerXpPerHour) ||
      (left.level - right.level)
    ),
  );

  const candidatePool = accessibleOnly
    ? evaluatedRoutes.filter((route) => route.accessible)
    : evaluatedRoutes;

  const availableRegions = REGION_CATALOG
    .filter((reg) => candidatePool.some((route) => route.region === reg.id))
    .map((reg) => ({
      ...reg,
      topRoute: candidatePool.find((route) => route.region === reg.id && route.defeatable) ?? null,
      routeCount: candidatePool.filter((route) => route.region === reg.id).length,
    }));

  const selectedRegion = typeof preferences.region === 'string'
    && preferences.region
    && preferences.region !== 'all'
    ? preferences.region
    : '';

  const routes = selectedRegion
    ? candidatePool.filter((route) => route.region === selectedRegion)
    : candidatePool;

  return {
    partner: preparedPartner,
    species,
    moves,
    rankingMode,
    dailyElement,
    xpMultipliers,
    underdogShield,
    bounties,
    bestiary,
    autoPotion,
    hasAoeDisc: Boolean(preparedPartner.tmAoe),
    capture: capture && {
      ball: capture.ball,
      selectionSource: capture.selectionSource,
      continuousThrow: capture.continuousThrow,
      captureMultiplier: capture.captureMultiplier,
      shinyMultiplier: capture.shinyMultiplier,
      lootMultiplier: capture.lootMultiplier,
      baseShinyChance: capture.baseShinyChance,
    },
    eggShards: {
      minLevel: EGG_SHARD_DROP_TABLE.minLevel,
      shardsPerEgg: EGG_SHARD_DROP_TABLE.shardsPerEgg,
      hatchHours: EGG_SHARD_DROP_TABLE.hatchHours,
      unlocked: (Number(context.player?.level) || 0) >= EGG_SHARD_DROP_TABLE.minLevel,
    },
    gymPodium,
    demoralized,
    bike,
    selectedRegion,
    availableRegions,
    routes,
    totalZones: evaluatedZoneCount,
    computeTimeMs: Math.round(clock.now() - startedAtMs),
  };
}

function evaluateSingleBountySlot(
  partner,
  context,
  preferences,
  slotData,
  slotIndex,
  activeEffects,
  bestiary,
  timestamp,
) {
  const rankingMode = normalizeRankingMode(preferences.rankingMode);
  const metricField = RANKING_METRICS[rankingMode] ?? 'partnerXpPerHour';
  const allZones = context.allZones;
  const trainerLevel = Number.isFinite(Number(context.player?.level))
    ? Number(context.player.level)
    : 0;
  const accessibleZones = allZones.filter((zone) => readZoneLevel(zone) <= trainerLevel);
  const siblingEffects = activeEffects.filter((effect) => effect.slotIndex !== slotIndex);

  const baselinePreferences = {
    ...preferences,
    timestamp,
    rankingMode,
    region: '',
    bounties: siblingEffects,
    bestiary,
    accessibleOnly: false,
  };

  const readRouteScore = (route) => (route && route.defeatable ? route[metricField] : 0);
  const baselineRoutes = evaluateRoutes(
    partner,
    { ...context, zones: accessibleZones, allZones },
    baselinePreferences,
  ).routes;

  const baselineBySlug = new Map(baselineRoutes.map((route) => [route.slug, route]));
  const benchmarkRoute = baselineRoutes.reduce(
    (best, route) => (readRouteScore(route) > readRouteScore(best) ? route : best),
    null,
  );
  const benchmarkScore = readRouteScore(benchmarkRoute);

  const isZoneAccessible = (zone) => trainerLevel >= readZoneLevel(zone);
  const candidateIdSet = new Set(slotData.candidateIds);
  const zoneIndexByZone = new Map();
  const accessiblePositiveZonesByPokeId = new Map();
  const lockedPositiveZoneByPokeId = new Map();
  const fallbackAccessibleZeroZoneByPokeId = new Map();
  const fallbackLockedZeroZoneByPokeId = new Map();

  allZones.forEach((zone, zoneIndex) => {
    zoneIndexByZone.set(zone, zoneIndex);
    const zoneAccessible = isZoneAccessible(zone);
    const maxWeightByCandidate = new Map();
    for (const spawn of readZoneSpawns(zone)) {
      const id = Number(spawn?.pokeId);
      if (!Number.isFinite(id) || !candidateIdSet.has(id)) continue;
      const weight = readSpawnWeight(spawn);
      const prevWeight = maxWeightByCandidate.get(id);
      if (prevWeight === undefined || weight > prevWeight) {
        maxWeightByCandidate.set(id, weight);
      }
    }

    for (const [id, maxWeight] of maxWeightByCandidate.entries()) {
      if (maxWeight > 0) {
        if (zoneAccessible) {
          let zonesForId = accessiblePositiveZonesByPokeId.get(id);
          if (!zonesForId) {
            zonesForId = [];
            accessiblePositiveZonesByPokeId.set(id, zonesForId);
          }
          zonesForId.push(zone);
        } else if (!lockedPositiveZoneByPokeId.has(id)) {
          lockedPositiveZoneByPokeId.set(id, zone);
        }
      } else if (zoneAccessible) {
        if (!fallbackAccessibleZeroZoneByPokeId.has(id)) {
          fallbackAccessibleZeroZoneByPokeId.set(id, zone);
        }
      } else if (!fallbackLockedZeroZoneByPokeId.has(id)) {
        fallbackLockedZeroZoneByPokeId.set(id, zone);
      }
    }
  });

  const simulationCache = new Map();
  const bestMatchCache = new Map();
  const categoryHasNoMetricImpact = (category) => category === 'capture' && metricField !== 'shiniesPerHour';
  const readUnboostedRoute = (zone) => (zone ? baselineBySlug.get(zone.slug) ?? null : null);
  const readBoostedZoneRoute = (zone, id, category, stars) => {
    if (categoryHasNoMetricImpact(category)) {
      return readUnboostedRoute(zone);
    }
    const zoneIndex = zoneIndexByZone.get(zone);
    const key = `${zoneIndex}|${id}|${category}|${stars}`;
    if (!simulationCache.has(key)) {
      const effect = { slotIndex, pokeId: id, category, stars, amount: getBountyBonusAmount(category, stars) };
      const { routes } = evaluateRoutes(partner, { ...context, zones: [zone], allZones }, {
        ...baselinePreferences, bounties: [...siblingEffects, effect],
      });
      simulationCache.set(key, routes[0] ?? null);
    }
    return simulationCache.get(key);
  };

  const resolveCandidateMatch = (id, category, stars = slotData.stars) => {
    const accessiblePositiveZones = accessiblePositiveZonesByPokeId.get(id);
    if (accessiblePositiveZones && accessiblePositiveZones.length > 0) {
      const cacheKey = `${id}|${category}|${stars}`;
      if (!bestMatchCache.has(cacheKey)) {
        let bestZone = accessiblePositiveZones[0];
        let bestRoute = readBoostedZoneRoute(bestZone, id, category, stars);
        let bestScore = readRouteScore(bestRoute);

        for (let idx = 1; idx < accessiblePositiveZones.length; idx += 1) {
          const candidateZone = accessiblePositiveZones[idx];
          const candidateRoute = readBoostedZoneRoute(candidateZone, id, category, stars);
          const candidateScore = readRouteScore(candidateRoute);
          if (
            candidateScore > bestScore ||
            (candidateScore === bestScore && Boolean(candidateRoute?.defeatable) && !bestRoute?.defeatable)
          ) {
            bestZone = candidateZone;
            bestRoute = candidateRoute;
            bestScore = candidateScore;
          }
        }

        bestMatchCache.set(cacheKey, { zone: bestZone, route: bestRoute, accessible: true });
      }
      return bestMatchCache.get(cacheKey);
    }

    const lockedPositiveZone = lockedPositiveZoneByPokeId.get(id);
    if (lockedPositiveZone) {
      return { zone: lockedPositiveZone, route: null, accessible: false };
    }

    const fallbackAccessibleZeroZone = fallbackAccessibleZeroZoneByPokeId.get(id);
    if (fallbackAccessibleZeroZone) {
      return {
        zone: fallbackAccessibleZeroZone,
        route: readUnboostedRoute(fallbackAccessibleZeroZone),
        accessible: true,
      };
    }

    const fallbackLockedZeroZone = fallbackLockedZeroZoneByPokeId.get(id);
    if (fallbackLockedZeroZone) {
      return { zone: fallbackLockedZeroZone, route: null, accessible: false };
    }

    return { zone: null, route: null, accessible: false };
  };

  const deltaAgainstBenchmark = (score) => (
    benchmarkRoute && benchmarkScore > 0 ? score / benchmarkScore - 1 : null
  );

  const scoreCandidatesForCategory = (category) => {
    return slotData.candidateIds.map((id) => {
      const { zone, route: boostedRoute, accessible } = resolveCandidateMatch(id, category);
      const species = lookupSpecies(context.speciesCatalog, id);
      const name = species?.name ?? `#${id}`;
      const looktype = species?.looktype ?? null;
      const zoneSummary = zone
        ? {
            slug: zone.slug,
            title: readZoneTitle(zone),
            level: readZoneLevel(zone),
            region: resolveZoneRegion(zone),
          }
        : null;

      if (!accessible) {
        return {
          pokeId: id,
          name,
          looktype,
          zone: zoneSummary,
          accessible,
          isSelected: slotData.activeSpeciesId === id,
          score: 0,
          route: null,
          localGainRatio: null,
          benchmarkDeltaRatio: null,
          outperformsBenchmark: false,
          requiredStarsByCategory: null,
        };
      }

      const unboostedRoute = readUnboostedRoute(zone);
      const score = readRouteScore(boostedRoute);
      const unboostedScore = readRouteScore(unboostedRoute);

      return {
        pokeId: id,
        name,
        looktype,
        zone: zoneSummary,
        accessible,
        isSelected: slotData.activeSpeciesId === id,
        score,
        route: boostedRoute,
        localGainRatio: unboostedScore > 0 ? score / unboostedScore - 1 : null,
        benchmarkDeltaRatio: deltaAgainstBenchmark(score),
        outperformsBenchmark: false,
        requiredStarsByCategory: null,
      };
    });
  };

  const orderCandidates = (entries) => (
    entries.sort((left, right) => (Number(right.accessible) - Number(left.accessible)) || (right.score - left.score))
  );

  const candidates = orderCandidates(scoreCandidatesForCategory(slotData.category));

  const alternativeCategories = BOUNTY_CATEGORIES
    .filter((category) => category !== slotData.category)
    .map((category) => {
      const topCandidate = orderCandidates(scoreCandidatesForCategory(category))[0];
      return {
        category,
        amount: getBountyBonusAmount(category, slotData.stars),
        topCandidate: topCandidate?.accessible && topCandidate.score > 0 ? topCandidate : null,
      };
    })
    .sort((left, right) => (right.topCandidate?.score ?? 0) - (left.topCandidate?.score ?? 0));

  const surpassesBenchmark = (score) => benchmarkScore > 0 && score > benchmarkScore * (1 + 1e-6);
  for (const candidate of candidates) {
    candidate.outperformsBenchmark = Boolean(candidate.accessible && surpassesBenchmark(candidate.score));
  }

  const canCategoryImproveScore = (category, zone) => (
    !categoryHasNoMetricImpact(category) &&
    (category !== 'defense' || (readUnboostedRoute(zone)?.faintsPerHour ?? 0) > 0)
  );
  const canCategoryImproveCandidate = (category, id) => {
    const positiveZones = accessiblePositiveZonesByPokeId.get(id);
    return Boolean(positiveZones?.some((zone) => canCategoryImproveScore(category, zone)));
  };

  const thresholdsBySpecies = new Map(
    candidates.filter((entry) => entry.accessible).map((entry) => [entry.pokeId, {}]),
  );

  for (const category of BOUNTY_CATEGORIES) {
    let remainingIds = [...thresholdsBySpecies.keys()].filter(
      (id) => canCategoryImproveCandidate(category, id),
    );

    for (let stars = 1; stars <= 5 && remainingIds.length > 0; stars += 1) {
      remainingIds = remainingIds.filter((id) => {
        const score = readRouteScore(resolveCandidateMatch(id, category, stars).route);
        if (!surpassesBenchmark(score)) {
          return true;
        }
        thresholdsBySpecies.get(id)[category] = stars;
        return false;
      });
    }
  }

  for (const candidate of candidates) {
    candidate.requiredStarsByCategory = thresholdsBySpecies.get(candidate.pokeId) ?? null;
  }

  const upgradePaths = BOUNTY_CATEGORIES
    .map((category) => {
      const viableStars = candidates
        .map((entry) => entry.requiredStarsByCategory?.[category])
        .filter(Boolean);
      if (viableStars.length === 0) {
        return null;
      }
      const minimumStars = Math.min(...viableStars);
      return {
        category,
        stars: minimumStars,
        matchingSpecies: candidates
          .filter((entry) => entry.requiredStarsByCategory?.[category] === minimumStars)
          .map((entry) => ({ pokeId: entry.pokeId, name: entry.name, looktype: entry.looktype })),
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.stars - right.stars);

  return {
    metricField,
    benchmarkRoute,
    benchmarkScore,
    candidates,
    alternativeCategories,
    upgradePaths,
  };
}

function evaluateBountyBoard(partner, rawContext = {}, preferences = {}) {
  const context = buildEvaluationContext(partner, rawContext);
  const timestamp = preferences.timestamp ?? context.timestamp ?? Date.now();
  const dateKey = preferences.dateKey ?? resolveCycleDateKey(timestamp);
  const unlockedSlotCount = resolveUnlockedBountySlotCount(context.player);
  const board = normalizePlayerBountyBoard(context.player, dateKey);
  const activeEffects = preferences.bounties !== undefined
    ? preferences.bounties
    : resolveActiveBountyEffects(context.player, timestamp);
  const bestiary = preferences.bestiary !== undefined
    ? preferences.bestiary
    : computeBestiaryPointsByType(context.player, context.allZones, context.speciesCatalog);

  const rankingMode = normalizeRankingMode(preferences.rankingMode);
  const metricField = RANKING_METRICS[rankingMode] ?? 'partnerXpPerHour';
  // Every batch below would otherwise recompute these from the full zone list.
  const sharedPreferences = {
    ...preferences,
    xpMultipliers: preferences.xpMultipliers
      ?? resolveExperienceMultipliers(context.player, context.worldRules, timestamp),
    capture: preferences.capture !== undefined
      ? preferences.capture
      : resolveCaptureConfiguration(context.player, context.worldRules, context.allZones, timestamp),
  };

  const slots = [0, 1].map((slotIndex) => {
    const isLocked = slotIndex >= unlockedSlotCount;
    const rawSlot = board.slots[slotIndex];
    const candidateIds = rawSlot?.candidateIds ?? [];
    const category = rawSlot?.category ?? null;
    const stars = rawSlot?.stars ?? null;
    const activeSpeciesId = rawSlot?.activeSpeciesId ?? null;
    const rerolls = rawSlot?.rerolls ?? [0, 0, 0];
    const hasRoll = Boolean(!isLocked && category && stars && candidateIds.length > 0);

    if (!hasRoll) {
      return {
        slotIndex,
        isLocked,
        hasRoll: false,
        candidateIds,
        activeSpeciesId,
        category,
        stars,
        bonusAmount: category && stars ? getBountyBonusAmount(category, stars) : 0,
        rerolls,
        metricField,
        benchmarkRoute: null,
        benchmarkScore: 0,
        candidates: [],
        alternativeCategories: [],
        upgradePaths: [],
      };
    }

    const evaluation = evaluateSingleBountySlot(
      partner,
      context,
      sharedPreferences,
      rawSlot,
      slotIndex,
      activeEffects,
      bestiary,
      timestamp,
    );

    return {
      slotIndex,
      isLocked: false,
      hasRoll: true,
      candidateIds,
      activeSpeciesId,
      category,
      stars,
      bonusAmount: getBountyBonusAmount(category, stars),
      rerolls,
      ...evaluation,
    };
  });

  return {
    dateKey,
    unlockedSlotCount,
    rankingMode,
    metricField,
    slots,
  };
}

module.exports = {
  evaluateRoutes,
  evaluateBountyBoard,
  resolveZoneLayoutTiming,
  clearCombatMemo,
};
