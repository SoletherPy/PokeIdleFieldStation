'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { planAutoRestock } = require('../electron/auto-restock');
const { createSessionSummary } = require('../electron/session-summary');

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'game-preload.js'), 'utf8');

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

// Shape of the game's /assets/items.json entries.
const BASE_ITEMS = [
  { id: 205, name: 'Revive', category: 'revive', npcPrice: 2500, revivePct: 0.5, icon: 'x.png' },
  { id: 206, name: 'Max Revive', category: 'revive', npcPrice: 9000, revivePct: 1 },
  { id: 101, name: 'Potion', category: 'heal', npcPrice: 50, healAmount: 200 },
  { id: 900, name: 'Rare Bone', category: 'loot', npcPrice: 120 },
];

test('item catalog extractor reads /assets/items.json and keeps only heal and revive items', async () => {
  const start = preloadSource.indexOf('function buildItemCatalogExtractorScript() {');
  const end = preloadSource.indexOf('\nlet catalogSyncInFlight', start);
  assert.notEqual(start, -1);
  const context = { module: { exports: {} } };
  vm.runInNewContext(`${preloadSource.slice(start, end)}\nmodule.exports = buildItemCatalogExtractorScript;`, context);

  const requested = [];
  const result = await vm.runInNewContext(context.module.exports(), {
    window: { location: { origin: 'https://pokeidle.io' } },
    fetch: async (url) => {
      requested.push(url);
      return { ok: true, json: async () => ({ items: BASE_ITEMS }) };
    },
    Set,
    Array,
    Promise,
    Error,
  });

  assert.deepEqual(requested, ['https://pokeidle.io/assets/items.json']);
  // Arrays built inside the vm sandbox have a foreign prototype; copy them first.
  assert.deepEqual([...result.items.map((item) => item.id)], [205, 206, 101]);
  assert.equal(result.items[0].category, 'revive');
  assert.equal(result.items[0].npcPrice, 2500);
  assert.equal(result.items[0].icon, undefined, 'only the fields automation needs are sent');
});

test('catalog sync retries with a capped backoff until both catalogs are stored', async () => {
  const start = preloadSource.indexOf('let catalogSyncInFlight');
  const end = preloadSource.indexOf('\nconst RESULT_CHANNEL_BY_PACKET_TYPE', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const delays = [];
  let catalogReady = false;
  const context = {
    ipcRenderer: {
      invoke: async () => ({
        species: !catalogReady,
        items: !catalogReady,
      }),
      send() {},
    },
    webFrame: { executeJavaScript: async () => ({}) },
    shouldObserveCurrentOrigin: () => true,
    buildCatalogExtractorScript: () => '',
    buildItemCatalogExtractorScript: () => '',
    setTimeout: (callback, delay) => {
      delays.push(delay);
      return delays.length;
    },
    clearTimeout() {},
  };
  vm.runInNewContext(
    `${preloadSource.slice(start, end)}\nglobalThis.runCatalogSync = ensureCatalogSynced;`,
    context,
  );

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await context.runCatalogSync();
  }
  assert.deepEqual(delays, [2000, 4000, 8000, 30_000, 30_000]);

  catalogReady = true;
  const scheduled = delays.length;
  await context.runCatalogSync();
  assert.equal(delays.length, scheduled, 'a successful sync stops scheduling retries');
});

test('slot item catalogs merge the base catalog with welcome items, welcome winning by id', () => {
  const sharedItemCatalog = { revision: 1, items: BASE_ITEMS.slice(0, 3) };
  const { sandbox } = runMainFunction(
    'function mergeItemCatalogs(',
    '\nfunction partitionNameForSlot(',
    { sharedItemCatalog },
  );
  const runtime = {
    welcome: {
      worldRules: {
        ownItemCatalog: [
          { id: 206, name: 'Max Revive', category: 'revive', npcPrice: 5000, revivePct: 1 },
          { id: 70000, name: 'Boss Token', category: 'key-item', npcPrice: 0 },
        ],
      },
    },
  };
  sandbox.refreshSlotItemCatalog(runtime);
  const rules = runtime.welcome.worldRules;

  assert.deepEqual([...rules.itemCatalog.map((item) => item.id)].sort((a, b) => a - b), [101, 205, 206, 70000]);
  assert.equal(rules.itemCatalog.find((item) => item.id === 206).npcPrice, 5000);
  assert.equal(rules.itemPrices[205], 2500);
  assert.equal(rules.itemPrices[101], 50);
  assert.equal(rules.baseItemCatalogLoaded, true);

  const plan = planAutoRestock({
    player: { gold: 10_000, items: {}, balls: {}, pokemons: [] },
    itemCatalog: rules.itemCatalog,
    refillPotions: false,
    refillPokeballs: false,
    refillRevives: false,
    ensureBasicRevive: true,
  });
  assert.deepEqual(plan.orders, [{ t: 'shop.buy', kind: 'item', id: 205, qty: 1 }]);
});

test('refreshing a slot catalog reconciles session spending', () => {
  const sharedItemCatalog = { revision: 1, items: BASE_ITEMS.slice(0, 3) };
  const { sandbox } = runMainFunction(
    'function mergeItemCatalogs(',
    '\nfunction partitionNameForSlot(',
    { sharedItemCatalog },
  );
  const sessionSummary = createSessionSummary();
  sessionSummary.start(1_000);
  sessionSummary.recordEvents([{ k: 'cura', itemId: 101 }]);
  const runtime = {
    sessionSummary,
    welcome: {
      worldRules: {
        ownItemCatalog: [],
      },
    },
  };

  assert.equal(sessionSummary.snapshot(2_000).netProfit, null);
  sandbox.refreshSlotItemCatalog(runtime);
  assert.equal(sessionSummary.snapshot(2_000).spent, 50);
  assert.equal(sessionSummary.snapshot(2_000).spendComplete, true);
  assert.equal(sessionSummary.snapshot(2_000).netProfit, -50);
});

function loadApplyAutoRestock(worldRules) {
  const warnings = [];
  const catalogRequests = [];
  const { fn } = runMainFunction('async function applyAutoRestock(', '\nfunction handleAutomationPacketResult(', {
    planAutoRestock: () => ({ orders: [], automationPacket: { t: 'auto.set' }, pokemon: null, revive: null }),
    isOfficialPokeIdleUrl: () => true,
    clearAutoRestockTimer: () => {},
    dispatchNextAutoRestockPacket: () => {},
    requestCatalogExtraction: (runtime) => catalogRequests.push(runtime),
    console: { warn: (message) => warnings.push(message) },
  });
  const runtime = {
    autoRestock: {
      enabled: { refillPotions: false, refillPokeballs: false, refillRevives: false },
      pending: null,
      lastAttemptSignature: null,
      lastWarning: null,
    },
    player: { items: {}, gold: 100 },
    welcome: { worldRules },
    view: { webContents: { isDestroyed: () => false, getURL: () => 'https://pokeidle.io/app' } },
    status: 'running',
    sessionSummary: { snapshot: () => ({}) },
  };
  return {
    apply: () => fn('farm-1', runtime),
    runtime,
    warnings,
    catalogRequests,
  };
}

test('Auto Restock waits for the base item catalog and asks the view to extract it again', async () => {
  const harness = loadApplyAutoRestock({ itemCatalog: [], ballCatalog: [], baseItemCatalogLoaded: false });
  assert.equal((await harness.apply()).status, 'queued');
  assert.equal(harness.warnings.length, 0);
  assert.equal(harness.catalogRequests.length, 1);
});

test('Auto Restock reports a genuinely missing Revive only once and requests a catalog refresh', async () => {
  const harness = loadApplyAutoRestock({ itemCatalog: [], ballCatalog: [], baseItemCatalogLoaded: true });
  for (let i = 0; i < 5; i += 1) {
    harness.runtime.autoRestock.lastAttemptSignature = null;
    harness.runtime.player = { ...harness.runtime.player, gold: 100 + i };
    assert.equal((await harness.apply()).status, 'missing-basic-revive');
  }
  assert.equal(harness.warnings.length, 1);
  assert.equal(harness.catalogRequests.length, 5);
});
