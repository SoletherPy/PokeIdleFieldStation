'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pokeidleClient', {
  getState: () => ipcRenderer.invoke('client:get-state'),
  getLocales: () => ipcRenderer.invoke('client:get-locales'),
  setLocale: (code) => ipcRenderer.invoke('client:set-locale', code),
  getPokemonList: (slotId) => ipcRenderer.invoke('client:get-pokemon-list', slotId),
  setViewMode: (mode) => ipcRenderer.invoke('client:set-view-mode', mode),
  setViewportBounds: (rect) => ipcRenderer.invoke('client:set-viewport-bounds', rect),
  setOverlayOpen: (open) => ipcRenderer.invoke('client:set-overlay-open', Boolean(open)),
  slotAction: (slotId, action) => ipcRenderer.invoke('client:slot-action', { slotId, action }),
  setAutoCapture: (slotId, enabled) => ipcRenderer.invoke('client:set-auto-capture', { slotId, enabled }),
  setGameAutomation: (slotId, kind, options) => ipcRenderer.invoke(
    'client:set-game-automation', { slotId, kind, options },
  ),
  getMarketItems: (slotId, welcomeRevision) => ipcRenderer.invoke('client:get-market-items', slotId, welcomeRevision),
  watchMarket: (slotId, itemId, currency, force, summaryRevision, welcomeRevision) => ipcRenderer.invoke(
    'client:watch-market', { slotId, itemId, currency, force, summaryRevision, welcomeRevision },
  ),
  onMarketChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('client:market-changed', listener);
    return () => ipcRenderer.removeListener('client:market-changed', listener);
  },
  setAutoSwitchXp: (slotId, enabled) => ipcRenderer.invoke(
    'client:set-auto-switch-xp',
    { slotId, enabled },
  ),
  setAutoRedeemPass: (slotId, enabled) => ipcRenderer.invoke(
    'client:set-auto-redeem-pass',
    { slotId, enabled },
  ),
  setAutoRestock: (slotId, kind, enabled) => ipcRenderer.invoke(
    'client:set-auto-restock',
    { slotId, kind, enabled },
  ),
  setAutoRestockOptions: (slotId, options) => ipcRenderer.invoke(
    'client:set-auto-restock-options',
    { slotId, options },
  ),
  startAllSlots: () => ipcRenderer.invoke('client:start-all-slots'),
  hibernateFarmSlots: () => ipcRenderer.invoke('client:hibernate-farm-slots'),
  saveConfig: (partialConfig) => ipcRenderer.invoke('client:save-config', partialConfig),
  resetConfig: () => ipcRenderer.invoke('client:reset-config'),
  openPath: (target) => ipcRenderer.invoke('client:open-path', target),
  evaluateScout: (params) => ipcRenderer.invoke('client:evaluate-scout', params),
  setStreamFarmOptions: (slotId, platform, options) => ipcRenderer.invoke(
    'client:stream-farm-set-options',
    { slotId, platform, options },
  ),
  setStreamFarmGlobal: (options) => ipcRenderer.invoke('client:stream-farm-set-global', options),
  redeemStreamBonus: (slotId, platform, type) => ipcRenderer.invoke(
    'client:stream-farm-redeem',
    { slotId, platform, type },
  ),
  reloadStreamFarm: (slotId, platform) => ipcRenderer.invoke('client:stream-farm-reload', { slotId, platform }),
  openStreamViewer: (slotId, platform) => ipcRenderer.invoke('client:stream-farm-open-viewer', { slotId, platform }),
  closeStreamViewer: () => ipcRenderer.invoke('client:stream-farm-close-viewer'),
  getDiagnostics: () => ipcRenderer.invoke('client:get-diagnostics'),
  getStorageUsage: () => ipcRenderer.invoke('client:get-storage-usage'),
  trimMemory: () => ipcRenderer.invoke('client:trim-memory'),
  clearAllCaches: () => ipcRenderer.invoke('client:clear-all-caches'),
  captureStageFrame: () => ipcRenderer.invoke('client:capture-stage-frame'),
  setGridLayout: (payload) => ipcRenderer.invoke('client:set-grid-layout', payload),
  setThemeOverlay: (theme) => ipcRenderer.invoke('client:set-theme-overlay', theme),
  checkForUpdates: () => ipcRenderer.invoke('client:check-for-updates'),
  installUpdate: () => ipcRenderer.invoke('client:install-update'),
  onStateChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('client:state-changed', listener);
    return () => ipcRenderer.removeListener('client:state-changed', listener);
  },
  onShortcut: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, shortcut) => callback(shortcut);
    ipcRenderer.on('client:shortcut', listener);
    return () => ipcRenderer.removeListener('client:shortcut', listener);
  },
  onUpdateStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('client:update-status', listener);
    return () => ipcRenderer.removeListener('client:update-status', listener);
  },
});
