'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ACCOUNT_IDS,
  VALID_THEMES,
  VALID_MOTION_MODES,
  VALID_HERO_CYCLES,
  VALID_PERFORMANCE_PROFILES,
  VALID_GRID_LAYOUTS,
  VALID_RAM_GUARD_ACTIONS,
  defaultClientConfig,
  normalizeClientConfig,
  createConfigStore,
} = require('../electron/config-store');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-cfg-unit-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('defaultClientConfig provides all 0.4.0 section 3.1 default fields', () => {
  const cfg = defaultClientConfig();
  assert.equal(cfg.theme, 'lookout');
  assert.equal(cfg.motionMode, 'full');
  assert.equal(cfg.heroCycle, 'auto');
  assert.equal(cfg.performanceProfile, 'balanced');
  assert.equal(cfg.lowRamMode, true);
  assert.equal(cfg.unfocusedFpsCap, 5);
  assert.equal(cfg.hardwareAcceleration, true);
  assert.equal(cfg.gridLayout, '2x2');
  assert.equal(cfg.gridFocusSlot, 'main');
  assert.deepEqual(cfg.gridPairSlots, ['main', 'farm-1']);
  assert.equal(cfg.minimizeToTray, false);
  assert.equal(cfg.closeToTray, false);
  assert.deepEqual(cfg.ramGuard, {
    enabled: false,
    thresholdMB: 2500,
    action: 'notify',
    cooldownSec: 300,
  });
  assert.deepEqual(cfg.watchdog, {
    enabled: false,
    maxSlotMB: 1000,
    sustainedSec: 300,
    cooldownMin: 60,
  });
  assert.deepEqual(cfg.notifications, {
    enabled: false,
    slotCrash: true,
    popupBlocker: true,
    streamAlert: true,
    restockWarning: true,
    updateReady: true,
    shinyCatch: false,
  });
});

test('normalizeClientConfig migrates lowRamMode and syncs performanceProfile', () => {
  const fromFalse = normalizeClientConfig({ lowRamMode: false });
  assert.equal(fromFalse.performanceProfile, 'performance');
  assert.equal(fromFalse.lowRamMode, false);
  assert.equal(fromFalse.unfocusedFpsCap, 0);

  const fromTrue = normalizeClientConfig({ lowRamMode: true });
  assert.equal(fromTrue.performanceProfile, 'balanced');
  assert.equal(fromTrue.lowRamMode, true);
  assert.equal(fromTrue.unfocusedFpsCap, 5);

  const fromAbsent = normalizeClientConfig({});
  assert.equal(fromAbsent.performanceProfile, 'balanced');
  assert.equal(fromAbsent.lowRamMode, true);
  assert.equal(fromAbsent.unfocusedFpsCap, 5);

  const ultraEco = normalizeClientConfig({ performanceProfile: 'ultra-eco', lowRamMode: false });
  assert.equal(ultraEco.performanceProfile, 'ultra-eco');
  assert.equal(ultraEco.lowRamMode, true);
  assert.equal(ultraEco.unfocusedFpsCap, 1);
});

test('createConfigStore.update keeps lowRamMode, performanceProfile, and unfocusedFpsCap synchronized', () => {
  withTempDir((dir) => {
    const store = createConfigStore(dir);

    let next = store.update({ performanceProfile: 'performance' });
    assert.equal(next.performanceProfile, 'performance');
    assert.equal(next.lowRamMode, false);
    assert.equal(next.unfocusedFpsCap, 0);

    next = store.update({ performanceProfile: 'ultra-eco' });
    assert.equal(next.performanceProfile, 'ultra-eco');
    assert.equal(next.lowRamMode, true);
    assert.equal(next.unfocusedFpsCap, 1);
    assert.equal(next.farmFpsCap, 5);
    assert.equal(next.motionMode, 'subtle');

    // Explicit motionMode: 'off' is preserved when switching into ultra-eco
    store.update({ performanceProfile: 'balanced', motionMode: 'off' });
    next = store.update({ performanceProfile: 'ultra-eco' });
    assert.equal(next.motionMode, 'off');

    next = store.update({ performanceProfile: 'balanced' });
    assert.equal(next.performanceProfile, 'balanced');
    assert.equal(next.lowRamMode, true);
    assert.equal(next.unfocusedFpsCap, 5);

    next = store.update({ lowRamMode: false });
    assert.equal(next.performanceProfile, 'performance');
    assert.equal(next.lowRamMode, false);
    assert.equal(next.unfocusedFpsCap, 0);

    next = store.update({ lowRamMode: true });
    assert.equal(next.performanceProfile, 'balanced');
    assert.equal(next.lowRamMode, true);
    assert.equal(next.unfocusedFpsCap, 5);

    // Explicit unfocusedFpsCap overrides derived profile default
    next = store.update({ performanceProfile: 'ultra-eco', unfocusedFpsCap: 12 });
    assert.equal(next.performanceProfile, 'ultra-eco');
    assert.equal(next.unfocusedFpsCap, 12);

    // Invalid performanceProfile alone keeps current profile; with lowRamMode uses lowRamMode
    next = store.update({ performanceProfile: 'bogus' });
    assert.equal(next.performanceProfile, 'ultra-eco');
    next = store.update({ performanceProfile: 'bogus', lowRamMode: false });
    assert.equal(next.performanceProfile, 'performance');
    assert.equal(next.lowRamMode, false);
  });
});

test('normalizeClientConfig clamps unfocusedFpsCap and validates allowlists and booleans', () => {
  const fpsCases = [
    [{ performanceProfile: 'balanced', unfocusedFpsCap: 0 }, 0],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: -4 }, 1],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: 1 }, 1],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: 14.6 }, 15],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: 99 }, 30],
    [{ performanceProfile: 'performance', unfocusedFpsCap: '' }, 0],
    [{ performanceProfile: 'ultra-eco', unfocusedFpsCap: true }, 1],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: null }, 5],
    [{ performanceProfile: 'balanced', unfocusedFpsCap: 'abc' }, 5],
  ];
  for (const [input, expected] of fpsCases) {
    assert.equal(normalizeClientConfig(input).unfocusedFpsCap, expected, JSON.stringify(input));
  }

  for (const theme of VALID_THEMES) {
    assert.equal(normalizeClientConfig({ theme }).theme, theme);
  }
  assert.equal(normalizeClientConfig({ theme: 'neon' }).theme, 'lookout');

  for (const motionMode of VALID_MOTION_MODES) {
    assert.equal(normalizeClientConfig({ motionMode }).motionMode, motionMode);
  }
  assert.equal(normalizeClientConfig({ motionMode: 'fast' }).motionMode, 'full');

  for (const heroCycle of VALID_HERO_CYCLES) {
    assert.equal(normalizeClientConfig({ heroCycle }).heroCycle, heroCycle);
  }
  assert.equal(normalizeClientConfig({ heroCycle: 'noon' }).heroCycle, 'auto');

  for (const profile of VALID_PERFORMANCE_PROFILES) {
    assert.equal(normalizeClientConfig({ performanceProfile: profile }).performanceProfile, profile);
  }

  for (const gridLayout of VALID_GRID_LAYOUTS) {
    assert.equal(normalizeClientConfig({ gridLayout }).gridLayout, gridLayout);
  }
  assert.equal(normalizeClientConfig({ gridLayout: '3x3' }).gridLayout, '2x2');

  for (const slotId of ACCOUNT_IDS) {
    assert.equal(normalizeClientConfig({ gridFocusSlot: slotId }).gridFocusSlot, slotId);
  }
  assert.equal(normalizeClientConfig({ gridFocusSlot: 'farm-99' }).gridFocusSlot, 'main');

  assert.deepEqual(normalizeClientConfig({ gridPairSlots: ['farm-2', 'farm-3'] }).gridPairSlots, ['farm-2', 'farm-3']);
  assert.deepEqual(normalizeClientConfig({ gridPairSlots: ['farm-2', 'farm-2'] }).gridPairSlots, ['farm-2', 'main']);
  assert.deepEqual(normalizeClientConfig({ gridPairSlots: ['main', 'main'] }).gridPairSlots, ['main', 'farm-1']);
  assert.deepEqual(normalizeClientConfig({ gridPairSlots: ['bad', 'nope'] }).gridPairSlots, ['main', 'farm-1']);
  assert.deepEqual(normalizeClientConfig({ gridPairSlots: 'main' }).gridPairSlots, ['main', 'farm-1']);

  const boolFallback = normalizeClientConfig({
    hardwareAcceleration: 'no',
    minimizeToTray: 1,
    closeToTray: 'true',
  });
  assert.equal(boolFallback.hardwareAcceleration, true);
  assert.equal(boolFallback.minimizeToTray, false);
  assert.equal(boolFallback.closeToTray, false);

  const boolExplicit = normalizeClientConfig({
    hardwareAcceleration: false,
    minimizeToTray: true,
    closeToTray: true,
  });
  assert.equal(boolExplicit.hardwareAcceleration, false);
  assert.equal(boolExplicit.minimizeToTray, true);
  assert.equal(boolExplicit.closeToTray, true);
});

test('normalizeClientConfig clamps and validates ramGuard, watchdog, and notifications', () => {
  for (const action of VALID_RAM_GUARD_ACTIONS) {
    assert.equal(normalizeClientConfig({ ramGuard: { action } }).ramGuard.action, action);
  }
  const clampedLow = normalizeClientConfig({
    ramGuard: { enabled: true, thresholdMB: 100, action: 'invalid', cooldownSec: 5 },
    watchdog: { enabled: true, maxSlotMB: 128, sustainedSec: 10, cooldownMin: 5 },
    notifications: {
      enabled: true,
      slotCrash: false,
      streamAlert: 'yes',
      restockWarning: false,
      updateReady: 0,
      shinyCatch: true,
    },
  });
  assert.deepEqual(clampedLow.ramGuard, {
    enabled: true,
    thresholdMB: 512,
    action: 'notify',
    cooldownSec: 30,
  });
  assert.deepEqual(clampedLow.watchdog, {
    enabled: true,
    maxSlotMB: 512,
    sustainedSec: 60,
    cooldownMin: 60,
  });
  assert.deepEqual(clampedLow.notifications, {
    enabled: true,
    slotCrash: false,
    popupBlocker: true,
    streamAlert: true,
    restockWarning: false,
    updateReady: true,
    shinyCatch: true,
  });

  const clampedHigh = normalizeClientConfig({
    ramGuard: { enabled: 'yes', thresholdMB: 99999, cooldownSec: 99999 },
    watchdog: { enabled: 1, maxSlotMB: 50000, sustainedSec: 99999, cooldownMin: 99999 },
  });
  assert.deepEqual(clampedHigh.ramGuard, {
    enabled: false,
    thresholdMB: 32768,
    action: 'notify',
    cooldownSec: 3600,
  });
  assert.deepEqual(clampedHigh.watchdog, {
    enabled: false,
    maxSlotMB: 8192,
    sustainedSec: 3600,
    cooldownMin: 1440,
  });
});

test('createConfigStore.reset preserves windowBounds and streamFarm while resetting 0.4.0 fields', () => {
  withTempDir((dir) => {
    const store = createConfigStore(dir);
    store.update({
      theme: 'amber-dusk',
      motionMode: 'off',
      heroCycle: 'night',
      performanceProfile: 'ultra-eco',
      unfocusedFpsCap: 2,
      hardwareAcceleration: false,
      gridLayout: '1x2',
      gridFocusSlot: 'farm-3',
      gridPairSlots: ['farm-2', 'farm-3'],
      minimizeToTray: true,
      closeToTray: true,
      ramGuard: { enabled: true, thresholdMB: 4096, action: 'trim', cooldownSec: 120 },
      watchdog: { enabled: true, maxSlotMB: 2048, sustainedSec: 600, cooldownMin: 120 },
      notifications: { enabled: true, slotCrash: false, shinyCatch: true },
      windowBounds: { width: 1720, height: 1000, x: 80, y: 90 },
      streamFarm: {
        hideChat: false,
        maxTotalStreams: 16,
        accounts: {
          main: { twitch: { enabled: true, mode: 'lite', concurrencyCap: 3 } },
        },
      },
    });

    const reset = store.reset();
    const defaults = defaultClientConfig();
    assert.equal(reset.theme, defaults.theme);
    assert.equal(reset.motionMode, defaults.motionMode);
    assert.equal(reset.heroCycle, defaults.heroCycle);
    assert.equal(reset.performanceProfile, defaults.performanceProfile);
    assert.equal(reset.lowRamMode, defaults.lowRamMode);
    assert.equal(reset.unfocusedFpsCap, defaults.unfocusedFpsCap);
    assert.equal(reset.hardwareAcceleration, defaults.hardwareAcceleration);
    assert.equal(reset.gridLayout, defaults.gridLayout);
    assert.equal(reset.gridFocusSlot, defaults.gridFocusSlot);
    assert.deepEqual(reset.gridPairSlots, defaults.gridPairSlots);
    assert.equal(reset.minimizeToTray, defaults.minimizeToTray);
    assert.equal(reset.closeToTray, defaults.closeToTray);
    assert.deepEqual(reset.ramGuard, defaults.ramGuard);
    assert.deepEqual(reset.watchdog, defaults.watchdog);
    assert.deepEqual(reset.notifications, defaults.notifications);

    assert.deepEqual(reset.windowBounds, { width: 1720, height: 1000, x: 80, y: 90 });
    assert.equal('hideChat' in reset.streamFarm, false);
    assert.equal(reset.streamFarm.maxTotalStreams, 16);
    assert.equal(reset.streamFarm.accounts.main.twitch.enabled, true);
    assert.equal(reset.streamFarm.accounts.main.twitch.mode, 'lite');
    assert.equal(reset.streamFarm.accounts.main.twitch.concurrencyCap, 3);
  });
});

test('Grid saves, two restarts and reset preserve per-account purchases without enabling malformed preferences', () => {
  withTempDir(dir => {
    let store = createConfigStore(dir);
    const defaults = store.get();
    const rule = { itemId: 7, currency: 'gold', maxPrice: 42, qty: 6, bought: 2, enabled: true };
    const gameAutomation = Object.fromEntries(ACCOUNT_IDS.map((id, i) => [id, {
      submitted: [700 + i, -1, null], lastBuy: 2000 + i,
      chase: { enabled: 'true', target: 'bad' },
      market: { enabled: i === 1 ? true : 'false', rules: [null, { ...rule, itemId: 7 + i }] },
    }]));
    const accounts = defaults.accounts.map(account => ({ ...account, name: account.id + ' test' }));
    const initial = store.update({ gameAutomation, accounts, notifications: { enabled: 'yes' } });
    for (let i = 0; i < ACCOUNT_IDS.length; i++) {
      const saved = initial.gameAutomation[ACCOUNT_IDS[i]];
      assert.equal(saved.chase.enabled, false);
      assert.equal(saved.market.enabled, i === 1);
      assert.deepEqual(saved.market.rules, [{ ...rule, itemId: 7 + i }]);
      assert.deepEqual(saved.submitted, [700 + i]);
    }
    for (const gridLayout of ['focus', '1x2', '2x2', 'focus', '1x2']) {
      store.update({ gridLayout, gridFocusSlot: 'farm-3', gridPairSlots: ['farm-2', 'main'] });
    }
    for (let i = 0; i < 2; i++) {
      store = createConfigStore(dir);
      const saved = store.get();
      assert.equal(saved.gridLayout, '1x2');
      assert.equal(saved.gridFocusSlot, 'farm-3');
      assert.deepEqual(saved.gridPairSlots, ['farm-2', 'main']);
      assert.deepEqual(saved.gameAutomation, initial.gameAutomation);
      assert.deepEqual(saved.accounts, accounts);
      assert.equal(saved.notifications.enabled, false);
    }
    store.reset();
    const reset = createConfigStore(dir).get();
    assert.deepEqual(reset.accounts, defaults.accounts);
    assert.deepEqual(reset.gameAutomation, initial.gameAutomation);
    assert.equal(reset.gridLayout, defaults.gridLayout);
  });
});

test('createConfigStore backs up corrupt JSON files and performs atomic saves', () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, 'client-config.json');
    const corruptRaw = '{ "theme": "lookout", broken json';
    fs.writeFileSync(configPath, corruptRaw, 'utf8');

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let store;
    try {
      store = createConfigStore(dir);
    } finally {
      console.warn = origWarn;
    }

    assert.equal(warnings.length, 1);
    const files = fs.readdirSync(dir);
    const backups = files.filter((f) => f.startsWith('client-config.json.corrupt-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), corruptRaw);
    assert.deepEqual(store.get(), defaultClientConfig());

    // Mutating get() result does not mutate internal store state
    const snapshot = store.get();
    snapshot.theme = 'midnight';
    assert.equal(store.peek().theme, 'lookout');

    // Atomic save writes valid JSON and leaves no .tmp file behind
    const saved = store.update({ theme: 'pine-contrast', minimizeToTray: true });
    assert.equal(saved.theme, 'pine-contrast');
    assert.equal(saved.minimizeToTray, true);
    assert.equal(fs.existsSync(`${configPath}.tmp`), false);
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.theme, 'pine-contrast');
    assert.equal(persisted.minimizeToTray, true);
  });
});

test('notifications.popupBlocker defaults to true, rejects non-booleans, respects explicit false, and resets to true', () => {
  assert.equal(defaultClientConfig().notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({}).notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({ notifications: {} }).notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({ notifications: { popupBlocker: false } }).notifications.popupBlocker, false);
  assert.equal(normalizeClientConfig({ notifications: { popupBlocker: true } }).notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({ notifications: { popupBlocker: 'false' } }).notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({ notifications: { popupBlocker: 0 } }).notifications.popupBlocker, true);
  assert.equal(normalizeClientConfig({ notifications: { popupBlocker: null } }).notifications.popupBlocker, true);

  withTempDir((dir) => {
    const store = createConfigStore(dir);
    assert.equal(store.get().notifications.popupBlocker, true);

    const disabled = store.update({ notifications: { enabled: true, popupBlocker: false } });
    assert.equal(disabled.notifications.enabled, true);
    assert.equal(disabled.notifications.popupBlocker, false);

    // Reload from disk preserves explicit false
    const reloaded = createConfigStore(dir);
    assert.equal(reloaded.get().notifications.popupBlocker, false);

    // Reset restores default true
    const reset = reloaded.reset();
    assert.equal(reset.notifications.popupBlocker, true);
  });
});
