'use strict';

const test = require('node:test');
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
  const trays = [];
  const notices = [];
  let streamAlert;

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
    constructor() { trays.push(this); this.listeners = new Map(); }
    on(name, fn) { this.listeners.set(name, fn); return this; }
    setContextMenu(menu) { this.menu = menu.template; }
    setToolTip(text) { this.tooltip = text; }
    isDestroyed() { return Boolean(this.destroyed); }
    destroy() { this.destroyed = true; }
  }

  class Notification {
    constructor(options) { this.options = options; }
    static isSupported() { return true; }
    on(name, fn) { if (name === 'click') this.click = fn; return this; }
    show() { notices.push(this); }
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
  const fakeUpdater = new (require('node:events').EventEmitter)();
  fakeUpdater.checkForUpdatesAndNotify = async () => { throw new Error('simulated outage'); };
  fakeUpdater.quitAndInstall = () => { throw new Error('simulated launch failure'); };

  const tempRoot = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(tempRoot, 'pifm-session-'));
  process.env.POKEIDLE_DATA_DIR = profile;
  // Wait for pending writes and only remove the profile created by this process.
  process.once('exit', () => {
    if (path.dirname(profile) === tempRoot && path.basename(profile).startsWith('pifm-session-')) {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'electron-updater') return { autoUpdater: fakeUpdater };
    if (request === './auto-update') {
      const { createAutoUpdater } = originalLoad.call(this, request, parent, isMain);
      return { createAutoUpdater(options) {
        return createAutoUpdater({ ...options, app: { isPackaged: true }, platform: 'win32',
          autoCheck: false, checkIntervalMs: 0, logger: { error() {} } });
      } };
    }
    if (request === './stream-farm/manager') {
      const { createStreamFarm } = originalLoad.call(this, request, parent, isMain);
      return { createStreamFarm(options) {
        const farm = createStreamFarm(options);
        streamAlert = (slot, platform) => {
          const original = farm.getSummaryState;
          const summary = original();
          summary.accounts[slot][platform] = { enabled: true, hasError: true, status: 'signed-out' };
          farm.getSummaryState = () => summary;
          try { options.onChange(); } finally { farm.getSummaryState = original; }
        };
        return farm;
      } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    require('../electron/main.js');
  } finally {
    Module._load = originalLoad;
  }
  // Dashboard channels only accept the main window as sender.
  const invoke = (channel, ...args) => ipc.handle.get(channel)(mainFrameEvent(windows[0].webContents), ...args);
  return { ipc, views, windows, sessions, invoke, app: electronMock.app, appEvents, appPaths, trays, notices, fakeUpdater,
    streamAlert: (...args) => streamAlert(...args) };
}

const harness = loadMainWithMockElectron();

// Also release the Scout worker when running only the Chase integration test.
function quitMockApp() {
  const beforeQuit = harness.appEvents.get('before-quit');
  harness.appEvents.delete('before-quit');
  beforeQuit?.();
}
test.after(quitMockApp);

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

function sendPacket(webContents, slotId, payload, revision) {
  if (payload.t === 'welcome') {
    webContents.revision = String(Number(webContents.revision || 0) + 1);
  }
  harness.ipc.on.get('game:packet')(
    mainFrameEvent(webContents),
    { slotId, packetType: payload.t, rawPayload: JSON.stringify(payload), socketRevision: revision ?? webContents.revision },
  );
}

module.exports = { harness, quitMockApp, mainFrameEvent, viewOf, startSlot, sendPacket };
