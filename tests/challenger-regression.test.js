'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const {
  normalizeClientConfig,
  createConfigStore,
} = require('../electron/config-store');
const {
  bgraToRgba,
  captureStageFrame,
} = require('../electron/window-chrome');
const {
  DEFAULT_LIVE_CACHE_TTL_MS,
  canUseCachedCatalog,
  createWelcomeInterner,
  createSlotCatalogView,
} = require('../electron/catalog-cache');
const {
  cancelHiddenTrim,
  scheduleHiddenTrim,
  evaluateAutoScoutAsync,
} = require('../electron/slot-trim');
const {
  createRamGuard,
  createWatchdog,
} = require('../electron/memory-monitor');
const {
  createNotificationManager,
  detectShinyCaptureEvent,
} = require('../electron/notifications');
const { startAutoUpdate } = require('../electron/auto-update');

const REPO_ROOT = path.resolve(__dirname, '..');

function loadUiModule(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'ui', relPath), 'utf8');
  const windowObj = { ...(extraGlobals.window || {}) };
  const context = {
    window: windowObj,
    globalThis: windowObj,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Date,
    Uint8ClampedArray,
    ArrayBuffer,
    ...extraGlobals,
  };
  context.window = windowObj;
  context.globalThis = windowObj;
  vm.runInNewContext(code, context, { filename: relPath });
  return { ns: windowObj.FieldStation, windowObj };
}

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) { set.add(name); return true; }
      set.delete(name); return false;
    },
    contains: (name) => set.has(name),
    toArray: () => [...set],
  };
}

function loadIsolatedMain(t, { appMetricsFn = () => [] } = {}) {
  const ipc = { on: new Map(), handle: new Map() };
  const appEvents = new Map();
  const views = [];
  const windows = [];
  const sessions = new Map();
  const clearCacheCalls = [];
  const clearStorageCalls = [];
  const reloads = [];

  function createWebContents(pid = 2001) {
    const listeners = new Map();
    let url = 'https://pokeidle.io/app';
    let destroyed = false;
    return {
      mainFrame: { get origin() { return url ? new URL(url).origin : 'null'; } },
      send() {},
      on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); return this; },
      once(ev, fn) { return this.on(ev, fn); },
      removeListener(ev, fn) {
        listeners.set(ev, (listeners.get(ev) || []).filter((f) => f !== fn));
        return this;
      },
      emit(ev, ...args) { for (const fn of listeners.get(ev) || []) fn(...args); },
      isDestroyed: () => destroyed,
      getURL: () => url,
      loadURL(u) { url = u; return Promise.resolve(); },
      reload() { reloads.push(url); },
      close() { destroyed = true; },
      setAudioMuted() {},
      setWindowOpenHandler(h) { this.windowOpenHandler = h; },
      setBackgroundThrottling() {},
      setImageAnimationPolicy() {},
      sendInputEvent() {},
      capturePage: async () => null,
      debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({}) },
      getOSProcessId: () => pid,
      getUserAgent: () => 'Mozilla/5.0 Chrome/140 Electron/45',
      setUserAgent() {},
      executeJavaScript: () => Promise.resolve({}),
    };
  }

  class BrowserWindow {
    constructor(options) {
      this.options = options;
      this.visible = true;
      this.minimized = false;
      this.focused = true;
      this.destroyed = false;
      this.listeners = new Map();
      this.webContents = createWebContents(1001);
      this.contentView = { addChildView() {}, removeChildView() {} };
      windows.push(this);
    }
    static getAllWindows() { return windows.filter((w) => !w.destroyed); }
    loadFile() { return Promise.resolve(); }
    on(ev, fn) { this.listeners.set(ev, [...(this.listeners.get(ev) || []), fn]); return this; }
    destroy() { this.destroyed = true; }
    close() { this.destroy(); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isFocused() { return this.focused; }
    show() { this.visible = true; }
    focus() { this.focused = true; }
    restore() { this.minimized = false; }
    hide() { this.visible = false; }
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
    getContentBounds() { return this.getBounds(); }
  }

  class WebContentsView {
    constructor({ webPreferences }) {
      this.webContents = createWebContents(2000 + views.length + 1);
      this.webPreferences = webPreferences;
      views.push(this);
    }
    setVisible() {}
    setBounds() {}
    setBackgroundColor() {}
  }

  const electronMock = {
    app: {
      isPackaged: false,
      userAgentFallback: 'Mozilla/5.0 Chrome/140 Electron/45 Safari/537.36',
      setPath() {},
      requestSingleInstanceLock: () => true,
      isReady: () => true,
      on(ev, fn) { appEvents.set(ev, fn); },
      whenReady: () => Promise.resolve(),
      getAppMetrics: () => appMetricsFn(views),
      disableHardwareAcceleration() {},
      commandLine: { appendSwitch() {} },
      setAppUserModelId() {},
      dock: { setIcon() {} },
      quit() {},
    },
    BrowserWindow,
    WebContentsView,
    Tray: class { on() { return this; } setContextMenu() {} setToolTip() {} isDestroyed() { return false; } destroy() {} },
    Menu: { buildFromTemplate: (t) => ({ t }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }), createEmpty: () => ({}) },
    Notification: class { static isSupported() { return false; } },
    dialog: { showErrorBox() {} },
    ipcMain: {
      on: (c, fn) => ipc.on.set(c, fn),
      handle: (c, fn) => ipc.handle.set(c, fn),
    },
    net: { fetch: async () => ({ ok: false, status: 404 }) },
    screen: { getAllDisplays: () => [] },
    session: {
      fromPartition: (partition) => {
        if (!sessions.has(partition)) {
          sessions.set(partition, {
            getUserAgent: () => 'x',
            setUserAgent() {},
            clearCache: async () => { clearCacheCalls.push(partition); },
            clearStorageData: async () => { clearStorageCalls.push(partition); },
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          });
        }
        return sessions.get(partition);
      },
    },
    shell: { openExternal: async () => {}, openPath: async () => '' },
  };
  const updaterMock = { autoUpdater: { on() {}, checkForUpdatesAndNotify: async () => null } };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-chal-main-'));
  const prevEnv = process.env.POKEIDLE_DATA_DIR;
  process.env.POKEIDLE_DATA_DIR = tmpDir;
  const origLoad = Module._load;
  const mainPath = require.resolve('../electron/main.js');
  const prevEntry = require.cache[mainPath];
  delete require.cache[mainPath];
  Module._load = function patchedLoad(req, parent, isMain) {
    if (req === 'electron') return electronMock;
    if (req === 'electron-updater') return updaterMock;
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    require(mainPath);
  } finally {
    Module._load = origLoad;
    if (prevEnv === undefined) delete process.env.POKEIDLE_DATA_DIR;
    else process.env.POKEIDLE_DATA_DIR = prevEnv;
  }

  t.after(() => {
    appEvents.get('before-quit')?.();
    if (prevEntry) require.cache[mainPath] = prevEntry;
    else delete require.cache[mainPath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const invoke = (channel, ...args) => {
    const shell = windows[0].webContents;
    return ipc.handle.get(channel)({ sender: shell, senderFrame: shell.mainFrame }, ...args);
  };

  return { ipc, appEvents, views, windows, clearCacheCalls, clearStorageCalls, reloads, invoke };
}

// ---------------------------------------------------------------------------
// 1. Config & Migration Edge Cases
// ---------------------------------------------------------------------------

test('Probe 1: config-store handles malformed nested objects, unfocusedFpsCap bounds, duplicate gridPairSlots, and reset preserving browser mode', (t) => {
  const normalizedNulls = normalizeClientConfig({
    ramGuard: null,
    watchdog: null,
    notifications: null,
    mutedBySlot: null,
    windowBounds: null,
    accounts: null,
    gridPairSlots: ['main', 'main'],
    unfocusedFpsCap: -5,
  });
  assert.deepEqual(normalizedNulls.ramGuard, { enabled: false, thresholdMB: 2500, action: 'notify', cooldownSec: 300 });
  assert.deepEqual(normalizedNulls.watchdog, { enabled: false, maxSlotMB: 1000, sustainedSec: 300, cooldownMin: 60 });
  assert.deepEqual(normalizedNulls.notifications, {
    enabled: false, slotCrash: true, popupBlocker: true, streamAlert: true, restockWarning: true, updateReady: true, shinyCatch: false,
  });
  assert.deepEqual(normalizedNulls.gridPairSlots, ['main', 'farm-1']);
  assert.equal(normalizedNulls.unfocusedFpsCap, 1);

  assert.equal(normalizeClientConfig({ unfocusedFpsCap: Number.NaN }).unfocusedFpsCap, 5);
  assert.equal(normalizeClientConfig({ unfocusedFpsCap: 999 }).unfocusedFpsCap, 30);
  assert.equal(Object.is(normalizeClientConfig({ unfocusedFpsCap: -0.4 }).unfocusedFpsCap, -0), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-chal-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createConfigStore(dir);
  store.update({
    theme: 'amber-dusk',
    windowBounds: { width: 1600, height: 950, x: 24, y: 36 },
    streamFarm: {
      accounts: {
        main: { twitch: { enabled: true, mode: 'browser' } },
        'farm-1': { kick: { enabled: true, mode: 'browser' } },
      },
    },
  });
  store.update({ ramGuard: null, watchdog: null, notifications: null });
  const reset = store.reset();
  assert.deepEqual(reset.windowBounds, { width: 1600, height: 950, x: 24, y: 36 });
  assert.equal(reset.streamFarm.accounts.main.twitch.mode, 'browser');
  assert.equal(reset.streamFarm.accounts['farm-1'].kick.mode, 'browser');
  assert.equal(reset.theme, 'lookout');
});

test('BUG 3 (repro): config-store clampInt must fall back to defaults instead of min on null/empty-string numeric fields', () => {
  const fromNull = normalizeClientConfig({ ramGuard: { thresholdMB: null }, watchdog: { maxSlotMB: null } });
  assert.equal(fromNull.ramGuard.thresholdMB, 2500);
  assert.equal(fromNull.watchdog.maxSlotMB, 1000);

  const fromEmpty = normalizeClientConfig({ ramGuard: { thresholdMB: '' }, watchdog: { sustainedSec: '' } });
  assert.equal(fromEmpty.ramGuard.thresholdMB, 2500);
  assert.equal(fromEmpty.watchdog.sustainedSec, 300);
});

// ---------------------------------------------------------------------------
// 2. BGRA->RGBA & Stage Overlay Edge Cases
// ---------------------------------------------------------------------------

test('Probe 2: bgraToRgba and captureStageFrame handle empty buffers and non-square downscaled bitmaps (bitmapWidth != slot.width)', async () => {
  assert.equal(bgraToRgba(null).length, 0);
  assert.equal(bgraToRgba(Buffer.alloc(0)).length, 0);
  assert.equal(bgraToRgba(new Uint8Array([1, 2, 3])).length, 0);

  // Non-square 1600x900 view downscaled to maxWidth 960 -> 960x540 RGBA bitmap
  const bitmapWidth = 960;
  const bitmapHeight = 540;
  const bgra = Buffer.alloc(bitmapWidth * bitmapHeight * 4);
  bgra[0] = 11; bgra[1] = 22; bgra[2] = 33; bgra[3] = 255;

  const fakeWindow = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1600, height: 900 }),
  };
  const fakeView = {
    webContents: {
      isDestroyed: () => false,
      async capturePage() {
        return {
          getSize: () => ({ width: 1600, height: 900 }),
          resize({ width }) {
            assert.equal(width, 960);
            return {
              getSize: () => ({ width: 960, height: 540 }),
              toBitmap: () => bgra,
            };
          },
        };
      },
    },
  };

  const frame = await captureStageFrame(
    fakeWindow,
    [{ slotId: 'main', view: fakeView, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
    { maxWidth: 960, timeoutMs: 150 },
  );
  assert.ok(frame);
  assert.equal(frame.slots[0].width, 1600);
  assert.equal(frame.slots[0].bitmapWidth, 960);
  assert.equal(frame.slots[0].bitmapHeight, 540);
  assert.equal(frame.slots[0].buffer.length, 960 * 540 * 4);
  assert.deepEqual(Array.from(frame.slots[0].buffer.slice(0, 4)), [33, 22, 11, 255]);
});

test('BUG 1 (repro): stageOverlay cancelled slow show() must not wipe canvas after hide() + fast re-open show()', async () => {
  class FakeImageData {
    constructor(buffer, width, height) { this.data = buffer; this.width = width; this.height = height; }
  }
  const { ns } = loadUiModule('modules/stage-overlay.js', {
    ImageData: FakeImageData,
    createImageBitmap: async (d) => ({ width: d.width, height: d.height, close() {} }),
  });

  const canvas = {
    width: 0,
    height: 0,
    classList: createClassList(),
    getContext: () => ({ drawImage() {} }),
  };

  let call = 0;
  const slowCapture = Promise.withResolvers();
  const overlay = ns.stageOverlay.init({
    canvas,
    stageEl: { hidden: false, clientWidth: 800, clientHeight: 600 },
    timeoutMs: 500,
    client: {
      captureStageFrame: () => {
        call += 1;
        if (call === 1) return slowCapture.promise;
        return Promise.resolve({
          width: 800,
          height: 600,
          slots: [{
            slotId: 'main', x: 0, y: 0, width: 800, height: 600,
            bitmapWidth: 2, bitmapHeight: 2, buffer: new Uint8Array(16),
          }],
        });
      },
    },
  });

  const firstShow = overlay.show();
  overlay.hide();
  const secondRes = await overlay.show();
  assert.deepEqual(structuredClone(secondRes), { drawn: true, fallback: false });
  assert.equal(canvas.width, 800);
  assert.equal(canvas.classList.contains('visible'), true);

  slowCapture.resolve(null);
  const firstRes = await firstShow;
  assert.equal(firstRes.cancelled, true);
  assert.equal(canvas.width, 800, 'Cancelled first show() must not clear the newly active second show() canvas');
  assert.equal(canvas.classList.contains('visible'), true);
  assert.equal(canvas.classList.contains('has-frame'), true);
});

// ---------------------------------------------------------------------------
// 3. Hidden-Slot Trim, Catalog Cache & Watchdog
// ---------------------------------------------------------------------------

test('Probe 3a: catalog-cache enforces live TTL boundaries and Object.freeze isolates shared worldRules across slots', () => {
  const savedAt = 1_000_000;
  const entry = { version: 'live', savedAt, species: [{ pokeId: 1 }] };
  assert.equal(canUseCachedCatalog(entry, 'live', savedAt + DEFAULT_LIVE_CACHE_TTL_MS), true);
  assert.equal(canUseCachedCatalog(entry, 'live', savedAt + DEFAULT_LIVE_CACHE_TTL_MS + 1), false);
  assert.equal(canUseCachedCatalog(entry, 'live', savedAt - 1), false);
  assert.equal(canUseCachedCatalog({ version: 'live', savedAt: 0, species: [{}] }, 'live', 1000), false);

  const interner = createWelcomeInterner();
  const base = interner.intern({
    zones: [{ slug: 'z1', spawns: [{ pokeId: 1, weight: 5 }] }],
    worldRules: {
      typeChart: { WATER: { FIRE: 2 } },
      ballCatalog: [{ id: 1, catchRate: 1 }],
    },
  });
  const s1 = createSlotCatalogView(base, [{ id: 10, npcPrice: 100 }]);
  const s2 = createSlotCatalogView(base, [{ id: 20, npcPrice: 200 }]);

  assert.throws(() => { 'use strict'; s1.worldRules.typeChart.WATER.FIRE = 99; }, TypeError);
  assert.throws(() => { 'use strict'; s1.zones[0].spawns[0].weight = 999; }, TypeError);

  s1.worldRules.itemPrices[10] = 100;
  s1.worldRules.itemCatalog.push({ id: 10 });
  assert.deepEqual(s2.worldRules.itemPrices, {});
  assert.deepEqual(s2.worldRules.itemCatalog, []);
});

test('Probe 3b: slot-trim cancelHiddenTrim cancels pending timer and evaluateAutoScoutAsync discards stale view/welcomeRevision/superseded', async () => {
  let cleared = 0;
  const runtime = {
    sessionEpoch: 1,
    welcomeRevision: 5,
    welcome: { zones: [], worldRules: {} },
    view: {
      webContents: {
        isDestroyed: () => false,
        setImageAnimationPolicy() {},
        send() {},
      },
    },
    hiddenTrimTimer: null,
  };
  const fakeTimer = { id: 1, unref() {} };
  scheduleHiddenTrim(runtime, {
    config: { performanceProfile: 'balanced' },
    setTimeoutFn: () => fakeTimer,
    clearTimeoutFn: (t) => { if (t === fakeTimer) cleared += 1; },
  });
  assert.equal(runtime.hiddenTrimTimer, fakeTimer);
  cancelHiddenTrim(runtime, { clearTimeoutFn: (t) => { if (t === fakeTimer) cleared += 1; } });
  assert.equal(cleared, 1);
  assert.equal(runtime.hiddenTrimTimer, null);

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

  const staleByWelcome = await evaluateAutoScoutAsync({
    scoutWorker: {
      evaluate: async () => {
        runtime.welcomeRevision += 1;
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
  assert.equal(staleByWelcome.status, 'stale');
  assert.equal(staleByWelcome.stale, true);

  const staleByView = await evaluateAutoScoutAsync({
    scoutWorker: {
      evaluate: async () => {
        runtime.view = null;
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
  assert.equal(staleByView.status, 'stale');
  assert.equal(staleByView.stale, true);
});

test('Probe 3c: ramGuard exact cooldown boundary, watchdog 24h cap reset, and clearAllCaches never touches storage/cookies', async (t) => {
  let now = 500_000;
  const guard = createRamGuard({ now: () => now });
  const cfg = { ramGuard: { enabled: true, thresholdMB: 1000, action: 'notify', cooldownSec: 60 } };
  assert.equal(guard.evaluate({ totalMB: 1200 }, cfg).triggered, true);
  now += 59_999;
  assert.equal(guard.evaluate({ totalMB: 1200 }, cfg).reason, 'cooldown');
  now += 1;
  assert.equal(guard.evaluate({ totalMB: 1200 }, cfg).triggered, true);

  // Watchdog resets daily cap after 24h
  let wdNow = 1_000_000;
  let reloads = 0;
  const wd = createWatchdog({ now: () => wdNow, onReload: () => { reloads += 1; } });
  const slots = new Map([['farm-1', { attached: false, view: { webContents: { isDestroyed: () => false } } }]]);
  const wdCfg = { watchdog: { enabled: true, maxSlotMB: 512, sustainedSec: 60, cooldownMin: 60 } };
  for (let i = 0; i < 7; i += 1) {
    wdNow += 61 * 60_000;
    wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
    wdNow += 30_000;
    wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
    wdNow += 30_000;
    wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
  }
  assert.equal(reloads, 6);
  // Advance past 24h from first reload -> 7th reload allowed
  wdNow += 24 * 60 * 60_000;
  wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
  wdNow += 30_000;
  wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
  wdNow += 30_000;
  wd.evaluate({ slots, snapshot: { bySlot: { 'farm-1': 900 } }, config: wdCfg });
  assert.equal(reloads, 7);

  // main.js client:clear-all-caches clears HTTP cache only, never storage/cookies
  const h = loadIsolatedMain(t);
  await new Promise((r) => setImmediate(r));
  const cleared = await h.invoke('client:clear-all-caches');
  assert.equal(cleared.ok, true);
  assert.deepEqual(h.clearCacheCalls, [
    'persist:pokeidle-main',
    'persist:pokeidle-farm-1',
    'persist:pokeidle-farm-2',
    'persist:pokeidle-farm-3',
  ]);
  assert.deepEqual(h.clearStorageCalls, []);
});

test('BUG 2 (repro): watchdog in main.js must not reload a slot while an auth popup window is open', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = loadIsolatedMain(t, {
    appMetricsFn: (views) => views.map((v) => ({
      pid: v.webContents.getOSProcessId(),
      type: 'Tab',
      memory: { privateBytes: 1500 * 1024 },
      cpu: { percentCPUUsage: 0 },
    })),
  });
  await new Promise((r) => setImmediate(r));

  await h.invoke('client:save-config', {
    watchdog: { enabled: true, maxSlotMB: 512, sustainedSec: 60, cooldownMin: 60 },
  });
  await h.invoke('client:slot-action', { slotId: 'farm-1', action: 'start' });
  const farmView = h.views.find((v) => v.webPreferences.partition === 'persist:pokeidle-farm-1');

  const popup = new EventEmitter();
  farmView.webContents.emit('did-create-window', popup, { url: 'https://accounts.google.com/o/oauth2/v2/auth' });

  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.tick(35_000);
    await h.invoke('client:get-state');
  }
  assert.equal(h.reloads.length, 0, 'Watchdog must not reload a slot while an auth popup is open');
});

// ---------------------------------------------------------------------------
// 4. Desktop & Shortcuts
// ---------------------------------------------------------------------------

test('Probe 4: detectShinyCaptureEvent handles malformed events, startAutoUpdate preserves legacy contract, and shortcuts leaves edit keys untouched', () => {
  assert.equal(detectShinyCaptureEvent('bad'), null);
  assert.equal(detectShinyCaptureEvent([null, undefined, 42, 'x', {}]), null);
  assert.deepEqual(detectShinyCaptureEvent([{ k: 'capturado', pokemon: null, shiny: true }]), { speciesId: null, name: null });
  assert.deepEqual(
    detectShinyCaptureEvent([{ k: 'capturado', pokemon: { speciesId: '', name: '   ', shiny: true } }]),
    { speciesId: null, name: null },
  );
  assert.deepEqual(
    detectShinyCaptureEvent([{ t: 'captured', pokemon: { shiny: 1, name: 'Gyarados' } }]),
    { speciesId: null, name: 'Gyarados' },
  );

  // Notification cooldown per (category, slotId)
  let now = 1000;
  const shown = [];
  class FakeNotif extends EventEmitter {
    static isSupported() { return true; }
    constructor(opts) { super(); this.opts = opts; }
    show() { shown.push(this.opts); }
  }
  const mgr = createNotificationManager({
    Notification: FakeNotif,
    configGetter: () => ({ notifications: { enabled: true, slotCrash: true, shinyCatch: true } }),
    nowFn: () => now,
  });
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'A' }), true);
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'B' }), false);
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'farm-1', title: 'C' }), true);
  assert.equal(mgr.notify({ category: 'shinyCatch', slotId: 'main', title: 'D' }), true);
  assert.equal(shown.length, 3);

  // Auto-update without onStatus attaches only 'error' (and optional 'once')
  const events = [];
  assert.equal(
    startAutoUpdate(
      { isPackaged: true },
      {
        on(name) { events.push(name); },
        checkForUpdatesAndNotify: () => Promise.resolve(null),
      },
      { error() {} },
      'win32',
      { checkIntervalMs: 0 },
    ),
    true,
  );
  assert.deepEqual(events, ['error']);

  // Shortcuts: Ctrl+C/V/X/A/Z never matched/prevented; textarea/contenteditable ignore Mod+R; Mod+R calls preventDefault outside inputs
  const { ns } = loadUiModule('modules/shortcuts.js');
  const listeners = new Map();
  const doc = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(ev) {
      const e = { defaultPrevented: false, preventDefault() { e.defaultPrevented = true; }, ...ev };
      for (const fn of listeners.get(e.type) || []) fn(e);
      return e;
    },
  };
  const commands = [];
  const ctrl = ns.shortcuts.init({
    document: doc,
    window: null,
    getPlatform: () => 'win32',
    onCommand: (id) => commands.push(id),
  });

  const divTarget = { tagName: 'DIV', isContentEditable: false };
  for (const key of ['c', 'v', 'x', 'a', 'z']) {
    const ev = doc.dispatch({ type: 'keydown', key, ctrlKey: true, target: divTarget });
    assert.equal(ev.defaultPrevented, false, `Ctrl+${key} must not be prevented`);
  }
  const textareaTarget = { tagName: 'TEXTAREA', isContentEditable: false };
  const ceTarget = { tagName: 'DIV', isContentEditable: true };
  assert.equal(doc.dispatch({ type: 'keydown', key: 'r', ctrlKey: true, target: textareaTarget }).defaultPrevented, false);
  assert.equal(doc.dispatch({ type: 'keydown', key: 'g', ctrlKey: true, target: ceTarget }).defaultPrevented, false);
  assert.equal(commands.length, 0);

  const reloadEv = doc.dispatch({ type: 'keydown', key: 'r', ctrlKey: true, target: divTarget });
  assert.equal(reloadEv.defaultPrevented, true);
  assert.deepEqual(commands, ['reload-slot']);
  ctrl.destroy();
});

// ---------------------------------------------------------------------------
// 5. Security & Guardrail Audit
// ---------------------------------------------------------------------------

test('Probe 5: repository enforces LF launch_client.sh, version parity across manifest/lockfile/docs/changelog, zero new runtime deps, zero reference/ imports, safe UI, and locale parity', () => {
  const sh = fs.readFileSync(path.join(REPO_ROOT, 'launch_client.sh'), 'utf8');
  assert.equal(sh.includes('\r\n'), false, 'launch_client.sh must be LF-only');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(pkg.dependencies || {}), ['electron-updater']);

  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version, 'package-lock.json root version must match package.json');
  assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json packages[""].version must match package.json');

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const readmeVersionMatch = readme.match(/^Current release:\s+\*\*(\d+\.\d+\.\d+)\*\*/m);
  assert.ok(readmeVersionMatch, 'README.md must declare a current release version');
  assert.equal(readmeVersionMatch[1], pkg.version, 'README.md current release version must match package.json');

  const wikiHomeFiles = [
    'Home.md',
    'Home-Espanol.md',
    'Home-Italiano.md',
    'Home-Portugues-Brasil.md',
  ];
  const discoveredHomeFiles = fs.readdirSync(path.join(REPO_ROOT, 'wiki'))
    .filter((name) => /^Home.*\.md$/.test(name))
    .sort();
  assert.deepEqual(discoveredHomeFiles, [...wikiHomeFiles].sort(), 'Unexpected wiki/Home*.md file list');
  for (const homeFile of wikiHomeFiles) {
    const homeContent = fs.readFileSync(path.join(REPO_ROOT, 'wiki', homeFile), 'utf8');
    const homeVersionMatch = homeContent.match(/^>\s+\*\*[^*\r\n]+:\*\*\s*(\d+\.\d+\.\d+)\b/m);
    assert.ok(homeVersionMatch, `wiki/${homeFile} must declare a release version`);
    assert.equal(homeVersionMatch[1], pkg.version, `wiki/${homeFile} version must match package.json`);
  }

  const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const escapedVersion = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(
    changelog,
    new RegExp(`^##\\s+\\[${escapedVersion}\\](?:\\s|$)`, 'm'),
    `CHANGELOG.md must contain a heading for [${pkg.version}]`,
  );

  const walk = (dir, exts) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full, exts));
      else if (exts.some((e) => ent.name.endsWith(e))) out.push(full);
    }
    return out;
  };

  for (const dir of ['electron', 'field-station', 'scripts', 'tests']) {
    for (const file of walk(path.join(REPO_ROOT, dir), ['.js', '.cjs', '.html', '.css', '.json'])) {
      const content = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(
        content,
        /(?:require\(|from\s+['"])[^'"]*reference[\\/]/i,
        `Forbidden reference/ import in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  }

  for (const file of walk(path.join(REPO_ROOT, 'electron', 'ui'), ['.js', '.html', '.css'])) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /\beval\s*\(|new\s+Function\s*\(|data:|blob:|@font-face/i,
      `Forbidden pattern in ${path.relative(REPO_ROOT, file)}`,
    );
  }

  const locales = ['en', 'es', 'pt-BR', 'it'];
  const bundles = Object.fromEntries(
    locales.map((l) => [l, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'electron', 'ui', 'locales', `${l}.json`), 'utf8'))]),
  );
  const enKeys = Object.keys(bundles.en).sort();
  for (const l of locales) {
    assert.deepEqual(Object.keys(bundles[l]).sort(), enKeys, `Locale ${l} key parity mismatch`);
    for (const key of enKeys) {
      const phEn = [...bundles.en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const phL = [...bundles[l][key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      assert.deepEqual(phL, phEn, `Locale ${l} placeholder mismatch on ${key}`);
    }
  }
});
