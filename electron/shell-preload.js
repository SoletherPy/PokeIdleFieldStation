'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pokeidleClient', {
  getState: () => ipcRenderer.invoke('client:get-state'),
  getLocales: () => ipcRenderer.invoke('client:get-locales'),
  getPokemonList: (slotId) => ipcRenderer.invoke('client:get-pokemon-list', slotId),
  setViewMode: (mode) => ipcRenderer.invoke('client:set-view-mode', mode),
  setViewportBounds: (rect) => ipcRenderer.invoke('client:set-viewport-bounds', rect),
  setOverlayOpen: (open) => ipcRenderer.invoke('client:set-overlay-open', Boolean(open)),
  slotAction: (slotId, action) => ipcRenderer.invoke('client:slot-action', { slotId, action }),
  setAutoHeal: (slotId, enabled) => ipcRenderer.invoke('client:set-auto-heal', { slotId, enabled }),
  setAutoCapture: (slotId, enabled) => ipcRenderer.invoke('client:set-auto-capture', { slotId, enabled }),
  setAutoSwitchXp: (slotId, enabled) => ipcRenderer.invoke(
    'client:set-auto-switch-xp',
    { slotId, enabled },
  ),
  setAutoPotion: (slotId, enabled) => ipcRenderer.invoke(
    'client:set-auto-potion',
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
  onStateChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('client:state-changed', listener);
    return () => ipcRenderer.removeListener('client:state-changed', listener);
  },
});
