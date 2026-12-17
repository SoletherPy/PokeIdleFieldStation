'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  computeSlotExtraSpawns: computeSlotExtraSpawnsFromModule,
} = require('../electron/slot-trim');
const {
  farmFrameRateCap: farmFrameRateCapFromModule,
  sendPerformancePolicy: sendPerformancePolicyFromModule,
} = require('../electron/performance-profiles');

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
  const fnName = startMarker.replace(/^async\s+/, '').slice('function '.length).split('(')[0];
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\nglobalThis.testFunction = ${fnName};`,
    sandbox,
  );
  return { sandbox, fn: sandbox.testFunction };
}

test('main-process caches bounty extra-spawn calculations until zone or bounty state changes', () => {
  let resolveCalls = 0;
  let spawnCalls = 0;
  const deps = {
    resolveCycleDateKey: () => 'cycle-day',
    resolveActiveBountyEffects: () => {
      resolveCalls += 1;
      return [{}];
    },
    bountyExtraSpawnCount: (_effects, pokeId) => {
      spawnCalls += 1;
      return pokeId === 1 ? 2 : 0;
    },
  };
  const runtime = {
    player: { automation: { bounties: { slots: [{ activeSpeciesId: 1 }] } } },
    welcome: { zones: [{ slug: 'route-a', spawns: [{ pokeId: 1 }, { pokeId: 2 }] }] },
    currentZone: 'route-a',
    extraSpawnCache: null,
  };

  assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 2);
  assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 2);
  assert.equal(resolveCalls, 1);
  assert.equal(spawnCalls, 2);

  runtime.player.automation = { bounties: { slots: [{ activeSpeciesId: 2 }] } };
  assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 2);
  assert.equal(resolveCalls, 2);
  assert.equal(spawnCalls, 4);
});

test('bounty cache detects in-place automation mutations while reusing the spawn walk without JSON.stringify', () => {
  let resolveCalls = 0;
  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = (...args) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  };
  try {
    const deps = {
      resolveCycleDateKey: () => 'cycle-day',
      resolveActiveBountyEffects: () => {
        resolveCalls += 1;
        return [{}];
      },
      bountyExtraSpawnCount: () => 1,
    };
    const runtime = {
      player: { automation: { bounties: { slots: [{ activeSpeciesId: 1 }] } } },
      welcome: { zones: [{ slug: 'route-a', spawns: [{ pokeId: 1 }] }] },
      currentZone: 'route-a',
      extraSpawnCache: null,
    };

    assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 1);
    assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 1);
    assert.equal(stringifyCalls, 0);
    assert.equal(resolveCalls, 1);

    // A later estado can mutate the same automation object in place; the scalar/reference
    // snapshot must invalidate the cache even though the object identity is unchanged.
    runtime.player.automation.bounties.slots[0].activeSpeciesId = 2;
    assert.equal(computeSlotExtraSpawnsFromModule(runtime, deps), 1);
    assert.equal(stringifyCalls, 0);
    assert.equal(resolveCalls, 2);
  } finally {
    JSON.stringify = originalStringify;
  }
});

test('Auto Restock owns and clears its follow-up timer', () => {
  const start = mainSource.indexOf('function clearAutoRestockTimer(');
  const end = mainSource.indexOf('\nasync function applyAutoRestock(', start);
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
      memoryMonitor: {
        collectMemorySnapshot: () => {
          samples += 1;
          return { totalMB: 120 + samples, sharedMB: 20, bySlot: {} };
        },
        evaluatePolicies: () => {},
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
  assert.equal(farmFrameRateCapFromModule('farm-1', { lowRamMode: true, farmFpsCap: 12 }, true, 'grid'), 12);
  assert.equal(farmFrameRateCapFromModule('main', { lowRamMode: true, farmFpsCap: 12 }, true, 'grid'), 0);
  assert.equal(farmFrameRateCapFromModule('farm-1', { lowRamMode: false, farmFpsCap: 12 }, true, 'grid'), 0);
  assert.equal(farmFrameRateCapFromModule('farm-1', { lowRamMode: true, farmFpsCap: 12 }, true, 'dashboard'), 0);
});

test('performance policy applies Ultra only to detached profile views', () => {
  const sent = [];
  const webContents = {
    send(_channel, payload) {
      sent.push(payload);
    },
  };
  const policyOpts = {
    viewMode: 'dashboard',
    buildFrameRateThrottleScript: (fpsCap) => `fps:${fpsCap}`,
    buildProfilePerformancePolicyScript: (policy) => JSON.stringify(policy),
  };
  const runtime = {
    attached: true,
    performancePolicyWebContents: null,
    appliedPerformancePolicyKey: null,
  };

  sendPerformancePolicyFromModule(runtime, 'main', webContents, { lowRamMode: true }, policyOpts);
  assert.equal(sent[0].script, 'fps:0\n{"lowRamMode":true,"ultraSaver":false}');

  runtime.attached = false;
  sendPerformancePolicyFromModule(runtime, 'farm-1', webContents, { lowRamMode: true }, policyOpts);
  assert.equal(sent[1].script, 'fps:0\n{"lowRamMode":true,"ultraSaver":true}');
});

test('Auto Restock reuses Scout route results for 60 seconds and invalidates on key changes', async () => {
  const cacheDuration = mainSource.match(
    /const AUTO_RESTOCK_SCOUT_CACHE_MS = [\d_]+;\r?\n/,
  );
  assert.ok(cacheDuration);
  const cacheDurationMs = Number(cacheDuration[0].match(/= ([\d_]+);/)[1].replace(/_/g, ''));
  let scoutCalls = 0;
  const expectedRoute = { slug: 'route-a' };
  const { sandbox, fn: invalidateCache } = runMainFunction(
    'function invalidateAutoRestockScoutCache(',
    '\nfunction autoRestockNeedsPlanning(',
    {
      sharedCatalog: { version: 'catalog-1' },
      scoutWorker: {},
      prepareSlotScout: () => ({
        ready: true,
        request: {
          slotId: 'main',
          catalogVersion: 'catalog-1',
          trainerLevel: 20,
          partner: { id: 7 },
          preferences: {},
        },
      }),
      evaluateAutoScoutAsync: async () => {
        scoutCalls += 1;
        return { status: 'ok', stale: false, result: { ready: true, report: { routes: [expectedRoute] } } };
      },
      evaluatePreparedSlotScout: () => ({ ready: true, report: { routes: [expectedRoute] } }),
      resolveBestXpRoute: (report) => report.routes[0] ?? null,
    },
  );
  let effectiveAutoPotion = false;
  const { fn: getRoute } = runMainFunction(
    'async function getAutoRestockRoute(',
    '\nfunction autoRestockNeedsPlanning(',
    {
      AUTO_RESTOCK_SCOUT_CACHE_MS: cacheDurationMs,
      sharedCatalog: sandbox.sharedCatalog,
      scoutWorker: sandbox.scoutWorker,
      prepareSlotScout: sandbox.prepareSlotScout,
      evaluateAutoScoutAsync: sandbox.evaluateAutoScoutAsync,
      evaluatePreparedSlotScout: sandbox.evaluatePreparedSlotScout,
      resolveBestXpRoute: sandbox.resolveBestXpRoute,
      resolveEffectiveAutoPotion: () => effectiveAutoPotion,
    },
  );
  const runtime = {
    currentZone: 'route-a',
    player: { activeId: 7, level: 20 },
    telemetry: { toJSON: () => ({}) },
    autoRestock: {
      scoutRoute: null,
      scoutRouteCacheKey: null,
      scoutRouteUpdatedAt: null,
    },
  };

  assert.equal(await getRoute('main', runtime, 1000), expectedRoute);
  assert.equal(await getRoute('main', runtime, 2000), expectedRoute);
  assert.equal(scoutCalls, 1);
  assert.equal(await getRoute('main', runtime, 61_000), expectedRoute);
  assert.equal(scoutCalls, 2);
  runtime.currentZone = 'route-b';
  assert.equal(await getRoute('main', runtime, 62_000), expectedRoute);
  assert.equal(scoutCalls, 3);
  effectiveAutoPotion = true;
  assert.equal(await getRoute('main', runtime, 62_500), expectedRoute);
  assert.equal(scoutCalls, 4);
  invalidateCache(runtime);
  assert.equal(await getRoute('main', runtime, 63_000), expectedRoute);
  assert.equal(scoutCalls, 5);
});

test('Auto Restock maintains the basic Revive even when every option is disabled', async () => {
  const plans = [];
  const pendingPackets = [];
  const { fn: applyAutoRestock } = runMainFunction(
    'async function applyAutoRestock(',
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

  const result = await applyAutoRestock('farm-1', runtime);
  assert.equal(result.status, 'restocking');
  assert.equal(plans[0].ensureBasicRevive, true);
  assert.deepEqual(pendingPackets, [
    { t: 'shop.buy', kind: 'item', id: 20, qty: 1 },
  ]);
});
