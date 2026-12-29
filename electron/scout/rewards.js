'use strict';

const {
  ELEMENT_TYPES,
  BATTLE_CONSTANTS,
  PACING_MODEL,
  GYM_RANK_BONUS_PCT,
  BIKE_TIER_ALIASES,
  BIKE_TIER_SPEEDS,
  BIKE_TIER_LABELS,
  BOUNTY_CATEGORY_ALIASES,
  BOUNTY_STAR_TABLES,
  MAX_EXTRA_SPAWNS,
  BESTIARY_TIERS,
  EGG_SHARD_DROP_TABLE,
  CAPTURE_BRACKET_DIVISORS,
  SPECIAL_RARITY_DEX_IDS,
  EXPERIENCE_SOURCE_LABELS,
  COIN_CURVE,
  CYCLE_TIME_SHIFT_MS,
} = require('./constants');
const {
  readZoneLevel,
  readZoneSpawns,
  isOutlandHunt,
  lookupSpecies,
  extractSpeciesTypes,
} = require('./state-store');

function experienceForLevel(level) {
  const safeLevel = Math.max(1, Number(level) || 1);
  if (safeLevel <= 150) {
    return Math.floor((6 * safeLevel * safeLevel) / 10) + 8;
  }
  return Math.round((0.6 * 150 * 150) * ((safeLevel / 150) ** 1.25));
}

function baseCoinsForLevel(level) {
  const safeLevel = Math.max(1, Number(level) || 1);
  const rawCoins = Math.round(36 * (safeLevel ** COIN_CURVE.exponent));
  return Math.min(COIN_CURVE.capBaseCoins, Math.max(1, rawCoins));
}

function targetGrossCoinsPerDefeat(level) {
  const safeLevel = Math.max(1, Number(level) || 1);
  const baseline = safeLevel <= COIN_CURVE.capLevel
    ? baseCoinsForLevel(safeLevel)
    : COIN_CURVE.capBaseCoins * ((safeLevel / COIN_CURVE.capLevel) ** COIN_CURVE.highLevelExponent);
  return Math.round(baseline * COIN_CURVE.lootMultiplier);
}

function zoneCoinsPerDefeat(level) {
  const baseCoins = baseCoinsForLevel(level);
  const bonusDropValue = Math.max(0, targetGrossCoinsPerDefeat(level) - baseCoins);
  return baseCoins + bonusDropValue;
}

function eggShardChanceForZone(zone, lootMultiplier = 1) {
  if (!zone || isOutlandHunt(zone)) {
    return 0;
  }
  const zoneLevel = readZoneLevel(zone);
  if (!Number.isFinite(zoneLevel) || zoneLevel < EGG_SHARD_DROP_TABLE.minLevel) {
    return 0;
  }

  let reachedStep = 0;
  for (const threshold of EGG_SHARD_DROP_TABLE.levelThresholds) {
    if (threshold > zoneLevel) {
      break;
    }
    reachedStep += 1;
  }
  if (reachedStep <= 0) {
    return 0;
  }

  const stepIncrement = EGG_SHARD_DROP_TABLE.baseRate * EGG_SHARD_DROP_TABLE.stepGrowth;
  const rawRate = EGG_SHARD_DROP_TABLE.baseRate + (reachedStep - 1) * stepIncrement;
  return rawRate * (Number(lootMultiplier) || 1);
}

function resolveCycleDateKey(timestamp = Date.now()) {
  return new Date(Number(timestamp) - CYCLE_TIME_SHIFT_MS).toISOString().slice(0, 10);
}

function computeDailyElementFactor(dailyType, attackerTypes, defenderTypes) {
  if (!dailyType) {
    return 1;
  }
  const offenseBonus = Array.isArray(attackerTypes) && attackerTypes.includes(dailyType) ? 2 : 1;
  const defenseResistance = Array.isArray(defenderTypes) && defenderTypes.includes(dailyType) ? 4 : 1;
  return offenseBonus / defenseResistance;
}

function hasUnderdogSeasonalShield(player) {
  const serverMedian = Number(player?.shop?.serverMedianLevel ?? player?.loja?.medianaServidor);
  const trainerLevel = Number(player?.level);
  return (
    Number.isFinite(serverMedian) &&
    serverMedian > 1 &&
    Number.isFinite(trainerLevel) &&
    trainerLevel < serverMedian
  );
}

function resolveGymPodiumBonus(partnerTypes, player) {
  const podiumSource = player?.gymPodium
    ?? player?.gyms
    ?? player?.ginasiosPodio
    ?? player?.ginasios
    ?? null;

  if (!podiumSource || !Array.isArray(partnerTypes) || partnerTypes.length === 0) {
    return null;
  }

  let highestRank = 0;
  for (const rawType of partnerTypes) {
    const typeKey = String(rawType).toUpperCase();
    let candidateRank;

    if (podiumSource instanceof Map) {
      candidateRank = podiumSource.get(typeKey);
    } else if (podiumSource instanceof Set) {
      candidateRank = podiumSource.has(typeKey) ? 1 : 0;
    } else if (Array.isArray(podiumSource)) {
      candidateRank = podiumSource.some((entry) => String(entry).toUpperCase() === typeKey) ? 1 : 0;
    } else if (typeof podiumSource === 'object') {
      candidateRank = podiumSource[typeKey];
    }

    const rank = Math.floor(Number(candidateRank) || 0);
    if (GYM_RANK_BONUS_PCT[rank] > 0 && (!highestRank || rank < highestRank)) {
      highestRank = rank;
    }
  }

  if (!highestRank) {
    return null;
  }

  const bonusPct = GYM_RANK_BONUS_PCT[highestRank];
  return {
    rank: highestRank,
    bonusPct,
    multiplier: 1 + bonusPct / 100,
  };
}

function normalizeBikeTier(rawTier) {
  if (!rawTier) {
    return null;
  }
  return BIKE_TIER_ALIASES[String(rawTier).toLowerCase()] ?? null;
}

function resolveEquippedBike(player, worldRules) {
  const bikeRecord = player?.bike ?? player?.bicicleta;
  const rawTier = bikeRecord?.equippedRarity ?? bikeRecord?.rarity ?? bikeRecord?.equipadaRar;
  const equippedFlag = bikeRecord?.equipped !== undefined
    ? bikeRecord.equipped
    : bikeRecord?.equipada;

  if (
    !rawTier ||
    (equippedFlag !== undefined && !equippedFlag) ||
    (equippedFlag === undefined && !bikeRecord?.rarity)
  ) {
    return null;
  }

  const canonicalTier = normalizeBikeTier(rawTier);
  const catalogTiers = worldRules?.bikes?.rarities ?? worldRules?.bicicletas?.raridades ?? [];
  const tierDefinition = catalogTiers.find(
    (item) => item.id === rawTier || normalizeBikeTier(item.id) === canonicalTier,
  );

  const speedBonus = Number(
    tierDefinition?.speed ??
    tierDefinition?.velocidade ??
    (canonicalTier ? BIKE_TIER_SPEEDS[canonicalTier] : 0),
  ) || 0;

  if (!(speedBonus > 0)) {
    return null;
  }

  const tier = canonicalTier ?? String(rawTier);
  const label = tierDefinition?.en
    ?? tierDefinition?.label
    ?? BIKE_TIER_LABELS[tier]
    ?? tierDefinition?.rotulo
    ?? tier;

  return {
    tier,
    label,
    speedBonus,
  };
}

function applyBikeToLayoutTiming(layoutTiming, bikeSpeed) {
  const speed = Number(bikeSpeed);
  if (!(speed > 0)) {
    return layoutTiming;
  }

  const scaleTravel = (totalSec, stationarySec) => stationarySec + (totalSec - stationarySec) / (1 + speed);
  const stationaryRatio = layoutTiming.seconds > 0
    ? layoutTiming.stationarySeconds / layoutTiming.seconds
    : PACING_MODEL.defaultStationaryShare;

  return {
    ...layoutTiming,
    seconds: scaleTravel(layoutTiming.seconds, layoutTiming.stationarySeconds),
    aoeSeconds: scaleTravel(layoutTiming.aoeSeconds, layoutTiming.stationaryAoeSeconds),
    bounds: layoutTiming.bounds.map((bound) => scaleTravel(bound, bound * stationaryRatio)),
    bikeSpeed: speed,
  };
}

function normalizeBountyCategory(rawCategory) {
  if (!rawCategory) {
    return null;
  }
  return BOUNTY_CATEGORY_ALIASES[String(rawCategory).toLowerCase()] ?? null;
}

function getBountyBonusAmount(category, stars) {
  const canonical = normalizeBountyCategory(category);
  return (canonical ? BOUNTY_STAR_TABLES[canonical]?.[stars - 1] : 0) ?? 0;
}

function parseSpeciesId(rawValue) {
  const numeric = typeof rawValue === 'number' || typeof rawValue === 'string'
    ? Number(rawValue)
    : NaN;
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizeBountySlot(rawSlot) {
  if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) {
    return null;
  }

  let candidateIds = null;
  const rawCandidates = rawSlot.candidateIds ?? rawSlot.speciesIds ?? rawSlot.lista;
  if (Array.isArray(rawCandidates)) {
    const distinctIds = [...new Set(rawCandidates.map(parseSpeciesId))];
    if (distinctIds.length > 0 && distinctIds.length <= 9 && distinctIds.every((id) => id != null)) {
      candidateIds = distinctIds;
    }
  }

  const rawActiveId = rawSlot.activeSpeciesId ?? rawSlot.selectedPokeId ?? rawSlot.pk;
  let activeSpeciesId = !candidateIds || rawActiveId == null ? null : parseSpeciesId(rawActiveId);
  if (activeSpeciesId != null && !candidateIds.includes(activeSpeciesId)) {
    activeSpeciesId = null;
  }

  const category = normalizeBountyCategory(rawSlot.category ?? rawSlot.bonus);
  const stars = Number(rawSlot.stars ?? rawSlot.est);
  const hasRolledBonus = Boolean(
    candidateIds &&
    category &&
    Number.isInteger(stars) &&
    stars >= 1 &&
    stars <= 5,
  );

  const rawRerolls = Array.isArray(rawSlot.rerolls ?? rawSlot.rerollCounts ?? rawSlot.n)
    ? (rawSlot.rerolls ?? rawSlot.rerollCounts ?? rawSlot.n)
    : [];
  const rerolls = [0, 1, 2].map((index) => {
    const count = Math.floor(Number(rawRerolls[index]));
    return Number.isFinite(count) && count > 0 ? Math.min(count, 1000) : 0;
  });

  if (!candidateIds && activeSpeciesId == null && !hasRolledBonus && rerolls.every((count) => count === 0)) {
    return null;
  }

  return {
    candidateIds,
    activeSpeciesId,
    category: hasRolledBonus ? category : null,
    stars: hasRolledBonus ? stars : null,
    rerolls,
  };
}

function resolveUnlockedBountySlotCount(player) {
  const secondSlotFlag = player?.automation?.secondBountySlot
    ?? player?.automation?.secondPreyCard
    ?? player?.automation?.preyCartela2;
  return Number(secondSlotFlag) > 0 ? 2 : 1;
}

function normalizePlayerBountyBoard(player, expectedDateKey) {
  const rawBoard = player?.automation?.bounties ?? player?.automation?.prey;
  const boardDate = rawBoard?.dateKey ?? rawBoard?.day ?? rawBoard?.dia;

  if (
    !rawBoard ||
    typeof rawBoard !== 'object' ||
    Array.isArray(rawBoard) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(String(boardDate ?? '')) ||
    boardDate !== expectedDateKey
  ) {
    return {
      dateKey: String(expectedDateKey ?? ''),
      slots: [null, null],
    };
  }

  const rawSlots = Array.isArray(rawBoard.slots ?? rawBoard.cards ?? rawBoard.cartelas)
    ? (rawBoard.slots ?? rawBoard.cards ?? rawBoard.cartelas)
    : [];

  return {
    dateKey: expectedDateKey,
    slots: [0, 1].map((slotIdx) => normalizeBountySlot(rawSlots[slotIdx])),
  };
}

function resolveActiveBountyEffects(player, timestamp = Date.now()) {
  const dateKey = resolveCycleDateKey(timestamp);
  const board = normalizePlayerBountyBoard(player, dateKey);
  const unlockedSlots = resolveUnlockedBountySlotCount(player);
  const activeEffects = [];

  board.slots.forEach((slot, slotIndex) => {
    if (!slot || slotIndex >= unlockedSlots || slot.activeSpeciesId == null || !slot.category || !slot.stars) {
      return;
    }
    activeEffects.push({
      slotIndex,
      pokeId: slot.activeSpeciesId,
      category: slot.category,
      stars: slot.stars,
      amount: getBountyBonusAmount(slot.category, slot.stars),
    });
  });

  return activeEffects;
}

function bountyAttackFactor(effects, pokeId) {
  let factor = 1;
  for (const effect of (effects ?? [])) {
    if (normalizeBountyCategory(effect.category ?? effect.bonus) === 'damage' && effect.pokeId === pokeId) {
      factor *= 1 + (effect.amount ?? effect.value ?? 0) / 100;
    }
  }
  return factor;
}

function bountyIncomingDamageFactor(effects, pokeId) {
  let factor = 1;
  for (const effect of (effects ?? [])) {
    if (normalizeBountyCategory(effect.category ?? effect.bonus) === 'defense' && effect.pokeId === pokeId) {
      factor *= 1 - (effect.amount ?? effect.value ?? 0) / 100;
    }
  }
  return factor;
}

function bountyCaptureFactor(effects, pokeId) {
  let factor = 1;
  for (const effect of (effects ?? [])) {
    if (normalizeBountyCategory(effect.category ?? effect.bonus) === 'capture' && effect.pokeId === pokeId) {
      factor *= 1 + (effect.amount ?? effect.value ?? 0) / 100;
    }
  }
  return factor;
}

function bountyExtraSpawnCount(effects, pokeId) {
  let extraCount = 0;
  for (const effect of (effects ?? [])) {
    if (normalizeBountyCategory(effect.category ?? effect.bonus) === 'spawn' && effect.pokeId === pokeId) {
      extraCount += effect.amount ?? effect.value ?? 0;
    }
  }
  return Math.min(MAX_EXTRA_SPAWNS, extraCount);
}

function basisPointsForDefeats(defeats) {
  const total = Number(defeats) || 0;
  let earnedBp = 0;
  for (const tier of BESTIARY_TIERS) {
    if (total >= tier.defeats) {
      earnedBp = tier.basisPoints;
    }
  }
  return earnedBp;
}

function computeBestiaryPointsByType(player, allZones, speciesCatalog) {
  const pokedex = player?.pokedex;
  if (!pokedex || typeof pokedex !== 'object') {
    return null;
  }

  const pointsByType = Object.fromEntries(ELEMENT_TYPES.map((typeName) => [typeName, 0]));
  const distinctZonePokeIds = new Set();

  for (const zone of (allZones ?? [])) {
    if (zone?.area === 'outland') {
      continue;
    }
    for (const spawn of readZoneSpawns(zone)) {
      const id = Number(spawn?.pokeId);
      if (Number.isInteger(id) && id > 0) {
        distinctZonePokeIds.add(id);
      }
    }
  }

  const variantsByNationalDex = new Map();
  for (const pokeId of [...distinctZonePokeIds].sort((a, b) => a - b)) {
    const nationalKey = pokeId >= 13000 ? pokeId % 1000 : pokeId;
    if (!Number.isFinite(nationalKey) || nationalKey < 1) {
      continue;
    }
    if (!variantsByNationalDex.has(nationalKey)) {
      variantsByNationalDex.set(nationalKey, new Set([nationalKey]));
    }
    variantsByNationalDex.get(nationalKey).add(pokeId);
  }

  for (const [, variantSet] of variantsByNationalDex.entries()) {
    let species = null;
    for (const candidateId of variantSet) {
      species = lookupSpecies(speciesCatalog, candidateId);
      if (species) {
        break;
      }
    }
    if (!species) {
      continue;
    }

    const types = [...new Set(extractSpeciesTypes(species))].filter(
      (typeName) => ELEMENT_TYPES.includes(typeName),
    );
    if (types.length === 0) {
      continue;
    }

    let combinedDefeats = 0;
    for (const variantId of variantSet) {
      combinedDefeats += Number(pokedex[variantId]?.k) || 0;
    }

    const bp = basisPointsForDefeats(combinedDefeats);
    if (bp > 0) {
      for (const typeName of types) {
        pointsByType[typeName] += bp;
      }
    }
  }

  return pointsByType;
}

function computeBestiaryDamageFactor(pointsByType, defenderTypes) {
  if (!pointsByType || !Array.isArray(defenderTypes)) {
    return 1;
  }

  let totalBp = 0;
  const counted = new Set();
  for (const rawType of defenderTypes) {
    const typeKey = String(rawType ?? '').toUpperCase();
    if (typeKey && !counted.has(typeKey)) {
      counted.add(typeKey);
      totalBp += Number(pointsByType[typeKey]) || 0;
    }
  }
  return totalBp > 0 ? 1 + totalBp / 10_000 : 1;
}

function shopBoostActive(shop, timestamp, key, wireKey = key) {
  const until = Number(shop?.boosts?.[key] ?? shop?.boosts?.[wireKey]);
  const paused = shop?.pausedBoosts ?? shop?.boostsPausados;
  return Number.isFinite(until) && timestamp < until && !(Number(paused?.[key] ?? paused?.[wireKey]) > 0);
}

function resolveExperienceMultipliers(player, worldRules, timestamp = Date.now()) {
  const serverBreakdown = player?.xpBonus ?? player?.bonusXp;
  const rawComponents = serverBreakdown?.parts ?? serverBreakdown?.partes;

  if (serverBreakdown && Array.isArray(rawComponents)) {
    const readFactor = (entry, field) => Number(entry?.[field]) || 1;
    const computeResidual = (field) => {
      // An omitted total cannot override the individual multipliers.
      if (!(Number(serverBreakdown[field]) > 0)) return 1;
      const knownProduct = rawComponents.reduce((acc, part) => acc * readFactor(part, field), 1);
      const residual = readFactor(serverBreakdown, field) / knownProduct;
      return Math.abs(residual - 1) < 1e-4 ? 1 : residual;
    };

    const activeComponents = rawComponents.filter((part) => {
      const expiresAt = Number(part?.until ?? part?.ate);
      return !(expiresAt > 0) || expiresAt > timestamp;
    });
    activeComponents.push({
      id: 'other',
      tr: computeResidual('tr'),
      pk: computeResidual('pk'),
    });

    const sources = [];
    for (const part of activeComponents) {
      const trainerMult = readFactor(part, 'tr');
      const partnerMult = readFactor(part, 'pk');
      if (trainerMult === 1 && partnerMult === 1) {
        continue;
      }

      const label = EXPERIENCE_SOURCE_LABELS[part.id] ?? 'Extra Bonus';
      if (Math.abs(trainerMult - partnerMult) < 1e-9) {
        sources.push({ id: part.id, label, multiplier: trainerMult, target: 'both' });
      } else if (partnerMult === 1) {
        sources.push({ id: part.id, label, multiplier: trainerMult, target: 'trainer' });
      } else if (trainerMult === 1) {
        sources.push({ id: part.id, label, multiplier: partnerMult, target: 'partner' });
      } else {
        sources.push(
          { id: part.id, label: `${label} (Partner)`, multiplier: partnerMult, target: 'partner' },
          { id: part.id, label: `${label} (Trainer)`, multiplier: trainerMult, target: 'trainer' },
        );
      }
    }

    return {
      partner: activeComponents.reduce((acc, part) => acc * readFactor(part, 'pk'), 1),
      trainer: activeComponents.reduce((acc, part) => acc * readFactor(part, 'tr'), 1),
      sources,
    };
  }

  const boostDefinitions = worldRules?.boostTypes ?? worldRules?.tiposBoost ?? [];
  const shopState = player?.shop ?? player?.loja ?? {};
  const readShopBoost = (boostKey) => {
    if (!shopBoostActive(shopState, timestamp, boostKey)) {
      return 1;
    }
    const definition = boostDefinitions.find((item) => (item.key ?? item.chave) === boostKey);
    return Number(definition?.mult) || 1;
  };

  let partner = 1;
  let trainer = 1;
  const sources = [];

  const registerSource = (entry) => {
    sources.push(entry);
    if (entry.target === 'both' || entry.target === 'partner') {
      partner *= entry.multiplier;
    }
    if (entry.target === 'both' || entry.target === 'trainer') {
      trainer *= entry.multiplier;
    }
  };

  if (timestamp < (Number(shopState.vipUntil ?? shopState.vipAte) || 0)) {
    registerSource({ id: 'vip', label: 'VIP', multiplier: 1.5, target: 'both' });
  }

  const trainerBoost = readShopBoost('xp');
  if (trainerBoost > 1) {
    registerSource({ id: 'boostXp', label: 'XP Boost', multiplier: trainerBoost, target: 'trainer' });
  }

  const partnerBoost = readShopBoost('pokexp');
  if (partnerBoost > 1) {
    registerSource({ id: 'boostPokexp', label: 'Partner XP Boost', multiplier: partnerBoost, target: 'partner' });
  }

  if (Number(player?.guildBonusPct) > 0) {
    registerSource({
      id: 'guild',
      label: 'Guild Rank',
      multiplier: 1 + Number(player.guildBonusPct) / 100,
      target: 'both',
    });
  }

  if (timestamp < (Number(player?.guild?.boostUntil ?? player?.guild?.boostAte) || 0)) {
    registerSource({ id: 'guildBoost', label: 'Guild Boost', multiplier: 1.1, target: 'both' });
  }

  for (const [platformKey, platformLabel] of [['twitch', 'Twitch'], ['kick', 'Kick']]) {
    const stream = player?.[platformKey];
    if (timestamp < (Number(stream?.bonus?.xp) || 0) && Number(stream?.pct) > 0) {
      registerSource({
        id: platformKey,
        label: platformLabel,
        multiplier: 1 + Number(stream.pct) / 100,
        target: 'both',
      });
    }
  }

  const liveEvent = player?.event ?? player?.evento;
  if (liveEvent && timestamp < (Number(liveEvent.endsAt ?? liveEvent.terminaEm) || 0)) {
    const trainerPct = Number(liveEvent.trainerXpPct ?? liveEvent.xpTreinadorPct) || 0;
    const partnerPct = Number(liveEvent.pokemonXpPct ?? liveEvent.xpPokemonPct) || 0;

    if (trainerPct > 0 && trainerPct === partnerPct) {
      registerSource({ id: 'event', label: 'Event', multiplier: 1 + trainerPct / 100, target: 'both' });
    } else {
      if (partnerPct > 0) {
        registerSource({ id: 'event', label: 'Event (Partner)', multiplier: 1 + partnerPct / 100, target: 'partner' });
      }
      if (trainerPct > 0) {
        registerSource({ id: 'event', label: 'Event (Trainer)', multiplier: 1 + trainerPct / 100, target: 'trainer' });
      }
    }
  }

  const catchUp = shopState.catchUp ?? shopState.atrasados;
  const targetLevel = Number(catchUp?.targetLevel ?? catchUp?.alvo) || 0;
  if (catchUp && Number(catchUp.mult) > 1 && (Number(player?.level) || 0) < targetLevel) {
    registerSource({ id: 'catchUp', label: 'Catch-up Boost', multiplier: Number(catchUp.mult), target: 'both' });
  }

  return { partner, trainer, sources };
}

function resolveCaptureConfiguration(player, worldRules, allZones, timestamp = Date.now()) {
  const catalogBalls = worldRules?.ballCatalog ?? worldRules?.catalogoBolas ?? [];
  if (!Array.isArray(catalogBalls) || catalogBalls.length === 0) {
    return null;
  }

  const isOwned = (ball) => (Number(player?.balls?.[ball.id]) || 0) > 0;
  const preferredIds = new Set((player?.automation?.ballIds ?? []).map(Number));
  const pickStrongestBall = (candidates) => (
    [...candidates].sort((left, right) => right.catchRate - left.catchRate)[0] ?? null
  );

  const markedInBag = pickStrongestBall(
    catalogBalls.filter((ball) => preferredIds.has(Number(ball.id)) && isOwned(ball)),
  );
  const chosenBall = markedInBag
    ?? pickStrongestBall(catalogBalls.filter(isOwned))
    ?? pickStrongestBall(catalogBalls.filter((ball) => ball.purchasable ?? ball.compravel))
    ?? catalogBalls[0];

  const boostDefinitions = worldRules?.boostTypes ?? worldRules?.tiposBoost ?? [];
  const shop = player?.shop ?? player?.loja;
  const readBoost = (englishKey, wireKey = englishKey) => {
    if (!shopBoostActive(shop, timestamp, englishKey, wireKey)) {
      return 1;
    }
    const found = boostDefinitions.find(
      (entry) => (entry.key ?? entry.chave) === englishKey || (entry.key ?? entry.chave) === wireKey,
    );
    return Number(found?.mult) || 1;
  };

  const wildNationalIds = new Set();
  for (const zone of (allZones ?? [])) {
    for (const spawn of readZoneSpawns(zone)) {
      const id = Number(spawn?.pokeId);
      if (Number.isFinite(id) && id > 0) {
        wildNationalIds.add(id >= 13000 ? id % 1000 : id);
      }
    }
  }

  const autoSettings = player?.automation ?? {};
  const rawFormula = worldRules?.captureRules ?? worldRules?.captura ?? {};
  const shinyRate = worldRules?.shinyRate ?? worldRules?.chanceShiny;

  return {
    ball: chosenBall,
    selectionSource: markedInBag ? 'marked' : isOwned(chosenBall) ? 'inventory' : 'fallback',
    continuousThrow: Boolean(
      autoSettings.autoBallNonStop ||
      autoSettings.autoBallSemParar ||
      (autoSettings.autoBall && !(autoSettings.autoBallUntilCapture ?? autoSettings.autoBallAteCapturar)),
    ),
    captureMultiplier: readBoost('capture', 'captura'),
    shinyMultiplier: readBoost('shiny'),
    lootMultiplier: readBoost('loot'),
    baseShinyChance: shinyRate === 0 || shinyRate === '0' ? 0 : Number(shinyRate) || 1 / 24000,
    formula: {
      baseRate: Number(rawFormula.base) || 0.0075,
      minChance: Number(rawFormula.floor ?? rawFormula.piso) || 0.003,
      maxChance: Number(rawFormula.ceiling ?? rawFormula.teto) || 0.1,
      rarityDivisor: Number(rawFormula.rarityDivisor ?? rawFormula.raridadeDiv) || 17,
      unpricedNpcValue: Number(rawFormula.fallbackPrice ?? rawFormula.precoSemPreco) || 6.5e9,
      bracketDivisors: rawFormula.tierFactors ?? rawFormula.porDegrau ?? null,
    },
    wildNationalIds,
    shinySprites: worldRules?.shinyLooks ?? null,
  };
}

function readEvolutionThreshold(species) {
  if (!species || typeof species !== 'object') {
    return 0;
  }
  const evoLevel = Number(species.evolveLevel);
  if (!(evoLevel > 0)) {
    return 0;
  }
  if (species.evolvesToId !== undefined) {
    return Number(species.evolvesToId) > 0 ? evoLevel : 0;
  }
  if (species.evolvesTo !== undefined && species.evolvesTo !== null && species.evolvesTo !== false) {
    return Number(species.evolvesTo) === 0 ? 0 : evoLevel;
  }
  return evoLevel;
}

function inferCaptureBracket(species, speciesCatalog) {
  const explicit = Number(species?.catchTier ?? species?.tetoCaptura);
  if (explicit > 0) {
    return explicit;
  }

  let evoLevel = readEvolutionThreshold(species);
  if (!(evoLevel > 0) && Number(species?.pokeId) >= 13000) {
    const nationalSpecies = lookupSpecies(speciesCatalog, Number(species.pokeId) % 1000);
    evoLevel = readEvolutionThreshold(nationalSpecies);
  }

  if (evoLevel > 0) {
    if (evoLevel <= 25) return 20;
    if (evoLevel <= 55) return 40;
  }
  return 100;
}

function computeCorpseCaptureChance(species, explicitBracket, captureConfig, speciesCatalog) {
  const { formula } = captureConfig;
  const ballPower = Number(captureConfig.ball?.catchRate) || 1;
  if (ballPower >= 255) {
    return 1;
  }

  const pokeId = Number(species?.pokeId);
  const nationalDex = pokeId >= 13000 ? pokeId % 1000 : pokeId;
  const usesStandardBracket = (
    Number.isFinite(pokeId) &&
    captureConfig.wildNationalIds.has(nationalDex) &&
    !SPECIAL_RARITY_DEX_IDS.has(nationalDex)
  );

  let difficultyDivisor;
  if (usesStandardBracket) {
    const bracket = explicitBracket ?? inferCaptureBracket(species, speciesCatalog);
    const divisorTable = formula.bracketDivisors ?? CAPTURE_BRACKET_DIVISORS;
    difficultyDivisor = Number(divisorTable?.[bracket])
      || Number(divisorTable?.[100])
      || CAPTURE_BRACKET_DIVISORS[100];
  } else {
    const npcPrice = Number(species?.priceNpc) > 0
      ? Number(species.priceNpc)
      : formula.unpricedNpcValue;
    const priceMagnitude = Math.log10(Math.max(100, npcPrice)) - 1;
    difficultyDivisor = 1 + (priceMagnitude ** 3) / (formula.rarityDivisor ?? 17);
  }

  const rawProbability = formula.baseRate * (ballPower / difficultyDivisor) * BATTLE_CONSTANTS.defeatedCaptureBonus;
  return Math.max(formula.minChance, Math.min(formula.maxChance, rawProbability));
}

function speciesHasShinyVariant(pokeId, shinySprites) {
  if (!shinySprites) {
    return true;
  }
  return pokeId in shinySprites || (pokeId >= 13000 && (pokeId % 1000) in shinySprites);
}

module.exports = {
  experienceForLevel,
  baseCoinsForLevel,
  targetGrossCoinsPerDefeat,
  zoneCoinsPerDefeat,
  eggShardChanceForZone,
  resolveCycleDateKey,
  computeDailyElementFactor,
  hasUnderdogSeasonalShield,
  resolveGymPodiumBonus,
  resolveEquippedBike,
  applyBikeToLayoutTiming,
  normalizeBountyCategory,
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
};
