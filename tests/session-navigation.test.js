'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// Loads the real electron/main.js against a minimal Electron mock so view lifecycle events
// can be replayed in order.
function loadMainWithMockElectron() {
  const ipc = { on: new Map(), handle: new Map() };
  const views = [];
  const windows = [];
  const appEvents = new Map();
  const appPaths = new Map();
  const sessions = new Map();

  function createWebContents() {
    const listeners = new Map();
    let url = '';
    let destroyed = false;
    return {
      mainFrame: { get origin() { return url ? new URL(url).origin : 'null'; } },
      loads: 0,
      sent: [],
      send(channel, payload) { this.sent.push({ channel, payload }); },
      on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); return this; },
      once(event, fn) { return this.on(event, fn); },
      removeListener(event, fn) {
        listeners.set(event, (listeners.get(event) || []).filter((listener) => listener !== fn));
        return this;
      },
      emit(event, ...args) { for (const fn of listeners.get(event) || []) fn(...args); },
      isDestroyed: () => destroyed,
      getURL: () => url,
      loadURL(nextUrl) { this.loads++; url = nextUrl; return Promise.resolve(); },
      reload() {},
      close() { destroyed = true; },
      setAudioMuted() {},
      setWindowOpenHandler(handler) { this.windowOpenHandler = handler; },
      setBackgroundThrottling() {},
      setImageAnimationPolicy() {},
      sendInputEvent() {},
      capturePage: async () => null,
      debugger: {
        isAttached: () => false,
        attach() {},
        detach() {},
        sendCommand: async () => ({}),
      },
      getOSProcessId: () => 1000,
      getUserAgent: () => 'Mozilla/5.0 Chrome/140 Electron/45',
      setUserAgent() {},
      executeJavaScript: () => Promise.resolve({}),
    };
  }

  class BrowserWindow {
    constructor(options) {
      this.options = options;
      this.visible = options.show;
      this.minimized = false;
      this.focused = false;
      this.destroyed = false;
      this.listeners = new Map();
      this.webContents = createWebContents();
      this.contentView = { addChildView() {}, removeChildView() {} };
      windows.push(this);
    }

    static getAllWindows() { return windows.filter((window) => !window.destroyed); }

    loadFile(file) { this.loadedFile = file; return Promise.resolve(); }

    on(event, fn) {
      this.listeners.set(event, [...(this.listeners.get(event) || []), fn]);
      return this;
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const fn of this.listeners.get('closed') || []) fn();
    }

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
      this.webContents = createWebContents();
      this.webPreferences = webPreferences;
      views.push(this);
    }

    setVisible() {}

    setBounds() {}

    setBackgroundColor() {}
  }

  class Tray {
    on() { return this; }
    setContextMenu() {}
    setToolTip() {}
    isDestroyed() { return false; }
    destroy() {}
  }

  class Notification {
    static isSupported() { return false; }
    on() { return this; }
    show() {}
  }

  const electronMock = {
    app: {
      isPackaged: false,
      userAgentFallback: 'Mozilla/5.0 Chrome/140 Electron/45 Safari/537.36',
      setPath(name, value) { appPaths.set(name, value); },
      requestSingleInstanceLock: () => true,
      isReady: () => true,
      on(event, fn) { appEvents.set(event, fn); },
      whenReady: () => Promise.resolve(),
      getAppMetrics: () => [],
      disableHardwareAcceleration() {},
      commandLine: { appendSwitch() {} },
      setAppUserModelId() {},
      dock: { setIcon() {} },
      quit() {},
    },
    BrowserWindow,
    WebContentsView,
    Tray,
    Menu: { buildFromTemplate: (template) => ({ template }) },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }),
      createEmpty: () => ({}),
    },
    Notification,
    dialog: { showErrorBox() {} },
    ipcMain: {
      on: (channel, fn) => ipc.on.set(channel, fn),
      handle: (channel, fn) => ipc.handle.set(channel, fn),
    },
    net: { fetch: async () => ({ ok: false, status: 404 }) },
    screen: { getAllDisplays: () => [] },
    session: {
      fromPartition: (partition) => {
        if (!sessions.has(partition)) {
          sessions.set(partition, {
            getUserAgent: () => 'x',
            setUserAgent() {},
            clearCache: async () => {},
            setPermissionRequestHandler(handler) { this.permissionHandler = handler; },
            setPermissionCheckHandler(handler) { this.permissionCheck = handler; },
          });
        }
        return sessions.get(partition);
      },
    },
    shell: { openExternal: async () => {}, openPath: async () => '' },
  };
  const updaterMock = { autoUpdater: { on() {}, checkForUpdatesAndNotify: async () => null } };

  process.env.POKEIDLE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-session-'));
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'electron-updater') return updaterMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    require('../electron/main.js');
  } finally {
    Module._load = originalLoad;
  }
  // Dashboard channels only accept the main window as sender.
  const invoke = (channel, ...args) => ipc.handle.get(channel)(mainFrameEvent(windows[0].webContents), ...args);
  return { ipc, views, windows, sessions, invoke, appEvents, appPaths };
}

const harness = loadMainWithMockElectron();

function mainFrameEvent(webContents) {
  return { sender: webContents, senderFrame: webContents.mainFrame };
}

function viewOf(slotId) {
  return harness.views.findLast((view) => view.webPreferences.partition === `persist:pokeidle-${slotId}`);
}

async function startSlot(slotId) {
  await new Promise((resolve) => setImmediate(resolve));
  await harness.invoke('client:slot-action', { slotId, action: 'start' });
  const view = viewOf(slotId);
  view.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: view.webContents.getURL() });
  view.webContents.emit('did-finish-load');
  return view.webContents;
}

function sendPacket(webContents, slotId, payload) {
  harness.ipc.on.get('game:packet')(
    mainFrameEvent(webContents),
    { slotId, packetType: payload.t, rawPayload: JSON.stringify(payload) },
  );
}

async function sessionOf(slotId) {
  const state = await harness.invoke('client:get-state');
  return state.slots[slotId];
}

const PLAYER = {
  level: 40,
  activeId: 1,
  gold: 1000,
  items: {},
  balls: {},
  pokemons: [{ id: 1, slot: 0, level: 40, hp: 100, maxHp: 100, speciesId: 6 }],
  automation: {},
};
const KILL = { t: 'batalha', ev: [{ k: 'morte', quem: 'selvagem', xpTreinador: 10, xpPokemon: 5, ouro: 3 }] };
const REVIVE = { id: 205, name: 'Revive', category: 'revive', npcPrice: 100, revivePct: 0.5 };

function buyRequests(webContents) {
  return webContents.sent.filter(({ channel, payload }) => (
    channel === 'game:automation-packet' && payload.packet?.t === 'shop.buy'
  ));
}

test('Field Station opens the production dashboard on the existing profile and restores a hidden instance', async () => {
  await new Promise(resolve => setImmediate(resolve));
  const win = harness.windows[0];
  const electronRoot = path.resolve(__dirname, '..', 'electron');
  assert.equal(win.loadedFile, path.join(electronRoot, 'ui', 'index.html'));
  assert.equal(win.options.webPreferences.preload, path.join(electronRoot, 'shell-preload.js'));
  const productName = require('../package.json').productName;
  assert.equal(win.options.title, productName);
  const { names, bundles } = await harness.invoke('client:get-locales');
  for (const code of Object.keys(names)) assert.equal(bundles[code]['app.fullTitle'], productName);
  assert.equal(harness.appPaths.get('userData'), process.env.POKEIDLE_DATA_DIR);
  assert.equal(harness.appPaths.get('sessionData'), harness.appPaths.get('userData'));
  win.webContents.emit('did-finish-load');
  assert.equal(win.isVisible(), true);
  assert.equal(win.focused, true);

  win.visible = false;
  win.minimized = true;
  win.focused = false;
  harness.appEvents.get('second-instance')();
  assert.equal(win.isMinimized(), false);
  assert.equal(win.isVisible(), true);
  assert.equal(win.focused, true);
});

test('iframe loads inside a running game page keep the session summary', async () => {
  const wc = await startSlot('farm-1');
  sendPacket(wc, 'farm-1', { t: 'welcome', hunts: [], estado: PLAYER });
  sendPacket(wc, 'farm-1', KILL);
  assert.equal((await sessionOf('farm-1')).sessionSummary.defeats, 1);

  // An iframe (e.g. Cloudflare Turnstile) starts loading: Electron fires did-start-loading
  // and a subframe did-start-navigation, in both the current and the legacy argument form.
  wc.emit('did-start-loading');
  wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false, url: 'https://challenges.cloudflare.com/x' });
  wc.emit('did-start-navigation', {}, 'https://challenges.cloudflare.com/x', false, false);
  wc.emit('did-stop-loading');
  // Same-document navigation of the game itself (history.pushState).
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: 'https://pokeidle.io/app#mapa' });

  sendPacket(wc, 'farm-1', KILL);
  const slot = await sessionOf('farm-1');
  assert.equal(slot.status, 'running');
  assert.notEqual(slot.sessionSummary, null);
  assert.equal(slot.sessionSummary.defeats, 2);
});

test('a real page reload starts a fresh session', async () => {
  const wc = await startSlot('farm-2');
  sendPacket(wc, 'farm-2', { t: 'welcome', hunts: [], itensNossos: [REVIVE], estado: PLAYER });
  sendPacket(wc, 'farm-2', { t: 'campo.init', slug: 'route-one' });
  sendPacket(wc, 'farm-2', KILL);
  assert.equal(buyRequests(wc).length, 1);
  assert.equal((await sessionOf('farm-2')).sessionSummary.defeats, 1);

  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://pokeidle.io/app' });
  assert.equal((await sessionOf('farm-2')).sessionSummary, null);
  wc.emit('did-finish-load');
  const loadingSlot = await sessionOf('farm-2');
  assert.equal(loadingSlot.status, 'loading');
  assert.equal(loadingSlot.connected, false);
  assert.equal(loadingSlot.trainerLevel, null);
  assert.equal(loadingSlot.currentZone, null);
  assert.equal(buyRequests(wc).length, 1);

  sendPacket(wc, 'farm-2', { t: 'welcome', hunts: [], itensNossos: [REVIVE] });
  sendPacket(wc, 'farm-2', { t: 'estado', state: { gold: 900 } });
  assert.equal((await sessionOf('farm-2')).connected, false);
  assert.equal(buyRequests(wc).length, 1);

  sendPacket(wc, 'farm-2', { t: 'estado', state: { ...PLAYER, full: true, items: { [REVIVE.id]: 1 } } });
  assert.equal((await sessionOf('farm-2')).sessionSummary.defeats, 0);
  assert.equal(buyRequests(wc).length, 1);
  sendPacket(wc, 'farm-2', { t: 'estado', state: { items: {} } });
  assert.equal(buyRequests(wc).length, 2);
});

test('a failed main-frame load does not become running after loading stops', async () => {
  const wc = await startSlot('main');
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://pokeidle.io/app' });
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://pokeidle.io/app', true);
  wc.emit('did-finish-load');
  wc.emit('did-stop-loading');

  assert.equal((await sessionOf('main')).status, 'failed');
  assert.equal((await sessionOf('main')).recovering, true);
  const loads = wc.loads;
  await harness.invoke('client:slot-action', { slotId: 'main', action: 'start' });
  assert.equal(wc.loads, loads + 1);
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  wc.emit('did-finish-load');
  wc.emit('did-stop-loading');
  assert.equal((await sessionOf('main')).status, 'running');
});

test('hibernating and restarting an account starts a fresh session summary', async () => {
  const wc = await startSlot('farm-3');
  sendPacket(wc, 'farm-3', { t: 'welcome', hunts: [], estado: PLAYER });
  sendPacket(wc, 'farm-3', KILL);
  assert.equal((await sessionOf('farm-3')).sessionSummary.defeats, 1);

  await harness.invoke('client:slot-action', { slotId: 'farm-3', action: 'hibernate' });
  assert.equal((await sessionOf('farm-3')).sessionSummary, null);

  const restarted = await startSlot('farm-3');
  sendPacket(restarted, 'farm-3', { t: 'welcome', hunts: [], estado: PLAYER });
  sendPacket(restarted, 'farm-3', KILL);
  assert.equal((await sessionOf('farm-3')).sessionSummary.defeats, 1);
});

test('malformed game collections are reported and leave the connected account usable', async (t) => {
  const wc = await startSlot('farm-1');
  sendPacket(wc, 'farm-1', { t: 'welcome', estado: PLAYER });
  const warn = t.mock.method(console, 'warn', () => {});
  for (const packet of [
    { t: 'batalha', ev: {} },
    { t: 'campo.init', slug: 'invalid', mobs: {} },
    { t: 'estado', state: { full: true, level: 99, pokemons: [null] } },
    { t: 'estado', state: { level: 99, pkFora: {} } },
  ]) sendPacket(wc, 'farm-1', packet);
  sendPacket(wc, 'farm-1', { t: 'estado', state: { gold: 1 } });
  sendPacket(wc, 'farm-1', KILL);
  const slot = await sessionOf('farm-1');
  assert.equal(warn.mock.callCount(), 4);
  assert.equal(slot.trainerLevel, PLAYER.level);
  assert.equal(slot.currentZone, null);
  assert.equal(slot.connected, true);
  assert.equal(slot.sessionSummary.defeats, 1);
});

test('the session also starts when the player state arrives after a welcome without one', async () => {
  const wc = await startSlot('farm-3');
  sendPacket(wc, 'farm-3', { t: 'welcome', hunts: [] });
  assert.equal((await sessionOf('farm-3')).sessionSummary, null);
  sendPacket(wc, 'farm-3', { t: 'estado', state: { ...PLAYER, full: true } });
  sendPacket(wc, 'farm-3', KILL);
  const slot = await sessionOf('farm-3');
  assert.equal(slot.connected, true);
  assert.equal(slot.sessionSummary.defeats, 1);
});

test('saving and resetting the game URL use the matching preload origin and keep the account partition', async () => {
  await startSlot('farm-1');
  await startSlot('farm-3');
  const original = viewOf('farm-1');
  const originalFrame = mainFrameEvent(original.webContents);
  harness.ipc.on.get('game:catalog')(originalFrame, { species: [{ pokeId: 3 }] });
  harness.ipc.on.get('game:item-catalog')(originalFrame, { items: [REVIVE] });
  assert.deepEqual(harness.ipc.handle.get('game:needs-catalog')(originalFrame), { species: false, items: false });
  await harness.invoke('client:slot-action', { slotId: 'farm-3', action: 'hibernate' });
  const lastFarmView = viewOf('farm-3');
  const url = 'https://example.invalid/app';

  harness.invoke('client:save-config', { gameUrl: url });
  const updated = viewOf('farm-1');
  assert.deepEqual(harness.ipc.handle.get('game:needs-catalog')(mainFrameEvent(updated.webContents)),
    { species: true, items: true });
  assert.notEqual(updated, original);
  assert.equal(original.webContents.isDestroyed(), true);
  assert.equal(updated.webContents.getURL(), url);
  assert.ok(updated.webPreferences.additionalArguments.includes('--pokeidle-origin=https://example.invalid'));
  assert.equal(updated.webPreferences.partition, original.webPreferences.partition);
  assert.equal(viewOf('farm-3'), lastFarmView);
  assert.equal((await sessionOf('farm-3')).url, url);
  assert.equal((await startSlot('farm-3')).getURL(), url);

  await harness.invoke('client:slot-action', { slotId: 'farm-3', action: 'hibernate' });
  harness.invoke('client:reset-config');
  const restored = viewOf('farm-1');
  assert.notEqual(restored, updated);
  assert.equal(restored.webContents.getURL(), 'https://pokeidle.io/app');
  assert.ok(restored.webPreferences.additionalArguments.includes('--pokeidle-origin=https://pokeidle.io'));
  assert.equal(restored.webPreferences.partition, original.webPreferences.partition);
  assert.equal((await startSlot('farm-3')).getURL(), 'https://pokeidle.io/app');
});

test('the auth popup filter requires HTTPS and a matching DNS domain for external providers', async () => {
  const wc = await startSlot('farm-1');
  const handler = wc.windowOpenHandler;
  for (const url of ['https://pokeidle.io/app', 'https://google.com/', 'https://accounts.google.com/']) {
    assert.equal(handler({ url }).action, 'allow', url);
  }
  for (const url of ['http://accounts.google.com/', 'https://other-google.com/']) {
    assert.equal(handler({ url }).action, 'deny', url);
  }
});

test('game species catalog ignores IPC from non-slot renderers', async () => {
  await startSlot('farm-1');
  const before = await harness.invoke('client:get-state');

  harness.ipc.on.get('game:catalog')(
    { sender: {} },
    { version: 'untrusted', species: [{ pokeId: 90001 }, { pokeId: 90002 }] },
  );

  const after = await harness.invoke('client:get-state');
  assert.equal(after.catalogSize, before.catalogSize);
  assert.equal(after.catalogLoaded, before.catalogLoaded);
});

test('dashboard IPC channels refuse renderers other than the main window', async () => {
  const wc = await startSlot('farm-2');
  await assert.rejects(
    async () => harness.ipc.handle.get('client:save-config')({ sender: wc }, { gameUrl: 'https://evil.invalid/' }),
    /Refused client:save-config/,
  );
  await assert.rejects(async () => harness.ipc.handle.get('client:get-state')({}), /Refused client:get-state/);
  const shell = harness.windows[0].webContents;
  assert.throws(() => harness.ipc.handle.get('client:get-state')({ sender: shell, senderFrame: {} }), /Refused/);
  assert.equal((await harness.invoke('client:get-state')).config.gameUrl, 'https://pokeidle.io/app');
});

test('public slot state reports effectiveAutoPotion from the game setting and heal-item stock', async (t) => {
  assert.equal(harness.ipc.handle.has('client:set-auto-potion'), false);

  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  const POTION = { id: 10, category: 'heal' };

  sendPacket(wc, slotId, {
    t: 'welcome',
    hunts: [],
    itensNossos: [POTION],
    estado: { ...PLAYER, items: { 10: 3 }, automation: { autoPotion: false } },
  });
  assert.equal((await sessionOf(slotId)).effectiveAutoPotion, false);

  sendPacket(wc, slotId, { t: 'estado', state: { automation: { autoPotion: true }, items: {} } });
  assert.equal((await sessionOf(slotId)).effectiveAutoPotion, false);

  sendPacket(wc, slotId, { t: 'estado', state: { automation: { autoPotion: true }, items: { 10: 3 } } });
  assert.equal((await sessionOf(slotId)).effectiveAutoPotion, true);
});

test('capture dispatch keeps several throws in flight, settles vanished bodies and retries rejected throws', async (t) => {
  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, slotId, { t: 'welcome', estado: { ...PLAYER, balls: { 1: 9 } }, ballCatalog: [{ id: 1 }] });
  await harness.invoke('client:set-auto-capture', { slotId, enabled: true });
  const throws = () => wc.sent.filter(message => message.channel === 'game:ball-throw').map(message => message.payload);
  const slots = () => throws().map(request => request.slot);
  const acceptThrow = (request) => harness.ipc.on.get('game:ball-throw-result')(
    mainFrameEvent(wc),
    { slotId, requestId: request.requestId, sent: true },
  );

  // The body about to vanish goes first; throws are spaced and at most three are in flight.
  sendPacket(wc, slotId, { t: 'campo.init', mobs: [1, 2, 3, 4, 5].map(s => ({ s, x: true, xr: s === 4 ? 10 : 30000 })) });
  assert.deepEqual(slots(), [4]);
  t.mock.timers.tick(150);
  assert.deepEqual(slots(), [4, 1]);
  t.mock.timers.tick(150);
  assert.deepEqual(slots(), [4, 1, 2]);
  t.mock.timers.tick(150);
  assert.equal(throws().length, 3, 'no more than three throws in flight');
  throws().forEach(acceptThrow);

  // Body 2 leaves the ground after its throw (settled), body 3 gets up untried, body 6 falls.
  sendPacket(wc, slotId, { t: 'campo', fora: [2], mobs: [{ s: 3, x: false }, { s: 6, x: true }] });
  assert.deepEqual(slots(), [4, 1, 2, 5]);

  // A battle event in either format confirms a throw and frees its place.
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', s: 1 }] });
  t.mock.timers.tick(150);
  assert.deepEqual(slots(), [4, 1, 2, 5, 6]);
  acceptThrow(throws()[3]);
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ t: 'bola', slot: 5 }] });

  // A rejected socket write is retried with a new request.
  const rejected = throws().at(-1);
  harness.ipc.on.get('game:ball-throw-result')(mainFrameEvent(wc), { slotId, requestId: rejected.requestId, sent: false });
  t.mock.timers.tick(250);
  assert.equal(throws().at(-1).slot, 6);
  assert.notEqual(throws().at(-1).requestId, rejected.requestId);

  const state = await harness.invoke('client:get-state');
  assert.equal(state.slots[slotId].autoCapture.bodies, 6);
  assert.equal(state.slots[slotId].autoCapture.missed, 1, 'body 3 got up before its turn');
  await harness.invoke('client:set-auto-capture', { slotId, enabled: false });
});

test('catching a body while more Pokemon die at once does not let delayed estado skip the new bodies', async (t) => {
  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, slotId, { t: 'welcome', estado: { ...PLAYER, balls: { 3: 50 } }, ballCatalog: [{ id: 3, catchRate: 30 }] });
  await harness.invoke('client:set-auto-capture', { slotId, enabled: true });
  const throws = () => wc.sent.filter(message => message.channel === 'game:ball-throw').map(message => message.payload);
  const acceptThrow = (request) => harness.ipc.on.get('game:ball-throw-result')(
    mainFrameEvent(wc),
    { slotId, requestId: request.requestId, sent: true },
  );

  // Body 1 dies; we throw at slot 1.
  sendPacket(wc, slotId, { t: 'campo.init', mobs: [{ s: 1, x: true, xr: 30000, n: 'Ancient Pupitar', nv: 150 }] });
  assert.equal(throws().length, 1);
  acceptThrow(throws()[0]);

  // Body 1 is confirmed by battle event, and at the same time bodies 2 and 3 die.
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', slot: 1, ballId: 3 }] });
  sendPacket(wc, slotId, {
    t: 'campo',
    fora: [1],
    mobs: [
      { s: 2, x: true, xr: 30000, n: 'Ancient Pupitar', nv: 150 },
      { s: 3, x: true, xr: 30000, n: 'Ancient Pupitar', nv: 150 },
    ],
  });
  t.mock.timers.tick(150);
  assert.deepEqual(throws().map(request => request.slot), [1, 2]);
  acceptThrow(throws()[1]);

  // Delayed estado from body 1 arrives (50 -> 49) while body 2 is in flight.
  sendPacket(wc, slotId, { t: 'estado', estado: { balls: { 3: 49 } } });
  t.mock.timers.tick(150);
  assert.deepEqual(throws().map(request => request.slot), [1, 2, 3]);
  acceptThrow(throws()[2]);

  // Body 3 succeeds, while body 2's first throw was ignored by the server and stays on the ground.
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', slot: 3, ballId: 3 }] });
  sendPacket(wc, slotId, { t: 'campo', fora: [3] });
  sendPacket(wc, slotId, { t: 'estado', estado: { balls: { 3: 48 } } });

  // Body 2 must NOT have been falsely confirmed by body 1's estado: it retries after the timeout.
  t.mock.timers.tick(2500);
  assert.equal(throws().at(-1).slot, 2, 'body 2 is retried instead of left on the ground');
  acceptThrow(throws().at(-1));
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', slot: 2, ballId: 3 }] });
  sendPacket(wc, slotId, { t: 'campo', fora: [2] });

  const state = await harness.invoke('client:get-state');
  assert.equal(state.slots[slotId].autoCapture.bodies, 3);
  assert.equal(state.slots[slotId].autoCapture.thrown, 3);
  assert.equal(state.slots[slotId].autoCapture.missed, 0);
  await harness.invoke('client:set-auto-capture', { slotId, enabled: false });
});

test('catalog requests require the current account document at its configured origin', async () => {
  const wc = await startSlot('farm-3');
  const needsCatalog = harness.ipc.handle.get('game:needs-catalog');
  assert.ok(needsCatalog(mainFrameEvent(wc)));
  assert.throws(() => needsCatalog({ sender: wc, senderFrame: null }), /Refused/);
  assert.throws(() => needsCatalog({ sender: wc, senderFrame: { origin: wc.mainFrame.origin } }), /Refused/);
  await wc.loadURL('https://example.invalid/login');
  assert.throws(() => needsCatalog(mainFrameEvent(wc)), /Refused/);
  await harness.invoke('client:slot-action', { slotId: 'farm-3', action: 'hibernate' });
});

test('a crashed renderer drops the stale session, detaches, and schedules an automatic reload', async () => {
  const wc = await startSlot('farm-2');
  sendPacket(wc, 'farm-2', { t: 'welcome', hunts: [], estado: PLAYER });
  sendPacket(wc, 'farm-2', KILL);
  assert.equal((await sessionOf('farm-2')).connected, true);

  wc.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 });
  const crashed = await sessionOf('farm-2');
  assert.equal(crashed.status, 'crashed');
  assert.equal(crashed.connected, false);
  assert.equal(crashed.sessionSummary, null);
  assert.equal(crashed.recovering, true);

  // The manual Restart (reload) starts a new navigation and cancels the pending retry.
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://pokeidle.io/app' });
  const reloading = await sessionOf('farm-2');
  assert.equal(reloading.status, 'loading');
  assert.equal(reloading.recovering, false);
});

test('a failed page load schedules an automatic retry', async () => {
  const wc = await startSlot('farm-2');
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://pokeidle.io/app' });
  wc.emit('did-fail-load', {}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://pokeidle.io/app?token=secret', true);
  const failed = await sessionOf('farm-2');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.recovering, true);
  await harness.invoke('client:slot-action', { slotId: 'farm-2', action: 'hibernate' });
  assert.equal((await sessionOf('farm-2')).recovering, false);
});

test('events from a closed view cannot change the slot that replaced it', async () => {
  const oldWc = await startSlot('farm-2');
  await harness.invoke('client:slot-action', { slotId: 'farm-2', action: 'hibernate' });
  const newWc = await startSlot('farm-2');
  sendPacket(newWc, 'farm-2', { t: 'welcome', hunts: [], estado: PLAYER });
  sendPacket(newWc, 'farm-2', KILL);

  oldWc.emit('render-process-gone', {}, { reason: 'clean-exit' });
  oldWc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://pokeidle.io/app' });
  oldWc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://pokeidle.io/app', true);
  const slot = await sessionOf('farm-2');
  assert.equal(slot.status, 'running');
  assert.equal(slot.sessionSummary.defeats, 1);
});

test('account sessions deny device and location permissions but keep game permissions', async () => {
  await startSlot('farm-1');
  const { permissionHandler: handler, permissionCheck } = harness.sessions.get('persist:pokeidle-farm-1');
  assert.equal(typeof handler, 'function');
  const decide = (permission) => {
    let granted;
    handler(null, permission, (value) => { granted = value; });
    return granted;
  };
  for (const permission of ['geolocation', 'media', 'hid', 'usb', 'serial']) {
    assert.equal(decide(permission), false, permission);
    assert.equal(permissionCheck(null, permission), false, permission);
  }
  for (const permission of ['notifications', 'fullscreen', 'clipboard-sanitized-write']) {
    assert.equal(decide(permission), true, permission);
    assert.equal(permissionCheck(null, permission), true, permission);
  }
});

test('farm mute overrides persist and survive changes to the mute-farms default', async () => {
  let state = await harness.invoke('client:get-state');
  assert.equal(state.slots['farm-1'].muted, true);

  state = await harness.invoke('client:slot-action', { slotId: 'farm-1', action: 'toggle-mute' });
  assert.equal(state.slots['farm-1'].muted, false);
  state = await harness.invoke('client:slot-action', { slotId: 'main', action: 'toggle-mute' });
  assert.equal(state.slots.main.muted, true);

  const configPath = path.join(harness.appPaths.get('userData'), 'client-config.json');
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(saved.mutedBySlot, { main: true, 'farm-1': false });

  state = await harness.invoke('client:save-config', { muteFarmsByDefault: false });
  assert.equal(state.slots.main.muted, true);
  assert.equal(state.slots['farm-1'].muted, false);
  assert.equal(state.slots['farm-2'].muted, false);
  assert.equal(state.slots['farm-3'].muted, false);

  state = await harness.invoke('client:reset-config');
  assert.equal(state.slots.main.muted, false);
  assert.equal(state.slots['farm-1'].muted, true);
  assert.equal(state.slots['farm-2'].muted, true);
  assert.equal(state.slots['farm-3'].muted, true);
});

test('numeric party ids and a string activeId stay matched in the dashboard list', async () => {
  const wc = await startSlot('farm-2');
  sendPacket(wc, 'farm-2', {
    t: 'welcome',
    hunts: [],
    estado: {
      ...PLAYER,
      activeId: '15',
      pokemons: [
        { id: 15, slot: 0, level: 15, hp: 50, maxHp: 50, speciesId: 1 },
        { id: 25, slot: 1, level: 12, hp: 40, maxHp: 40, speciesId: 4 },
      ],
    },
  });

  const list = await harness.invoke('client:get-pokemon-list', 'farm-2');
  assert.equal(list.pokemonList.length, 2);
  assert.deepEqual(list.pokemonList.filter((pokemon) => pokemon.active).map((pokemon) => pokemon.id), [15]);

  sendPacket(wc, 'farm-2', {
    t: 'estado',
    estado: { activeId: '25', removedPokemonIds: ['15'] },
  });
  const updated = await harness.invoke('client:get-pokemon-list', 'farm-2');
  assert.deepEqual(updated.pokemonList.map((pokemon) => pokemon.id), [25]);
  assert.equal(updated.pokemonList[0].active, true);
  await harness.invoke('client:slot-action', { slotId: 'farm-2', action: 'hibernate' });
});

test('Auto Capture reports the wrong game with an explicit disabled flag', async () => {
  await harness.invoke('client:save-config', { gameUrl: 'https://example.com/' });
  const result = await harness.invoke('client:set-auto-capture', { slotId: 'farm-1', enabled: true });
  assert.deepEqual(result, { status: 'wrong-game', enabled: false });
  await harness.invoke('client:save-config', { gameUrl: 'https://pokeidle.io/app' });
});

test('the dashboard window cannot be navigated away and opens links externally', async () => {
  await new Promise((resolve) => setImmediate(resolve));
  const shell = harness.windows[0].webContents;
  let prevented = false;
  shell.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'file:///dropped.html');
  assert.equal(prevented, true);
  assert.equal(shell.windowOpenHandler({ url: 'https://github.com/' }).action, 'deny');
});

test('a routine telemetry write finishing after quit cannot overwrite the final snapshot', async (t) => {
  const wc = await startSlot('farm-1');
  const file = path.join(harness.appPaths.get('userData'), 'field-telemetry.json');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const deadline = setTimeout(() => started.reject(new Error('No telemetry write started')), 6000);
  t.after(() => { clearTimeout(deadline); resume.resolve(); });
  const write = fs.promises.writeFile.bind(fs.promises);
  t.mock.method(fs.promises, 'writeFile', async (name, ...args) => {
    await write(name, ...args);
    if (name === file + '.async.tmp') {
      started.resolve();
      await resume.promise;
    }
  });
  const renames = [];
  const rename = fs.promises.rename.bind(fs.promises);
  t.mock.method(fs.promises, 'rename', (...args) => {
    const operation = rename(...args);
    renames.push(operation);
    return operation;
  });
  sendPacket(wc, 'farm-1', { t: 'campo.init', slug: 'first', layout: 'early' });
  await started.promise;
  sendPacket(wc, 'farm-1', { t: 'campo.init', slug: 'last', layout: 'final' });
  harness.appEvents.get('before-quit')();
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all(renames);
  const zones = JSON.parse(fs.readFileSync(file, 'utf8'))['farm-1'].zones;
  assert.equal(zones.first.layout, 'early');
  assert.equal(zones.last?.layout, 'final');
});

test('a second launch recreates the dashboard after the macOS window was closed', async () => {
  await new Promise((resolve) => setImmediate(resolve));
  const existing = harness.windows.findLast((window) => !window.isDestroyed());
  assert.ok(existing);
  existing.destroy();
  assert.equal(existing.isDestroyed(), true);

  harness.appEvents.get('second-instance')();
  const recreated = harness.windows.at(-1);
  assert.notEqual(recreated, existing);
  assert.equal(recreated.isDestroyed(), false);
  assert.equal(recreated.loadedFile, path.join(path.resolve(__dirname, '..', 'electron'), 'ui', 'index.html'));
});
