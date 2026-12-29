'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { CHROMIUM_SWITCHES, applyChromiumFlags } = require('../electron/chromium-flags');
const {
  PERFORMANCE_PROFILES,
  getProfileDefaults,
  resolveEffectiveFpsCap,
  farmFrameRateCap,
  sendPerformancePolicy,
  applyFpsAndThrottlePolicy,
} = require('../electron/performance-profiles');
const {
  HISTORY_RING_CAPACITY,
  collectProcessBreakdown,
  getStorageUsage,
  createRamGuard,
  createWatchdog,
  trimMemory,
  createMemoryMonitor,
} = require('../electron/memory-monitor');
const {
  CATALOG_CACHE_FILENAME,
  canUseCachedCatalog,
  loadCatalogCache,
  saveCatalogCache,
  createWelcomeInterner,
  createSlotCatalogView,
} = require('../electron/catalog-cache');
const {
  scheduleHiddenTrim,
  cancelHiddenTrim,
  restoreVisibleSlot,
  computeSlotExtraSpawns,
  evaluateAutoScoutAsync,
  createStaggeredSlotStarter,
} = require('../electron/slot-trim');
const { createOriginHost, ORIGIN_WORKER_URLS } = require('../electron/stream-farm/lite/origin-host');
const { createStreamFarm } = require('../electron/stream-farm/manager');
const { buildProfilePerformancePolicyScript } = require('../electron/profile-performance-policy');

function makeTempDir(t, prefix = 'pifm-perf-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================
// 1. chromium-flags.js
// ============================================================================

test('applyChromiumFlags applies approved Gate 0 S5 switches, drops disallowed flags, and respects hardwareAcceleration', () => {
  const switches = [];
  let hwDisabled = 0;
  const mockApp = {
    commandLine: {
      appendSwitch(name, value) {
        switches.push([name, value]);
      },
    },
    disableHardwareAcceleration() {
      hwDisabled += 1;
    },
  };

  const res1 = applyChromiumFlags(mockApp, { hardwareAcceleration: true });
  assert.equal(hwDisabled, 0);
  assert.equal(res1.hardwareAccelerationDisabled, false);
  assert.deepEqual(
    switches,
    CHROMIUM_SWITCHES.map(([k, v]) => [k, v]),
  );
  const names = switches.map(([k]) => k);
  assert.equal(names.includes('disk-cache-size'), true);
  assert.equal(names.includes('media-cache-size'), true);
  assert.equal(names.includes('disable-features'), true);
  assert.equal(names.includes('disable-spell-checking'), true);
  assert.equal(names.includes('disable-speech-api'), true);
  assert.equal(names.includes('disable-breakpad'), true);
  assert.equal(names.includes('force-gpu-mem-available-mb'), false);
  assert.equal(names.includes('js-flags'), false);

  const res2 = applyChromiumFlags(mockApp, { hardwareAcceleration: false });
  assert.equal(hwDisabled, 1);
  assert.equal(res2.hardwareAccelerationDisabled, true);

  // Gracefully handles mocked/minimal app without commandLine or disableHardwareAcceleration.
  assert.doesNotThrow(() => applyChromiumFlags({}, { hardwareAcceleration: false }));
  assert.doesNotThrow(() => applyChromiumFlags(null, null));
});

// ============================================================================
// 2. performance-profiles.js
// ============================================================================

test('performance-profiles defines Gate 0 profiles and resolves effective FPS caps accurately', () => {
  assert.deepEqual(PERFORMANCE_PROFILES.performance, {
    lowRamMode: false,
    farmFpsCap: 30,
    activeFpsCap: 0,
    unfocusedFpsCap: 0,
    motionHint: 'full',
    trimAggressiveness: 'light',
    trimDelayMs: 60_000,
    cdpPressure: false,
  });
  assert.deepEqual(PERFORMANCE_PROFILES.balanced, {
    lowRamMode: true,
    farmFpsCap: 15,
    activeFpsCap: 0,
    unfocusedFpsCap: 5,
    motionHint: 'full',
    trimAggressiveness: 'standard',
    trimDelayMs: 20_000,
    cdpPressure: true,
  });
  assert.deepEqual(PERFORMANCE_PROFILES['ultra-eco'], {
    lowRamMode: true,
    farmFpsCap: 5,
    activeFpsCap: 15,
    unfocusedFpsCap: 1,
    motionHint: 'subtle',
    trimAggressiveness: 'aggressive',
    trimDelayMs: 5_000,
    cdpPressure: true,
  });
  assert.strictEqual(getProfileDefaults('unknown'), PERFORMANCE_PROFILES.balanced);

  // Focused grid mode: performance uncapped, balanced/ultra-eco cap farm slots only.
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'performance' }, true, 'grid'), 0);
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'balanced' }, true, 'grid'), 0);
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'balanced' }, true, 'grid'), 15);
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'ultra-eco' }, true, 'grid'), 5);
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'ultra-eco' }, true, 'grid'), 15);
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'ultra-eco' }, true, 'farm-1'), 15);
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'ultra-eco' }, true, 'main'), 15);
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'balanced' }, true, 'farm-1'), 0);
  assert.equal(resolveEffectiveFpsCap('farm-1', { performanceProfile: 'balanced', farmFpsCap: 12 }, true, 'dashboard'), 0);
  assert.equal(farmFrameRateCap('farm-1', { lowRamMode: true, farmFpsCap: 12 }, true, 'grid'), 12);

  // Unfocused/minimized window caps all slots when unfocusedFpsCap > 0, leaves performance uncapped when 0.
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'performance' }, false, 'main'), 0);
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'performance', unfocusedFpsCap: 3 }, false, 'main'), 3);
  assert.equal(resolveEffectiveFpsCap('main', { performanceProfile: 'balanced' }, false, 'main'), 5);
  assert.equal(resolveEffectiveFpsCap('farm-2', { performanceProfile: 'ultra-eco' }, false, 'grid'), 1);
});

test('sendPerformancePolicy & applyFpsAndThrottlePolicy deduplicate unchanged policies and apply background throttling', () => {
  const sent = [];
  let bgThrottlingCalls = [];
  const makeWc = (id) => ({
    id,
    isDestroyed: () => false,
    setBackgroundThrottling: (val) => bgThrottlingCalls.push({ id, val }),
    send: (_ch, payload) => sent.push({ id, payload }),
  });

  const wcMain = makeWc('main');
  const wcFarm = makeWc('farm-1');
  const slots = new Map([
    ['main', { attached: true, view: { webContents: wcMain }, appliedBackgroundThrottling: null, performancePolicyWebContents: null, appliedPerformancePolicyKey: null }],
    ['farm-1', { attached: false, view: { webContents: wcFarm }, appliedBackgroundThrottling: null, performancePolicyWebContents: null, appliedPerformancePolicyKey: null }],
  ]);

  const cfg = { performanceProfile: 'balanced', lowRamMode: true, farmFpsCap: 15, unfocusedFpsCap: 5 };
  applyFpsAndThrottlePolicy(slots, cfg, { windowFocused: true, viewMode: 'grid' });
  assert.equal(sent.length, 2);
  assert.equal(bgThrottlingCalls.length, 2);
  assert.equal(bgThrottlingCalls[0].val, true);

  // Repeated call with identical state sends nothing.
  applyFpsAndThrottlePolicy(slots, cfg, { windowFocused: true, viewMode: 'grid' });
  assert.equal(sent.length, 2);
  assert.equal(bgThrottlingCalls.length, 2);

  // Unfocusing triggers re-send with unfocused cap.
  applyFpsAndThrottlePolicy(slots, cfg, { windowFocused: false, viewMode: 'grid' });
  assert.equal(sent.length, 4);
  assert.equal(bgThrottlingCalls.length, 2);
  assert.equal(sendPerformancePolicy(slots.get('main'), 'main', wcMain, cfg, { windowFocused: false, force: true }), true);
  assert.equal(sent.length, 5);
});

test('Grid restores throttling on minimize and respects profile changes during an overlay', () => {
  const changes = [];
  const wc = { send() {}, setBackgroundThrottling: enabled => changes.push(enabled) };
  const pane = { attached: false, view: { webContents: wc }, appliedBackgroundThrottling: true, gridHideTimer: {} };
  const slots = new Map([['farm-3', pane]]);
  const sync = (windowHidden, lowRamMode = true) => applyFpsAndThrottlePolicy(
    slots, { lowRamMode }, { viewMode: 'grid', windowFocused: true, windowHidden },
  );
  sync(false);
  sync(false);
  sync(true);
  assert.deepEqual(changes, [false, true], 'Minimizing restores Balanced background savings immediately');
  sync(false);
  sync(false, false);
  pane.gridHideTimer = null;
  sync(false, false);
  assert.deepEqual(changes, [false, true, false], 'Ending the delay respects a new Performance setting');
});

// ============================================================================
// 3. memory-monitor.js
// ============================================================================

test('a detached crash or failed load cannot receive trim work or FPS policy until recovery', async () => {
  const sent = [];
  const webContents = { send: channel => sent.push(channel), isDestroyed: () => false };
  const runtime = { view: { webContents }, attached: false, hiddenTrimTimer: null };
  const slots = new Map([['main', runtime]]);
  for (const status of ['crashed', 'failed']) {
    runtime.status = status;
    applyFpsAndThrottlePolicy(slots);
    await trimMemory({ slots, delayMs: 0 });
    scheduleHiddenTrim(runtime);
    assert.deepEqual(sent, []);
    assert.equal(runtime.hiddenTrimTimer, null);
  }
  runtime.status = 'running';
  applyFpsAndThrottlePolicy(slots);
  await trimMemory({ slots, delayMs: 0 });
  assert.deepEqual(sent, ['client:performance-policy', 'client:trim-memory']);
});

test('absent process metrics stay unavailable while measured zeros remain numeric', async () => {
  const slots = new Map([['main', { view: { webContents: { getOSProcessId: () => 1 } } }]]);
  const metrics = [
    { pid: 1, type: 'Tab', memory: {}, cpu: { percentCPUUsage: null } },
    { pid: 2, type: 'Browser', memory: { workingSetSize: 1024 }, cpu: { percentCPUUsage: 0 } },
  ];
  const app = { getAppMetrics: () => metrics };
  const read = () => collectProcessBreakdown({ app, slots, ACCOUNT_IDS: ['main', 'farm-1'] });
  const partial = read();
  assert.equal(partial.processes[0].memoryMB, null);
  assert.equal(partial.processes[0].cpuPct, null);
  assert.equal(partial.processes[1].cpuPct, 0);
  assert.equal(partial.sharedMB, 1);
  assert.equal(partial.totalMB, null);
  assert.equal(partial.slotsMB, null);
  assert.deepEqual(partial.bySlot, { main: null, 'farm-1': 0 });
  metrics[0].memory.privateBytes = 0;
  assert.equal(read().totalMB, 1);
  metrics.length = 0;
  assert.equal(read().totalMB, null);
  const result = await trimMemory({ delayMs: 0, collectSnapshot: read });
  assert.deepEqual([result.beforeMB, result.afterMB, result.freedMB], [null, null, null]);
});

test('memory monitor attributes main/shell/gpu/network/utility/slots/streams including OOPIFs and keeps 40-sample ring buffer', () => {
  let now = 1_000;
  const slots = new Map([
    ['main', {
      view: {
        webContents: {
          isDestroyed: () => false,
          getOSProcessId: () => 200,
          mainFrame: { framesInSubtree: [{ osProcessId: 201 }] }, // OOPIF Turnstile
        },
      },
    }],
  ]);
  const streamFarm = {
    listWebContents: () => [{
      slotId: 'main',
      platform: 'twitch',
      broker: true,
      webContents: {
        isDestroyed: () => false,
        getOSProcessId: () => 300,
        mainFrame: { framesInSubtree: [{ osProcessId: 301 }] },
      },
    }],
  };
  const mainWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, getOSProcessId: () => 101 },
  };
  const app = {
    getAppMetrics: () => [
      { pid: 100, type: 'Browser', memory: { privateBytes: 50 * 1024 }, cpu: { percentCPUUsage: 1.5 } },
      { pid: 101, type: 'Tab', memory: { privateBytes: 40 * 1024 }, cpu: { percentCPUUsage: 0.5 } },
      { pid: 102, type: 'GPU', memory: { workingSetSize: 60 * 1024 }, cpu: { percentCPUUsage: 2.0 } },
      { pid: 103, type: 'Utility', serviceName: 'network.mojom.NetworkService', memory: { privateBytes: 20 * 1024 }, cpu: { percentCPUUsage: 0.2 } },
      { pid: 104, type: 'Utility', serviceName: 'audio.mojom.AudioService', memory: { privateBytes: 10 * 1024 }, cpu: { percentCPUUsage: 0 } },
      { pid: 200, type: 'Tab', memory: { privateBytes: 200 * 1024 }, cpu: { percentCPUUsage: 12.34 } },
      { pid: 201, type: 'Tab', memory: { privateBytes: 30 * 1024 }, cpu: { percentCPUUsage: 1.0 } },
      { pid: 300, type: 'Tab', memory: { privateBytes: 25 * 1024 }, cpu: { percentCPUUsage: 0.4 } },
      { pid: 301, type: 'Tab', memory: { privateBytes: 5 * 1024 }, cpu: { percentCPUUsage: 0.1 } },
    ],
  };

  const breakdown = collectProcessBreakdown({
    app,
    ACCOUNT_IDS: ['main', 'farm-1'],
    slots,
    streamFarm,
    mainWindow,
    now: () => now,
  });

  assert.equal(breakdown.bySlot.main, 230);
  assert.equal(breakdown.bySlot['farm-1'], 0);
  assert.equal(breakdown.byStream.main.twitch, 30);
  assert.deepEqual(breakdown.processes.filter(p => p.platform === 'twitch').map(p => p.mode), ['broker', 'broker']);
  assert.equal(breakdown.slotsMB, 230);
  assert.equal(breakdown.streamsMB, 30);
  assert.equal(breakdown.sharedMB, 180);
  assert.equal(breakdown.totalMB, 440);
  assert.deepEqual(
    breakdown.processes.map((p) => p.role),
    ['main', 'shell', 'gpu', 'network', 'utility', 'slot', 'slot', 'stream', 'stream'],
  );

  let uiSends = 0;
  mainWindow.webContents.send = () => { uiSends += 1; };
  const monitor = createMemoryMonitor({
    app,
    ACCOUNT_IDS: ['main', 'farm-1'],
    slots,
    getStreamFarm: () => streamFarm,
    getMainWindow: () => mainWindow,
    getConfig: () => ({ ramGuard: { enabled: true, thresholdMB: 9999, action: 'notify', cooldownSec: 60 } }),
    isWindowPresentable: () => false,
    now: () => now,
  });

  for (let i = 0; i < HISTORY_RING_CAPACITY + 10; i += 1) {
    now += 1000;
    monitor.runBackgroundTick();
  }
  now += 1000;
  const diag = monitor.getDiagnostics();
  assert.equal(diag.history.length, HISTORY_RING_CAPACITY);
  assert.equal(diag.history[0].t, 13_000);
  assert.equal(uiSends, 0, 'background poll must not emit UI IPC broadcasts');
});

test('getStorageUsage walks dataDir asynchronously and separates per-slot cacheBytes', async (t) => {
  const dataDir = makeTempDir(t, 'pifm-storage-');
  const mainPart = path.join(dataDir, 'Partitions', 'pokeidle-main');
  const mainCache = path.join(mainPart, 'Cache');
  const mainCodeCache = path.join(mainPart, 'Code Cache', 'js');
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(mainCache, { recursive: true });
  fs.mkdirSync(mainCodeCache, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  fs.writeFileSync(path.join(mainPart, 'Cookies'), '1234567890'); // 10 B
  fs.writeFileSync(path.join(mainCache, 'data_0'), 'abcdef'); // 6 B
  fs.writeFileSync(path.join(mainCodeCache, 'wasm'), '1234'); // 4 B
  fs.writeFileSync(path.join(logsDir, 'main.log'), 'hello'); // 5 B
  fs.writeFileSync(path.join(dataDir, 'field-telemetry.json'), '{}'); // 2 B

  const usage = await getStorageUsage(dataDir, ['main', 'farm-1']);
  assert.equal(usage.dataDir, dataDir);
  assert.equal(usage.totalBytes, 27);
  assert.equal(usage.bySlot.main.totalBytes, 20);
  assert.equal(usage.bySlot.main.cacheBytes, 10);
  assert.deepEqual(usage.bySlot['farm-1'], { totalBytes: 0, cacheBytes: 0 });
  assert.equal(usage.logsBytes, 5);
  assert.equal(usage.telemetryBytes, 2);
});

test('createRamGuard enforces threshold and cooldown across notify/trim/hibernate-farms actions', () => {
  let now = 100_000;
  const actions = [];
  const guard = createRamGuard({
    now: () => now,
    onAction: (info) => actions.push(info),
  });

  const cfg = { ramGuard: { enabled: false, thresholdMB: 2000, action: 'trim', cooldownSec: 300 } };
  assert.equal(guard.evaluate({ totalMB: 3000 }, cfg).triggered, false);

  cfg.ramGuard.enabled = true;
  assert.equal(guard.evaluate({ totalMB: 1999 }, cfg).triggered, false);

  const first = guard.evaluate({ totalMB: 2500 }, cfg);
  assert.deepEqual(first, { triggered: true, action: 'trim', totalMB: 2500, thresholdMB: 2000 });
  assert.equal(actions.length, 1);

  // Within cooldown: ignored.
  now += 299_000;
  assert.equal(guard.evaluate({ totalMB: 2600 }, cfg).triggered, false);

  // After cooldown: triggers again.
  now += 1_000;
  const second = guard.evaluate({ totalMB: 2600 }, cfg);
  assert.equal(second.triggered, true);
  assert.equal(actions.length, 2);
});

test('createWatchdog obeys hidden-only, >=3 checks & sustainedSec, canReloadSlot, cooldown, and 6/day cap', () => {
  let now = 1_000_000;
  let reloadAllowed = true;
  const reloaded = [];
  const watchdog = createWatchdog({
    now: () => now,
    canReloadSlot: () => reloadAllowed,
    onReload: (slotId) => reloaded.push({ slotId, at: now }),
  });

  const slots = new Map([
    ['main', { attached: true, view: { webContents: { isDestroyed: () => false } } }],
    ['farm-1', { attached: false, view: { webContents: { isDestroyed: () => false } } }],
  ]);

  const config = { watchdog: { enabled: true, maxSlotMB: 1000, sustainedSec: 300, cooldownMin: 60 } };

  // Disabled does nothing.
  assert.deepEqual(
    watchdog.evaluate({ slots, snapshot: { bySlot: { main: 1500, 'farm-1': 1500 } }, config: { watchdog: { enabled: false } } }),
    [],
  );

  // Check 1 (t=0) and Check 2 (t=+150s) -> < 3 checks and < 300s.
  assert.deepEqual(watchdog.evaluate({ slots, snapshot: { bySlot: { main: 1500, 'farm-1': 1200 } }, config }), []);
  now += 150_000;
  assert.deepEqual(watchdog.evaluate({ slots, snapshot: { bySlot: { main: 1500, 'farm-1': 1200 } }, config }), []);

  // Check 3 at t=+300s, but canReloadSlot is false -> blocked.
  now += 150_000;
  reloadAllowed = false;
  assert.deepEqual(watchdog.evaluate({ slots, snapshot: { bySlot: { main: 1500, 'farm-1': 1200 } }, config }), []);

  // Now canReloadSlot is true -> triggers for farm-1 only (main is attached).
  reloadAllowed = true;
  const triggered = watchdog.evaluate({ slots, snapshot: { bySlot: { main: 1500, 'farm-1': 1200 } }, config });
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].slotId, 'farm-1');
  assert.equal(reloaded.length, 1);

  // Cooldown blocks reload for 60 min; test daily cap (max 6/day).
  for (let i = 0; i < 6; i += 1) {
    now += 61 * 60_000;
    watchdog.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 1200 } }, config });
    now += 150_000;
    watchdog.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 1200 } }, config });
    now += 150_000;
    watchdog.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 1200 } }, config });
  }
  assert.equal(reloaded.length, 6);
});

test('trimMemory sends trim IPC to shell + hidden slots and runs CDP pressure only when unattached', async () => {
  const sent = [];
  const cdpOps = [];
  const mainWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (ch) => sent.push(['shell', ch]) },
  };
  const slots = new Map([
    ['main', {
      attached: true,
      view: {
        webContents: {
          isDestroyed: () => false,
          send: (ch) => sent.push(['main', ch]),
          debugger: { isAttached: () => false, attach: () => cdpOps.push('main-attach') },
        },
      },
    }],
    ['farm-1', {
      attached: false,
      view: {
        webContents: {
          isDestroyed: () => false,
          send: (ch) => sent.push(['farm-1', ch]),
          debugger: {
            attached: false,
            isAttached() { return this.attached; },
            attach(ver) { this.attached = true; cdpOps.push(['attach', ver]); },
            async sendCommand(method, params) { cdpOps.push(['cmd', method, params]); },
            detach() { this.attached = false; cdpOps.push(['detach']); },
          },
        },
      },
    }],
    ['farm-2', {
      attached: false,
      view: {
        webContents: {
          isDestroyed: () => false,
          send: (ch) => sent.push(['farm-2', ch]),
          debugger: {
            isAttached: () => true, // already attached -> skip attach/detach
            attach: () => cdpOps.push('farm2-attach'),
          },
        },
      },
    }],
  ]);

  let calls = 0;
  const result = await trimMemory({
    slots,
    mainWindow,
    cdpPressure: true,
    delayMs: 0,
    collectSnapshot: () => ({ totalMB: calls++ === 0 ? 1500 : 1200 }),
  });

  assert.equal(result.beforeMB, 1500);
  assert.equal(result.afterMB, 1200);
  assert.equal(result.freedMB, 300);
  assert.deepEqual(sent, [
    ['shell', 'client:trim-memory'],
    ['farm-1', 'client:trim-memory'],
    ['farm-2', 'client:trim-memory'],
  ]);
  assert.deepEqual(cdpOps, [
    ['attach', '1.3'],
    ['cmd', 'Memory.simulatePressureNotification', { level: 'critical' }],
    ['detach'],
  ]);
});

// ============================================================================
// 4. catalog-cache.js
// ============================================================================

test('catalog-cache persists atomically, handles corrupt files, and enforces TTL on live version', (t) => {
  const dir = makeTempDir(t, 'pifm-cat-');
  const filePath = path.join(dir, CATALOG_CACHE_FILENAME);

  const saved = saveCatalogCache(filePath, {
    version: 'v0.9.1',
    savedAt: 1_000_000,
    species: [{ pokeId: 25, name: 'Pikachu' }],
    items: [{ id: 101, category: 'heal' }],
  });
  assert.equal(saved, true);
  assert.equal(fs.existsSync(`${filePath}.tmp`), false);

  const loaded = loadCatalogCache(filePath, { expectedVersion: 'v0.9.1', now: 9_999_999 });
  assert.equal(loaded.species[0].name, 'Pikachu');
  assert.equal(loadCatalogCache(filePath, { expectedVersion: 'v0.9.2' }), null);

  // 'live' never serves stale cache indefinitely.
  saveCatalogCache(filePath, {
    version: 'live',
    savedAt: 1_000_000,
    species: [{ pokeId: 1, name: 'Bulbasaur' }],
  });
  assert.equal(canUseCachedCatalog({ version: 'live', savedAt: 1_000_000, species: [{}] }, 'live', 1_060_000), true);
  assert.equal(canUseCachedCatalog({ version: 'live', savedAt: 1_000_000, species: [{}] }, 'live', 1_000_000 + 20 * 60_000), false);
  assert.equal(loadCatalogCache(filePath, { now: 1_000_000 + 20 * 60_000 }), null);

  // Corrupt JSON returns null gracefully.
  fs.writeFileSync(filePath, '{not-json', 'utf8');
  assert.equal(loadCatalogCache(filePath), null);
});

test('createWelcomeInterner deduplicates and deeply freezes shared welcome while createSlotCatalogView stays mutable per slot', () => {
  const interner = createWelcomeInterner();
  const makeWelcome = () => ({
    zones: [{ slug: 'route-1', spawns: [{ pokeId: 25, weight: 10 }] }],
    worldRules: {
      typeChart: { FIRE: { GRASS: 2 } },
      ballCatalog: [{ id: 1, catchRate: 1 }],
      ownItemCatalog: [{ id: 900, name: 'SlotSpecific' }],
    },
  });

  const baseA = interner.intern(makeWelcome());
  const baseB = interner.intern(makeWelcome());
  assert.strictEqual(baseA, baseB);
  assert.equal(interner.size(), 1);
  assert.equal(Object.isFrozen(baseA.zones), true);
  assert.equal(Object.isFrozen(baseA.zones[0].spawns[0]), true);
  assert.equal(Object.isFrozen(baseA.worldRules), true);
  assert.equal(Object.isFrozen(baseA.worldRules.typeChart.FIRE), true);

  assert.throws(() => {
    'use strict';
    baseA.worldRules.itemCatalog = [];
  }, TypeError);

  const slotMain = createSlotCatalogView(baseA, [{ id: 70001 }]);
  const slotFarm = createSlotCatalogView(baseA, [{ id: 70002 }]);
  assert.strictEqual(slotMain.zones, slotFarm.zones);
  assert.strictEqual(slotMain.worldRules.typeChart, slotFarm.worldRules.typeChart);
  assert.notStrictEqual(slotMain.worldRules, slotFarm.worldRules);
  slotMain.worldRules.itemCatalog = [{ id: 101 }];
  slotMain.worldRules.baseItemCatalogLoaded = true;
  assert.deepEqual(slotFarm.worldRules.itemCatalog, []);
  assert.equal(slotFarm.worldRules.baseItemCatalogLoaded, false);
});

// ============================================================================
// 5. slot-trim.js
// ============================================================================

test('slot-trim applies Gate 0 S4 hidden trim without 1x1 bounds and cancels debounced trim if restored early', async () => {
  const ops = [];
  const timers = new Map();
  let nextTimerId = 0;

  const wc = {
    isDestroyed: () => false,
    setImageAnimationPolicy: (policy) => ops.push(['anim', policy]),
    send: (ch, arg) => ops.push(['ipc', ch, arg]),
    setBounds: () => ops.push(['bounds-error']),
    debugger: {
      attached: false,
      isAttached() { return this.attached; },
      attach(v) { this.attached = true; ops.push(['cdp-attach', v]); },
      async sendCommand(m, p) { ops.push(['cdp-cmd', m, p]); },
      detach() { this.attached = false; ops.push(['cdp-detach']); },
    },
  };
  const runtime = {
    attached: false,
    hiddenTrimTimer: null,
    view: { webContents: wc, setBounds: () => ops.push(['view-bounds-error']) },
  };

  const setTimeoutFn = (fn, delay) => {
    const id = ++nextTimerId;
    timers.set(id, { fn, delay });
    return { id, unref() {} };
  };
  const clearTimeoutFn = (timer) => {
    if (timer?.id) timers.delete(timer.id);
  };

  // Schedule then restore before timer fires: trim-memory / CDP must NOT run.
  scheduleHiddenTrim(runtime, {
    config: { performanceProfile: 'balanced' },
    setTimeoutFn,
    clearTimeoutFn,
  });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 20_000);
  restoreVisibleSlot(runtime, { clearTimeoutFn });
  assert.equal(timers.size, 0);
  assert.deepEqual(ops, [
    ['anim', 'noAnimation'],
    ['ipc', 'client:hidden-state', true],
    ['anim', 'allow'],
    ['ipc', 'client:hidden-state', false],
  ]);

  // Schedule again and let timer fire while still detached.
  ops.length = 0;
  scheduleHiddenTrim(runtime, {
    config: { performanceProfile: 'ultra-eco' },
    setTimeoutFn,
    clearTimeoutFn,
  });
  assert.equal([...timers.values()][0].delay, 5_000);
  const pending = [...timers.values()][0];
  timers.clear();
  await pending.fn();
  assert.deepEqual(ops, [
    ['anim', 'noAnimation'],
    ['ipc', 'client:hidden-state', true],
    ['ipc', 'client:trim-memory', undefined],
    ['cdp-attach', '1.3'],
    ['cdp-cmd', 'Memory.simulatePressureNotification', { level: 'critical' }],
    ['cdp-detach'],
  ]);
  cancelHiddenTrim(runtime, { clearTimeoutFn });
});

test('computeSlotExtraSpawns in slot-trim avoids JSON.stringify and detects in-place bounty mutations', () => {
  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = (...args) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  };
  try {
    let resolveCalls = 0;
    const runtime = {
      currentZone: 'route-a',
      welcome: { zones: [{ slug: 'route-a', spawns: [{ pokeId: 1 }, { pokeId: 2 }] }] },
      player: {
        automation: {
          bounties: {
            dateKey: '2026-12-17',
            slots: [{ candidateIds: [1, 2], activeSpeciesId: 1, category: 'xp', stars: 3 }],
          },
        },
      },
      extraSpawnCache: null,
    };
    const deps = {
      resolveCycleDateKey: () => '2026-12-17',
      resolveActiveBountyEffects: (player) => {
        resolveCalls += 1;
        const active = player.automation.bounties.slots[0].activeSpeciesId;
        return [{ speciesId: active }];
      },
      bountyExtraSpawnCount: (effects, pokeId) => (effects[0].speciesId === pokeId ? 2 : 0),
    };

    assert.equal(computeSlotExtraSpawns(runtime, deps), 2);
    assert.equal(computeSlotExtraSpawns(runtime, deps), 2);
    assert.equal(resolveCalls, 1);
    assert.equal(stringifyCalls, 0);

    // Mutate activeSpeciesId in place without changing object identity.
    runtime.player.automation.bounties.slots[0].activeSpeciesId = 2;
    assert.equal(computeSlotExtraSpawns(runtime, deps), 2);
    assert.equal(resolveCalls, 2);
    assert.equal(stringifyCalls, 0);
  } finally {
    JSON.stringify = originalStringify;
  }
});

test('evaluateAutoScoutAsync ignores superseded/stale results and createStaggeredSlotStarter cancels cleanly', async () => {
  const runtime = {
    sessionEpoch: 1,
    welcomeRevision: 2,
    welcome: { zones: [], worldRules: {} },
    view: { webContents: { isDestroyed: () => false } },
  };
  const sharedCatalog = { revision: 1, version: 'v1', speciesMap: new Map() };

  const superseded = await evaluateAutoScoutAsync({
    scoutWorker: { evaluate: async () => ({ ready: false, reason: 'superseded' }) },
    coalesceKey: 'auto-xp:main',
    slotId: 'main',
    runtime,
    sharedCatalog,
    request: { slotId: 'main' },
    runSync: () => ({}),
  });
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.stale, true);

  const staleByEpoch = await evaluateAutoScoutAsync({
    scoutWorker: {
      evaluate: async () => {
        runtime.sessionEpoch += 1;
        return { ready: true, report: { routes: [] } };
      },
    },
    coalesceKey: 'auto-xp:main',
    slotId: 'main',
    runtime,
    sharedCatalog,
    request: { slotId: 'main' },
    runSync: () => ({}),
  });
  assert.equal(staleByEpoch.status, 'stale');
  assert.equal(staleByEpoch.stale, true);

  const ok = await evaluateAutoScoutAsync({
    scoutWorker: { evaluate: async () => ({ ready: true, report: { routes: [{ slug: 'r1' }] } }) },
    coalesceKey: 'auto-xp:main',
    slotId: 'main',
    runtime,
    sharedCatalog,
    request: { slotId: 'main' },
    runSync: () => ({}),
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.stale, false);

  const started = [];
  const timers = [];
  const starter = createStaggeredSlotStarter({
    accountIds: ['main', 'farm-1', 'farm-2', 'farm-3'],
    startSlot: (id) => started.push(id),
    delayMs: 2500,
    setTimeoutFn: (fn, delay) => {
      const entry = { fn, delay, cancelled: false, unref() {} };
      timers.push(entry);
      return entry;
    },
    clearTimeoutFn: (entry) => { entry.cancelled = true; },
  });
  starter.startAll('farm-2');
  assert.deepEqual(started, ['farm-2']);
  assert.deepEqual(timers.map((x) => x.delay), [2500, 5000, 7500]);
  timers[0].fn();
  assert.deepEqual(started, ['farm-2', 'main']);
  starter.cancel();
  assert.equal(timers[1].cancelled, true);
  assert.equal(timers[2].cancelled, true);
});

// ============================================================================
// 6. origin-host.js CDP detach (Gate 0 S2a)
// ============================================================================

test('origin-host disables Fetch and detaches CDP immediately after loadURL while keeping nav guards', async () => {
  const cdpCalls = [];
  let createdWin;
  class FakeWin {
    constructor() {
      this.destroyed = false;
      this.wcEvents = {};
      this.dbgEvents = {};
      this.webContents = {
        isDestroyed: () => this.destroyed,
        on: (ev, fn) => { this.wcEvents[ev] = fn; },
        removeAllListeners: () => {},
        loadURL: async (url) => {
          await this.dbgEvents.message?.({}, 'Fetch.requestPaused', { requestId: '1', request: { url } });
        },
        executeJavaScriptInIsolatedWorld: async () => ({ ok: true }),
        debugger: {
          attached: false,
          isAttached() { return this.attached; },
          attach() { this.attached = true; cdpCalls.push('attach'); },
          detach() { this.attached = false; cdpCalls.push('detach'); },
          on: (ev, fn) => { this.dbgEvents[ev] = fn; },
          removeAllListeners: () => {},
          sendCommand: async (method) => { cdpCalls.push(method); return {}; },
        },
      };
      createdWin = this;
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    on() {}
  }

  const host = createOriginHost({
    BrowserWindow: FakeWin,
    slotId: 'main',
    platform: 'twitch',
    prepareSession: () => 'persist:pokeidle-main',
  });
  await host.ensureStarted();

  assert.deepEqual(cdpCalls, ['attach', 'Fetch.enable', 'Fetch.fulfillRequest', 'Fetch.disable', 'detach']);
  assert.equal(createdWin.webContents.debugger.isAttached(), false);

  let prevented = 0;
  createdWin.wcEvents['will-navigate']({ preventDefault: () => { prevented += 1; } }, 'https://www.twitch.tv/directory');
  createdWin.wcEvents['will-navigate']({ preventDefault: () => { prevented += 1; } }, ORIGIN_WORKER_URLS.twitch);
  assert.equal(prevented, 1);
  host.destroy();
});

// ============================================================================
// 7. stream-farm/manager.js getPublicState cache + getSummaryState
// ============================================================================

test('stream-farm manager caches getPublicState across unrelated player copies and provides lightweight getSummaryState', () => {
  const twitchObj = {
    vinculado: true,
    login: 'viewer',
    pct: 25,
    minutos: 60,
    recompensas: [{ tipo: 'xp', custo: 1000 }],
    bonus: { xp: 0 },
    oficiais: [{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 10 }],
  };
  let player = { level: 10, twitch: twitchObj };
  let config = { accounts: { main: { twitch: { enabled: true } } } };
  const farm = createStreamFarm({
    BrowserWindow: class {},
    WebContentsView: class {},
    accountIds: ['main', 'farm-1'],
    prepareSession: (id) => `persist:pokeidle-${id}`,
    getPlayer: (slotId) => (slotId === 'main' ? player : null),
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
  });

  const first = farm.getPublicState();
  // Shallow-clone player (simulating estado packet where twitch/kick refs are unchanged).
  player = { ...player, level: 11 };
  const second = farm.getPublicState();
  assert.strictEqual(second, first);

  // Changing player.twitch invalidates the cache.
  player = { ...player, twitch: { ...twitchObj, pct: 50 } };
  const third = farm.getPublicState();
  assert.notStrictEqual(third, first);
  assert.equal(third.accounts.main.twitch.pct, 50);

  const summary = farm.getSummaryState();
  assert.deepEqual(summary, {
    openStreams: 0,
    watching: 0,
    enabledCount: 1,
    hasError: false,
    viewer: null,
    accounts: {
      main: {
        twitch: { enabled: true, mode: 'lite', status: 'disabled', hasError: false },
        kick: { enabled: false, mode: 'lite', status: 'disabled', hasError: false },
      },
      'farm-1': {
        twitch: { enabled: false, mode: 'lite', status: 'disabled', hasError: false },
        kick: { enabled: false, mode: 'lite', status: 'disabled', hasError: false },
      },
    },
  });

  farm.setOptions('main', 'twitch', { mode: 'browser' });
  const browserSummary = farm.getSummaryState();
  assert.equal(browserSummary.accounts.main.twitch.mode, 'lite');
  assert.equal(browserSummary.accounts.main.kick.mode, 'lite');
  farm.dispose();
});

// ============================================================================
// 8. profile-performance-policy.js Gate 0 S5 stealth modal guard
// ============================================================================

test('profile-performance-policy hides modal during #btn-config click and restores inline style cleanly', () => {
  const storage = new Map([['cfg-ultra', '0']]);
  const observedDuringClick = [];
  const modal = {
    hidden: true,
    style: { visibility: 'visible', pointerEvents: 'auto' },
    classList: {
      contains: (cls) => cls === 'hidden' && modal.hidden,
    },
  };
  let hostBound = false;
  const ultraToggle = {
    click() {
      storage.set('cfg-ultra', storage.get('cfg-ultra') === '1' ? '0' : '1');
    },
  };
  const settingsHost = {
    get onclick() { return hostBound ? () => {} : null; },
    querySelector: (sel) => (hostBound && sel === '#cfg-ultra' ? ultraToggle : null),
  };
  const document = {
    getElementById(id) {
      if (id === 'modal') return modal;
      if (id === 'cfg-corpo') return settingsHost;
      if (id === 'btn-config') {
        return {
          click() {
            observedDuringClick.push({ ...modal.style });
            modal.hidden = false;
            hostBound = true;
          },
        };
      }
      if (id === 'modal-fechar') {
        return {
          click() {
            modal.hidden = true;
          },
        };
      }
      return null;
    },
  };

  vm.runInNewContext(buildProfilePerformancePolicyScript({ lowRamMode: true, ultraSaver: true }), {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    document,
    console: { warn() {} },
    setTimeout,
  });

  assert.deepEqual(observedDuringClick, [{ visibility: 'hidden', pointerEvents: 'none' }]);
  assert.equal(modal.hidden, true);
  assert.equal(modal.style.visibility, 'visible');
  assert.equal(modal.style.pointerEvents, 'auto');
  assert.equal(storage.get('cfg-ultra'), '1');
});

// ============================================================================
// 9. game-preload.js O(n) catalog + trim-memory + hidden-state
// ============================================================================

test('game-preload buildCatalogExtractorScript uses O(n) Map lookup and handles trim-memory / hidden-state IPC', async () => {
  const preloadPath = path.join(__dirname, '..', 'electron', 'game-preload.js');
  const preloadSource = fs.readFileSync(preloadPath, 'utf8');

  // Ensure existing vm markers remain intact.
  for (const marker of [
    'function buildGameSocketObserverScript(secret) {',
    '\nfunction buildCatalogExtractorScript()',
    'function buildItemCatalogExtractorScript() {',
    '\nlet catalogSyncInFlight',
    '\nconst RESULT_CHANNEL_BY_PACKET_TYPE',
  ]) {
    assert.notEqual(preloadSource.indexOf(marker), -1, `Missing marker: ${marker}`);
  }

  const start = preloadSource.indexOf('\nfunction buildCatalogExtractorScript()');
  const end = preloadSource.indexOf('\n// The welcome packet', start);
  const ctx = { module: { exports: {} } };
  vm.runInNewContext(`${preloadSource.slice(start, end)}\nmodule.exports = buildCatalogExtractorScript;`, ctx);
  const script = ctx.module.exports();

  // Verify Map lookup replaces quadratic list.find / list.filter.
  assert.equal(script.includes('list.find('), false);
  assert.equal(script.includes('list.filter('), false);
  assert.equal(script.includes('listById.get('), true);

  const creatures = Array.from({ length: 500 }, (_, i) => ({
    pokeId: i + 1,
    name: `Mon${i + 1}`,
    type1: 'NORMAL',
    attacks: [{ name: 'Tackle', type: 'NORMAL', category: 'PHYSICAL', power: 40, cooldownMs: 3000 }],
  }));
  const extracted = await vm.runInNewContext(script, {
    window: { location: { origin: 'https://pokeidle.io' } },
    document: { querySelector: () => ({ getAttribute: () => 'estilo.css?v=test-1' }) },
    fetch: async (url) => {
      if (url.endsWith('/assets/creatures.json')) {
        return { ok: true, json: async () => ({ creatures }) };
      }
      if (url.endsWith('/assets/creatures-sprites-lab.json')) {
        return { ok: true, json: async () => ({ patches: [{ pokeId: 250, looktype: 999 }] }) };
      }
      if (url.endsWith('/assets/creatures-audit-overrides.json')) {
        return { ok: true, json: async () => ({ overrides: [{ pokeId: 500, baseHp: 123 }] }) };
      }
      return { ok: false, status: 404 };
    },
    Map,
    Array,
    Promise,
    Error,
  });
  assert.equal(extracted.version, 'test-1');
  assert.equal(extracted.species.length, 500);
  assert.equal(extracted.species.find((s) => s.pokeId === 250).looktype, 999);
  assert.equal(extracted.species.find((s) => s.pokeId === 500).baseHp, 123);

  // Test trim-memory & hidden-state IPC handlers in mocked preload environment.
  const ipcHandlers = new Map();
  let clearCacheCalls = 0;
  let appendedStyle = null;
  let removedStyle = false;
  const fakeDoc = {
    documentElement: {
      appendChild(el) { appendedStyle = el; },
    },
    createElement: (tag) => ({ tag, id: '', textContent: '', remove() { removedStyle = true; appendedStyle = null; } }),
    getElementById: (id) => (appendedStyle && appendedStyle.id === id ? appendedStyle : null),
  };

  vm.runInNewContext(preloadSource, {
    require: (id) => {
      if (id === 'electron') {
        return {
          ipcRenderer: {
            on: (ch, fn) => ipcHandlers.set(ch, fn),
            send: () => {},
            invoke: async () => ({ species: false, items: false }),
          },
          webFrame: {
            clearCache: () => { clearCacheCalls += 1; },
            executeJavaScript: async () => {},
          },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
    process: { argv: ['--pokeidle-slot=main', '--pokeidle-origin=https://pokeidle.io'] },
    window: {
      location: { origin: 'https://pokeidle.io' },
      addEventListener: () => {},
      get top() { return this; },
    },
    document: fakeDoc,
    console: { warn() {} },
    setTimeout,
    clearTimeout,
  });

  assert.equal(ipcHandlers.has('client:trim-memory'), true);
  assert.equal(ipcHandlers.has('client:hidden-state'), true);

  ipcHandlers.get('client:trim-memory')({});
  assert.equal(clearCacheCalls, 1);

  ipcHandlers.get('client:hidden-state')({}, true);
  assert.ok(appendedStyle);
  assert.equal(appendedStyle.id, '__pifm_hidden_trim');
  assert.match(appendedStyle.textContent, /content-visibility:\s*hidden/);

  ipcHandlers.get('client:hidden-state')({}, false);
  assert.equal(removedStyle, true);
  assert.equal(appendedStyle, null);
});
