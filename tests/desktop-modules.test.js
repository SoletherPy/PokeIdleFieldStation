'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  createQuitLifecycle,
  createTrayController,
} = require('../electron/tray');

const {
  NOTIFICATION_CATEGORIES,
  createNotificationManager,
  detectShinyCaptureEvent,
} = require('../electron/notifications');

const {
  THEME_CHROME_COLORS,
  buildWindowChromeOptions,
  applyThemeToChrome,
  attachShortcutForwarder,
  bgraToRgba,
  captureStageFrame,
} = require('../electron/window-chrome');

const {
  createAutoUpdater,
  startAutoUpdate,
} = require('../electron/auto-update');

const { ACCOUNT_IDS, defaultClientConfig } = require('../electron/config-store');
const { computeViewLayout } = require('../electron/layout');

// ---------------------------------------------------------------------------
// 1. electron/tray.js
// ---------------------------------------------------------------------------

test('tray controller selects platform-appropriate icon, builds localized menu, and updates tooltip', () => {
  const constructedIcons = [];
  const builtMenus = [];
  let createdTray = null;

  class FakeTray extends EventEmitter {
    constructor(icon) {
      super();
      constructedIcons.push(icon);
      this.menu = null;
      this.tooltip = '';
      this.destroyed = false;
      createdTray = this;
    }
    setContextMenu(menu) { this.menu = menu; }
    setToolTip(tip) { this.tooltip = tip; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }

  const fakeMenu = {
    buildFromTemplate(template) {
      builtMenus.push(template);
      return { template };
    },
  };

  const resizeCalls = [];
  const fakeNativeImage = {
    createFromPath(filePath) {
      return {
        source: filePath,
        isEmpty: () => false,
        resize(opts) {
          resizeCalls.push({ filePath, ...opts });
          return { resized: true, filePath, ...opts };
        },
      };
    },
    createEmpty() {
      return { empty: true };
    },
  };

  const calls = [];
  const winCtrl = createTrayController({
    Tray: FakeTray,
    Menu: fakeMenu,
    nativeImage: fakeNativeImage,
    iconPngPath: '/app/station.png',
    iconIcoPath: 'C:\\app\\station.ico',
    platform: 'win32',
    onToggleWindow: () => calls.push('toggle'),
    onNavigate: (view) => calls.push(`nav:${view}`),
    onStartAll: () => calls.push('startAll'),
    onHibernateFarms: () => calls.push('hibernate'),
    onTrimRam: () => calls.push('trim'),
    onQuit: () => calls.push('quit'),
  });

  assert.equal(winCtrl.supported, true);
  assert.equal(constructedIcons[0], 'C:\\app\\station.ico');
  assert.equal(resizeCalls.length, 0);

  winCtrl.update({
    labels: {
      title: 'Estación',
      active: 'activos',
      showHide: 'Mostrar / Ocultar',
      dashboard: 'Panel',
      grid: 'Cuadrícula',
      startAll: 'Iniciar todo',
      hibernateFarms: 'Hibernar granjas',
      trimRam: 'Liberar RAM',
      quit: 'Salir',
    },
    activeCount: 4,
    totalSlots: 4,
    totalMB: 820,
  });

  assert.equal(createdTray.tooltip, 'Estación — 4/4 activos · 820 MB');
  const latestTemplate = builtMenus[builtMenus.length - 1];
  assert.equal(latestTemplate.length, 10);
  assert.equal(latestTemplate[0].label, 'Mostrar / Ocultar');
  assert.equal(latestTemplate[1].type, 'separator');
  assert.equal(latestTemplate[2].label, 'Panel');
  assert.equal(latestTemplate[3].label, 'Cuadrícula');
  assert.equal(latestTemplate[5].label, 'Iniciar todo');
  assert.equal(latestTemplate[6].label, 'Hibernar granjas');
  assert.equal(latestTemplate[7].label, 'Liberar RAM');
  assert.equal(latestTemplate[9].label, 'Salir');

  // Menu clicks + tray click/double-click
  latestTemplate[0].click();
  latestTemplate[2].click();
  latestTemplate[3].click();
  latestTemplate[5].click();
  latestTemplate[6].click();
  latestTemplate[7].click();
  latestTemplate[9].click();
  createdTray.emit('click');
  createdTray.emit('double-click');

  assert.deepEqual(calls, [
    'toggle',
    'nav:dashboard',
    'nav:grid',
    'startAll',
    'hibernate',
    'trim',
    'quit',
    'toggle',
    'toggle',
  ]);

  winCtrl.destroy();
  assert.equal(createdTray.destroyed, true);
  assert.equal(winCtrl.getTray(), null);

  // macOS & Linux resize PNG to 18x18
  for (const plat of ['darwin', 'linux']) {
    const ctrl = createTrayController({
      Tray: FakeTray,
      Menu: fakeMenu,
      nativeImage: fakeNativeImage,
      iconPngPath: '/app/station.png',
      iconIcoPath: 'C:\\app\\station.ico',
      platform: plat,
    });
    assert.equal(ctrl.supported, true);
    const lastIcon = constructedIcons[constructedIcons.length - 1];
    assert.deepEqual(lastIcon, { resized: true, filePath: '/app/station.png', width: 18, height: 18 });
    ctrl.destroy();
  }

  // Missing nativeImage / empty PNG falls back gracefully
  const emptyTray = createTrayController({
    Tray: FakeTray,
    Menu: fakeMenu,
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createEmpty: () => ({ fallbackEmpty: true }),
    },
    iconPngPath: '/missing/station.png',
    platform: 'linux',
  });
  assert.equal(emptyTray.supported, true);
  assert.deepEqual(constructedIcons[constructedIcons.length - 1], { fallbackEmpty: true });
  emptyTray.destroy();
});

test('tray reuses its native menu across layouts, telemetry and memory-only changes', () => {
  const menus = [];
  const tips = [];
  const controller = createTrayController({
    Tray: class {
      setContextMenu(menu) { menus.push(menu); }
      setToolTip(text) { tips.push(text); }
    },
    Menu: { buildFromTemplate: template => template },
  });
  const labels = { grid: 'Grid' };
  for (let i = 0; i < 10; i++) controller.update({ activeCount: 1, totalMB: 720, labels });
  controller.update({ activeCount: 1, totalMB: 750, labels });
  assert.equal(menus.length, 1);
  assert.equal(tips.length, 3); // Startup, first sample and the changed RAM reading.
  labels.grid = 'Cuadrícula';
  controller.update({ activeCount: 1, totalMB: 750, labels });
  assert.equal(menus.length, 2);
  assert.equal(menus[1][3].label, labels.grid);
  assert.equal(tips.length, 3);
  controller.destroy();
});

test('quit lifecycle allows closeToTray hiding normally but never traps before-quit', () => {
  const lifecycle = createQuitLifecycle();
  assert.equal(lifecycle.isQuitting(), false);
  assert.equal(lifecycle.shouldHideOnClose({ closeToTray: true, isSmokeTest: false }), true);
  assert.equal(lifecycle.shouldHideOnClose({ closeToTray: false, isSmokeTest: false }), false);
  assert.equal(lifecycle.shouldHideOnClose({ closeToTray: true, isSmokeTest: true }), false);

  lifecycle.markQuitting();
  assert.equal(lifecycle.isQuitting(), true);
  assert.equal(lifecycle.shouldHideOnClose({ closeToTray: true, isSmokeTest: false }), false);
});

// ---------------------------------------------------------------------------
// 2. electron/notifications.js
// ---------------------------------------------------------------------------

test('notification manager enforces support guard, category toggles, 60s per-(category, slot) cooldown, and click routing', () => {
  let now = 10_000;
  const shown = [];
  const activated = [];

  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(opts) {
      super();
      this.opts = opts;
      this.shown = false;
    }
    show() {
      this.shown = true;
      shown.push(this);
    }
  }

  const config = {
    notifications: {
      enabled: true,
      slotCrash: true,
      popupBlocker: true,
      streamAlert: false,
      restockWarning: true,
      updateReady: true,
      shinyCatch: true,
    },
  };

  const mgr = createNotificationManager({
    Notification: FakeNotification,
    configGetter: () => config,
    onActivate: (payload) => activated.push(payload),
    nowFn: () => now,
  });

  // Disabled category is blocked
  assert.equal(mgr.notify({ category: 'streamAlert', slotId: 'main', title: 'Stream offline' }), false);
  assert.equal(shown.length, 0);

  // Enabled category sends and triggers 60s cooldown for (slotCrash, main)
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'Slot crashed', body: 'Restarting' }), true);
  assert.equal(shown.length, 1);
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'Slot crashed again' }), false);

  // Different slot or category is NOT blocked by main's slotCrash cooldown
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'farm-1', title: 'Farm 1 crashed' }), true);
  assert.equal(mgr.notify({ category: 'shinyCatch', slotId: 'main', title: 'Shiny!', viewMode: 'main' }), true);
  assert.equal(mgr.notify({ category: 'popupBlocker', slotId: 'main', title: 'Popup action required', viewMode: 'streams' }), true);
  assert.equal(shown.length, 4);

  // After 60 seconds, same (category, slotId) is allowed again
  now += 59_999;
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'Still cooling down' }), false);
  now += 1;
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'After 60s' }), true);
  assert.equal(shown.length, 5);

  // Click routes through onActivate({ viewMode, slotId })
  shown[2].emit('click');
  assert.deepEqual(activated, [{ viewMode: 'main', slotId: 'main' }]);

  // A Twitch error must not suppress a different Kick alert on the same account.
  config.notifications.streamAlert = true;
  for (const platform of ['twitch', 'kick']) {
    const alert = { category: 'streamAlert', slotId: 'main', platform, title: 'Signed out', viewMode: 'streams' };
    assert.equal(mgr.notify(alert), true);
    assert.equal(mgr.notify(alert), false);
    shown.at(-1).emit('click');
    assert.deepEqual(activated.at(-1), { viewMode: 'streams', slotId: 'main', platform });
  }

  // Master toggle off blocks all
  config.notifications.enabled = false;
  now += 120_000;
  assert.equal(mgr.notify({ category: 'updateReady', title: 'Update ready' }), false);

  // Unsupported Notification guard
  class UnsupportedNotification extends FakeNotification {
    static isSupported() { return false; }
  }
  config.notifications.enabled = true;
  const unsupportedMgr = createNotificationManager({
    Notification: UnsupportedNotification,
    configGetter: () => config,
  });
  assert.equal(unsupportedMgr.notify({ category: 'updateReady', title: 'Update ready' }), false);
});

test('popupBlocker notification category defaults enabled under defaultClientConfig and respects explicit false', () => {
  assert.ok(NOTIFICATION_CATEGORIES.includes('popupBlocker'));

  let now = 50_000;
  const shown = [];
  const activated = [];

  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(opts) {
      super();
      this.opts = opts;
    }
    show() {
      shown.push(this);
    }
  }

  const cfg = defaultClientConfig();
  cfg.notifications.enabled = true;

  const mgr = createNotificationManager({
    Notification: FakeNotification,
    configGetter: () => cfg,
    onActivate: (payload) => activated.push(payload),
    nowFn: () => now,
  });

  // Default config has popupBlocker: true
  assert.equal(mgr.isCategoryEnabled('popupBlocker'), true);
  assert.equal(
    mgr.notify({
      category: 'popupBlocker',
      slotId: 'main',
      title: 'Stream Farm action required (Main)',
      body: 'Twitch · PartnerTV: Cloudflare Turnstile',
      viewMode: 'streams',
    }),
    true,
  );
  assert.equal(shown.length, 1);
  shown[0].emit('click');
  assert.deepEqual(activated, [{ viewMode: 'streams', slotId: 'main' }]);

  // Explicit false disables popupBlocker notifications even when master switch is on
  now += 120_000;
  cfg.notifications.popupBlocker = false;
  assert.equal(mgr.isCategoryEnabled('popupBlocker'), false);
  assert.equal(
    mgr.notify({
      category: 'popupBlocker',
      slotId: 'main',
      title: 'Should be suppressed',
      viewMode: 'streams',
    }),
    false,
  );
  assert.equal(shown.length, 1);
});

test('detectShinyCaptureEvent passively observes batalha arrays without throwing on absent or non-shiny events', () => {
  assert.equal(detectShinyCaptureEvent(null), null);
  assert.equal(detectShinyCaptureEvent([]), null);
  assert.equal(detectShinyCaptureEvent([{ k: 'dano', dmg: 10 }]), null);
  assert.equal(detectShinyCaptureEvent([{ k: 'capturado', pokemon: { speciesId: 25, name: 'Pikachu', shiny: false } }]), null);

  assert.deepEqual(
    detectShinyCaptureEvent([
      { k: 'dano' },
      { k: 'capturado', pokemon: { speciesId: 133, name: 'Eevee', shiny: true } },
    ]),
    { speciesId: 133, name: 'Eevee' },
  );

  assert.deepEqual(
    detectShinyCaptureEvent([
      { k: 'capturado', pokemon: { pokeId: '150', nome: 'Mewtwo', brilhante: true } },
    ]),
    { speciesId: 150, name: 'Mewtwo' },
  );

  assert.deepEqual(
    detectShinyCaptureEvent([
      { k: 'capturado', shiny: true, speciesId: 6, name: 'Charizard' },
    ]),
    { speciesId: 6, name: 'Charizard' },
  );
});

// ---------------------------------------------------------------------------
// 3. electron/window-chrome.js
// ---------------------------------------------------------------------------

test('window-chrome builds cross-platform options and falls back cleanly on unsupported setTitleBarOverlay', () => {
  assert.deepEqual(Object.keys(THEME_CHROME_COLORS).sort(), ['amber-dusk', 'lookout', 'midnight', 'pine-contrast']);

  const winOpts = buildWindowChromeOptions({
    platform: 'win32',
    theme: 'midnight',
    safeBounds: { width: 1280, height: 800 },
    preloadPath: '/preload.js',
    appIconPath: '/icon.png',
  });
  assert.equal(winOpts.titleBarStyle, 'hidden');
  assert.deepEqual(winOpts.titleBarOverlay, { color: '#0e141c', symbolColor: '#e6edf5', height: 42 });
  assert.equal(winOpts.backgroundColor, '#090d12');

  const macOpts = buildWindowChromeOptions({
    platform: 'darwin',
    theme: 'amber-dusk',
    safeBounds: { width: 1280, height: 800 },
    preloadPath: '/preload.js',
  });
  assert.equal(macOpts.titleBarStyle, 'hiddenInset');
  assert.deepEqual(macOpts.trafficLightPosition, { x: 14, y: 14 });
  assert.equal(macOpts.titleBarOverlay, undefined);
  assert.equal(macOpts.backgroundColor, '#15100d');

  const linuxOpts = buildWindowChromeOptions({
    platform: 'linux',
    theme: 'pine-contrast',
    safeBounds: { width: 1280, height: 800 },
    preloadPath: '/preload.js',
  });
  assert.equal(linuxOpts.titleBarStyle, 'hidden');
  assert.equal(linuxOpts.autoHideMenuBar, true);
  assert.deepEqual(linuxOpts.titleBarOverlay, { color: '#0c130f', symbolColor: '#f4f8f5', height: 42 });

  // Linux WM throwing on setTitleBarOverlay must not throw out of applyThemeToChrome
  const applied = { winBg: null, viewBgs: [] };
  const fakeWindow = {
    isDestroyed: () => false,
    setBackgroundColor: (bg) => { applied.winBg = bg; },
    setTitleBarOverlay: () => { throw new Error('TitleBarOverlay unsupported by WM'); },
  };
  const fakeViews = [
    { webContents: { isDestroyed: () => false }, setBackgroundColor: (bg) => applied.viewBgs.push(bg) },
    { webContents: { isDestroyed: () => true }, setBackgroundColor: () => { throw new Error('destroyed'); } },
  ];
  applyThemeToChrome(fakeWindow, fakeViews, 'lookout');
  assert.equal(applied.winBg, '#0c1411');
  assert.deepEqual(applied.viewBgs, ['#0c1411']);
});

test('attachShortcutForwarder intercepts registered commands, prevents default on Mod+R, and ignores edit/DevTools keys', () => {
  const wc = new EventEmitter();
  const commands = [];
  attachShortcutForwarder(wc, (cmd) => commands.push(cmd), { platform: 'win32' });

  const dispatch = (input) => {
    let prevented = false;
    wc.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
      type: 'keyDown',
      ...input,
    });
    return prevented;
  };

  assert.equal(dispatch({ control: true, key: 'k' }), true);
  assert.equal(dispatch({ control: true, key: '0' }), true);
  assert.equal(dispatch({ control: true, key: '1' }), true);
  assert.equal(dispatch({ control: true, key: '2' }), true);
  assert.equal(dispatch({ control: true, key: '3' }), true);
  assert.equal(dispatch({ control: true, key: '4' }), true);
  assert.equal(dispatch({ control: true, key: 'g' }), true);
  assert.equal(dispatch({ control: true, shift: true, key: 'A' }), true);
  assert.equal(dispatch({ control: true, shift: true, key: 'S' }), true);
  assert.equal(dispatch({ control: true, key: ',' }), true);
  assert.equal(dispatch({ control: true, key: 'b' }), true);
  assert.equal(dispatch({ control: true, key: 'm' }), true);
  assert.equal(dispatch({ control: true, key: 'r' }), true); // Mod+R MUST preventDefault()
  assert.equal(dispatch({ control: true, shift: true, key: 'H' }), true);

  assert.deepEqual(commands, [
    'open-palette',
    'view-dashboard',
    'view-slot-1',
    'view-slot-2',
    'view-slot-3',
    'view-slot-4',
    'view-grid',
    'view-automation',
    'view-streams',
    'view-settings',
    'toggle-scout',
    'toggle-mute',
    'reload-slot',
    'hibernate-farms',
  ]);

  // Never intercept plain keys, Ctrl+C/V/X/A/Z, or DevTools
  const ignored = [
    { key: 'r' },
    { control: true, key: 'c' },
    { control: true, key: 'v' },
    { control: true, key: 'x' },
    { control: true, key: 'a' },
    { control: true, key: 'z' },
    { control: true, shift: true, key: 'I' },
    { key: 'F12' },
    { control: true, alt: true, key: 'r' },
    { meta: true, key: '1' }, // Windows key on win32
  ];
  for (const input of ignored) {
    assert.equal(dispatch(input), false);
  }
  assert.equal(commands.length, 14);

  // macOS uses meta (Cmd) rather than control
  const macWc = new EventEmitter();
  const macCommands = [];
  attachShortcutForwarder(macWc, (cmd) => macCommands.push(cmd), { platform: 'darwin' });
  let macPrevented = false;
  macWc.emit('before-input-event', { preventDefault: () => { macPrevented = true; } }, { type: 'keyDown', meta: true, key: 'r' });
  macWc.emit('before-input-event', { preventDefault: () => { macPrevented = false; } }, { type: 'keyDown', control: true, key: 'r' });
  assert.equal(macPrevented, true);
  assert.deepEqual(macCommands, ['reload-slot']);
});

test('Grid capture retries an empty first paint and sends at most one pixel per canvas pixel', async () => {
  let calls = 0;
  const image = (width, height) => ({
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(width * height * 4),
    resize: ({ width: next }) => image(next, Math.round(next * height / width)),
  });
  const frame = await captureStageFrame({}, [{
    slotId: 'main', bounds: { x: 0, y: 0, width: 400, height: 300 },
    webContents: {
      async capturePage() {
        calls++;
        if (calls === 1) throw new Error('UnknownVizError');
        return calls === 2 ? { isEmpty: () => true } : image(500, 375);
      },
    },
  }]);
  assert.equal(calls, 3);
  assert.equal(frame.slots[0].buffer.byteLength, 400 * 300 * 4);
  assert.equal(frame.slots[0].bitmapWidth, 400);
  assert.equal(frame.slots[0].bitmapHeight, 300);
});

test('Grid retries a missing surface in just the affected pane and never publishes a partial backdrop', async () => {
  const calls = new Map(ACCOUNT_IDS.map(id => [id, 0]));
  const entries = ACCOUNT_IDS.map((slotId, i) => ({
    slotId,
    bounds: { x: i % 2, y: Math.floor(i / 2), width: 1, height: 1 },
    webContents: {
      async capturePage() {
        calls.set(slotId, calls.get(slotId) + 1);
        if (slotId === 'farm-3' && calls.get(slotId) === 1) {
          throw new Error('Current display surface not available for capture');
        }
        return { toBitmap: () => Buffer.from([170, 102, 34, 255]) };
      },
    },
  }));
  const frame = await captureStageFrame({}, entries);
  assert.deepEqual(frame?.slots.map(slot => slot.slotId), ACCOUNT_IDS);
  assert.deepEqual([...calls.values()], [1, 1, 1, 2]);
  assert.deepEqual([...frame.slots[3].buffer], [34, 102, 170, 255]);

  entries[3].webContents.capturePage = () => new Promise(() => {});
  assert.equal(await captureStageFrame({}, entries, { timeoutMs: 25 }), null);
  const pair = await captureStageFrame({}, entries.slice(0, 2));
  assert.deepEqual(pair.slots.map(slot => slot.slotId), ACCOUNT_IDS.slice(0, 2));
});

test('bgraToRgba swaps B and R channels and captureStageFrame preserves stage rect vs downscaled bitmap', async () => {
  const bgra = Buffer.from([
    10, 20, 30, 255, // pixel 0: B=10, G=20, R=30, A=255
    40, 50, 60, 128, // pixel 1: B=40, G=50, R=60, A=128
  ]);
  const rgba = bgraToRgba(bgra);
  assert.ok(rgba instanceof Uint8Array);
  assert.deepEqual(Array.from(rgba), [
    30, 20, 10, 255,
    60, 50, 40, 128,
  ]);

  const resizeCalls = [];
  const fakeWindow = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
  };
  const fakeView = {
    webContents: {
      isDestroyed: () => false,
      async capturePage() {
        return {
          getSize: () => ({ width: 1920, height: 1080 }),
          resize({ width }) {
            resizeCalls.push(width);
            return {
              getSize: () => ({ width, height: 540 }),
              toBitmap: () => Buffer.from([1, 2, 3, 255, 4, 5, 6, 200]),
            };
          },
        };
      },
    },
  };

  const frame = await captureStageFrame(
    fakeWindow,
    [{ slotId: 'main', view: fakeView, bounds: { x: 12, y: 54, width: 1200, height: 675 } }],
    { maxWidth: 960, timeoutMs: 150 },
  );

  assert.deepEqual(resizeCalls, [960]);
  assert.equal(frame.width, 1920);
  assert.equal(frame.height, 1080);
  assert.equal(frame.slots.length, 1);
  assert.equal(frame.slots[0].slotId, 'main');
  assert.equal(frame.slots[0].x, 12);
  assert.equal(frame.slots[0].y, 54);
  assert.equal(frame.slots[0].width, 1200);
  assert.equal(frame.slots[0].height, 675);
  assert.equal(frame.slots[0].bitmapWidth, 960);
  assert.equal(frame.slots[0].bitmapHeight, 540);
  assert.equal(frame.slots[0].stride, 960 * 4);
  assert.deepEqual(Array.from(frame.slots[0].buffer), [3, 2, 1, 255, 6, 5, 4, 200]);

  // Timeout fallback returns null
  const slowView = {
    webContents: {
      isDestroyed: () => false,
      capturePage: () => new Promise(() => {}),
    },
  };
  const timedOut = await captureStageFrame(
    fakeWindow,
    [{ slotId: 'main', view: slowView, bounds: { x: 0, y: 0, width: 800, height: 600 } }],
    { timeoutMs: 25 },
  );
  assert.equal(timedOut, null);

  // Timeout timer must stay ref'd so an idle event loop resolves to null instead of exiting early (Node 22).
  const modulePath = path.resolve(__dirname, '..', 'electron', 'window-chrome.js');
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      [
        'const { captureStageFrame } = require(process.argv[1]);',
        'let settled = false;',
        'const win = { isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }) };',
        'const view = { webContents: { isDestroyed: () => false, capturePage: () => new Promise(() => {}) } };',
        'captureStageFrame(win, [{ slotId: "main", view, bounds: { x: 0, y: 0, width: 100, height: 100 } }], { timeoutMs: 25 })',
        '  .then((res) => { settled = res === null; process.stdout.write(settled ? "OK" : "BAD"); });',
        'process.on("beforeExit", () => { if (!settled) process.exitCode = 2; });',
      ].join('\n'),
      modulePath,
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(probe.error, undefined);
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, 'OK');
});

// ---------------------------------------------------------------------------
// 4. electron/auto-update.js
// ---------------------------------------------------------------------------

test('createAutoUpdater tracks status transitions, handles darwin manualOnly, and preserves startAutoUpdate compat', async () => {
  const statuses = [];
  const emitter = new EventEmitter();
  let quitCalls = 0;
  emitter.autoDownload = false;
  emitter.autoInstallOnAppQuit = false;
  emitter.checkForUpdatesAndNotify = () => Promise.resolve(null);
  emitter.quitAndInstall = () => { quitCalls += 1; };

  const ctrl = createAutoUpdater({
    app: { isPackaged: true },
    updater: emitter,
    logger: { error() {} },
    platform: 'win32',
    checkIntervalMs: 0,
    onStatus: (state) => statuses.push(state),
  });

  assert.equal(ctrl.active, true);
  assert.deepEqual(ctrl.getState(), {
    status: 'idle',
    version: null,
    percent: null,
    error: null,
    manualOnly: false,
  });

  await ctrl.checkNow();
  emitter.emit('update-available', { version: '0.4.0' });
  emitter.emit('download-progress', { percent: 42.6 });
  assert.equal(ctrl.installNow(), false); // not downloaded yet
  emitter.emit('update-downloaded', { version: '0.4.0' });
  assert.equal(ctrl.installNow(), true);
  assert.equal(quitCalls, 1);

  emitter.emit('update-not-available', { version: '0.4.0' });
  emitter.emit('error', new Error('network error'));

  assert.deepEqual(
    statuses.map((s) => s.status),
    ['checking', 'available', 'downloading', 'downloaded', 'up-to-date', 'error'],
  );
  assert.equal(statuses[1].version, '0.4.0');
  assert.equal(statuses[2].percent, 43);
  assert.equal(statuses[3].percent, 100);
  assert.equal(statuses[5].error, 'network error');

  ctrl.dispose();

  // macOS returns manualOnly: true and inactive updater
  const macCtrl = createAutoUpdater({
    app: { isPackaged: true },
    updater: emitter,
    platform: 'darwin',
  });
  assert.equal(macCtrl.active, false);
  assert.deepEqual(macCtrl.getState(), {
    status: 'unsupported',
    version: null,
    percent: null,
    error: null,
    manualOnly: true,
  });
  assert.equal(macCtrl.installNow(), false);

  // Backwards compatibility: startAutoUpdate without onStatus only attaches 'error'
  const seenEvents = [];
  const legacyUpdater = {
    on(name) { seenEvents.push(name); },
    checkForUpdatesAndNotify: () => Promise.resolve(null),
  };
  assert.equal(startAutoUpdate({ isPackaged: true }, legacyUpdater, { error() {} }, 'win32', { checkIntervalMs: 0 }), true);
  assert.deepEqual(seenEvents, ['error']);
});

// ---------------------------------------------------------------------------
// 5. electron/layout.js
// ---------------------------------------------------------------------------

test('computeViewLayout supports 2x2, focus (1+3), 1x2 side-by-side, and overlay hiding', () => {
  const stageBounds = { x: 0, y: 42, width: 1008, height: 616 };

  // Focus (1+3) layout
  const focusLayout = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    runningSlots: ACCOUNT_IDS,
    gap: 8,
    gridLayout: 'focus',
    gridFocusSlot: 'farm-2',
  });
  assert.equal(focusLayout['farm-2'].visible, true);
  assert.equal(focusLayout['farm-2'].bounds.x, 0);
  assert.equal(focusLayout['farm-2'].bounds.y, 42);
  assert.equal(focusLayout['farm-2'].bounds.width, 680);
  assert.equal(focusLayout['farm-2'].bounds.height, 616);

  const rightSlots = ['main', 'farm-1', 'farm-3'];
  rightSlots.forEach((slotId, index) => {
    assert.equal(focusLayout[slotId].visible, true);
    assert.equal(focusLayout[slotId].bounds.x, 688);
    assert.equal(focusLayout[slotId].bounds.width, 320);
    assert.equal(focusLayout[slotId].bounds.height, 200);
    assert.equal(focusLayout[slotId].bounds.y, 42 + index * 208);
  });

  // Focus layout when gridFocusSlot is not running: only running slots are visible
  const partialFocus = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    runningSlots: ['farm-1', 'farm-3'],
    gap: 8,
    gridLayout: 'focus',
    gridFocusSlot: 'main',
  });
  assert.equal(partialFocus.main.visible, false);
  assert.equal(partialFocus.main.bounds, null);
  assert.equal(partialFocus['farm-1'].visible, true);
  assert.equal(partialFocus['farm-3'].visible, true);
  assert.equal(partialFocus['farm-2'].visible, false);

  // 1x2 side-by-side layout
  const pairLayout = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    runningSlots: ACCOUNT_IDS,
    gap: 8,
    gridLayout: '1x2',
    gridPairSlots: ['farm-1', 'farm-3'],
  });
  assert.deepEqual(pairLayout['farm-1'], {
    visible: true,
    bounds: { x: 0, y: 42, width: 500, height: 616 },
  });
  assert.deepEqual(pairLayout['farm-3'], {
    visible: true,
    bounds: { x: 508, y: 42, width: 500, height: 616 },
  });
  assert.deepEqual(pairLayout.main, { visible: false, bounds: null });
  assert.deepEqual(pairLayout['farm-2'], { visible: false, bounds: null });

  // Overlay open hides all views in focus & 1x2 modes too
  const hiddenFocus = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    overlayOpen: true,
    runningSlots: ACCOUNT_IDS,
    gridLayout: 'focus',
  });
  for (const id of ACCOUNT_IDS) {
    assert.deepEqual(hiddenFocus[id], { visible: false, bounds: null });
  }
});

// ---------------------------------------------------------------------------
// 6. UI settings defaults & Stream Farm popup localization (electron/ui/app.js)
// ---------------------------------------------------------------------------

test('UI settings render and save treat notifications.popupBlocker as default-true and respect explicit false', async () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ui', 'app.js'), 'utf8');
  const renderStart = appJs.indexOf('  function renderSettings() {');
  const renderEnd = appJs.indexOf('\n  function buildStagePlaceholderHtml(', renderStart);
  const saveStart = appJs.indexOf('  function setSettingsSaving(saving) {');
  const saveEnd = appJs.indexOf('\n  async function confirmResetSettings()', saveStart);
  assert.notEqual(renderStart, -1);
  assert.notEqual(renderEnd, -1);
  assert.notEqual(saveStart, -1);
  assert.notEqual(saveEnd, -1);

  const elements = new Map();
  const makeEl = (id, props = {}) => {
    const el = {
      id,
      value: '',
      checked: false,
      disabled: false,
      title: '',
      innerHTML: '',
      options: [],
      appendChild(opt) { this.options.push(opt); },
      focus() {},
      ...props,
    };
    elements.set(id, el);
    return el;
  };

  makeEl('game-url', { value: 'https://pokeidle.io/app' });
  makeEl('setting-theme', { value: 'lookout' });
  makeEl('setting-motion-mode', { value: 'full' });
  makeEl('setting-hero-cycle', { value: 'auto' });
  makeEl('setting-performance-profile', { value: 'balanced' });
  makeEl('auto-start-all');
  makeEl('low-ram-mode', { checked: true });
  makeEl('mute-farms-default', { checked: true });
  makeEl('setting-hardware-accel', { checked: true });
  makeEl('farm-fps-cap', { value: '15' });
  makeEl('setting-unfocused-fps', { value: '5' });
  makeEl('setting-ram-guard-enabled');
  makeEl('setting-ram-guard-threshold', { value: '2500' });
  makeEl('setting-ram-guard-action', { value: 'notify' });
  makeEl('setting-watchdog-enabled');
  makeEl('setting-minimize-to-tray');
  makeEl('setting-close-to-tray');
  makeEl('setting-notifications-enabled');
  makeEl('setting-notif-slot-crash');
  const popupEl = makeEl('setting-notif-popup-blocker');
  makeEl('setting-notif-stream-alert');
  makeEl('setting-notif-restock-warning');
  makeEl('setting-notif-update-ready');
  makeEl('setting-notif-shiny-catch');

  const savedPayloads = [];
  const sandbox = {
    ACCOUNT_IDS,
    URL,
    appState: { config: { gameUrl: 'https://pokeidle.io/app', notifications: {} } },
    currentLocale: 'en',
    settingsDirty: false,
    settingsSaving: false,
    settingsEditRevision: 0,
    lastSettingsSignature: '',
    lastSettingsLocale: '',
    isBrowserPreview: false,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: () => ({ value: '', textContent: '' }),
      querySelector: () => null,
    },
    client: {
      setThemeOverlay: () => Promise.resolve(),
      saveConfig: async (payload) => {
        savedPayloads.push(payload);
        return { config: payload };
      },
    },
    t: (key) => key,
    escapeHtml: (s) => String(s ?? ''),
    slotDisplayName: (id) => id,
    slotIconHtml: () => '',
    setElText: () => {},
    renderUpdateUi: () => {},
    setSettingsDirty: () => {},
    applyIncomingState: () => {},
    showToast: () => {},
  };

  vm.runInNewContext(
    `${appJs.slice(renderStart, renderEnd)}\n${appJs.slice(saveStart, saveEnd)}\nglobalThis.renderSettings = renderSettings;\nglobalThis.saveSettingsForm = saveSettingsForm;`,
    sandbox,
  );

  // 1. Omitted popupBlocker renders checked (default true)
  sandbox.appState = { config: { gameUrl: 'https://pokeidle.io/app', notifications: { enabled: true } } };
  sandbox.lastSettingsSignature = '';
  sandbox.renderSettings();
  assert.equal(popupEl.checked, true);

  // 2. Explicit false renders unchecked
  sandbox.appState = { config: { gameUrl: 'https://pokeidle.io/app', notifications: { enabled: true, popupBlocker: false } } };
  sandbox.lastSettingsSignature = '';
  sandbox.renderSettings();
  assert.equal(popupEl.checked, false);

  // 3. Explicit true renders checked
  sandbox.appState = { config: { gameUrl: 'https://pokeidle.io/app', notifications: { enabled: true, popupBlocker: true } } };
  sandbox.lastSettingsSignature = '';
  sandbox.renderSettings();
  assert.equal(popupEl.checked, true);

  // 4. Saving checked writes true; unchecked writes false; absent element defaults to true
  popupEl.checked = true;
  await sandbox.saveSettingsForm();
  assert.equal(savedPayloads.at(-1).notifications.popupBlocker, true);

  popupEl.checked = false;
  await sandbox.saveSettingsForm();
  assert.equal(savedPayloads.at(-1).notifications.popupBlocker, false);

  elements.delete('setting-notif-popup-blocker');
  await sandbox.saveSettingsForm();
  assert.equal(savedPayloads.at(-1).notifications.popupBlocker, true);
});

test('Stream Farm popup alert, Activity Log, failure reason, and desktop notification keys resolve cleanly across all 4 locales', () => {
  const localesDir = path.join(__dirname, '..', 'electron', 'ui', 'locales');
  const localeCodes = ['en', 'es', 'it', 'pt-BR'];
  const bundles = Object.fromEntries(
    localeCodes.map((code) => [code, JSON.parse(fs.readFileSync(path.join(localesDir, `${code}.json`), 'utf8'))]),
  );

  const enKeys = Object.keys(bundles.en);
  assert.deepEqual(enKeys, [...enKeys].sort(), 'en.json keys must stay alphabetically sorted');

  const requiredKeys = [
    'settings.notifPopupBlocker',
    'streams.popupBlocked',
    'streams.fail.popup-action-required',
    'streams.log.popup-action-required',
    'streams.notif.popupTitle',
    'streams.notif.popupBody',
  ];
  const extractPlaceholders = (str) => [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  for (const code of localeCodes) {
    const keys = Object.keys(bundles[code]);
    assert.deepEqual(keys, enKeys, `${code}.json keys must match en.json in exact sorted order`);
    for (const key of requiredKeys) {
      assert.equal(typeof bundles[code][key], 'string', `Missing ${key} in ${code}.json`);
      assert.ok(bundles[code][key].trim().length > 0, `Empty ${key} in ${code}.json`);
      assert.deepEqual(extractPlaceholders(bundles[code][key]), extractPlaceholders(bundles.en[key]), `Placeholder mismatch for ${key} in ${code}`);
    }
    if (code !== 'en') {
      assert.doesNotMatch(bundles[code]['settings.notifPopupBlocker'], /Stream Farm/i, `${code} leaked English "Stream Farm"`);
      assert.doesNotMatch(bundles[code]['streams.notif.popupTitle'], /Stream Farm/i, `${code} leaked English "Stream Farm"`);
    }
  }

  const appJs = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ui', 'app.js'), 'utf8');
  const helperStart = appJs.indexOf('  function streamFailureText(detail) {');
  const helperEnd = appJs.indexOf('\n  function renderStreamOptionsBody(', helperStart);
  const telemetryStart = appJs.indexOf('  function buildStreamTelemetryHtml(platform, data) {');
  const telemetryEnd = appJs.indexOf('\n  function updateStreamPlatform(', telemetryStart);
  assert.notEqual(helperStart, -1);
  assert.notEqual(helperEnd, -1);
  assert.notEqual(telemetryStart, -1);
  assert.notEqual(telemetryEnd, -1);

  for (const code of localeCodes) {
    const bundle = bundles[code];
    const sandbox = {
      Date,
      STREAM_BONUS_TYPES: ['xp', 'captura', 'shiny'],
      t: (key, values = {}) => {
        const template = bundle[key] ?? key;
        return String(template).replace(/\{(\w+)\}/g, (_, token) => (
          values[token] !== undefined && values[token] !== null ? String(values[token]) : `{${token}}`
        ));
      },
      escapeHtml: (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      }[ch])),
      bonusLabel: (type) => bundle[`streams.bonus.${type}`] || type,
      formatInt: (n) => String(Math.round(Number(n) || 0)),
      formatDurationShort: () => '5m',
      formatClock: () => '14:30',
    };
    vm.runInNewContext(
      `${appJs.slice(helperStart, helperEnd)}\n${appJs.slice(telemetryStart, telemetryEnd)}\nglobalThis.api = { streamFailureText, streamPopupDescription, streamLogText, buildStreamTelemetryHtml };`,
      sandbox,
    );

    const { streamFailureText, streamLogText, buildStreamTelemetryHtml } = sandbox.api;

    // Failure reason resolves without raw code
    const failText = streamFailureText('popup-action-required');
    assert.equal(failText, bundle['streams.fail.popup-action-required']);
    assert.notEqual(failText, 'popup-action-required');

    // Activity Log entry with description
    const logWithDesc = streamLogText({
      code: 'popup-action-required',
      params: { channel: 'PartnerTV', popupType: 'security-challenge', description: 'Cloudflare Turnstile' },
    });
    assert.ok(logWithDesc.includes('PartnerTV'), `${code}: ${logWithDesc}`);
    assert.ok(logWithDesc.includes('Cloudflare Turnstile'), `${code}: ${logWithDesc}`);
    assert.doesNotMatch(logWithDesc, /popup-action-required|\{\w+\}/);

    // Activity Log entry without description falls back cleanly to localized challenge text
    const logFallback = streamLogText({
      code: 'popup-action-required',
      params: { channel: 'PartnerTV', popupType: 'security-challenge' },
    });
    assert.ok(logFallback.includes(bundle['streams.pauseReason.challenge']), `${code}: ${logFallback}`);
    assert.doesNotMatch(logFallback, /security-challenge|popup-action-required|\{\w+\}/);

    // Telemetry renders streams.popupBlocked warning for object blockingPopup + localized backoff failure
    const blockedHtml = buildStreamTelemetryHtml('twitch', {
      prefs: { enabled: true, mode: 'lite', bonuses: ['xp'] },
      status: 'watching',
      linked: true,
      gameConnected: true,
      login: 'tester',
      streams: [],
      liveChannels: [],
      blockingPopup: { type: 'security-challenge', description: 'Verify you are human', channel: 'PartnerTV' },
      blockedUntil: Date.now() + 300_000,
      lastFailure: { detail: 'popup-action-required' },
    });
    assert.ok(blockedHtml.includes('data-stream-popup-blocked'), `${code}: missing popupBlocked banner`);
    assert.ok(blockedHtml.includes('PartnerTV · Verify you are human'), `${code}: ${blockedHtml}`);
    assert.ok(blockedHtml.includes(sandbox.escapeHtml(bundle['streams.fail.popup-action-required'])), `${code}: missing localized failure reason`);
    assert.doesNotMatch(blockedHtml, /popup-action-required|\{\w+\}/);

    // String blockingPopup slug also localizes cleanly with zero raw slug
    const slugHtml = buildStreamTelemetryHtml('kick', {
      prefs: { enabled: true, mode: 'lite', bonuses: ['xp'] },
      status: 'watching',
      linked: true,
      gameConnected: true,
      login: 'tester',
      streams: [],
      liveChannels: [],
      blockingPopup: 'security-challenge',
      blockedUntil: null,
      lastFailure: null,
    });
    assert.ok(slugHtml.includes('data-stream-popup-blocked'));
    assert.ok(slugHtml.includes(sandbox.escapeHtml(bundle['streams.pauseReason.challenge'])));
    assert.doesNotMatch(slugHtml, /security-challenge/);

    // Clear blockingPopup omits warning banner
    const clearHtml = buildStreamTelemetryHtml('twitch', {
      prefs: { enabled: true, mode: 'lite', bonuses: ['xp'] },
      status: 'watching',
      linked: true,
      gameConnected: true,
      login: 'tester',
      streams: [],
      liveChannels: [],
      blockingPopup: null,
      blockedUntil: null,
      lastFailure: null,
    });
    assert.equal(clearHtml.includes('data-stream-popup-blocked'), false);
  }
});
