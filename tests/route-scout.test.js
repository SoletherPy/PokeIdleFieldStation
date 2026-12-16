'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createFieldTelemetry,
  evaluateBountyBoard,
  evaluateRoutes,
  resolveCycleDateKey,
  resolveZoneLayoutTiming,
} = require('../electron/scout');
const {
  createPokemonSpriteFrame,
  resolvePokemonSpriteAssetUrl,
} = require('../electron/scout/sprite-metadata');
const huntTimingData = require('../electron/scout/hunt-timing-data.json');

function createRouteFixture() {
  const speciesCatalog = new Map([
    [6, {
      pokeId: 6,
      name: 'Charizard',
      type1: 'FIRE',
      type2: 'FLYING',
      baseHp: 78,
      baseAtk: 84,
      baseDef: 78,
      baseSpAtk: 109,
      baseSpDef: 85,
      baseSpeed: 100,
      catchTier: 100,
      attacks: [
        { name: 'Flamethrower', type: 'FIRE', category: 'SPECIAL', power: 90, cooldownMs: 12000, learnLevel: 1 },
      ],
    }],
    [3, {
      pokeId: 3,
      name: 'Venusaur',
      type1: 'GRASS',
      type2: 'POISON',
      baseHp: 80,
      baseAtk: 82,
      baseDef: 83,
      baseSpAtk: 100,
      baseSpDef: 100,
      baseSpeed: 80,
      catchTier: 100,
      attacks: [
        { name: 'Vine Whip', type: 'GRASS', category: 'PHYSICAL', power: 45, cooldownMs: 10000, learnLevel: 1 },
      ],
    }],
  ]);
  const zone = {
    slug: 'viridian_grove',
    name: 'Viridian Grove',
    area: 'kanto',
    level: 80,
    spawns: [{ pokeId: 3, weight: 10 }],
  };
  const partner = {
    id: 'charizard-1',
    speciesId: 6,
    name: 'Charizard',
    level: 150,
    types: ['FIRE', 'FLYING'],
    stats: { hp: 450, atk: 500, def: 420, spAtk: 820, spDef: 440, speed: 480 },
    ivs: { hp: 32, atk: 32, def: 32, spAtk: 32, spDef: 32, speed: 32 },
  };
  const timestamp = Date.now();
  const player = {
    level: 150,
    automation: {
      bounties: {
        dateKey: resolveCycleDateKey(timestamp),
        slots: [{ candidateIds: [3], activeSpeciesId: 3, category: 'damage', stars: 4 }, null],
      },
    },
  };
  const context = {
    speciesCatalog,
    zones: [zone],
    worldRules: {
      typeChart: { FIRE: { GRASS: 2 }, GRASS: { FIRE: 0.5 } },
      wildHpMultiplier: 5,
      wildDamageMultiplier: 1.8,
    },
    player,
    timestamp,
  };
  return { context, partner, timestamp };
}

test('Route Scout ranks accessible zones and returns combat and reward metrics', () => {
  const { context, partner } = createRouteFixture();
  const report = evaluateRoutes(partner, context);

  assert.equal(report.routes.length, 1);
  assert.equal(report.routes[0].title, 'Viridian Grove');
  assert.equal(report.routes[0].accessible, true);
  assert.equal(report.routes[0].defeatable, true);
  assert.ok(report.routes[0].partnerXpPerHour > 0);
  assert.ok(report.routes[0].coinsPerHour > 0);
  assert.ok(report.routes[0].clearsPerHour > 0);
});

test('a missing trainer level locks every route instead of unlocking them', () => {
  const { context, partner } = createRouteFixture();
  context.player = { ...context.player, level: undefined };

  const unfiltered = evaluateRoutes(partner, context, { accessibleOnly: false });
  assert.equal(unfiltered.routes[0].accessible, false);

  const accessible = evaluateRoutes(partner, context, { accessibleOnly: true });
  assert.equal(accessible.routes.length, 0);
});

test('Route Scout defaults auto-potion off and reports when it is modeled', () => {
  const { context, partner } = createRouteFixture();
  assert.equal(evaluateRoutes(partner, context).autoPotion, false);
  assert.equal(evaluateRoutes(partner, context, { autoPotion: true }).autoPotion, true);
});

test('Route Scout uses /hunt map pace and capture-tier data', () => {
  const timing = resolveZoneLayoutTiming({ slug: 'caterpie' }, huntTimingData);
  assert.equal(timing.layoutName, 'heracross');
  assert.equal(timing.cadenceOrigin, 'hunt-map-data');
  assert.equal(timing.seconds, 3.422);
  assert.equal(timing.aoeSeconds, 3.12);
  assert.equal(timing.waveCount, 16);

  const changedRouteTiming = resolveZoneLayoutTiming({ slug: 'bellsprout' }, huntTimingData);
  assert.equal(changedRouteTiming.cadenceOrigin, 'route-type-range');
  assert.equal(changedRouteTiming.seconds, huntTimingData.rangesByType.GRASS.mediana);

  const observedTiming = resolveZoneLayoutTiming(
    { slug: 'bellsprout' },
    huntTimingData,
    () => ({ layout: 'aipom', recordedAt: Date.parse('2026-12-01T00:00:00-03:00') }),
  );
  assert.equal(observedTiming.layoutName, 'aipom');
  assert.equal(observedTiming.cadenceOrigin, 'observed-map');

  const { context, partner } = createRouteFixture();
  context.zones[0].slug = 'caterpie';
  const report = evaluateRoutes(partner, context);
  assert.equal(report.routes[0].slug, 'caterpie');
  assert.equal(report.routes[0].captureBracket, 20);
  assert.equal(report.routes[0].hasExplicitBracket, true);
});

test('Route Scout resolves official Pokemon sprite frames safely', () => {
  const outfits = { 10: { manifest: '/assets-packs/outfits/10.json' } };
  const manifest = {
    categories: {
      outfits: { pages: [{ image: '/assets-packs/outfits/page.png' }] },
    },
    assets: {
      '10/1_1_1_1.png': { frames: [{ x: 1, y: 2, w: 32, h: 32 }] },
      '10/1_1_1_3.png': { frames: [{ x: 5, y: 6, w: 32, h: 32 }] },
      '10/2_1_1_3.png': { frames: [{ x: 40, y: 6, w: 32, h: 32 }] },
    },
  };

  assert.deepEqual(createPokemonSpriteFrame(outfits, manifest, 10), {
    imageUrl: 'https://pokeidle.io/assets/asset-packs/outfits/page.png',
    x: 5,
    y: 6,
    width: 32,
    height: 32,
    frameScale: 1,
    canvasWidth: 64,
    canvasHeight: 64,
    canvasX: 16,
    canvasY: 30,
  });
  assert.deepEqual(createPokemonSpriteFrame(
    { 11: { manifest: '/assets-packs/outfits/11.json' } },
    {
      categories: manifest.categories,
      assets: {
        '11/1_1_1_3.png': { frames: [{ x: 50, y: 10, w: 64, h: 64 }] },
      },
    },
    11,
  ), {
    imageUrl: 'https://pokeidle.io/assets/asset-packs/outfits/page.png',
    x: 50,
    y: 10,
    width: 64,
    height: 64,
    frameScale: 1,
    canvasWidth: 64,
    canvasHeight: 64,
    canvasX: 0,
    canvasY: -2,
  });
  assert.deepEqual(createPokemonSpriteFrame(
    { 12: { manifest: '/assets-packs/outfits/12.json' } },
    {
      categories: manifest.categories,
      assets: {
        '12/1_1_1_3.png': { frames: [{ x: 10, y: 15, w: 96, h: 96 }] },
      },
    },
    12,
  ), {
    imageUrl: 'https://pokeidle.io/assets/asset-packs/outfits/page.png',
    x: 10,
    y: 15,
    width: 96,
    height: 96,
    frameScale: 2 / 3,
    canvasWidth: 64,
    canvasHeight: 64,
    canvasX: 0,
    canvasY: -2,
  });
  assert.throws(
    () => resolvePokemonSpriteAssetUrl('https://example.com/asset.png'),
    /outside the official asset pack/,
  );
});

test('Bounty Board evaluates candidate targets against the standard route benchmark', () => {
  const { context, partner, timestamp } = createRouteFixture();
  const board = evaluateBountyBoard(partner, context, { timestamp });

  assert.equal(board.unlockedSlotCount, 1);
  assert.equal(board.slots.length, 2);
  assert.equal(board.slots[0].hasRoll, true);
  assert.equal(board.slots[0].candidates[0].name, 'Venusaur');
  assert.equal(board.slots[0].candidates[0].isSelected, true);
  assert.ok(board.slots[0].candidates[0].score > 0);
  assert.equal(board.slots[1].isLocked, true);
});

test('Bounty Board reuses the baseline for candidates with zero spawn weight', () => {
  const evaluateCandidateIds = (candidateIds) => {
    const { context, partner, timestamp } = createRouteFixture();
    context.zones[0].spawns.push({ pokeId: 6, weight: 0 });
    context.player.automation.bounties.slots[0].candidateIds = candidateIds;

    let rewardCalls = 0;
    context.customRewards = {
      xpPerDefeat: () => {
        rewardCalls += 1;
        return 100;
      },
      coinsPerDefeat: () => 100,
    };

    const slot = evaluateBountyBoard(partner, context, { timestamp }).slots[0];
    return { slot, rewardCalls };
  };

  const singleCandidate = evaluateCandidateIds([3]);
  const sharedZoneCandidates = evaluateCandidateIds([3, 6]);

  assert.equal(sharedZoneCandidates.rewardCalls, singleCandidate.rewardCalls);
  assert.equal(sharedZoneCandidates.slot.candidates[0].score, singleCandidate.slot.candidates[0].score);
  assert.equal(sharedZoneCandidates.slot.candidates.find(candidate => candidate.pokeId === 6).score,
    evaluateCandidateIds([6]).slot.benchmarkScore);
});

test('Bounty Board scores each candidate in a shared zone as the sole selection for its slot', () => {
  const { context, partner, timestamp } = createRouteFixture();
  context.zones[0].spawns.push({ pokeId: 6, weight: 4 });
  const roll = context.player.automation.bounties.slots[0];
  roll.category = 'spawn';
  roll.candidateIds = [3, 6];
  const run = () => evaluateBountyBoard(partner, context, { timestamp }).slots[0];
  const board = run();
  for (const candidate of board.candidates) {
    roll.candidateIds = [candidate.pokeId];
    const independent = run().candidates[0];
    assert.deepEqual(candidate.route, independent.route);
    assert.equal(candidate.score, independent.score);
    assert.deepEqual(candidate.requiredStarsByCategory, independent.requiredStarsByCategory);
  }
});

test('field telemetry restores sanitized zone layouts, waves, and measured pace', () => {
  const telemetry = createFieldTelemetry({
    zones: {
      viridian_grove: {
        layout: 'forest-map',
        wave: { count: 5, observedCount: 6, extraSpawns: 1 },
        pace: { 'charizard-1': { clears: 10, seconds: 3600 } },
      },
    },
  });

  assert.equal(telemetry.getZoneLayout('viridian_grove').layout, 'forest-map');
  assert.equal(telemetry.getZoneWaveCount('viridian_grove').count, 5);
  assert.equal(telemetry.getObservedClearsPerHour('viridian_grove', 'charizard-1'), 10);
  assert.equal(telemetry.toJSON().zones.viridian_grove.wave.extraSpawns, 1);
});

test('field telemetry reopens the same route visit after a mid-route partner change', () => {
  const telemetry = createFieldTelemetry();
  telemetry.setActivePartner('charizard-1', 0, 0);
  telemetry.enterZone({ slug: 'grove', mobs: [{ s: 1 }] }, 0);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: true }] }, 0, 600_000);

  telemetry.setActivePartner('venusaur-2', 0, 600_000);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: false }] }, 0, 600_001);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: true }] }, 0, 900_000);
  telemetry.finalizeVisit(0, 1_200_000);

  assert.equal(telemetry.getObservedClearsPerHour('grove', 'charizard-1'), 6);
  assert.equal(telemetry.getObservedClearsPerHour('grove', 'venusaur-2'), 6);
});

test('field telemetry starts a new wave window after a successful commit', () => {
  const telemetry = createFieldTelemetry();
  telemetry.enterZone({ slug: 'grove', mobs: [] }, 0);
  const tick = (x, at) => telemetry.recordFieldTick({ mobs: [{ s: 1, x }] }, 0, at);
  for (const [at, x] of [
    [0, false], [10, true], [20, false],
    [3000, true], [5000, false],
    [5010, true], [5020, false],
    [8000, true], [10000, false],
    [10010, true], [10020, false],
  ]) {
    tick(x, at);
  }
  tick(true, 600_000);
  assert.equal(telemetry.getZoneWaveCount('grove').recordedAt, 600_000);

  tick(false, 600_001);
  assert.equal(telemetry.getZoneWaveCount('grove').recordedAt, 600_000);
});

test('telemetry serializes and restores partner IDs that coincide with object method names', () => {
  const tracker = createFieldTelemetry();
  tracker.setActivePartner('toString', 0, 0);
  tracker.enterZone({ slug: 'grove', mobs: [{ s: 1 }] }, 0);
  tracker.recordFieldTick({ mobs: [{ s: 1, x: true }] }, 0, 1000);
  tracker.finalizeVisit(0, 600000);
  const saved = tracker.toJSON();
  assert.deepEqual(saved.zones.grove.pace.toString, { clears: 1, seconds: 600 });
  assert.equal(createFieldTelemetry(saved).getObservedClearsPerHour('grove', 'toString'), 6);
});

test('periodic wave flushes keep cumulative clearsPerHour accurate even without a valid clear sample', () => {
  const telemetry = createFieldTelemetry();
  telemetry.enterZone({ slug: 'grove', mobs: [] }, 0);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: false }] }, 0, 1_000);
  // 10-minute boundary flush with 0 completed bursts (commitVisitWave returns false).
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: false }] }, 0, 600_000);
  // Two waves completed after the empty 10-minute window.
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: true }] }, 0, 610_000);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: false }] }, 0, 620_000);
  telemetry.recordFieldTick({ mobs: [{ s: 1, x: true }] }, 0, 630_000);
  telemetry.finalizeVisit(0, 720_000);
  // 2 waves over 720s (12 minutes) = 10 clears/hour, not inflated by a reset enteredAt.
  assert.equal(telemetry.getObservedClearsPerHour('grove', 0), 10);
});
