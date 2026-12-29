'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  createFieldTelemetry,
  evaluateRoutes,
  evaluateBountyBoard,
  clearCombatMemo,
  resolveCycleDateKey,
} = require('../electron/scout');
const { simulateCombatSecondsPerDefeat } = require('../electron/scout/combat-sim');
const { evaluatePreparedSlotScout, slimScoutResultForUi } = require('../electron/scout/slot-evaluation');
const { createScoutWorkerClient, resolveScoutWorkerPath } = require('../electron/scout-worker-client');
const {
  buildAutoSwitchXpSignatures,
  getHuntSwitchLockDelayMs,
} = require('../electron/auto-switch-xp');

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');

function runMainFunction(startMarker, endMarker, globals = {}, exportName = null) {
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.notEqual(start, -1, `Missing main-process function: ${startMarker}`);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  const sandbox = { ...globals };
  const name = exportName || startMarker.slice('function '.length).split('(')[0];
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\nglobalThis.testFunction = ${name};`,
    sandbox,
  );
  return { sandbox, fn: sandbox.testFunction };
}

function withoutTiming(value) {
  return JSON.parse(JSON.stringify(value, (key, entry) => (key === 'computeTimeMs' ? 0 : entry)));
}

function createScoutFixture() {
  const attack = (name, type, power, category = 'SPECIAL') => ({
    name, type, category, power, cooldownMs: 12000, learnLevel: 1,
  });
  const speciesCatalog = new Map([
    [6, {
      pokeId: 6, name: 'Charizard', type1: 'FIRE', type2: 'FLYING',
      baseHp: 78, baseAtk: 84, baseDef: 78, baseSpAtk: 109, baseSpDef: 85, baseSpeed: 100,
      catchTier: 100, attacks: [attack('Flamethrower', 'FIRE', 90), attack('Wing', 'FLYING', 60, 'PHYSICAL')],
    }],
    [3, {
      pokeId: 3, name: 'Venusaur', type1: 'GRASS', type2: 'POISON',
      baseHp: 80, baseAtk: 82, baseDef: 83, baseSpAtk: 100, baseSpDef: 100, baseSpeed: 80,
      catchTier: 100, attacks: [attack('Vine Whip', 'GRASS', 45, 'PHYSICAL')],
    }],
    [9, {
      pokeId: 9, name: 'Blastoise', type1: 'WATER', type2: null,
      baseHp: 79, baseAtk: 83, baseDef: 100, baseSpAtk: 85, baseSpDef: 105, baseSpeed: 78,
      catchTier: 100, attacks: [attack('Surf', 'WATER', 90)],
    }],
  ]);
  const zones = [
    { slug: 'viridian_grove', name: 'Viridian Grove', area: 'kanto', level: 80, spawns: [{ pokeId: 3, weight: 10 }] },
    { slug: 'cerulean_cave', name: 'Cerulean Cave', area: 'kanto', level: 120, spawns: [{ pokeId: 9, weight: 4 }, { pokeId: 3, weight: 2 }] },
    { slug: 'locked_peak', name: 'Locked Peak', area: 'kanto', level: 900, spawns: [{ pokeId: 9, weight: 5 }] },
    { slug: 'empty_marsh', name: 'Empty Marsh', area: 'kanto', level: 10, spawns: [{ pokeId: 999, weight: 5 }] },
  ];
  const partner = {
    id: 'pk-char', speciesId: 6, name: 'Charizard', level: 150,
    ivs: { speed: 20 },
    stats: { hp: 450, atk: 500, def: 420, spAtk: 820, spDef: 440, speed: 480 },
  };
  const player = {
    level: 150,
    activeId: 'pk-char',
    pokemons: [partner],
    bike: { equipped: true, rarity: 'rare' },
    automation: {
      prey: {
        dia: resolveCycleDateKey(),
        cartelas: [{ lista: [3, 9], pk: 3, bonus: 'dano', est: 4, n: [0, 0, 0] }, null],
      },
    },
  };
  const worldRules = {
    typeChart: { FIRE: { GRASS: 2, WATER: 0.5 }, WATER: { FIRE: 2 } },
    ballCatalog: [{ id: 1, catchRate: 2, priceGold: 10, compravel: true }],
  };
  const context = {
    speciesCatalog, zones, worldRules, player, fieldTelemetry: createFieldTelemetry(),
  };
  return { speciesCatalog, zones, worldRules, player, partner, context };
}

test('Route Scout skips simulating locked zones without changing routes or the zone count', () => {
  const { partner, context } = createScoutFixture();
  const accessible = evaluateRoutes(partner, context, { accessibleOnly: true, rankingMode: 'xp' });
  const everything = evaluateRoutes(partner, context, { accessibleOnly: false, rankingMode: 'xp' });

  assert.deepEqual(
    withoutTiming(accessible.routes),
    withoutTiming(everything.routes.filter((route) => route.accessible)),
  );
  assert.equal(accessible.totalZones, everything.totalZones);
  assert.equal(accessible.totalZones, 3, 'zones without a known species never produce a route');
  assert.equal(accessible.routes.some((route) => route.slug === 'locked_peak'), false);
});

test('Route Scout memoisation returns identical results whether the cache is cold or warm', () => {
  const { partner, context } = createScoutFixture();
  clearCombatMemo();
  const coldRoutes = withoutTiming(evaluateRoutes(partner, context, { rankingMode: 'xp' }));
  const coldBoard = withoutTiming(evaluateBountyBoard(partner, context, { rankingMode: 'xp' }));
  const warmRoutes = withoutTiming(evaluateRoutes(partner, context, { rankingMode: 'xp' }));
  const warmBoard = withoutTiming(evaluateBountyBoard(partner, context, { rankingMode: 'xp' }));
  assert.deepEqual(warmRoutes, coldRoutes);
  assert.deepEqual(warmBoard, coldBoard);
  assert.ok(coldBoard.slots[0].candidates.length > 0);
});

test('combat simulator keeps its reference results for cooldown, gap, and stall edge cases', () => {
  const moves = [
    { damage: 120, cooldownSec: 4 },
    { damage: 120, cooldownSec: 2 },
    { damage: 0, cooldownSec: 1 },
  ];
  const basic = { damage: 15, cooldownSec: 2 };
  const result = simulateCombatSecondsPerDefeat(moves, basic, 0.9, [100, 300, 700], 3);
  assert.ok(Number.isFinite(result) && result > 0);
  assert.equal(simulateCombatSecondsPerDefeat([], { damage: 0, cooldownSec: 1 }, 0.9, [50], 1), Infinity);
  assert.equal(simulateCombatSecondsPerDefeat([], { damage: 1e-9, cooldownSec: 1 }, 0.9, [1e9], 1), Infinity);
  assert.equal(simulateCombatSecondsPerDefeat(moves, basic, 0.9, [1], 0), 0);
});

test('UI Scout results keep the rendered route fields and drop raw zone data', () => {
  const { partner, context } = createScoutFixture();
  const full = evaluatePreparedSlotScout({
    slotId: 'main', catalogVersion: 'v1', trainerLevel: 150, partner, context,
    preferences: { rankingMode: 'xp' }, includeBountyBoard: true,
  });
  const slim = slimScoutResultForUi(full);
  const fullRoute = full.report.routes[0];
  const slimRoute = slim.report.routes[0];

  assert.ok(fullRoute.zone);
  assert.equal(slimRoute.zone, undefined);
  for (const field of ['slug', 'title', 'level', 'region', 'accessible', 'defeatable', 'partnerXpPerHour', 'clearsPerHour', 'clearDurationSec']) {
    assert.deepEqual(slimRoute[field], fullRoute[field], field);
  }
  assert.equal(slim.bountyBoard.slots[0].candidates[0].route?.zone, undefined);
  assert.equal(slim.bountyBoard.slots[0].candidates[0].score, full.bountyBoard.slots[0].candidates[0].score);
  const alternatives = slim.bountyBoard.slots[0].alternativeCategories.filter(entry => entry.topCandidate);
  assert.ok(alternatives.length > 0);
  for (const { topCandidate } of alternatives) {
    assert.equal(topCandidate.route.zone, undefined);
    assert.equal(topCandidate.score, topCandidate.route.partnerXpPerHour);
  }
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length);
});

test('automation callers can skip the Bounty Board entirely', () => {
  const { partner, context } = createScoutFixture();
  const result = evaluatePreparedSlotScout({
    slotId: 'main', partner, context, preferences: { rankingMode: 'xp' }, includeBountyBoard: false,
  });
  assert.equal(result.ready, true);
  assert.equal(result.bountyBoard, null);
  assert.ok(result.report.routes.length > 0);
});

function createWorkerJob(fixture, overrides = {}) {
  const { speciesCatalog, zones, worldRules, player, partner, context } = fixture;
  const preferences = { autoPotion: true, rankingMode: 'xp', accessibleOnly: true, region: '', dailyElement: null };
  const syncRequest = {
    slotId: 'main', catalogVersion: 'v1', trainerLevel: player.level, partner, context, preferences, includeBountyBoard: true,
  };
  return {
    coalesceKey: 'ui',
    catalog: { revision: 1, version: 'v1', getSpecies: () => [...speciesCatalog.values()] },
    world: { slotId: 'main', revision: 1, zones, worldRules },
    request: {
      slotId: 'main',
      catalogVersion: 'v1',
      trainerLevel: player.level,
      partner,
      player,
      telemetry: context.fieldTelemetry.toJSON(),
      preferences,
      includeBountyBoard: true,
      slimForUi: true,
    },
    runSync: () => slimScoutResultForUi(evaluatePreparedSlotScout(syncRequest)),
    ...overrides,
  };
}

test('Scout worker thread returns the same results as the main-process evaluation', async () => {
  const fixture = createScoutFixture();
  const client = createScoutWorkerClient({ logger: { warn() {} } });
  try {
    let fallbackCalls = 0;
    const job = createWorkerJob(fixture);
    const expected = job.runSync();
    const result = await client.evaluate({
      ...job,
      runSync: () => {
        fallbackCalls += 1;
        return job.runSync();
      },
    });
    assert.equal(fallbackCalls, 0);
    assert.equal(client.usingWorker, true);
    assert.deepEqual(withoutTiming(result), withoutTiming(expected));
  } finally {
    client.dispose();
  }
});

test('Scout evaluates routes using only files unpacked by the desktop build', async t => {
  const root = path.join(__dirname, '..');
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'station-worker-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));
  for (const pattern of require('../package.json').build.asarUnpack) {
    if (!pattern.startsWith('electron/')) continue;
    const relative = pattern.replace(/\/\*\*$/, '');
    fs.cpSync(path.join(root, relative), path.join(temp, 'app.asar.unpacked', relative), { recursive: true });
  }
  const workerPath = resolveScoutWorkerPath(path.join(temp, 'app.asar', 'electron'));
  const client = createScoutWorkerClient({ workerPath });
  try {
    const job = createWorkerJob(createScoutFixture(), {
      runSync: () => assert.fail('The packaged worker fell back to the main process'),
    });
    assert.equal((await client.evaluate(job)).ready, true);
    assert.equal(client.usingWorker, true);
  } finally {
    client.dispose();
  }
});

test('Scout worker coalesces queued UI requests so only the latest one runs', async () => {
  const fixture = createScoutFixture();
  const client = createScoutWorkerClient({ logger: { warn() {} } });
  try {
    const first = client.evaluate(createWorkerJob(fixture));
    const second = client.evaluate(createWorkerJob(fixture));
    const third = client.evaluate(createWorkerJob(fixture));
    const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
    assert.equal(firstResult.ready, true);
    assert.equal(secondResult.reason, 'superseded');
    assert.equal(thirdResult.ready, true);
  } finally {
    client.dispose();
  }
});

test('Scout worker falls back to the main process when the worker cannot run', async () => {
  const fixture = createScoutFixture();
  const client = createScoutWorkerClient({
    logger: { warn() {} },
    workerPath: path.join(__dirname, 'missing-scout-worker.js'),
    maxFailures: 1,
  });
  try {
    let fallbackCalls = 0;
    const job = createWorkerJob(fixture);
    const result = await client.evaluate({
      ...job,
      runSync: () => {
        fallbackCalls += 1;
        return job.runSync();
      },
    });
    assert.equal(fallbackCalls, 1);
    assert.equal(result.ready, true);
    assert.equal(client.usingWorker, false);
  } finally {
    client.dispose();
  }
});

test('Scout worker shuts down after being idle to return its memory', async () => {
  const fixture = createScoutFixture();
  const client = createScoutWorkerClient({ logger: { warn() {} }, idleShutdownMs: 50 });
  try {
    await client.evaluate(createWorkerJob(fixture));
    assert.equal(client.usingWorker, true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(client.usingWorker, false);
    const again = await client.evaluate(createWorkerJob(fixture));
    assert.equal(again.ready, true, 'a new worker is started on demand with fresh catalog data');
  } finally {
    client.dispose();
  }
});

test('packaged builds load the Scout worker from the unpacked asar directory', () => {
  const base = path.join('C:', 'App', 'resources', 'app.asar', 'electron');
  const resolved = resolveScoutWorkerPath(base, (candidate) => candidate.includes('app.asar.unpacked'));
  assert.ok(resolved.includes('app.asar.unpacked'));
  assert.ok(resolved.endsWith(path.join('scout', 'scout-worker.js')));
  assert.equal(
    resolveScoutWorkerPath(path.join('/src', 'electron'), () => false),
    path.join('/src', 'electron', 'scout', 'scout-worker.js'),
  );
});

test('Auto Switch XP separates route-changing inputs from routine level and bestiary drift', () => {
  const player = {
    activeId: 7,
    level: 20,
    pokemons: [{ id: 7, speciesId: 25, level: 20, stats: { atk: 90 }, attacks: [{ name: 'Spark' }] }],
    automation: { ballIds: [1] },
  };
  const base = buildAutoSwitchXpSignatures(player, 'catalog-1', 3);

  const levelUp = buildAutoSwitchXpSignatures({
    ...player,
    level: 21,
    pokemons: [{ ...player.pokemons[0], level: 21, stats: { atk: 92 } }],
  }, 'catalog-1', 4);
  assert.equal(levelUp.major, base.major);
  assert.notEqual(levelUp.minor, base.minor);

  const newMoves = buildAutoSwitchXpSignatures({
    ...player,
    pokemons: [{ ...player.pokemons[0], attacks: [{ name: 'Thunderbolt' }] }],
  }, 'catalog-1', 3);
  assert.notEqual(newMoves.major, base.major);
  const movesFallback = buildAutoSwitchXpSignatures({
    ...player,
    pokemons: [{ ...player.pokemons[0], attacks: [], moves: [{ name: 'Spark' }] }],
  }, 'catalog-1', 3);
  assert.equal(movesFallback.major, base.major);
  assert.notEqual(buildAutoSwitchXpSignatures(player, 'catalog-2', 3).major, base.major);
  assert.notEqual(buildAutoSwitchXpSignatures({ ...player, activeId: 8 }, 'catalog-1', 3).major, base.major);
});

function loadApplyAutoSwitchXp(overrides = {}) {
  const sent = [];
  const scoutCalls = [];
  const retries = [];
  const confirmations = [];
  let signatures = { major: 'major-1', minor: 'minor-1' };
  let now = 1_000_000;
  const deferred = [];
  let applyFunction;
  let runtime;
  const defaultEvaluateScout = (params) => {
    scoutCalls.push(params);
    return { ready: true, report: { routes: [] } };
  };
  const evaluateScoutMock = overrides.evaluateSlotScout || defaultEvaluateScout;
  const globals = {
    AUTO_SWITCH_XP_RETRY_MS: 1000,
    AUTO_SWITCH_XP_MAX_ATTEMPTS: 3,
    AUTO_SWITCH_XP_RETRY_COOLDOWN_MS: 60_000,
    AUTO_SWITCH_XP_MIN_REEVALUATE_MS: 60_000,
    AUTO_SWITCH_XP_FORCED_REFRESH_MS: 180_000,
    Date: { now: () => now },
    ensureAutoSwitchXpReevaluation: () => {},
    isOfficialPokeIdleUrl: () => true,
    isAtPokemonCenter: () => false,
    getHuntSwitchLockDelayMs,
    getAutoSwitchXpSignatures: () => signatures,
    scheduleAutoSwitchXpDeferredEvaluation: (_slotId, _runtime, delayMs) => deferred.push(delayMs),
    clearAutoSwitchXpDeferredTimer: () => {},
    clearAutoSwitchXpRequest: (rt) => {
      rt.autoSwitchXp.pendingSlug = null;
      rt.autoSwitchXp.pendingRequestId = null;
      rt.autoSwitchXp.retryCount = 0;
      rt.autoSwitchXp.retryAfter = 0;
    },
    scheduleAutoSwitchXpRetry: (slotId, rt, delayMs) => {
      retries.push({
        delayMs,
        run() {
          rt.autoSwitchXp.pendingSlug = null;
          rt.autoSwitchXp.pendingRequestId = null;
          return applyFunction(slotId, rt);
        },
      });
    },
    scheduleAutoSwitchXpConfirmationTimeout: (slotId, rt, requestId) => {
      confirmations.push({
        requestId,
        run() {
          if (rt.autoSwitchXp.pendingRequestId !== requestId) return null;
          rt.autoSwitchXp.pendingSlug = null;
          rt.autoSwitchXp.pendingRequestId = null;
          return applyFunction(slotId, rt);
        },
      });
    },
    sharedCatalog: { version: 'catalog-1', revision: 1, speciesMap: new Map() },
    scoutWorker: {},
    prepareSlotScout: (params) => ({
      ready: true,
      runtime,
      request: {
        slotId: params.slotId,
        catalogVersion: 'catalog-1',
        trainerLevel: runtime.player.level,
        partner: { id: 7 },
        preferences: { rankingMode: params.rankingMode, accessibleOnly: params.accessibleOnly },
        includeBountyBoard: params.includeBountyBoard,
      },
    }),
    evaluatePreparedSlotScout: () => ({ ready: true, report: { routes: [] } }),
    evaluateAutoScoutAsync: async ({ request }) => {
      if (overrides.evaluateAutoScoutAsync) return overrides.evaluateAutoScoutAsync(request);
      const res = await evaluateScoutMock({
        slotId: request.slotId,
        rankingMode: request.preferences?.rankingMode,
        accessibleOnly: request.preferences?.accessibleOnly,
        includeBountyBoard: request.includeBountyBoard,
      });
      return { status: 'ok', stale: false, result: res };
    },
    resolveBestXpRoute: () => ({ slug: 'best-route' }),
    console: { error() {}, warn() {} },
    ...overrides,
  };
  const { fn } = runMainFunction(
    'function slotServerNow(',
    '\nfunction clearAutoBattlePassTimer(',
    globals,
    'applyAutoSwitchXp',
  );
  applyFunction = fn;
  runtime = {
    status: 'running',
    nextGameRequestId: 0,
    telemetry: { toJSON: () => ({}) },
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://pokeidle.io/app',
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    },
    welcome: {},
    player: { level: 40, huntSlug: 'old-route' },
    autoSwitchXp: {
      enabled: true,
      bestSlug: null,
      scoutSignature: null,
      minorSignature: null,
      lastEvaluatedAt: 0,
      lastScoutError: null,
      pendingSlug: null,
      pendingRequestId: null,
      pokedexRevision: 0,
      retryCount: 0,
      retryAfter: 0,
    },
  };
  return {
    apply: () => fn('main', runtime),
    runtime,
    sent,
    scoutCalls,
    deferred,
    setSignatures: (next) => { signatures = next; },
    advance: (ms) => { now += ms; },
    nextRetryDelay: () => retries[0]?.delayMs,
    runRetry() {
      const retry = retries.shift();
      return retry?.run();
    },
    runConfirmation() {
      const confirmation = confirmations.shift();
      return confirmation?.run();
    },
    confirmationCount: () => confirmations.length,
  };
}

test('Scout auto-potion follows the game setting and requires a heal item in stock', () => {
  const runtime = {
    status: 'running',
    welcome: { zones: [], worldRules: { itemCatalog: [{ id: 10, category: 'heal' }] } },
    player: {
      level: 20,
      activeId: 15,
      items: {},
      automation: { autoPotion: false },
      pokemons: [{ id: 15, level: 20 }],
    },
    telemetry: {},
  };
  const { fn: prepare } = runMainFunction(
    'function requestCatalogExtraction(',
    '\n// Synchronous path used by automation',
    {
      ACCOUNT_IDS: ['main', 'farm-1'],
      activeSlot: 'main',
      slots: new Map([['main', runtime]]),
      sharedCatalog: { version: 'v1', speciesMap: new Map([[1, {}]]) },
      ELEMENT_TYPES: ['FIRE'],
    },
    'prepareSlotScout',
  );

  // Off in game, no stock (even if a caller tries to pass autoPotion).
  assert.equal(prepare({ slotId: 'main', partnerId: '15' }).request.preferences.autoPotion, false);
  assert.equal(prepare({ slotId: 'main', autoPotion: true }).request.preferences.autoPotion, false);

  // Off in game, with stock: still false.
  runtime.player.items = { 10: 1 };
  assert.equal(prepare({ slotId: 'main', partnerId: '15' }).request.preferences.autoPotion, false);
  assert.equal(prepare({ slotId: 'main', autoPotion: true }).request.preferences.autoPotion, false);

  // On in game, no stock: false.
  runtime.player.items = {};
  runtime.player.automation = { autoPotion: true };
  assert.equal(prepare({ slotId: 'main', partnerId: '15' }).request.preferences.autoPotion, false);

  // On in game, with stock: true.
  runtime.player.items = { 10: 1 };
  const withStock = prepare({ slotId: 'main', partnerId: '15' });
  assert.equal(withStock.request.preferences.autoPotion, true);
  assert.equal(withStock.request.partner.id, 15);
});

test('Scout asks the game view to re-extract a missing species catalog', () => {
  const sent = [];
  const runtime = {
    status: 'running',
    welcome: { zones: [], worldRules: {} },
    player: { level: 20, activeId: 15, pokemons: [{ id: 15, level: 20 }] },
    telemetry: {},
    view: {
      webContents: {
        isDestroyed: () => false,
        send: (channel) => sent.push(channel),
      },
    },
  };
  const { fn: prepare } = runMainFunction(
    'function requestCatalogExtraction(',
    '\n// Synchronous path used by automation',
    {
      ACCOUNT_IDS: ['main'],
      activeSlot: 'main',
      slots: new Map([['main', runtime]]),
      sharedCatalog: { version: 'v1', speciesMap: new Map() },
      ELEMENT_TYPES: [],
    },
    'prepareSlotScout',
  );

  const result = prepare({ slotId: 'main' });
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'catalog-loading');
  assert.deepEqual(sent, ['game:request-catalog']);
});

test('Auto Switch XP runs Route Scout once per input change instead of on every packet', async () => {
  const harness = loadApplyAutoSwitchXp();
  assert.equal((await harness.apply()).status, 'sent');
  assert.equal(harness.scoutCalls.length, 1);
  assert.equal(harness.scoutCalls[0].includeBountyBoard, false);
  assert.equal(harness.sent[0].payload.slug, 'best-route');

  // Battle/state packets with unchanged inputs never re-run the simulation.
  for (let i = 0; i < 50; i += 1) await harness.apply();
  assert.equal(harness.scoutCalls.length, 1);

  // Routine drift (level-ups, bestiary kills) is deferred within the minimum interval...
  harness.advance(5_000);
  harness.setSignatures({ major: 'major-1', minor: 'minor-2' });
  await harness.apply();
  assert.equal(harness.scoutCalls.length, 1);
  assert.equal(harness.deferred.length > 0, true);

  // ...and picked up once the interval has passed.
  harness.advance(60_000);
  await harness.apply();
  assert.equal(harness.scoutCalls.length, 2);

  // Inputs that can change the best route re-evaluate immediately.
  harness.advance(1_000);
  harness.setSignatures({ major: 'major-2', minor: 'minor-2' });
  await harness.apply();
  assert.equal(harness.scoutCalls.length, 3);
});

test('Auto Switch XP does not retry a failing Route Scout on every packet', async () => {
  const errors = [];
  const harness = loadApplyAutoSwitchXp({
    evaluateSlotScout: () => {
      harnessCalls.count += 1;
      return { ready: false, reason: 'error', error: 'Species missing' };
    },
    console: { error: (message) => errors.push(message), warn() {} },
  });
  const harnessCalls = { count: 0 };
  assert.equal((await harness.apply()).status, 'scout-error');
  assert.equal((await harness.apply()).status, 'scout-error');
  assert.equal((await harness.apply()).status, 'scout-error');
  assert.equal(harnessCalls.count, 1);
  assert.equal(errors.length, 1);
  assert.equal(harness.sent.length, 0);
});

test('Auto Switch XP ignores superseded async scout evaluations without setting lastScoutError', async () => {
  const errors = [];
  const harness = loadApplyAutoSwitchXp({
    evaluateAutoScoutAsync: async () => ({
      status: 'superseded',
      stale: true,
      result: { ready: false, reason: 'superseded' },
    }),
    console: { error: (message) => errors.push(message), warn() {} },
  });
  const res = await harness.apply();
  assert.equal(res.status, 'queued');
  assert.equal(harness.runtime.autoSwitchXp.lastScoutError, null);
  assert.equal(errors.length, 0);
  assert.equal(harness.sent.length, 0);
});

test('Auto Switch XP waits for hunt locks and bounds rejected-send retries', async () => {
  const locked = loadApplyAutoSwitchXp();
  locked.runtime.player.trocaHuntLivreEm = 1_005_000;
  assert.equal((await locked.apply()).status, 'pending');
  assert.equal(locked.sent.length, 0);
  assert.equal(locked.nextRetryDelay(), 5250);
  locked.advance(5000);
  assert.equal((await locked.apply()).status, 'sent');
  assert.equal(locked.sent.length, 1);

  const retries = loadApplyAutoSwitchXp();
  assert.equal((await retries.apply()).status, 'sent');
  assert.equal(retries.confirmationCount(), 1);

  // A socket-accepted send stays pending: repeated packets must not resend the same hunt.
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await retries.apply()).status, 'pending');
  }
  assert.equal(retries.sent.length, 1);

  // Only the lost-result timeout may retry, and the attempt cap still applies.
  await retries.runConfirmation();
  assert.equal(retries.sent.length, 2);
  await retries.runConfirmation();
  assert.equal(retries.sent.length, 3);
  await retries.runConfirmation();
  assert.equal(retries.sent.length, 3);
  assert.equal(retries.nextRetryDelay(), 60_000);

  retries.advance(60_000);
  await retries.runRetry();
  assert.equal(retries.sent.length, 4);
});

test('Auto Switch XP waits for a trainer level before evaluating or sending', async () => {
  const harness = loadApplyAutoSwitchXp();
  harness.runtime.player.level = undefined;
  assert.equal((await harness.apply()).status, 'queued');
  assert.equal(harness.scoutCalls.length, 0);
  assert.equal(harness.sent.length, 0);

  harness.runtime.player.level = 40;
  assert.equal((await harness.apply()).status, 'sent');
});

test('Auto Switch XP waits for the field zone to follow an accepted hunt change', async () => {
  const harness = loadApplyAutoSwitchXp();
  harness.runtime.player.huntSlug = 'best-route';
  harness.runtime.currentZone = 'Pokemon Center';
  assert.equal((await harness.apply()).status, 'pending');
  assert.equal(harness.sent.length, 0);

  harness.runtime.currentZone = 'best-route';
  assert.equal((await harness.apply()).status, 'already-best');
});

test('Auto Switch XP keeps an accepted hunt result pending and retries only a rejection', () => {
  const cleared = [];
  const retries = [];
  const acceptedTimeouts = [];
  const { fn: handleResult } = runMainFunction(
    'function handleAutoSwitchXpHuntSelectResult(',
    '\nfunction ensureAutoSwitchXpReevaluation(',
    {
      AUTO_SWITCH_XP_RETRY_MS: 1000,
      clearTimeout: (timer) => cleared.push(timer),
      scheduleAutoSwitchXpRetry: (...args) => retries.push(args),
      scheduleAutoSwitchXpAcceptedTimeout: (...args) => acceptedTimeouts.push(args),
      console: { warn() {} },
    },
  );
  const runtime = {
    autoSwitchXp: { pendingSlug: 'best-route', pendingRequestId: 7, retryTimer: 'timer-1' },
  };

  assert.equal(handleResult('main', runtime, { requestId: 6, sent: true }), false);
  assert.equal(runtime.autoSwitchXp.pendingRequestId, 7);
  assert.equal(runtime.autoSwitchXp.retryTimer, 'timer-1');

  assert.equal(handleResult('main', runtime, { requestId: 7, sent: true }), true);
  assert.equal(runtime.autoSwitchXp.pendingRequestId, 7);
  assert.equal(runtime.autoSwitchXp.retryTimer, null);
  assert.deepEqual(cleared, ['timer-1']);
  assert.deepEqual(acceptedTimeouts, [['main', runtime, 7]]);

  assert.equal(handleResult('main', runtime, { requestId: 7, sent: false }), true);
  assert.equal(runtime.autoSwitchXp.pendingRequestId, null);
  assert.equal(retries.length, 1);
  assert.equal(retries[0][2], 1000);
});

test('Auto Switch XP recovers when an accepted hunt switch never changes the route', () => {
  const timers = [];
  const applied = [];
  const warnings = [];
  const { fn: scheduleAccepted } = runMainFunction(
    'function scheduleAutoSwitchXpAcceptedTimeout(',
    '\nfunction handleAutoSwitchXpHuntSelectResult(',
    {
      AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS: 15_000,
      setTimeout: (run, delay) => {
        const timer = { run, delay, unref() {} };
        timers.push(timer);
        return timer;
      },
      clearTimeout: () => {},
      applyAutoSwitchXp: (slotId, runtime) => applied.push([slotId, runtime]),
      console: { warn: (message) => warnings.push(message) },
    },
  );

  const runtime = {
    player: { huntSlug: 'old-route' },
    autoSwitchXp: {
      bestSlug: 'best-route',
      pendingSlug: 'best-route',
      pendingRequestId: 7,
      retryTimer: null,
    },
  };
  scheduleAccepted('main', runtime, 7);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 15_000);

  timers[0].run();
  assert.equal(runtime.autoSwitchXp.pendingRequestId, null);
  assert.equal(runtime.autoSwitchXp.pendingSlug, null);
  assert.equal(applied.length, 1);
  assert.equal(warnings.length, 1);

  const arrived = {
    player: { huntSlug: 'best-route' },
    autoSwitchXp: {
      bestSlug: 'best-route',
      pendingSlug: 'best-route',
      pendingRequestId: 9,
      retryTimer: null,
    },
  };
  scheduleAccepted('main', arrived, 9);
  timers[1].run();
  assert.equal(arrived.autoSwitchXp.pendingRequestId, null);
  assert.equal(applied.length, 1);

  // A different destination may be waiting on an inherited Chase trip.
  // Its deadline must wake XP even if no state packet follows the handoff.
  const changed = {
    player: { huntSlug: 'old-route' },
    autoSwitchXp: { bestSlug: 'new-route', pendingSlug: 'in-transit', pendingRequestId: 10 },
  };
  scheduleAccepted('main', changed, 10, 1250);
  assert.equal(timers[2].delay, 1250);
  timers[2].run();
  assert.equal(changed.autoSwitchXp.pendingRequestId, null);
  assert.deepEqual(applied.at(-1), ['main', changed]);
  assert.equal(warnings.length, 1);
});

test('Auto Redeem Pass waits minutes for an accepted claim and retries only a lost result', () => {
  const timers = [];
  const warnings = [];
  const reports = [];
  let nextTimerId = 0;
  const start = mainSource.indexOf('function clearAutoBattlePassTimer(');
  const end = mainSource.indexOf('\nfunction scheduleAutoRestockRetry(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const sandbox = {
    AUTO_BATTLE_PASS_CONFIRM_TIMEOUT_MS: 300_000,
    AUTO_BATTLE_PASS_POLL_MS: 60_000,
    setTimeout: (run, delay) => {
      const id = ++nextTimerId;
      timers.push({ id, run, delay });
      return { id, unref() {} };
    },
    clearTimeout: () => {},
    reportAutoBattlePassCompletion: () => false,
    reportAutoBattlePassSendResult: (state, requestId, sent) => {
      reports.push([requestId, sent]);
      if (!sent) state.pending = null;
      return true;
    },
    chooseAutoBattlePassRedeemAction: () => null,
    sendAutomationPacket: () => 1,
    isOfficialPokeIdleUrl: () => true,
    console: { warn: (message) => warnings.push(message) },
  };
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\nglobalThis.testApplyBattlePass = applyAutoBattlePass;`,
    sandbox,
  );
  const applyBattlePass = sandbox.testApplyBattlePass;
  const runtime = {
    status: 'running',
    player: {},
    welcome: {},
    automationRequests: new Map([['external-1', { owner: 'auto-battle-pass' }]]),
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://pokeidle.io/app',
      },
    },
    autoBattlePass: {
      enabled: true,
      pending: { requestId: 11, sent: true, day: 321, track: 'free' },
      pendingExternalRequestId: null,
      retryTimer: null,
    },
  };

  assert.equal(applyBattlePass('main', runtime).status, 'pending');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 300_000);
  assert.equal(runtime.autoBattlePass.pending.requestId, 11);

  timers.shift().run();
  assert.deepEqual(reports, [[11, false]]);
  assert.equal(runtime.autoBattlePass.pending, null);
  assert.equal(warnings.some((message) => message.includes('day 321 free')), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 2000);
});

test('resetting a game session clears pending automation and the session summary', () => {
  const calls = [];
  const { fn: resetSlotGameSession } = runMainFunction(
    'function resetSlotGameSession(',
    '\nfunction sendAutomationPacket(',
    {
      computeSlotExtraSpawns: () => 2,
      scheduleTelemetrySave: () => calls.push('save-telemetry'),
      invalidateAutoRestockScoutCache: () => calls.push('restock-cache'),
      cancelAutoCaptureDispatch: () => calls.push('capture'),
      resetAutoCaptureGameState: () => calls.push('capture-state'),
      clearAutomationActions: () => calls.push('automation'),
      clearAutoSwitchXpTimers: () => calls.push('switch-timers'),
      resetAutoSwitchXpEvaluation: () => calls.push('switch-evaluation'),
    },
  );
  const runtime = {
    stateStore: { reset: () => calls.push('state') },
    welcome: {},
    player: {},
    currentZone: 'route-1',
    telemetry: { finalizeVisit: (extras) => calls.push(`finalize:${extras}`) },
    activePokemonSummary: {},
    extraSpawnCache: {},
    sessionSummary: { reset: () => calls.push('summary') },
    autoCapture: {},
    autoRestock: { lastPlanInputs: {} },
    autoBattlePass: { lastSeenPass: {} },
    autoSwitchXp: {},
    automationRequests: new Map([[1, { owner: 'auto-restock' }]]),
  };

  resetSlotGameSession(runtime);

  assert.deepEqual(calls, [
    'finalize:2',
    'save-telemetry',
    'state',
    'restock-cache',
    'summary',
    'capture',
    'capture-state',
    'automation',
    'switch-timers',
    'switch-evaluation',
  ]);
  assert.equal(runtime.welcome, null);
  assert.equal(runtime.player, null);
  assert.equal(runtime.currentZone, null);
  assert.equal(runtime.activePokemonSummary, null);
  assert.equal(runtime.extraSpawnCache, null);
  assert.equal(runtime.autoRestock.lastPlanInputs, null);
  assert.equal(runtime.autoBattlePass.lastSeenPass, undefined);
  assert.equal(runtime.automationRequests.size, 0);
});

test('Auto Restock re-plans only when its inputs change or the re-plan interval passes', () => {
  const { fn: needsPlanning } = runMainFunction(
    'function autoRestockNeedsPlanning(',
    '\nfunction autoBattlePassNeedsUpdate(',
    { AUTO_RESTOCK_REPLAN_MS: 30_000 },
  );
  const items = { 205: 1 };
  const runtime = {
    welcome: { worldRules: {} },
    player: { items, balls: {}, gold: 100, pokemons: [], automation: {} },
    autoRestock: { enabled: {}, pending: null, lastPlanInputs: null, lastPlannedAt: 0 },
  };
  assert.equal(needsPlanning(runtime, 1_000), true);
  runtime.player = { ...runtime.player };
  assert.equal(needsPlanning(runtime, 2_000), false, 'a new snapshot with the same nested state is skipped');
  runtime.player = { ...runtime.player, items: { 205: 0 } };
  assert.equal(needsPlanning(runtime, 3_000), true);
  runtime.player = { ...runtime.player, gold: 50 };
  assert.equal(needsPlanning(runtime, 4_000), true);
  assert.equal(needsPlanning(runtime, 5_000), false);
  assert.equal(needsPlanning(runtime, 34_001), true, 'periodic re-plan picks up rate-based changes');
  runtime.autoRestock.pending = { packets: [] };
  runtime.player = { ...runtime.player, gold: 10 };
  assert.equal(needsPlanning(runtime, 35_000), false, 'never re-plans while a purchase is in flight');
});

test('Auto Redeem Pass stops re-arming its poll timer on every state packet', () => {
  const { fn: needsUpdate } = runMainFunction(
    'function autoBattlePassNeedsUpdate(',
    '\nasync function applyAutoRestock(',
  );
  const pass = { ultimo: 1 };
  const runtime = {
    player: { passe: pass },
    autoBattlePass: { enabled: true, pending: null, retryTimer: null, lastSeenPass: undefined },
  };
  assert.equal(needsUpdate(runtime), true);
  runtime.autoBattlePass.retryTimer = {};
  runtime.player = { passe: pass };
  assert.equal(needsUpdate(runtime), false);
  runtime.player = { passe: { ultimo: 2 } };
  assert.equal(needsUpdate(runtime), true);
  runtime.autoBattlePass.enabled = false;
  assert.equal(needsUpdate(runtime), false);
});

test('state broadcasts are coalesced and paused while the window is minimized', () => {
  const timers = [];
  const sent = [];
  let now = 10_000;
  let minimized = false;
  const { sandbox } = runMainFunction(
    'function isMainWindowPresentable(',
    '\nfunction flushDeferredStateBroadcast(',
    {
      STATE_BROADCAST_MIN_INTERVAL_MS: 250,
      IS_SMOKE_TEST: false,
      statePushTimer: null,
      lastStateBroadcastAt: 0,
      stateBroadcastDeferred: false,
      Date: { now: () => now },
      setTimeout: (callback, delay) => {
        timers.push({ callback, delay });
        return timers.length;
      },
      buildPublicState: () => ({ at: now }),
      mainWindow: {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => minimized,
        webContents: { send: (channel, state) => sent.push({ channel, state }) },
      },
    },
  );
  // Top-level declarations in the extracted slice become properties of the sandbox.
  const scheduleStateBroadcast = sandbox.scheduleStateBroadcast;
  const flush = sandbox.flushStateBroadcast;

  scheduleStateBroadcast(100);
  scheduleStateBroadcast(100);
  assert.equal(timers.length, 1, 'bursts share one pending broadcast');
  flush();
  assert.equal(sent.length, 1);

  now += 50;
  scheduleStateBroadcast(0);
  assert.equal(timers[1].delay, 200, 'respects the minimum interval between dashboard renders');

  minimized = true;
  flush();
  assert.equal(sent.length, 1, 'nothing is rendered while minimized');
  assert.equal(sandbox.stateBroadcastDeferred, true);
});

function loadSocketBridge() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'electron', 'game-preload.js'), 'utf8');
  const start = source.indexOf('function buildGameSocketObserverScript(secret) {');
  const end = source.indexOf('\nfunction buildCatalogExtractorScript()', start);
  const context = { module: { exports: {} } };
  vm.runInNewContext(`${source.slice(start, end)}\nmodule.exports = buildGameSocketObserverScript;`, context);
  return context.module.exports;
}

test('game socket bridge moves packets to a private MessageChannel once the preload acknowledges it', { timeout: 5000 }, async () => {
  const buildScript = loadSocketBridge();
  const windowMessages = [];
  const transferred = [];
  const window = {
    location: { href: 'https://pokeidle.io/app', origin: 'https://pokeidle.io', host: 'pokeidle.io' },
    addEventListener() {},
    postMessage: (data, _origin, transfer) => {
      windowMessages.push(data);
      if (transfer) transferred.push(...transfer);
    },
  };
  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      this.sent = [];
    }

    addEventListener(type, listener) {
      this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
    }

    send(message) {
      this.sent.push(message);
    }
  }
  window.WebSocket = MockWebSocket;
  vm.runInNewContext(buildScript('port-secret'), {
    window, URL, Set, Proxy, Reflect, JSON, Number, String, Object, MessageChannel,
  });

  assert.equal(windowMessages[0].kind, 'game-socket-bridge-ready');
  assert.equal(windowMessages[0].transport, 'port');
  const preloadPort = transferred[0];
  const portMessages = [];
  const ack = Promise.withResolvers();
  const welcome = Promise.withResolvers();
  const sent = Promise.withResolvers();
  preloadPort.onmessage = (event) => {
    portMessages.push(event.data);
    if (event.data?.kind === 'bridge-acknowledged') ack.resolve();
    if (event.data?.packetType === 'welcome') welcome.resolve(event.data.socketRevision);
    if (event.data?.kind === 'game-send-result') sent.resolve();
  };
  try {
    preloadPort.postMessage({ __pifmSecret: 'port-secret', kind: 'bridge-ack' });
    await ack.promise;

    const socket = new window.WebSocket('wss://pokeidle.io/game');
    for (const listener of socket.listeners.get('message') || []) {
      listener({ data: JSON.stringify({ t: 'welcome', estado: {} }) });
      listener({ data: JSON.stringify({ t: 'campo', mobs: [] }) });
    }
    const socketRevision = await welcome.promise;
    preloadPort.postMessage({
      __pifmSecret: 'port-secret',
      kind: 'send-game-packet',
      socketRevision,
      requestId: 5,
      packet: { t: 'hunt.select', slug: 'kanto-route-1' },
    });
    await sent.promise;

    assert.equal(windowMessages.length, 1, 'packets no longer go through window.postMessage');
    assert.ok(portMessages.some((message) => message.kind === 'ws-packet' && message.packetType === 'campo'));
    assert.deepEqual(JSON.parse(socket.sent[0]), { t: 'hunt.select', slug: 'kanto-route-1' });
    assert.ok(portMessages.some((message) => (
      message.kind === 'game-send-result' && message.requestId === 5 && message.sent === true
    )));
  } finally {
    preloadPort.close();
  }
});
