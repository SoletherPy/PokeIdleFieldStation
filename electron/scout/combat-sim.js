'use strict';

const {
  SAME_TYPE_MATCHUPS,
  BATTLE_CONSTANTS,
  PACING_MODEL,
  BASE_STAT_FIELDS,
} = require('./constants');
const { extractSpeciesTypes } = require('./state-store');

function computeRawTypeMultiplier(attackType, defenderTypeA, defenderTypeB, typeChart) {
  if (!attackType || !defenderTypeA) {
    return 1;
  }

  const attackerKey = String(attackType).toUpperCase();
  const chartRow = typeChart?.[attackerKey] ?? {};
  const uniqueDefenders = [];

  for (const rawDef of [defenderTypeA, defenderTypeB]) {
    if (!rawDef) {
      continue;
    }
    const defKey = String(rawDef).toUpperCase();
    if (!uniqueDefenders.includes(defKey)) {
      uniqueDefenders.push(defKey);
    }
  }

  let multiplier = 1;
  for (const defKey of uniqueDefenders) {
    if (attackerKey === defKey) {
      multiplier *= SAME_TYPE_MATCHUPS[attackerKey] ?? 1;
    } else {
      multiplier *= chartRow[defKey] ?? 1;
    }
  }
  return multiplier;
}

function amplifyWildTypeMultiplier(multiplier, amplification = 1.5) {
  if (multiplier === 0 || multiplier === 1) {
    return multiplier;
  }
  return multiplier > 1
    ? 1 + (multiplier - 1) * amplification
    : multiplier / amplification;
}

function createTypeMatchupLookup(worldRules) {
  const typeChart = worldRules?.typeChart ?? worldRules?.tabelaTipos ?? {};
  const amplification = worldRules?.zoneTypeAmplification
    ?? worldRules?.huntAmplification
    ?? worldRules?.ampliacaoHunt
    ?? 1.5;

  // Nested maps avoid building a string key on every lookup (this runs for every move of
  // every species in every zone). Nullish defender types share the '' bucket as before.
  const memo = new Map();
  return (attackType, defenderTypeA, defenderTypeB) => {
    const keyA = defenderTypeA ?? '';
    const keyB = defenderTypeB ?? '';
    let byDefenderA = memo.get(attackType);
    if (byDefenderA === undefined) {
      byDefenderA = new Map();
      memo.set(attackType, byDefenderA);
    }
    let byDefenderB = byDefenderA.get(keyA);
    if (byDefenderB === undefined) {
      byDefenderB = new Map();
      byDefenderA.set(keyA, byDefenderB);
    }
    let resolved = byDefenderB.get(keyB);
    if (resolved === undefined) {
      const raw = computeRawTypeMultiplier(attackType, defenderTypeA, defenderTypeB ?? null, typeChart);
      resolved = amplifyWildTypeMultiplier(raw, amplification);
      byDefenderB.set(keyB, resolved);
    }
    return resolved;
  };
}

function clampMovePower(rawPower) {
  const numeric = Number(rawPower);
  return Number.isFinite(numeric) && numeric > BATTLE_CONSTANTS.minimumMovePower
    ? numeric
    : BATTLE_CONSTANTS.minimumMovePower;
}

function deriveCooldownFromPowerMs(rawPower) {
  const power = clampMovePower(rawPower);
  const seconds = power <= 100
    ? 10 + ((power - 15) * 20) / 85
    : 30 + ((power - 100) * 30) / 500;
  return Math.round(seconds * 10) * 100;
}

function computeMaxSpeedDiscountPct(baseSpeed) {
  const speed = Math.max(0, Number(baseSpeed) || 0);
  const rawPct = speed <= 120
    ? speed / 20
    : 6 + (speed - 120) / 40;
  return Math.min(7, rawPct);
}

function normalizeSpeedIv(rawIv) {
  return Math.min(32, Math.max(1, Math.round(Number(rawIv) || 1)));
}

function applySpeedDiscountToCooldown(baseCooldownMs, baseSpeed, speedIv) {
  const cooldown = Math.max(0, Number(baseCooldownMs) || 0);
  if (cooldown <= 0) {
    return cooldown;
  }
  const discountPct = computeMaxSpeedDiscountPct(baseSpeed) * (normalizeSpeedIv(speedIv) / 32);
  return Math.round(cooldown * (1 - discountPct / 100));
}

function applySpeedIvFlatReduction(intervalMs, speedIv) {
  const reduced = intervalMs - normalizeSpeedIv(speedIv) * BATTLE_CONSTANTS.flatReductionPerSpeedIvMs;
  return Math.max(BATTLE_CONSTANTS.minFlatCooldownMs, reduced);
}

function readEquippedMoveName(move) {
  if (typeof move === 'string') return move.trim();
  if (move && typeof move === 'object') {
    const name = move.name ?? move.nome ?? move.move ?? move.id;
    return name == null ? '' : String(name).trim();
  }
  return '';
}

function resolveEquippedMoves(partner, speciesAttacks) {
  const rawEquipped = [partner?.attacks, partner?.moves, partner?.golpes]
    .find((list) => Array.isArray(list) && list.length > 0);
  if (!rawEquipped) {
    return null;
  }

  const byName = new Map();
  for (const attack of speciesAttacks) {
    const key = readEquippedMoveName(attack).toLowerCase();
    if (key && !byName.has(key)) byName.set(key, attack);
  }

  const resolved = [];
  for (const equipped of rawEquipped) {
    const name = readEquippedMoveName(equipped);
    const fromCatalog = byName.get(name.toLowerCase());
    if (fromCatalog) {
      resolved.push(fromCatalog);
    } else if (equipped && typeof equipped === 'object' && Number(equipped.power) > 0) {
      // A move the compact species catalog does not know (for example a game-injected
      // special move) still has to be simulated from the partner's own entry.
      resolved.push({ ...equipped, name: name || equipped.name });
    }
  }
  return resolved;
}

function buildPartnerMoveSet(partner, species) {
  const partnerLevel = partner?.level ?? 1;
  const speedIv = partner?.ivs?.speed;
  const speciesAttacks = Array.isArray(species?.attacks) ? species.attacks : [];
  // PokeIdle only lets a partner use its equipped moves. The species list is the learnset,
  // used only when the partner snapshot carries no equipped move list at all.
  const equippedMoves = resolveEquippedMoves(partner, speciesAttacks);
  const moves = equippedMoves ?? speciesAttacks.filter(
    (move) => (move.learnLevel ?? 1) <= partnerLevel,
  );

  return moves.map((move) => {
    const baseCd = Number(move.cooldownMs) > 0
      ? Number(move.cooldownMs)
      : deriveCooldownFromPowerMs(move.power);

    return {
      ...move,
      type: move.type ? String(move.type).toUpperCase() : 'NORMAL',
      cooldownMs: applySpeedDiscountToCooldown(baseCd, species.baseSpeed, speedIv),
    };
  });
}

function calculateHitDamage(level, movePower, attackStat, defenseStat, hasStab, effectiveness) {
  const core = (((2 * level) / 5 + 2) * movePower * Math.max(1, attackStat) / Math.max(1, defenseStat)) / 50 + 2;
  const stabFactor = hasStab ? BATTLE_CONSTANTS.stabBonus : 1;
  return core * stabFactor * effectiveness * BATTLE_CONSTANTS.averageDamageRoll;
}

const BASE_STAT_FIELD_ENTRIES = Object.freeze(Object.entries(BASE_STAT_FIELDS));

function computeWildBaseStats(species, zoneLevel, ivValue = BATTLE_CONSTANTS.averageWildIv) {
  const computed = {};
  for (const [statKey, speciesField] of BASE_STAT_FIELD_ENTRIES) {
    computed[statKey] = (((species?.[speciesField] ?? 0) + 2 * ivValue) * zoneLevel) / 100;
  }
  return computed;
}

function sampleWildCombatHp(species, zoneLevel, wildHpMultiplier = 5) {
  const distribution = [];
  for (let sampleIdx = 0; sampleIdx < PACING_MODEL.wildHpSamples; sampleIdx += 1) {
    const iv = 1 + Math.floor((sampleIdx * 32) / PACING_MODEL.wildHpSamples + 0.5);
    const rawHp = (((species?.baseHp ?? 0) + 2 * iv) * zoneLevel) / 100;
    const combatHp = Math.max(
      BATTLE_CONSTANTS.minCombatHp,
      Math.round(rawHp * BATTLE_CONSTANTS.combatHpScale),
    ) * wildHpMultiplier;
    distribution.push(combatHp);
  }
  return distribution;
}

function pickBasicStrikeType(attackerTypes, matchupLookup, defenderTypes) {
  const primary = attackerTypes[0] || 'NORMAL';
  const secondary = attackerTypes[1];
  if (secondary && matchupLookup(primary, defenderTypes[0], defenderTypes[1]) === 0) {
    return secondary;
  }
  return primary;
}

function estimateIncomingWildThreat(species, zoneLevel, partner, matchupLookup, worldRules, modifierFactor) {
  const wildAttributes = computeWildBaseStats(species, zoneLevel);
  const partnerTypes = partner.types;
  const wildTypes = extractSpeciesTypes(species);
  const wildDamageScale = (
    worldRules?.wildDamageMultiplier ??
    worldRules?.multDanoSelvagem ??
    1.8
  ) * modifierFactor;

  const availableWildMoves = (species?.attacks ?? []).filter(
    (move) => (move.learnLevel ?? 1) <= zoneLevel,
  );

  const moveHits = availableWildMoves.map((move) => {
    const isPhysical = move.category !== 'SPECIAL';
    const moveType = move.type ? String(move.type).toUpperCase() : 'NORMAL';
    return calculateHitDamage(
      zoneLevel,
      clampMovePower(move.power),
      isPhysical ? wildAttributes.atk : wildAttributes.spAtk,
      isPhysical ? partner.stats.def : partner.stats.spDef,
      wildTypes.includes(moveType),
      matchupLookup(moveType, partnerTypes[0], partnerTypes[1]),
    );
  });

  const basicType = pickBasicStrikeType(wildTypes, matchupLookup, partnerTypes);
  const basicHit = calculateHitDamage(
    zoneLevel,
    BATTLE_CONSTANTS.basicStrikePower,
    wildAttributes.atk,
    partner.stats.def,
    true,
    matchupLookup(basicType, partnerTypes[0], partnerTypes[1]),
  );

  const weightedAverageHit = moveHits.length > 0
    ? (moveHits.reduce((sum, hit) => sum + hit, 0) / moveHits.length) * 0.92 + basicHit * 0.08
    : basicHit;

  return {
    incomingDps: (weightedAverageHit * wildDamageScale) / BATTLE_CONSTANTS.wildAttackIntervalSec,
    peakSingleHit: (Math.max(basicHit, ...moveHits) / BATTLE_CONSTANTS.averageDamageRoll) * wildDamageScale,
  };
}

function computeTravelSeconds(layoutSeconds, combatSeconds) {
  const maxShortening = Math.max(
    0,
    PACING_MODEL.travelFractionOfLayout * layoutSeconds - PACING_MODEL.minimumTravelSec,
  );
  return layoutSeconds - maxShortening * (1 - Math.exp(-combatSeconds / PACING_MODEL.travelDecayTauSec));
}

function simulateCombatSecondsPerDefeat(preparedMoves, basicStrike, globalGapSec, hpDistribution, travelSec) {
  // Hot loop (millions of iterations per Route Scout run). Moves are copied into
  // priority-ordered typed arrays so the strike scan is a tight sequential loop; every
  // floating-point operation is performed in the same order as the reference algorithm,
  // so results are bit-identical.
  const priorityIndices = preparedMoves
    .map((_, index) => index)
    .filter((index) => preparedMoves[index].damage > 0)
    .sort((left, right) => preparedMoves[right].damage - preparedMoves[left].damage);

  const moveCount = priorityIndices.length;
  const moveDamage = new Float64Array(moveCount);
  const moveCooldown = new Float64Array(moveCount);
  const moveReadyAt = new Float64Array(moveCount);
  for (let slot = 0; slot < moveCount; slot += 1) {
    const move = preparedMoves[priorityIndices[slot]];
    moveDamage[slot] = move.damage;
    moveCooldown[slot] = move.cooldownSec;
  }

  const basicDamage = basicStrike.damage;
  const basicCooldown = basicStrike.cooldownSec;
  const basicEnabled = basicDamage > 0;
  const maxStrikes = PACING_MODEL.maxStrikesPerDefeat;
  let basicReadyAt = 0;
  let clockSec = 0;
  let totalCombatSec = 0;

  for (let sampleIdx = 0; sampleIdx < hpDistribution.length; sampleIdx += 1) {
    const targetHp = hpDistribution[sampleIdx];
    let accumulatedDamage = 0;
    const engagementStartSec = clockSec;
    let lastStrikeAtSec = clockSec;
    let strikeCount = 0;

    while (accumulatedDamage < targetHp) {
      strikeCount += 1;
      if (strikeCount > maxStrikes) {
        return Infinity;
      }

      let readyMoveIdx = 0;
      while (readyMoveIdx < moveCount && !(moveReadyAt[readyMoveIdx] <= clockSec)) {
        readyMoveIdx += 1;
      }

      if (readyMoveIdx < moveCount) {
        accumulatedDamage += moveDamage[readyMoveIdx];
        moveReadyAt[readyMoveIdx] = clockSec + moveCooldown[readyMoveIdx];
        lastStrikeAtSec = clockSec;
        clockSec += globalGapSec;
      } else if (basicEnabled && basicReadyAt <= clockSec) {
        accumulatedDamage += basicDamage;
        basicReadyAt = clockSec + basicCooldown;
        lastStrikeAtSec = clockSec;
        clockSec += globalGapSec;
      } else {
        let earliestReadySec = basicEnabled ? basicReadyAt : Infinity;
        for (let slot = 0; slot < moveCount; slot += 1) {
          if (moveReadyAt[slot] < earliestReadySec) {
            earliestReadySec = moveReadyAt[slot];
          }
        }
        if (!Number.isFinite(earliestReadySec)) {
          return Infinity;
        }
        clockSec = Math.max(clockSec, earliestReadySec);
      }
    }

    totalCombatSec += lastStrikeAtSec - engagementStartSec;
    clockSec = lastStrikeAtSec + travelSec;
  }

  return totalCombatSec / hpDistribution.length;
}

function blendExtraSpawnInterval(baseClearSec, extraSpawns, waveCount, combatSec, travelSec) {
  if (!(extraSpawns > 0) || !(waveCount > 0)) {
    return baseClearSec;
  }
  const marginalClearSec = Math.min(PACING_MODEL.extraSpawnTurnSec, travelSec) + combatSec;
  return (waveCount * baseClearSec + extraSpawns * marginalClearSec) / (waveCount + extraSpawns);
}

module.exports = {
  computeRawTypeMultiplier,
  amplifyWildTypeMultiplier,
  createTypeMatchupLookup,
  clampMovePower,
  deriveCooldownFromPowerMs,
  computeMaxSpeedDiscountPct,
  normalizeSpeedIv,
  applySpeedDiscountToCooldown,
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
};
