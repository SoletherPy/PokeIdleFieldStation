'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { firstTeamPokemon } = require('../electron/team');
const { isAtPokemonCenter } = require('../electron/auto-heal');

const mainSource = fs.readFileSync(
  path.join(__dirname, '..', 'electron', 'main.js'),
  'utf8',
);

function runMainFunction(startMarker, endMarker, globals = {}) {
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.notEqual(start, -1, `Missing main-process function: ${startMarker}`);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  const sandbox = { ...globals };
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\nglobalThis.testFunction = ${startMarker.slice('function '.length).split('(')[0]};`,
    sandbox,
  );
  return { sandbox, fn: sandbox.testFunction };
}

test('main-process caches bounty extra-spawn calculations until zone or bounty state changes', () => {
  let resolveCalls = 0;
  let spawnCalls = 0;
  const { fn: computeExtraSpawns } = runMainFunction(
    'function computeSlotExtraSpawns(',
    '\nfunction partitionNameForSlot(',
    {
      resolveCycleDateKey: () => 'cycle-day',
      resolveActiveBountyEffects: () => {
        resolveCalls += 1;
        return [{}];
      },
      bountyExtraSpawnCount: (_effects, pokeId) => {
        spawnCalls += 1;
        return pokeId === 1 ? 2 : 0;
      },
    },
  );
  const runtime = {
    player: { automation: { bounties: { slots: [{ activeSpeciesId: 1 }] } } },
    welcome: { zones: [{ slug: 'route-a', spawns: [{ pokeId: 1 }, { pokeId: 2 }] }] },
    currentZone: 'route-a',
    extraSpawnCache: null,
  };

  assert.equal(computeExtraSpawns(runtime), 2);
  assert.equal(computeExtraSpawns(runtime), 2);
  assert.equal(resolveCalls, 1);
  assert.equal(spawnCalls, 2);

  runtime.player.automation = { bounties: { slots: [{ activeSpeciesId: 2 }] } };
  assert.equal(computeExtraSpawns(runtime), 2);
  assert.equal(resolveCalls, 2);
  assert.equal(spawnCalls, 4);
});

test('bounty cache detects in-place automation mutations while reusing the spawn walk', () => {
  let stringifyCalls = 0;
  let resolveCalls = 0;
  const testJson = {
    ...JSON,
    stringify(...args) {
      stringifyCalls += 1;
      return JSON.stringify(...args);
    },
  };
  const { fn: computeExtraSpawns } = runMainFunction(
    'function computeSlotExtraSpawns(',
    '\nfunction partitionNameForSlot(',
    {
      JSON: testJson,
      resolveCycleDateKey: () => 'cycle-day',
      resolveActiveBountyEffects: () => {
        resolveCalls += 1;
        return [{}];
      },
      bountyExtraSpawnCount: () => 1,
    },
  );
  const runtime = {
    player: { automation: { bounties: { slots: [{ activeSpeciesId: 1 }] } } },
    welcome: { zones: [{ slug: 'route-a', spawns: [{ pokeId: 1 }] }] },
    currentZone: 'route-a',
    extraSpawnCache: null,
  };

  assert.equal(computeExtraSpawns(runtime), 1);
  const firstSignatureCalls = stringifyCalls;
  assert.equal(computeExtraSpawns(runtime), 1);
  assert.equal(stringifyCalls, firstSignatureCalls + 1);
  assert.equal(resolveCalls, 1);

  // A later estado can mutate the same automation object in place; the serialized board
  // must invalidate the cache even though the object identity is unchanged.
  runtime.player.automation.bounties.slots[0].activeSpeciesId = 2;
  assert.equal(computeExtraSpawns(runtime), 1);
  assert.equal(stringifyCalls, firstSignatureCalls + 2);
  assert.equal(resolveCalls, 2);
});

test('Auto Restock owns and clears its follow-up timer', () => {
  const start = mainSource.indexOf('function clearAutoRestockTimer(');
  const end = mainSource.indexOf('\nfunction applyAutoRestock(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  let nextTimerId = 0;
  const timers = new Map();
  const cleared = [];
  const sandbox = {
    setTimeout(run, delay) {
      const id = ++nextTimerId;
      timers.set(id, { run, delay });
      return id;
    },
    clearTimeout(id) {
      cleared.push(id);
      timers.delete(id);
    },
    sendAutomationPacket: () => 1,
    applyAutoRestock: () => {},
  };
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\n` +
    'globalThis.testClear = clearAutoRestockTimer;\n' +
    'globalThis.testDispatch = dispatchNextAutoRestockPacket;',
    sandbox,
  );
  const state = {
    pending: { index: 1, packets: [{}], requestId: null, signature: 'sig-1' },
    retryTimer: null,
    followUpTimer: null,
    lastAttemptSignature: null,
  };
  sandbox.testDispatch('main', { autoRestock: state });

  assert.equal(state.pending, null);
  assert.equal(state.lastAttemptSignature, 'sig-1');
  assert.equal(timers.get(state.retryTimer).delay, 15 * 60_000);
  assert.equal(timers.get(state.followUpTimer).delay, 300);

  const retryTimer = state.retryTimer;
  const followUpTimer = state.followUpTimer;
  sandbox.testClear(state);
  assert.equal(state.retryTimer, null);
  assert.equal(state.followUpTimer, null);
  assert.deepEqual(cleared, [retryTimer, followUpTimer]);
});

test('game packet decoder parses raw WebSocket payloads once and keeps object payloads compatible', () => {
  const { fn: decodeGamePacket } = runMainFunction(
    'function decodeGamePacket(',
    '\nfunction handleGamePacket(',
    { console: { warn() {} } },
  );
  const decoded = decodeGamePacket({
    slotId: 'farm-1',
    packetType: 'campo',
    rawPayload: '{"t":"campo","mobs":[]}',
  });
  assert.equal(decoded.payload.t, 'campo');
  assert.equal(decoded.payload.mobs.length, 0);
  assert.equal(
    decodeGamePacket({ slotId: 'main', packetType: 'estado', payload: { state: { level: 2 } } }).payload.state.level,
    2,
  );
  assert.equal(decodeGamePacket({ slotId: 'main', packetType: 'campo', rawPayload: '{' }), null);
});

test('memory metrics are sampled at most every five seconds and skipped when the window is hidden', () => {
  let samples = 0;
  const cachedSnapshot = { totalMB: 120, sharedMB: 20, bySlot: {} };
  const { sandbox, fn: getMemorySnapshot } = runMainFunction(
    'function getMemorySnapshot(',
    '\nfunction buildPublicState(',
    {
      MEMORY_SNAPSHOT_INTERVAL_MS: 5000,
      memorySnapshot: cachedSnapshot,
      memorySnapshotAt: 0,
      collectMemorySnapshot: () => {
        samples += 1;
        return { totalMB: 120 + samples, sharedMB: 20, bySlot: {} };
      },
      mainWindow: { isDestroyed: () => false, isVisible: () => true },
    },
  );

  const first = getMemorySnapshot(5000);
  const second = getMemorySnapshot(9000);
  assert.strictEqual(second, first);
  assert.equal(samples, 1);
  assert.equal(getMemorySnapshot(10_000).totalMB, 122);
  assert.equal(samples, 2);
  sandbox.mainWindow.isVisible = () => false;
  assert.equal(getMemorySnapshot(15_000).totalMB, 122);
  assert.equal(samples, 2);
});

test('farm FPS cap is active only for farm slots in low-RAM grid mode', () => {
  const { sandbox, fn: getFarmFrameRateCap } = runMainFunction(
    'function farmFrameRateCap(',
    '\nfunction sendPerformancePolicy(',
    { viewMode: 'grid' },
  );

  assert.equal(getFarmFrameRateCap('farm-1', { lowRamMode: true, farmFpsCap: 12 }), 12);
  assert.equal(getFarmFrameRateCap('main', { lowRamMode: true, farmFpsCap: 12 }), 0);
  assert.equal(getFarmFrameRateCap('farm-1', { lowRamMode: false, farmFpsCap: 12 }), 0);
  sandbox.viewMode = 'dashboard';
  assert.equal(getFarmFrameRateCap('farm-1', { lowRamMode: true, farmFpsCap: 12 }), 0);
});

test('performance policy applies Ultra only to detached profile views', () => {
  const sent = [];
  const webContents = {
    send(_channel, payload) {
      sent.push(payload);
    },
  };
  const { fn: sendPerformancePolicy } = runMainFunction(
    'function sendPerformancePolicy(',
    '\nfunction applyFpsAndThrottlePolicy(',
    {
      farmFrameRateCap: () => 0,
      buildFrameRateThrottleScript: (fpsCap) => `fps:${fpsCap}`,
      buildProfilePerformancePolicyScript: (policy) => JSON.stringify(policy),
    },
  );
  const runtime = {
    attached: true,
    performancePolicyWebContents: null,
    appliedPerformancePolicyKey: null,
  };

  sendPerformancePolicy(runtime, 'main', webContents, { lowRamMode: true });
  assert.equal(sent[0].script, 'fps:0\n{"lowRamMode":true,"ultraSaver":false}');

  runtime.attached = false;
  sendPerformancePolicy(runtime, 'farm-1', webContents, { lowRamMode: true });
  assert.equal(sent[1].script, 'fps:0\n{"lowRamMode":true,"ultraSaver":true}');
});

test('Auto Heal activates the first party slot at the Center and retries the cached route until arrival', () => {
  const sent = [];
  const scoutRequests = [];
  const webContents = {
    isDestroyed: () => false,
    getURL: () => 'https://pokeidle.io/app',
    send(channel, payload) {
      sent.push({ channel, payload });
    },
  };
  const { fn: dispatchAutoHealResume } = runMainFunction(
    'function dispatchAutoHealResume(',
    '\nfunction beginAutoHealResume(',
    {
      AUTO_HEAL_RESUME_ROUTE_CACHE_MS: 30_000,
      scheduleAutoHealResumeRetry: () => {},
      isAtPokemonCenter,
      firstTeamPokemon,
      isOfficialPokeIdleUrl: () => true,
      evaluateSlotScout: (request) => {
        scoutRequests.push(request);
        return { ready: true, report: { routes: [] } };
      },
      resolveBestXpRoute: () => ({ slug: 'best-xp-route' }),
      resolveAutoPotionPreference: () => false,
      clearAutoHealResume: (runtime) => {
        runtime.autoHeal.resumePending = false;
      },
      applyAutoSwitchXp: () => {},
      console: { warn() {}, error() {} },
    },
  );
  const runtime = {
    autoHeal: {
      enabled: true,
      resumePending: true,
      resumeFieldSlug: null,
      resumeRequestId: 0,
      resumeRequestType: null,
      resumeLastWarning: null,
    },
    player: {
      noCentro: true,
      activeId: 8,
      huntSlug: 'best-xp-route',
      pokemons: [
        { id: 8, slot: 1, level: 45 },
        { id: 7, slot: 0, level: 20 },
      ],
    },
    welcome: {},
    currentZone: 'Pokemon Center',
    view: { webContents },
    status: 'running',
    nextGameRequestId: 0,
  };

  // The saved hunt already matches, but the player is still at the Center.
  dispatchAutoHealResume('main', runtime);
  assert.equal(sent[0].channel, 'game:team-active');
  assert.equal(sent[0].payload.requestId, 1);
  assert.equal(sent[0].payload.pokemonId, 7);

  runtime.player.activeId = 7;
  dispatchAutoHealResume('main', runtime);
  assert.equal(scoutRequests[0].partnerId, 7);
  assert.equal(sent[1].channel, 'game:hunt-select');
  assert.equal(sent[1].payload.requestId, 2);
  assert.equal(sent[1].payload.slug, 'best-xp-route');
  assert.equal(scoutRequests[0].includeBountyBoard, false);

  // A retry while the map is still loading reuses the chosen route instead of re-running
  // the full Route Scout every second.
  dispatchAutoHealResume('main', runtime);
  assert.equal(scoutRequests.length, 1);
  assert.equal(sent[2].channel, 'game:hunt-select');
  assert.equal(sent[2].payload.slug, 'best-xp-route');

  runtime.autoHeal.resumeFieldSlug = 'best-xp-route';
  runtime.player.huntSlug = 'old-route';
  runtime.player.noCentro = false;
  dispatchAutoHealResume('main', runtime);
  assert.equal(runtime.autoHeal.resumePending, false);
});

test('Auto Restock reuses Scout route results for 60 seconds and invalidates on key changes', () => {
  const cacheDuration = mainSource.match(
    /const AUTO_RESTOCK_SCOUT_CACHE_MS = [\d_]+;\r?\n/,
  );
  assert.ok(cacheDuration);
  const cacheDurationMs = Number(cacheDuration[0].match(/= ([\d_]+);/)[1].replace(/_/g, ''));
  let scoutCalls = 0;
  const expectedRoute = { slug: 'route-a' };
  const { sandbox, fn: invalidateCache } = runMainFunction(
    'function invalidateAutoRestockScoutCache(',
    '\nfunction applyAutoRestock(',
    {
      sharedCatalog: { version: 'catalog-1' },
      evaluateSlotScout: () => {
        scoutCalls += 1;
        return { ready: true, report: { routes: [expectedRoute] } };
      },
      resolveBestXpRoute: (report) => report.routes[0] ?? null,
    },
  );
  const { fn: getRoute } = runMainFunction(
    'function getAutoRestockRoute(',
    '\nfunction applyAutoRestock(',
    {
      AUTO_RESTOCK_SCOUT_CACHE_MS: cacheDurationMs,
      sharedCatalog: sandbox.sharedCatalog,
      evaluateSlotScout: sandbox.evaluateSlotScout,
      resolveBestXpRoute: sandbox.resolveBestXpRoute,
      resolveAutoPotionPreference: () => false,
    },
  );
  const runtime = {
    currentZone: 'route-a',
    player: { activeId: 7, level: 20 },
    autoRestock: {
      scoutRoute: null,
      scoutRouteCacheKey: null,
      scoutRouteUpdatedAt: null,
    },
  };

  assert.equal(getRoute('main', runtime, 1000), expectedRoute);
  assert.equal(getRoute('main', runtime, 2000), expectedRoute);
  assert.equal(scoutCalls, 1);
  assert.equal(getRoute('main', runtime, 61_000), expectedRoute);
  assert.equal(scoutCalls, 2);
  runtime.currentZone = 'route-b';
  assert.equal(getRoute('main', runtime, 62_000), expectedRoute);
  assert.equal(scoutCalls, 3);
  invalidateCache(runtime);
  assert.equal(getRoute('main', runtime, 63_000), expectedRoute);
  assert.equal(scoutCalls, 4);
});

test('Auto Restock maintains the basic Revive even when every option is disabled', () => {
  const plans = [];
  const pendingPackets = [];
  const { fn: applyAutoRestock } = runMainFunction(
    'function applyAutoRestock(',
    '\nfunction handleAutomationPacketResult(',
    {
      planAutoRestock: (options) => {
        plans.push(options);
        return {
          orders: [{ t: 'shop.buy', kind: 'item', id: 20, qty: 1 }],
          automationPacket: { t: 'auto.set' },
          pokemon: null,
          revive: { itemId: 20, stock: 0, purchaseQty: 1 },
        };
      },
      isOfficialPokeIdleUrl: () => true,
      clearAutoRestockTimer: () => {},
      dispatchNextAutoRestockPacket: (_slotId, runtime) => {
        pendingPackets.push(...runtime.autoRestock.pending.packets);
      },
    },
  );
  const runtime = {
    autoRestock: {
      enabled: {
        refillPotions: false,
        refillPokeballs: false,
        refillRevives: false,
      },
      pending: null,
      lastAttemptSignature: null,
    },
    player: { items: {}, gold: 100 },
    welcome: { worldRules: { itemCatalog: [], ballCatalog: [] } },
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://pokeidle.io/app',
      },
    },
    status: 'running',
    sessionSummary: { snapshot: () => ({}) },
  };

  const result = applyAutoRestock('farm-1', runtime);
  assert.equal(result.status, 'restocking');
  assert.equal(plans[0].ensureBasicRevive, true);
  assert.deepEqual(pendingPackets, [
    { t: 'shop.buy', kind: 'item', id: 20, qty: 1 },
  ]);
});
