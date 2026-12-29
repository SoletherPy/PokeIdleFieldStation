'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { harness, mainFrameEvent, viewOf, startSlot, sendPacket } = require('./session-harness.cjs');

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

test('a same-scene field refresh preserves the throw and drops queued bodies no longer on the ground', async t => {
  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, slotId, { t: 'welcome', estado: { ...PLAYER, balls: { 1: 15 } }, ballCatalog: [{ id: 1 }] });
  await harness.invoke('client:set-auto-capture', { slotId, enabled: true });
  const throws = () => wc.sent.filter(m => m.channel === 'game:ball-throw').map(m => m.payload);
  const snapshot = (sl, mobs) => sendPacket(wc, slotId, { t: 'campo.init', slug: 'low', sl, mobs });
  const first = { s: 7, n: 'First', x: true, xr: 25000 };
  const removed = { s: 8, x: true };
  const standing = { s: 9, x: true };
  snapshot(3, [first, removed, standing]);
  const requestId = throws()[0].requestId;
  snapshot(3, [first, { s: 9 }, { s: 10, x: true }]);
  t.mock.timers.tick(200);
  assert.deepEqual(throws().map(r => r.slot), [7, 10]);
  harness.ipc.on.get('game:ball-throw-result')(mainFrameEvent(wc), { slotId, requestId, sent: true });
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', s: 7 }] });
  snapshot(3, [first]);
  const stats = (await sessionOf(slotId)).autoCapture;
  assert.equal(stats.bodies, 4);
  assert.equal(stats.thrown, 1);
  assert.equal(stats.missed, 2);
  assert.equal(throws().length, 2);
  snapshot(4, [first]);
  assert.deepEqual(throws().map(r => r.slot), [7, 10, 7], 'a new scene can reuse the same slot');
});

test('capture honours removedSlots deltas and ignores malformed field lists', async t => {
  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, slotId, { t: 'welcome', estado: { ...PLAYER, balls: { 1: 15 } }, ballCatalog: [{ id: 1 }] });
  await harness.invoke('client:set-auto-capture', { slotId, enabled: true });
  const send = packet => sendPacket(wc, slotId, { t: 'campo', ...packet });
  send({ t: 'campo.init', slug: 'low', mobs: [{ s: 7, x: true }, { s: 8, x: true }] });
  const warn = t.mock.method(console, 'warn', () => {});
  send({ removedSlots: {}, mobs: [{ s: 9, x: true }] });
  assert.equal(warn.mock.callCount(), 1);
  send({ removedSlots: [8] });
  t.mock.timers.tick(200);
  assert.deepEqual(wc.sent.filter(m => m.channel === 'game:ball-throw').map(m => m.payload.slot), [7]);
});

test('capture dispatch keeps several throws in flight, settles vanished bodies and retries rejected throws', async (t) => {
  const slotId = 'farm-3';
  const wc = await startSlot(slotId);
  t.after(() => harness.invoke('client:slot-action', { slotId, action: 'hibernate' }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, slotId, { t: 'welcome', estado: { ...PLAYER, balls: { 1: 15 } }, ballCatalog: [{ id: 1 }] });
  await harness.invoke('client:set-auto-capture', { slotId, enabled: true });
  const throws = () => wc.sent.filter(message => message.channel === 'game:ball-throw').map(message => message.payload);
  const slots = () => throws().map(request => request.slot);
  const acceptThrow = (request) => harness.ipc.on.get('game:ball-throw-result')(
    mainFrameEvent(wc),
    { slotId, requestId: request.requestId, sent: true },
  );

  // The body about to vanish goes first; throws are spaced and capped at eight in flight.
  sendPacket(wc, slotId, {
    t: 'campo.init',
    mobs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(s => ({ s, x: true, xr: s === 4 ? 10 : 30000 })),
  });
  assert.deepEqual(slots(), [4]);
  for (let i = 0; i < 7; i += 1) t.mock.timers.tick(60);
  assert.deepEqual(slots(), [4, 1, 2, 3, 5, 6, 7, 8]);
  t.mock.timers.tick(60);
  assert.equal(throws().length, 8, 'no more than eight throws in flight');
  throws().forEach(acceptThrow);

  // Body 2 leaves the ground after its throw (settled), body 9 gets up untried, body 11 falls.
  sendPacket(wc, slotId, { t: 'campo', fora: [2], mobs: [{ s: 9, x: false }, { s: 11, x: true }] });
  assert.deepEqual(slots(), [4, 1, 2, 3, 5, 6, 7, 8, 10]);

  // A battle event in either format confirms a throw and frees its place.
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ k: 'bola', s: 1 }] });
  t.mock.timers.tick(60);
  assert.deepEqual(slots(), [4, 1, 2, 3, 5, 6, 7, 8, 10, 11]);
  acceptThrow(throws()[8]);
  sendPacket(wc, slotId, { t: 'batalha', ev: [{ t: 'bola', slot: 10 }] });

  // A rejected socket write is retried with a new request.
  const rejected = throws().at(-1);
  harness.ipc.on.get('game:ball-throw-result')(mainFrameEvent(wc), { slotId, requestId: rejected.requestId, sent: false });
  t.mock.timers.tick(250);
  assert.equal(throws().at(-1).slot, 11);
  assert.notEqual(throws().at(-1).requestId, rejected.requestId);

  const state = await harness.invoke('client:get-state');
  assert.equal(state.slots[slotId].autoCapture.bodies, 11);
  assert.equal(state.slots[slotId].autoCapture.missed, 1, 'body 9 got up before its turn');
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

test('market IPC restores the session book without adding catalog prices to general broadcasts', async (t) => {
  const id = 'farm-3';
  const wc = await startSlot(id);
  const win = harness.windows[0];
  const wasVisible = win.isVisible();
  win.show();
  t.after(async () => {
    await harness.invoke('client:set-view-mode', 'dashboard');
    if (!wasVisible) win.hide();
  });
  const welcome = { t: 'welcome', hunts: [], estado: PLAYER, mercado: { catalogo: [
    { id: 70011, nome: 'Key Fragment' }, { id: 23, nome: 'Cocoon Stone' },
  ] } };
  sendPacket(wc, id, welcome);
  const state = await harness.invoke('client:set-view-mode', 'market');
  const { welcomeRevision } = state.slots[id];
  const selection = { slotId: id, welcomeRevision, itemId: 70011, currency: 'gold' };
  const catalog = await harness.invoke('client:get-market-items', id, welcomeRevision);
  assert.deepEqual(catalog, [[70011, 'Key Fragment'], [23, 'Cocoon Stone']]);
  const initial = await harness.invoke('client:watch-market', selection);
  assert.equal(initial.book.levels, null);
  const marketPackets = () => wc.sent.filter(entry => entry.payload?.packet?.t?.startsWith('market.'));
  assert.equal(marketPackets().at(-1).payload.packet.t, 'market.atualizar');
  const before = win.webContents.sent.length;
  sendPacket(wc, id, { t: 'market', aba: 'itens', resumo: { 70011: { minGold: 50 } } });
  sendPacket(wc, id, {
    t: 'market', aba: 'item', itemId: 70011, moeda: 'gold',
    linhas: [{ tipo: 'item', itemId: 70011, id: 23, moeda: 'gold', qtd: 6, preco: 50, vendedorId: 9 }],
  });
  await new Promise(resolve => setTimeout(resolve, 75));
  const pushes = win.webContents.sent.slice(before).filter(entry => entry.channel === 'client:market-changed');
  assert.equal(pushes.length, 1);
  const { book } = pushes[0].payload;
  assert.deepEqual(book.levels, [{ price: 50, units: 6, held: 0 }]);
  assert.equal(Object.hasOwn(await sessionOf(id), 'marketBook'), false);
  await harness.invoke('client:set-view-mode', 'dashboard');
  assert.equal(await harness.invoke('client:watch-market', selection), undefined);
  await harness.invoke('client:set-view-mode', 'market');
  const cached = await harness.invoke('client:watch-market', {
    ...selection, summaryRevision: book.summaryRevision,
  });
  assert.deepEqual(cached.book.levels, book.levels);
  assert.equal(cached.book.summary, undefined);
  assert.equal(marketPackets().length, 1);
  sendPacket(wc, id, welcome);
  assert.equal(await harness.invoke('client:watch-market', selection), undefined);
  assert.deepEqual(await harness.invoke('client:get-market-items', id, welcomeRevision), []);
  const fresh = await harness.invoke('client:watch-market', {
    ...selection, welcomeRevision: (await sessionOf(id)).welcomeRevision,
  });
  assert.equal(fresh.book.levels, null);
  assert.deepEqual(fresh.book.summary, {});
});

test('Grid restores hidden panes without resizing identical bounds and still resizes after viewport changes', async t => {
  const { config, viewMode } = await harness.invoke('client:get-state');
  const layout = gridLayout => harness.invoke('client:set-grid-layout', { gridLayout });
  const viewport = width => harness.invoke('client:set-viewport-bounds', { x: 90, y: 120, width, height: 600 });
  const pane = 'farm-3';
  await startSlot(pane);
  const view = viewOf(pane);
  const bounds = [], visibility = [];
  view.setBounds = value => bounds.push(value);
  view.setVisible = value => visibility.push(value);
  t.after(async () => {
    await harness.invoke('client:set-overlay-open', false);
    await harness.invoke('client:set-view-mode', viewMode);
    await harness.invoke('client:set-viewport-bounds', null);
    await harness.invoke('client:set-grid-layout', { gridLayout: config.gridLayout, gridPairSlots: config.gridPairSlots });
    await harness.invoke('client:slot-action', { slotId: pane, action: 'hibernate' });
  });
  await viewport(1000);
  await harness.invoke('client:set-grid-layout', { gridLayout: '2x2', gridPairSlots: ['main', 'farm-1'] });
  await harness.invoke('client:set-view-mode', 'grid');
  await layout('1x2');
  await layout('2x2');
  await harness.invoke('client:set-overlay-open', true);
  await harness.invoke('client:set-overlay-open', false);
  await viewport(1000);
  assert.deepEqual(visibility, [true, false, true, false, true]);
  assert.equal(bounds.length, 1, JSON.stringify(bounds));
  await layout('1x2');
  await viewport(900);
  await layout('2x2');
  assert.equal(bounds.length, 2);
  assert.ok(bounds[1].width < bounds[0].width);
});

test('Grid hides panes immediately and avoids detaching and changing game policies during quick pair switches', async t => {
  const { config, viewMode } = await harness.invoke('client:get-state');
  const select = gridLayout => harness.invoke('client:set-grid-layout', { gridLayout });
  const pane = 'farm-3';
  const wc = await startSlot(pane);
  const view = viewOf(pane);
  const content = harness.windows[0].contentView;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(harness.windows[0], 'isVisible', () => true);
  t.mock.method(harness.windows[0], 'isMinimized', () => false);
  t.mock.method(harness.windows[0], 'isFocused', () => true);
  const changes = [];
  const throttle = [];
  t.mock.method(wc, 'setBackgroundThrottling', enabled => throttle.push(enabled));
  t.mock.method(view, 'setVisible', visible => changes.push(visible));
  t.mock.method(content, 'removeChildView', child => { if (child === view) changes.push('remove'); });
  t.mock.method(content, 'addChildView', child => { if (child === view) changes.push('add'); });
  t.after(async () => {
    await harness.invoke('client:set-overlay-open', false);
    await harness.invoke('client:set-view-mode', viewMode);
    await harness.invoke('client:set-viewport-bounds', null);
    await harness.invoke('client:set-grid-layout', { gridLayout: config.gridLayout, gridPairSlots: config.gridPairSlots });
    await harness.invoke('client:slot-action', { slotId: pane, action: 'hibernate' });
  });
  await harness.invoke('client:set-viewport-bounds', { x: 90, y: 120, width: 1000, height: 600 });
  await harness.invoke('client:set-grid-layout', { gridLayout: 'focus', gridPairSlots: ['main', 'farm-1'] });
  await harness.invoke('client:set-view-mode', 'grid');
  changes.length = 0;
  const policies = () => wc.sent.filter(m => ['client:hidden-state', 'client:performance-policy'].includes(m.channel)).length;
  const before = policies();
  await select('1x2');
  assert.deepEqual(changes, [false]);
  assert.deepEqual(throttle, [false], 'Keep the renderer active before hiding its native view');
  t.mock.timers.tick(100);
  await select('2x2');
  t.mock.timers.tick(250);
  assert.deepEqual(changes, [false, true]);
  assert.deepEqual(throttle, [false, true], 'Restore the profile when the pane is back');
  assert.equal(policies(), before);
  await select('1x2');
  await harness.invoke('client:set-overlay-open', true);
  assert.deepEqual(changes.slice(-2), [false, 'remove']);
  assert.deepEqual(throttle.slice(2), [false, true], 'An overlay ends the wait for panes outside the pair');
  await harness.invoke('client:set-overlay-open', false);
  await select('focus');
  assert.deepEqual(changes.slice(-2), ['add', true]);
  changes.length = 0;
  throttle.length = 0;
  const restored = policies();
  await select('1x2');
  t.mock.timers.tick(249);
  assert.deepEqual(changes, [false]);
  assert.deepEqual(throttle, [false]);
  assert.equal(policies(), restored);
  t.mock.timers.tick(1);
  assert.deepEqual(changes, [false, 'remove']);
  assert.deepEqual(throttle, [false, true], 'Settled pairs restore background savings');
  assert.equal(policies(), restored + 2);
  await select('2x2');
  assert.deepEqual(changes, [false, 'remove', 'add', true]);
  assert.equal(policies(), restored + 4);
  changes.length = 0;
  await select('1x2');
  await harness.invoke('client:slot-action', { slotId: pane, action: 'hibernate' });
  t.mock.timers.tick(300);
  assert.deepEqual(changes, [false, 'remove']);
});

test('Grid dialogs detach at once and delay power savings only for a brief return', async t => {
  const { config, viewMode } = await harness.invoke('client:get-state');
  const pane = 'farm-3';
  const wc = await startSlot(pane);
  const view = viewOf(pane);
  const win = harness.windows[0];
  const overlay = open => harness.invoke('client:set-overlay-open', open);
  t.mock.method(win, 'isVisible', () => true);
  t.mock.method(win, 'isFocused', () => true);
  t.mock.method(win, 'isMinimized', () => false);
  t.after(async () => {
    await overlay(false);
    await harness.invoke('client:set-view-mode', viewMode);
    await harness.invoke('client:set-viewport-bounds', null);
    await harness.invoke('client:set-grid-layout', { gridLayout: config.gridLayout });
    await harness.invoke('client:slot-action', { slotId: pane, action: 'hibernate' });
  });
  await harness.invoke('client:set-viewport-bounds', { x: 90, y: 120, width: 1000, height: 600 });
  await harness.invoke('client:set-grid-layout', { gridLayout: '2x2' });
  await harness.invoke('client:set-view-mode', 'grid');
  const changes = [];
  t.mock.method(win.contentView, 'removeChildView', child => { if (child === view) changes.push('remove'); });
  t.mock.method(win.contentView, 'addChildView', child => { if (child === view) changes.push('add'); });
  t.mock.method(wc, 'setBackgroundThrottling', enabled => changes.push(enabled));
  const hidden = () => wc.sent.filter(m => m.channel === 'client:hidden-state').map(m => m.payload);
  const gamePolicies = () => wc.sent.filter(m => m.channel === 'client:performance-policy').length;
  const initialPolicies = gamePolicies();
  const before = hidden();
  await overlay(true);
  assert.deepEqual(changes, [false, 'remove']);
  await overlay(false);
  // Let all four real pane timers reach their deadline together. The pair
  // test above exercises the 249/250 ms boundary with a simulated clock.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(changes, [false, 'remove', 'add', true]);
  assert.deepEqual(hidden(), before);
  changes.length = 0;
  await overlay(true);
  await overlay(true);
  assert.deepEqual(changes, [false, 'remove']);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(changes, [false, 'remove', true]);
  assert.deepEqual(hidden(), [...before, true]);
  await overlay(false);
  assert.deepEqual(changes.slice(-1), ['add']);
  assert.deepEqual(hidden(), [...before, true, false]);
  assert.equal(gamePolicies(), initialPolicies, 'An overlay must not toggle the game’s Ultra setting');
  await overlay(true);
  await harness.invoke('client:set-view-mode', 'dashboard');
  assert.equal(gamePolicies(), initialPolicies + 1, 'Leaving Grid while covered restores the background policy');
});

test('Grid ignores repeated selections and persists each genuine layout, pair or focus change', async t => {
  const { createConfigStore } = require('../electron/config-store');
  const select = options => harness.invoke('client:set-grid-layout', options);
  const read = () => createConfigStore(process.env.POKEIDLE_DATA_DIR).get();
  const { config } = await harness.invoke('client:get-state');
  const keys = ['gridLayout', 'gridFocusSlot', 'gridPairSlots'];
  t.after(() => select(Object.fromEntries(keys.map(key => [key, config[key]]))));
  for (const patch of [
    { gridLayout: '1x2', gridPairSlots: ['farm-2', 'farm-3'] },
    { gridPairSlots: ['farm-3', 'farm-2'] }, { gridLayout: '2x2' },
    { gridLayout: 'focus', gridFocusSlot: 'farm-3' }, { gridFocusSlot: 'main' },
  ]) {
    const changed = await select(patch);
    for (const key of keys) assert.deepEqual(read()[key], changed.config[key]);
    for (const key of Object.keys(patch)) assert.deepEqual(changed.config[key], patch[key]);
    const repeat = await select(structuredClone(patch));
    assert.equal(repeat.configRevision, changed.configRevision, 'Redundant preferences write');
  }
});

test('Market and restock cannot spend the same gold across overlapping accounts and delayed stock', async t => {
  const ids = ['farm-1', 'farm-3'];
  const pages = await Promise.all(ids.map(startSlot));
  const original = (await harness.invoke('client:get-state')).config.gameAutomation;
  const save = async (slotId, options) => {
    const state = await harness.invoke('client:get-state');
    const { connected, welcomeRevision } = state.slots[slotId];
    return harness.invoke('client:set-game-automation', {
      slotId, kind: 'market', options: { ...options, expected: state.config.gameAutomation[slotId].market,
        connected, welcomeRevision },
    });
  };
  t.after(async () => {
    for (const id of ids) {
      await save(id, { stop: true });
      await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
      await save(id, original[id].market);
    }
  });
  // The slot can still be inside the five-second read cooldown from a preview.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() + 6000 });
  const buys = wc => wc.sent.filter(m => m.payload?.packet?.t === 'market.comprar');
  const send = (i, packet) => sendPacket(pages[i], ids[i], packet);
  const state = (i, estado) => send(i, { t: 'estado', estado });
  const answer = (i, id) => send(i, {
    t: 'market', aba: 'item', itemId: 70011, moeda: 'gold',
    linhas: [{ tipo: 'item', itemId: 70011, id, moeda: 'gold', qtd: 2, preco: 100, vendedorId: 9 }],
  });
  for (const [i, id] of ids.entries()) {
    send(i, { t: 'welcome', itensNossos: [REVIVE], mercado: { catalogo: [{ id: 70011, nome: 'Key Fragment' }] },
      estado: { ...PLAYER, id: i + 1, items: { [REVIVE.id]: i }, gold: 100 } });
    await save(id, { enabled: true, rules: [
      { itemId: 70011, currency: 'gold', maxPrice: 100, qty: 2, bought: 0, enabled: true },
    ] });
    assert.ok(pages[i].sent.some(m => m.payload?.packet?.t === 'market.item'));
    answer(i, 92211 + i);
  }
  assert.deepEqual(pages.map(wc => buyRequests(wc).length), [1, 0]);
  // The first shop order owns all available gold. The peer may still buy.
  assert.deepEqual(pages.map(wc => buys(wc).length), [0, 1]);
  state(1, { items: {} });
  assert.equal(buyRequests(pages[1]).length, 0, 'pending Market purchase owns the peer wallet');
  send(1, { t: 'batalha', ev: [{ k: 'marketComprado', id: 92212, qtd: 1 }] });
  t.mock.timers.tick(1000);
  state(1, { gold: 100, items: { 70011: 1 } });
  assert.equal(buyRequests(pages[1]).length, 0, 'unchanged gold did not settle the receipt');
  state(1, { gold: 0 });
  state(1, { gold: 100 });
  assert.equal(buyRequests(pages[1]).length, 1, 'newly earned gold is available');

  const first = buyRequests(pages[0])[0].payload;
  harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(pages[0]), {
    requestId: first.requestId, sent: true, packetType: 'shop.buy', slotId: ids[0],
  });
  state(0, { items: { [REVIVE.id]: 1 } });
  t.mock.timers.tick(5000);
  answer(0, 92214);
  assert.equal(buys(pages[0]).length, 0, 'shop delivery preceded wallet debit');
  state(0, { gold: 0 });
  state(0, { gold: 100 });
  t.mock.timers.tick(5000);
  answer(0, 92215);
  assert.equal(buys(pages[0]).at(-1)?.payload.packet.id, 92215);
  const retired = pages[0].revision;
  send(0, { t: 'welcome', estado: { ...PLAYER, items: { [REVIVE.id]: 1 } } });
  sendPacket(pages[0], ids[0], { t: 'batalha', ev: [{ k: 'marketComprado', id: 92215 }] }, retired);
  const final = (await harness.invoke('client:get-state')).config.gameAutomation;
  assert.equal(final[ids[0]].market.enabled, false);
  assert.equal(final[ids[0]].market.rules[0].bought, 0);
  assert.equal(final[ids[1]].market.rules[0].bought, 1);
});

test('one wallet debit cannot release both the Market and the shop reservation', async t => {
  const id = 'farm-2';
  const wc = await startSlot(id);
  const send = packet => sendPacket(wc, id, packet);
  const save = async options => {
    const state = await harness.invoke('client:get-state');
    const { connected, welcomeRevision } = state.slots[id];
    return harness.invoke('client:set-game-automation', {
      slotId: id, kind: 'market', options: { ...options, expected: state.config.gameAutomation[id].market,
        connected, welcomeRevision },
    });
  };
  const original = (await harness.invoke('client:get-state')).config.gameAutomation[id].market;
  t.after(async () => {
    await save({ stop: true });
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    await save(original);
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() + 6000 });
  const answer = listing => send({
    t: 'market', aba: 'item', itemId: 70011, moeda: 'gold',
    linhas: [{ tipo: 'item', itemId: 70011, id: listing, moeda: 'gold', qtd: 1, preco: 100, vendedorId: 9 }],
  });
  const buys = () => wc.sent.filter(m => m.payload?.packet?.t === 'market.comprar').map(m => m.payload.packet.id);
  send({ t: 'welcome', itensNossos: [REVIVE], mercado: { catalogo: [{ id: 70011, nome: 'Key Fragment' }] },
    estado: { ...PLAYER, id: 1, items: { [REVIVE.id]: 1 }, gold: 200 } });
  await save({ enabled: true, rules: [
    { itemId: 70011, currency: 'gold', maxPrice: 100, qty: 2, bought: 0, enabled: true },
  ] });
  answer(93211);
  send({ t: 'batalha', ev: [{ k: 'marketComprado', id: 93211, qtd: 1 }] });
  t.mock.timers.tick(1000);
  send({ t: 'estado', estado: { gold: 200, items: { 70011: 1 } } });
  const shop = buyRequests(wc)[0].payload;
  harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(wc), {
    requestId: shop.requestId, sent: true, packetType: 'shop.buy', slotId: id,
  });
  send({ t: 'estado', estado: { gold: 100, items: { 70011: 1, [REVIVE.id]: 1 } } });
  t.mock.timers.tick(15000);
  answer(93212);
  assert.deepEqual(buys(), [93211], 'one debit cannot settle two purchases');
  send({ t: 'estado', estado: { gold: 0 } });
  send({ t: 'estado', estado: { gold: 100 } });
  t.mock.timers.tick(5000);
  answer(93213);
  assert.deepEqual(buys(), [93211, 93213]);
});

test('a stale Market editor cannot undo a fill or a pause and can still stop the current rules', async (t) => {
  const slotId = 'farm-3';
  await startSlot(slotId);
  const { welcomeRevision, connected } = await sessionOf(slotId);
  const read = async () => (await harness.invoke('client:get-state')).config.gameAutomation[slotId].market;
  const save = (expected, options) => harness.invoke('client:set-game-automation', {
    slotId, kind: 'market', options: { ...options, expected, welcomeRevision, connected },
  });
  const original = await read();
  t.after(async () => { await save(await read(), original); });
  const rule = { itemId: 70011, currency: 'gold', maxPrice: 55, qty: 6, bought: 1, enabled: true };
  const early = { enabled: true, rules: [rule] };
  const latest = { enabled: true, rules: [{ ...rule, bought: 4 }] };
  await save(original, early);
  await save(early, latest);
  assert.deepEqual(await read(), latest);
  const conflict = await save(early, { enabled: true, rules: [{ ...rule, maxPrice: 100 }] });
  assert.deepEqual(await read(), latest);
  assert.equal(conflict.marketConflict, true);
  await save(early, { ...early, enabled: false, stop: true });
  assert.deepEqual(await read(), { ...latest, enabled: false });
  await save(latest, early);
  assert.deepEqual(await read(), { ...latest, enabled: false });
});

test('a pending Market edit cannot arm a reconnected slot with identical rules', async t => {
  const id = 'farm-3';
  const other = 'farm-1';
  const wc = await startSlot(id);
  const peer = await startSlot(other);
  const welcome = { t: 'welcome', estado: PLAYER };
  sendPacket(wc, id, welcome);
  sendPacket(peer, other, welcome);
  const editor = await harness.invoke('client:get-state');
  const read = state => state.config.gameAutomation[id].market;
  const save = (state, options) => {
    const { connected, welcomeRevision } = state.slots[id];
    return harness.invoke('client:set-game-automation', {
      slotId: id, kind: 'market', options: { ...options, expected: read(state), connected, welcomeRevision },
    });
  };
  t.after(async () => { await save(await harness.invoke('client:get-state'), read(editor)); });
  const edit = { enabled: true, rules: [
    { itemId: 70011, currency: 'gold', maxPrice: 55, qty: 6, bought: 1, enabled: true },
  ] };
  sendPacket(peer, other, welcome);
  const saved = await save(editor, { ...edit, enabled: false });
  assert.equal(read(saved).rules[0].bought, 1, 'Another account reconnect must not block this save');
  sendPacket(wc, id, welcome);
  const conflict = await save(saved, edit);
  assert.equal(conflict.marketConflict, true);
  assert.deepEqual(read(conflict), read(saved));
  assert.deepEqual(conflict.config.gameAutomation[other], editor.config.gameAutomation[other]);
  const armed = await save(conflict, edit);
  assert.equal(read(armed).enabled, true);
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal((await save(armed, edit)).marketConflict, true);
  const stopped = await save(editor, { stop: true });
  assert.deepEqual(read(stopped), read(saved));
});

test('only the current validated welcome admits deltas, battles and close events', async t => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  t.after(() => harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' }));
  const close = socketRevision => harness.ipc.on.get('game:disconnected')(mainFrameEvent(wc), { slotId: id, socketRevision });
  const welcome = { t: 'welcome', estado: { ...PLAYER, xp: 100 } };
  sendPacket(wc, id, welcome);
  const old = wc.revision;
  sendPacket(wc, id, welcome);
  close(old);
  sendPacket(wc, id, { t: 'estado', estado: { xp: 999 } }, old);
  sendPacket(wc, id, KILL, old);
  assert.equal((await sessionOf(id)).trainerXp, 100);
  assert.equal((await sessionOf(id)).sessionSummary.defeats, 0);
  sendPacket(wc, id, { t: 'welcome', estado: { pokemons: [null] } });
  sendPacket(wc, id, { t: 'estado', estado: { full: true, ...PLAYER, xp: 222 } });
  assert.equal((await sessionOf(id)).trainerXp, null);
  sendPacket(wc, id, welcome);
  close(wc.revision);
  sendPacket(wc, id, KILL);
  sendPacket(wc, id, { t: 'campo.init', slug: 'old' });
  const closed = await sessionOf(id);
  assert.equal(closed.connected, false);
  assert.equal(closed.sessionSummary.defeats, 0);
  assert.equal(closed.currentZone, null);
});

test('session totals reconcile missing ball prices on welcome without another battle', async t => {
  const id = 'farm-2';
  const wc = await startSlot(id);
  t.after(() => harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' }));
  const welcome = { t: 'welcome', estado: PLAYER };
  sendPacket(wc, id, welcome);
  sendPacket(wc, id, { t: 'batalha', ev: [...KILL.ev, { k: 'bola', ballId: 7 }, { k: 'bola', ballId: 7 }] });
  const original = (await sessionOf(id)).sessionSummary;
  assert.equal(original.netProfit, null);
  const priced = { ...welcome, catalogoBolas: [{ id: 7, priceGold: 9 }] };
  for (const packet of [priced, priced]) {
    sendPacket(wc, id, packet);
    const summary = (await sessionOf(id)).sessionSummary;
    assert.equal(summary.startedAt, original.startedAt);
    assert.equal(summary.spent, 18);
    assert.equal(summary.netProfit, -15);
    assert.equal(summary.defeats, 1);
  }
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  sendPacket(wc, id, priced);
  assert.equal((await sessionOf(id)).sessionSummary.netProfit, 0);
});

test('a partial catalog keeps throws unpriced across navigation until the same page receives prices', async t => {
  const id = 'farm-2';
  const wc = await startSlot(id);
  t.after(async () => {
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    await harness.invoke('client:set-view-mode', 'dashboard');
  });
  const welcome = { t: 'welcome', estado: PLAYER };
  const ball = { id: 7, compravel: true };
  sendPacket(wc, id, { ...welcome, catalogoBolas: [ball] });
  sendPacket(wc, id, { t: 'batalha', ev: [...KILL.ev, { k: 'bola', ballId: 7 }, { k: 'bola', ballId: 8 }] });
  const summary = async () => (await sessionOf(id)).sessionSummary;
  const first = await summary();
  for (const view of ['grid', id, 'market', 'dashboard']) {
    await harness.invoke('client:set-view-mode', view);
    const current = await summary();
    assert.equal(current.startedAt, first.startedAt);
    assert.ok(current.elapsedMs >= first.elapsedMs);
    assert.equal(current.defeats, 1);
    assert.equal(current.trainerXp, 10);
  }
  sendPacket(wc, id, { ...welcome, catalogoBolas: [ball, { id: 8, purchasable: true, priceGold: null }] });
  const partial = await summary();
  assert.equal(partial.netProfit, null, 'an incomplete catalog cannot settle a throw at zero');
  const priced = { ...welcome, catalogoBolas: [{ ...ball, priceGold: 9 }, { id: 8, priceGold: 2 }] };
  for (const packet of [priced, priced]) {
    sendPacket(wc, id, packet);
    const current = await summary();
    assert.deepEqual([current.startedAt, current.spent, current.netProfit], [first.startedAt, 11, -8]);
  }
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(await summary(), null);
  sendPacket(wc, id, priced);
  assert.equal((await summary()).spent, 0);
});

test('active XP keeps its target across partial updates, switches and reconnects', async t => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  t.after(() => harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' }));
  const read = async () => {
    const { trainerXp, activePokemon: pk } = await sessionOf(id);
    return pk && [pk.name, pk.xp, pk.xpToNextLevel, trainerXp];
  };
  const patch = estado => sendPacket(wc, id, { t: 'estado', estado });
  const partner = { ...PLAYER.pokemons[0], name: 'Brook', xp: 33, xpProximo: 90 };
  sendPacket(wc, id, { t: 'welcome', estado: { ...PLAYER, xp: 5, pokemons: [
    partner, { ...partner, id: 2, name: 'Peak', xp: 1 },
  ] } });
  patch({ pkMud: [{ id: '1', xp: 35 }, { id: 2, xp: 60 }] });
  assert.deepEqual(await read(), ['Brook', 35, 90, 5]);
  patch({ updatedPokemons: [{ id: 1, xp: 0, xpProximo: 150 }] });
  patch({ xp: 10, pkMud: [{ id: 1, level: 41 }] });
  assert.deepEqual(await read(), ['Brook', 0, 150, 10]);
  patch({ activeId: '2' });
  assert.deepEqual(await read(), ['Peak', 60, 90, 10]);
  patch({ pkFora: [2] });
  assert.equal(await read(), null);
  patch({ pokemons: [{ id: 2, name: 'New', xp: null, xpProximo: '' }] });
  assert.deepEqual(await read(), ['New', null, null, 10]);
  sendPacket(wc, id, { t: 'welcome', estado: { ...PLAYER, xp: 0, pokemons: [{ id: 1, name: 'Fresh' }] } });
  assert.deepEqual(await read(), ['Fresh', null, null, 0]);
});

test('session XP keeps separate level thresholds through deltas, switches and reconnects', async t => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  t.after(() => harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' }));
  const read = async () => {
    const slot = await sessionOf(id);
    const pk = slot.activePokemon;
    return [slot.trainerXpAtLevelStart, slot.trainerXp, slot.trainerXpToNextLevel,
      pk.xpAtLevelStart, pk.xp, pk.xpToNextLevel];
  };
  const patch = estado => sendPacket(wc, id, { t: 'estado', estado });
  sendPacket(wc, id, { t: 'welcome', estado: {
    ...PLAYER, xpNivel: '1000000', xp: 1000250, xpProximo: 1001000, activeId: 1,
    pokemons: [
      { id: 1, xpNivel: 900000, xp: 900120, xpProximo: 900200 },
      { id: 2, xpNivel: 0, xp: 10, xpProximo: 200 },
    ],
  } });
  assert.deepEqual(await read(), [1000000, 1000250, 1001000, 900000, 900120, 900200]);
  patch({ xp: 1000500, pkMud: [{ id: '1', xp: 900130 }] });
  assert.deepEqual(await read(), [1000000, 1000500, 1001000, 900000, 900130, 900200]);
  patch({ xpNivel: 1001000, xp: 1001000, xpProximo: 1002200, activeId: 2 });
  assert.deepEqual(await read(), [1001000, 1001000, 1002200, 0, 10, 200]);
  sendPacket(wc, id, { t: 'welcome', estado: {
    ...PLAYER, xp: 1, xpProximo: 30, activeId: 1, pokemons: [{ id: 1, xp: 2, xpProximo: 40 }],
  } });
  assert.deepEqual(await read(), [null, 1, 30, null, 2, 40]);
});

test('session XP distinguishes missing readings from a fresh level at zero', async t => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  t.after(() => harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' }));
  for (const xp of [null, 0, '15']) {
    sendPacket(wc, id, { t: 'welcome', estado: {
      ...PLAYER, xp, xpProximo: 100, pokemons: [{ ...PLAYER.pokemons[0], xp, xpProximo: 50 }],
    } });
    const slot = await sessionOf(id);
    const expected = xp == null ? null : Number(xp);
    assert.equal(slot.trainerXp, expected);
    assert.equal(slot.activePokemon.xp, expected);
  }
});

test('an empty reconnect waits for fresh player data and does not inherit the previous field', async () => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  sendPacket(wc, id, { t: 'welcome', estado: { ...PLAYER, xp: 955 } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'old', sl: 2 });
  sendPacket(wc, id, KILL);
  const { startedAt } = (await sessionOf(id)).sessionSummary;
  sendPacket(wc, id, { t: 'welcome', hunts: [] });
  sendPacket(wc, id, { t: 'estado', state: { xp: 970 } });
  const waiting = await sessionOf(id);
  assert.equal(waiting.connected, false);
  assert.equal(waiting.trainerXp, null);
  assert.equal(waiting.currentZone, null);
  sendPacket(wc, id, { t: 'estado', state: { ...PLAYER, full: true, xp: 1000 } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'new', sl: 7 });
  sendPacket(wc, id, { t: 'campo.init', slug: 'late', sl: 6 });
  sendPacket(wc, id, { t: 'estado', state: { xp: 1000 } });
  sendPacket(wc, id, KILL);
  const fresh = await sessionOf(id);
  assert.equal(fresh.connected, true);
  assert.equal(fresh.currentZone, 'new');
  assert.equal(fresh.trainerXp, 1000);
  const { trainerXp, pokemonXp, netProfit, defeats } = fresh.sessionSummary;
  assert.equal(fresh.sessionSummary.startedAt, startedAt);
  assert.deepEqual({ trainerXp, pokemonXp, netProfit, defeats }, { trainerXp: 20, pokemonXp: 10, netProfit: 6, defeats: 2 });
  await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  const next = await startSlot(id);
  sendPacket(next, id, { t: 'welcome', estado: { ...PLAYER, xp: 55 } });
  sendPacket(wc, id, KILL);
  sendPacket(wc, id, { t: 'estado', state: { xp: 2000 } });
  const replacement = await sessionOf(id);
  assert.equal(replacement.sessionSummary.defeats, 0);
  assert.equal(replacement.trainerXp, 55);
});

test('Automation distinguishes missing stock, pass eligibility and pending work without changing preferences', async t => {
  const id = 'farm-3';
  const wc = await startSlot(id);
  const toggle = async enabled => {
    for (const name of ['capture', 'redeem-pass', 'restock']) {
      await harness.invoke('client:set-auto-' + name, { slotId: id, enabled, kind: 'refillRevives' });
    }
  };
  t.after(async () => {
    await toggle(false);
    await harness.invoke('client:set-view-mode', 'dashboard');
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  await harness.invoke('client:set-view-mode', 'automation');
  await toggle(true);
  assert.equal((await sessionOf(id)).automationActivity, null);
  sendPacket(wc, id, { t: 'welcome', itensNossos: [REVIVE], ballCatalog: [{ id: 1 }],
    estado: { ...PLAYER, level: 8, gold: 0, passe: {} } });
  const first = await sessionOf(id);
  assert.equal(first.automations.autoRedeemPass, true);
  assert.deepEqual(first.automationActivity, { capture: 'noBalls', pass: 'level', restock: 'insufficient-funds' });
  assert.equal(buyRequests(wc).length, 0);
  const second = await harness.invoke('client:set-view-mode', 'dashboard');
  assert.equal(second.slots[id].automationActivity, undefined);
  sendPacket(wc, id, { t: 'estado', estado: { level: 15, gold: 1000, balls: { 1: 5 }, passe: { degrau: 1 } } });
  const third = await harness.invoke('client:set-view-mode', 'automation');
  assert.deepEqual(third.slots[id].automationActivity, { capture: 'ready', pass: 'pending', restock: 'pending' });
  assert.equal(buyRequests(wc).length, 1);
  assert.equal(third.slots[id].automations.autoSwitchXp, false);
  assert.equal(third.config.gameAutomation[id].chase.enabled, false);
});

test('changing options cannot repeat an outstanding purchase, claim or throw', async t => {
  const id = 'farm-1';
  const wc = await startSlot(id);
  const toggle = (name, enabled) => harness.invoke('client:set-auto-' + name, {
    slotId: id, enabled, kind: 'refillRevives',
  });
  const controls = ['capture', 'redeem-pass', 'restock'];
  t.after(async () => {
    for (const name of controls) await toggle(name, false);
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  sendPacket(wc, id, { t: 'welcome', itensNossos: [REVIVE], ballCatalog: [{ id: 1 }],
    estado: { ...PLAYER, balls: { 1: 5 }, passe: {} } });
  await toggle('capture', true);
  await toggle('redeem-pass', true);
  sendPacket(wc, id, { t: 'campo.init', mobs: [{ s: 7, x: true }] });
  const count = () => ({
    purchases: buyRequests(wc).length,
    claims: wc.sent.filter(m => m.payload?.packet?.t === 'passe.resgatar').length,
    throws: wc.sent.filter(m => m.channel === 'game:ball-throw').length,
  });
  const once = { purchases: 1, claims: 1, throws: 1 };
  assert.deepEqual(count(), once);
  for (const name of controls) {
    await toggle(name, false);
    await toggle(name, true);
  }
  assert.deepEqual(count(), once);
  for (const { channel, payload } of wc.sent.slice()) {
    if (channel !== 'game:automation-packet' && channel !== 'game:ball-throw') continue;
    harness.ipc.on.get(channel + '-result')(mainFrameEvent(wc), {
      requestId: payload.requestId, slotId: id, sent: true, packetType: payload.packet?.t,
    });
  }
  for (const name of controls) await toggle(name, false);
  t.mock.timers.tick(1000);
  assert.deepEqual(count(), once, 'Socket success is not an inventory update');
  sendPacket(wc, id, { t: 'estado', estado: { items: { [REVIVE.id]: 1 } } });
  t.mock.timers.tick(310_000);
  assert.deepEqual(count(), once, 'No disabled retry');
  sendPacket(wc, id, { t: 'estado', estado: { items: {} } });
  assert.equal(count().purchases, 2, 'The next real stock depletion still needs a basic Revive');
});

test('a restock queue rechecks stock and funds before sending another purchase', async t => {
  const ids = ['farm-1', 'farm-3'];
  const pages = await Promise.all(ids.map(startSlot));
  const toggle = (slotId, enabled) =>
    harness.invoke('client:set-auto-restock', { slotId, kind: 'refillPotions', enabled });
  t.after(async () => {
    for (const id of ids) {
      await toggle(id, false);
      await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    }
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const potion = { id: 11, name: 'Potion', category: 'heal', npcPrice: 20, healAmount: 80 };
  for (const [i, id] of ids.entries()) {
    const wc = pages[i];
    await toggle(id, true);
    sendPacket(wc, id, { t: 'welcome', itensNossos: [REVIVE, potion], estado: { ...PLAYER, gold: 120 } });
    assert.deepEqual(buyRequests(wc).map(m => m.payload.packet.id), [potion.id]);
    // Both queued a Revive. One picked it up elsewhere, the other spent its gold.
    sendPacket(wc, id, { t: 'estado', estado: {
      items: { [potion.id]: 1, [REVIVE.id]: i ? 0 : 1 }, gold: i ? 99 : 100,
    } });
    harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(wc), {
      requestId: buyRequests(wc)[0].payload.requestId, sent: true, packetType: 'shop.buy', slotId: id,
    });
  }
  t.mock.timers.tick(1000);
  assert.deepEqual(pages.map(wc => buyRequests(wc).length), [1, 1]);
  for (const [i, wc] of pages.entries()) {
    for (const { payload } of wc.sent.filter(m => m.payload?.packet?.t === 'auto.set')) {
      harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(wc), {
        requestId: payload.requestId, sent: true, packetType: 'auto.set', slotId: ids[i],
      });
    }
  }
  sendPacket(pages[1], ids[1], { t: 'estado', estado: { gold: 100 } });
  assert.deepEqual(buyRequests(pages[1]).map(m => m.payload.packet.id), [potion.id, REVIVE.id]);
  assert.equal(buyRequests(pages[0]).length, 1);
});

test('out-of-order shop deliveries keep both costs reserved until the wallet catches up', async t => {
  const id = 'farm-3';
  const wc = await startSlot(id);
  const toggle = enabled => harness.invoke('client:set-auto-restock', {
    slotId: id, kind: 'refillPotions', enabled,
  });
  t.after(async () => {
    await toggle(false);
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const potion = { id: 11, name: 'Potion', category: 'heal', npcPrice: 20, healAmount: 80 };
  await toggle(true);
  sendPacket(wc, id, { t: 'welcome', itensNossos: [REVIVE, potion], estado: { ...PLAYER, gold: 120 } });
  const acknowledge = () => {
    const sent = wc.sent.filter(m => m.channel === 'game:automation-packet').at(-1).payload;
    harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(wc), {
      requestId: sent.requestId, sent: true, packetType: sent.packet.t, slotId: id,
    });
  };
  acknowledge();
  acknowledge();
  const purchases = () => buyRequests(wc).map(m => m.payload.packet.id);
  assert.deepEqual(purchases(), [potion.id, REVIVE.id]);
  const { t: type, ...automation } = wc.sent.filter(m => m.channel === 'game:automation-packet').at(-1).payload.packet;
  assert.equal(type, 'auto.set');
  acknowledge();
  const update = estado => sendPacket(wc, id, { t: 'estado', estado });
  const items = { [REVIVE.id]: 1 };
  update({ items, automation });
  update({ items: { ...items, [potion.id]: 1 } });
  update({ items });
  t.mock.timers.tick(1000);
  assert.deepEqual(purchases(), [potion.id, REVIVE.id], 'the consumed potion was already paid for');
  update({ gold: 0 });
  update({ gold: 20 });
  assert.deepEqual(purchases(), [potion.id, REVIVE.id, potion.id]);
});

test('a pass claim stops at one timeout retry and a partial confirmation cannot repeat it', async t => {
  const { getPassDay } = require('../electron/auto-battle-pass');
  const ids = ['main', 'farm-3'];
  const pages = await Promise.all(ids.map(startSlot));
  const toggle = (slotId, enabled) => harness.invoke('client:set-auto-redeem-pass', { slotId, enabled });
  t.after(async () => {
    for (const id of ids) {
      await toggle(id, false);
      await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    }
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 28, 12) });
  const counts = () => pages.map(wc => wc.sent.filter(m => m.payload?.packet?.t === 'passe.resgatar').length);
  for (const [i, id] of ids.entries()) {
    sendPacket(pages[i], id, { t: 'welcome', itensNossos: [REVIVE],
      estado: { ...PLAYER, items: { [REVIVE.id]: 1 }, passe: {} } });
    await toggle(id, true);
  }
  assert.deepEqual(counts(), [1, 1]);
  sendPacket(pages[0], ids[0], { t: 'estado', estado: { passe: { ultimo: getPassDay() } } });
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(300_000);
    t.mock.timers.tick(2000);
  }
  assert.deepEqual(counts(), [1, 2]);
  for (const [i, id] of ids.entries()) {
    const passe = { ultimo: getPassDay(), degrau: 1, vipAte: Date.now() + 60_000 };
    sendPacket(pages[i], id, { t: 'estado', estado: { passe } });
    sendPacket(pages[i], id, { t: 'estado', estado: { passe: { ...passe, ultimoVip: getPassDay() } } });
  }
  assert.deepEqual(counts(), [2, 3], 'premium tracks still settle separately');
});

test('disabling potion restock cancels unsent settings and keeps another slot independent', async t => {
  const ids = ['farm-1', 'farm-3'];
  const pages = await Promise.all(ids.map(startSlot));
  const toggle = (slotId, enabled) =>
    harness.invoke('client:set-auto-restock', { slotId, kind: 'refillPotions', enabled });
  t.after(async () => {
    for (const id of ids) {
      await toggle(id, false);
      await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    }
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const potion = { id: 11, name: 'Potion', category: 'heal', npcPrice: 20, healAmount: 80 };
  for (const [i, id] of ids.entries()) {
    await toggle(id, true);
    sendPacket(pages[i], id, { t: 'welcome', itensNossos: [REVIVE, potion],
      estado: { ...PLAYER, items: { [REVIVE.id]: 1 } } });
    assert.deepEqual(buyRequests(pages[i]).map(m => m.payload.packet.id), [potion.id]);
  }
  await toggle(ids[0], false);
  for (const [i, wc] of pages.entries()) {
    const { requestId } = buyRequests(wc)[0].payload;
    for (let j = 0; j < 2; j++) {
      harness.ipc.on.get('game:automation-packet-result')(mainFrameEvent(wc), {
        requestId, sent: true, packetType: 'shop.buy', slotId: ids[i],
      });
    }
  }
  t.mock.timers.tick(1000);
  assert.deepEqual(pages.map(wc => buyRequests(wc).length), [1, 1]);
  assert.deepEqual(pages.map(wc => wc.sent.filter(m => m.payload?.packet?.t === 'auto.set').length), [0, 1]);
});

test('two reconnects keep pass and shop deadlines, retire throws and retain session coverage', async t => {
  const { getPassDay } = require('../electron/auto-battle-pass');
  const ids = ['main', 'farm-3'];
  const pages = await Promise.all(ids.map(startSlot));
  const enable = (slotId, enabled) => Promise.all(['auto-capture', 'auto-redeem-pass'].map(name =>
    harness.invoke('client:set-' + name, { slotId, enabled })));
  t.after(async () => {
    for (const id of ids) {
      await enable(id, false);
      await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    }
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const welcome = { t: 'welcome', itensNossos: [REVIVE], ballCatalog: [{ id: 1 }],
    estado: { ...PLAYER, balls: { 1: 10 }, passe: {} } };
  const requests = wc => wc.sent.filter(m => m.channel === 'game:automation-packet' || m.channel === 'game:ball-throw');
  const counts = wc => ['shop.buy', 'passe.resgatar', 'ball.throw'].map(type =>
    requests(wc).filter(m => (m.payload.packet?.t ?? 'ball.throw') === type).length);
  for (const [i, id] of ids.entries()) {
    const wc = pages[i];
    sendPacket(wc, id, welcome);
    await enable(id, true);
    sendPacket(wc, id, { t: 'campo.init', mobs: [{ s: 7, x: true }, { s: 8, x: true }] });
    assert.deepEqual(counts(wc), [1, 1, 1]);
  }
  for (const [i, id] of ids.entries()) {
    const wc = pages[i];
    const old = requests(wc);
    // Explicit close for one slot, overlapping welcomes for the other.
    if (!i) harness.ipc.on.get('game:disconnected')(mainFrameEvent(wc), { slotId: id, socketRevision: wc.revision });
    sendPacket(wc, id, welcome);
    for (const { channel, payload } of old) {
      harness.ipc.on.get(channel + '-result')(mainFrameEvent(wc), {
        requestId: payload.requestId, slotId: id, sent: true, packetType: payload.packet?.t,
      });
    }
    assert.deepEqual(counts(wc), [1, 1, 1]);
  }
  t.mock.timers.tick(29_999);
  for (const wc of pages) assert.deepEqual(counts(wc), [1, 1, 1]);
  const confirmed = { items: { [REVIVE.id]: 1 }, passe: { ultimo: getPassDay(), degrau: 1 } };
  sendPacket(pages[0], ids[0], { t: 'estado', estado: confirmed });
  t.mock.timers.tick(1);
  assert.deepEqual(counts(pages[0]), [1, 1, 1]);
  assert.deepEqual(counts(pages[1]), [2, 1, 1]);
  assert.equal(buyRequests(pages[1]).at(-1).payload.socketRevision, pages[1].revision);
  sendPacket(pages[1], ids[1], { t: 'estado', estado: confirmed });
  t.mock.timers.tick(300_000);
  assert.deepEqual(counts(pages[0]), [1, 1, 1]);
  assert.deepEqual(counts(pages[1]), [2, 1, 1]);
  for (const [i, id] of ids.entries()) {
    const wc = pages[i];
    assert.equal((await sessionOf(id)).autoCapture.bodies, 2, 'Same-document Dashboard coverage');
    sendPacket(wc, id, { t: 'campo.init', mobs: [{ s: 9, x: true }] });
    assert.equal(requests(wc).at(-1).payload.slot, 9);
    assert.equal(requests(wc).at(-1).payload.socketRevision, wc.revision);
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    assert.equal((await sessionOf(id)).autoCapture.bodies, 0);
  }
});

function scoutWelcome(wc) {
  const species = (pokeId, catchTier) => ({
    pokeId, catchTier, name: String(pokeId), type1: 'GRASS',
    baseHp: 40, baseAtk: 30, baseDef: 40, baseSpAtk: 40, baseSpDef: 40, baseSpeed: 40,
    attacks: [{ name: 'Vine Whip', type: 'GRASS', category: 'PHYSICAL', power: 45, cooldownMs: 10000, learnLevel: 1 }],
  });
  harness.ipc.on.get('game:catalog')(mainFrameEvent(wc), {
    species: [species(6, 100), species(1, 20), species(3, 100), species(2022, 100)],
  });
  return {
    t: 'welcome',
    hunts: [
      { slug: 'low', nivel: 2, especies: [{ pokeId: 1, pontos: 10 }] },
      { slug: 'high', nivel: 10, especies: [{ pokeId: 3, pontos: 10 }] },
      { slug: 'enraged_typhlosion', regiao: 'outland', nivel: 30, especies: [{ pokeId: 2022, pontos: 10 }] },
    ],
    catalogoBolas: [{ id: 1, catchRate: 1 }],
    estado: {
      ...PLAYER, huntSlug: 'high', pokedex: { 1: { c: 6 }, 3: { c: 7 } }, balls: { 1: 5 },
      topCatch: { s: '1969-12-28', n: 1, m: 1 },
      pokemons: [{ ...PLAYER.pokemons[0], stats: { hp: 450, atk: 500, def: 420, spAtk: 820, spDef: 440, speed: 480 } }],
      servidorAgora: 100000, loja: { boosts: { pokexp: 160000 } },
    },
  };
}

function saveChase(id, editor, options) {
  const { connected, welcomeRevision } = editor.slots[id];
  return harness.invoke('client:set-game-automation', {
    slotId: id, kind: 'chase',
    options: { ...options, expected: editor.config.gameAutomation[id].chase, connected, welcomeRevision },
  });
}

test('a stale Chase editor cannot start a replacement session or restart a stopped run', async t => {
  const id = 'farm-2';
  const wc = await startSlot(id);
  const original = await harness.invoke('client:get-state');
  const read = state => state.config.gameAutomation[id].chase;
  const goal = { enabled: true, target: 7, catchFirst: 'xp', smartMode: false };
  t.after(async () => {
    const stopped = await saveChase(id, original, { stop: true });
    await saveChase(id, stopped, read(original));
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  sendPacket(wc, id, scoutWelcome(wc));
  const editor = await harness.invoke('client:get-state');
  sendPacket(wc, id, scoutWelcome(wc));
  const stale = await saveChase(id, editor, goal);
  assert.equal(stale.chaseConflict, true);
  assert.equal(read(stale).enabled, false);
  const started = await saveChase(id, stale, goal);
  assert.equal(read(started).enabled, true);
  const stopped = await saveChase(id, original, { stop: true });
  assert.deepEqual(read(stopped), { ...goal, enabled: false });
  const late = await saveChase(id, started, { ...goal, smartMode: true });
  assert.equal(late.chaseConflict, true);
  assert.deepEqual(read(late), read(stopped));
  assert.equal(late.slots[id].autoCapture, null);
});

async function startHuntTransfer(t, { twoRoutes = false } = {}) {
  const id = 'farm-2';
  const wc = await startSlot(id);
  const toggle = (name, enabled) => harness.invoke('client:set-' + name, { slotId: id, enabled });
  const xp = enabled => toggle('auto-switch-xp', enabled);
  const chase = async enabled => saveChase(id, await harness.invoke('client:get-state'),
    { enabled, smartMode: true, target: 3, catchFirst: 'gold' });
  t.after(async () => {
    await xp(false);
    await toggle('auto-capture', false);
    await chase(false);
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  const welcome = scoutWelcome(wc);
  welcome.hunts = welcome.hunts.slice(0, twoRoutes ? 2 : 1);
  if (twoRoutes) welcome.estado.huntSlug = 'home';
  const requests = channel => wc.sent.filter(m => m.channel === channel).map(m => m.payload);
  const moves = () => requests('game:hunt-select');
  const balls = () => requests('game:ball-throw');
  const report = (channel, request, sent) => harness.ipc.on.get(channel + '-result')(mainFrameEvent(wc), {
    slotId: id, requestId: request.requestId, sent,
  });
  return { id, wc, welcome, toggle, xp, chase, moves, balls, report };
}

for (const first of ['XP', 'Chase']) {
  test(`an accepted ${first} move survives a handoff without a second hunt request`, async t => {
    const { id, wc, welcome, xp, chase, moves, report } = await startHuntTransfer(t);
    const weekly = { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] };
    const wait = require('node:timers/promises').setTimeout;
    const startChase = async () => {
      await chase(true);
      sendPacket(wc, id, weekly);
      for (let i = 0; i < 200 && (await sessionOf(id)).chase.status !== 'switching'; i++) await wait(20);
      assert.equal((await sessionOf(id)).chase.status, 'switching');
    };
    sendPacket(wc, id, welcome);
    sendPacket(wc, id, { t: 'campo.init', slug: 'high' });
    if (first === 'Chase') await startChase();
    assert.equal((await xp(true)).status, first === 'XP' ? 'sent' : 'queued');
    assert.deepEqual(moves().map(m => m.slug), ['low']);
    report('game:hunt-select', moves()[0], true);
    if (first === 'XP') await startChase();
    else {
      await chase(false);
      await xp(true);
    }
    assert.deepEqual(moves().map(m => m.slug), ['low']);
    sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'low' } });
    sendPacket(wc, id, { t: 'campo.init', slug: 'low' });
    if (first === 'XP') {
      for (let i = 0; i < 200 && (await sessionOf(id)).chase.status === 'scouting'; i++) await wait(20);
      assert.equal((await sessionOf(id)).chase.status, 'hunting');
    }
    assert.equal(moves().length, 1);
  });
}

test('lowering the Chase goal retracts queued species while preserving throws at the same species', async t => {
  const { id, wc, welcome, balls } = await startHuntTransfer(t);
  const setTarget = async target => saveChase(id, await harness.invoke('client:get-state'),
    { enabled: true, smartMode: false, target, catchFirst: 'xp' });
  const wait = require('node:timers/promises').setTimeout;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  welcome.hunts[0].especies.push({ pokeId: 3, pontos: 10 });
  welcome.estado.huntSlug = 'low';
  sendPacket(wc, id, welcome);
  sendPacket(wc, id, { t: 'campo.init', slug: 'low' });
  await setTarget(2);
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] });
  for (let i = 0; i < 200 && (await sessionOf(id)).chase.status !== 'hunting'; i++) await wait(20);
  assert.equal((await sessionOf(id)).chase.status, 'hunting');
  sendPacket(wc, id, { t: 'campo', mobs: [
    { s: 7, x: true, pokeId: 1, xr: 11000 },
    { s: 8, x: true, pokeId: 3, xr: 12000 },
    { s: 9, x: true, pokeId: 1, xr: 13000 },
  ] });
  assert.deepEqual(balls().map(r => r.slot), [7]);
  await setTarget(1);
  t.mock.timers.tick(60);
  t.mock.timers.tick(60);
  assert.deepEqual(balls().map(r => r.slot), [7, 9]);
  await setTarget(2);
  t.mock.timers.tick(60);
  assert.deepEqual(balls().map(r => r.slot), [7, 9, 8]);
});

test('a different XP destination waits for the Chase trip and its field before departing', async t => {
  const { id, wc, welcome, xp, chase, moves, report } = await startHuntTransfer(t, { twoRoutes: true });
  sendPacket(wc, id, welcome);
  sendPacket(wc, id, { t: 'campo.init', slug: 'home' });
  await chase(true);
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['3', 0]] });
  const wait = require('node:timers/promises').setTimeout;
  for (let i = 0; i < 200 && !moves().length; i++) await wait(20);
  assert.deepEqual(moves().map(m => m.slug), ['low']);
  report('game:hunt-select', moves()[0], true);
  assert.equal((await xp(true)).status, 'queued');
  await chase(false);
  const resumed = await xp(true);
  assert.equal(resumed.status, 'pending', JSON.stringify(resumed));
  assert.equal(moves().length, 1);
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'low' } });
  assert.equal(moves().length, 1);
  sendPacket(wc, id, { t: 'campo.init', slug: 'low' });
  for (let i = 0; i < 200 && moves().length === 1; i++) await wait(20);
  assert.deepEqual(moves().map(m => m.slug), ['low', 'high']);
});

for (const manual of [true, false]) {
  test(`Chase keeps the departure route across a pending XP switch and ${manual ? 'pauses for a manual move' : 'late weekly reply'}`, async t => {
    const { id, wc, welcome, xp, chase, moves, report } = await startHuntTransfer(t, { twoRoutes: true });
    sendPacket(wc, id, welcome);
    sendPacket(wc, id, { t: 'campo.init', slug: 'home' });
    assert.equal((await xp(true)).status, 'sent');
    const request = moves()[0];
    report('game:hunt-select', request, true);
    await chase(true);
    const slug = manual ? 'manual-choice' : request.slug;
    sendPacket(wc, id, { t: 'estado', estado: { huntSlug: slug } });
    sendPacket(wc, id, { t: 'campo.init', slug });
    sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] });
    const run = (await sessionOf(id)).chase;
    if (manual) {
      assert.equal(run.status, 'manual');
      assert.equal(moves().length, 1);
    } else {
      assert.equal(run.origin, 'home');
      assert.notEqual(run.status, 'manual');
    }
  });
}

test('a late XP socket acceptance transfers the arrival window to Chase exactly once', async t => {
  const { id, wc, welcome, xp, chase, moves, report } = await startHuntTransfer(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  sendPacket(wc, id, welcome);
  assert.equal((await xp(true)).status, 'sent');
  await chase(true);
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] });
  t.mock.timers.tick(4_000);
  const accepted = () => report('game:hunt-select', moves()[0], true);
  accepted();
  t.mock.timers.tick(2_000);
  assert.equal((await sessionOf(id)).chase.status, 'switching');
  accepted();
  t.mock.timers.tick(12_000);
  assert.equal((await sessionOf(id)).chase.status, 'switching');
  await chase(false);
  accepted();
  t.mock.timers.tick(999);
  assert.equal(moves().length, 1);
  t.mock.timers.tick(1);
  assert.equal(moves().length, 2);
});

test('a late rejection of an XP move reaches Chase only while it owns that request', async t => {
  const { id, wc, welcome, xp, chase, moves, report } = await startHuntTransfer(t);
  sendPacket(wc, id, welcome);
  assert.equal((await xp(true)).status, 'sent');
  const request = moves()[0];
  await chase(true);
  const reject = () => report('game:hunt-select', request, false);
  reject();
  assert.equal((await sessionOf(id)).chase.status, 'failed');
  sendPacket(wc, id, welcome);
  reject();
  assert.equal((await sessionOf(id)).chase.status, 'syncing');
});

test('switching back to XP keeps the accepted deadline and retires retries and throws on reconnect', async t => {
  const { id, wc, welcome, toggle, chase, moves, balls, report } = await startHuntTransfer(t);
  const body = { t: 'campo.init', slug: 'low', mobs: [{ s: 7, x: true }] };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  sendPacket(wc, id, welcome);
  assert.equal((await toggle('auto-switch-xp', true)).status, 'sent');
  report('game:hunt-select', moves()[0], true);
  t.mock.timers.tick(12_000);
  await chase(true);
  t.mock.timers.tick(2_000);
  await chase(false);
  t.mock.timers.tick(999);
  assert.equal(moves().length, 1);
  t.mock.timers.tick(1);
  assert.equal(moves().length, 2);
  await toggle('auto-capture', true);
  sendPacket(wc, id, body);
  assert.equal(balls().length, 1);
  const retired = wc.revision;
  sendPacket(wc, id, { ...welcome, estado: { ...welcome.estado, huntSlug: 'low' } });
  sendPacket(wc, id, body);
  assert.equal(balls().length, 2);
  assert.notEqual(balls()[0].requestId, balls()[1].requestId);
  assert.equal(balls()[1].socketRevision, wc.revision);
  report('game:hunt-select', moves()[1], false);
  report('game:ball-throw', balls()[0], false);
  report('game:ball-throw', balls()[1], true);
  const thrown = { t: 'batalha', ev: [{ k: 'bola', s: 7 }] };
  sendPacket(wc, id, thrown, retired);
  assert.equal((await sessionOf(id)).autoCapture.thrown, 0);
  sendPacket(wc, id, thrown);
  // A body left on the ground is deliberately retried after the grace window.
  sendPacket(wc, id, { t: 'campo', fora: [7] });
  t.mock.timers.tick(16_000);
  assert.equal((await sessionOf(id)).autoCapture.thrown, 1);
  assert.equal(moves().length, 2);
  assert.equal(balls().length, 2);
});

test('a Chase move and an XP move in different slots cannot retry on replacement connections', async t => {
  const [chase, xp] = await Promise.all(['farm-2', 'main'].map(startSlot));
  const enableChase = async enabled => saveChase('farm-2', await harness.invoke('client:get-state'),
    { enabled, smartMode: true, target: 3, catchFirst: 'gold' });
  const enableXp = enabled => harness.invoke('client:set-auto-switch-xp', { slotId: 'main', enabled });
  t.after(async () => {
    await enableChase(false);
    await enableXp(false);
    for (const slotId of ['farm-2', 'main']) await harness.invoke('client:slot-action', { slotId, action: 'hibernate' });
  });
  const welcome = scoutWelcome(chase);
  const wait = require('node:timers/promises').setTimeout;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const weekly = { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] };
  const xpWelcome = { ...welcome, hunts: [welcome.hunts[0]] };
  const moves = page => page.sent.filter(m => m.channel === 'game:hunt-select').map(m => m.payload);
  sendPacket(xp, 'main', xpWelcome);
  sendPacket(chase, 'farm-2', welcome);
  sendPacket(chase, 'farm-2', { t: 'campo.init', slug: 'high' });
  assert.equal((await enableXp(true)).status, 'sent');
  await enableChase(true);
  sendPacket(chase, 'farm-2', weekly);
  for (let i = 0; i < 200 && !moves(chase).length; i++) await wait(20);
  assert.deepEqual(moves(xp).map(m => m.slug), ['low']);
  assert.deepEqual(moves(chase).map(m => m.slug), ['low'], (await sessionOf('farm-2')).chase.status);
  const old = chase.revision;
  for (const [page, slotId] of [[xp, 'main'], [chase, 'farm-2']]) {
    harness.ipc.on.get('game:disconnected')(mainFrameEvent(page), { slotId, socketRevision: page.revision });
    sendPacket(page, slotId, { ...welcome, estado: { ...welcome.estado, huntSlug: 'low' },
      hunts: page === xp ? xpWelcome.hunts : welcome.hunts });
    sendPacket(page, slotId, { t: 'campo.init', slug: 'low' });
    harness.ipc.on.get('game:hunt-select-result')(mainFrameEvent(page), {
      slotId, requestId: moves(page)[0].requestId, sent: false,
    });
  }
  sendPacket(chase, 'farm-2', weekly, old);
  assert.equal((await sessionOf('farm-2')).chase.status, 'syncing');
  sendPacket(chase, 'farm-2', weekly);
  // Cross the five-second XP confirmation window and the Chase polling ticks.
  for (let i = 0; i < 6; i++) t.mock.timers.tick(1000);
  for (let i = 0; i < 200 && !(await sessionOf('farm-2')).chase.slug; i++) await wait(20);
  const state = await sessionOf('farm-2');
  assert.equal(state.chase.origin, 'high');
  assert.equal(state.chase.weeklyCount, 1);
  assert.equal(state.chase.slug, 'low');
  assert.equal(moves(xp).length, 1);
  assert.equal(moves(chase).length, 1);
  assert.equal((await sessionOf('main')).automations.autoSwitchXp, true);
});

test('Smart Chase reads game catalog tiers and boost deltas through the real Scout and account bridge', async (t) => {
  const id = 'farm-2';
  const wc = await startSlot(id);
  const configure = async enabled => saveChase(id, await harness.invoke('client:get-state'),
    { enabled, smartMode: true, target: 3, catchFirst: 'gold' });
  t.after(async () => {
    await configure(false);
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  });
  sendPacket(wc, id, scoutWelcome(wc));
  sendPacket(wc, id, { t: 'campo.init', slug: 'high' });
  const state = await configure(true);
  assert.equal(state.slots[id].chase.effectiveFirst, 'xp');
  assert.equal(state.config.gameAutomation[id].chase.catchFirst, 'gold');
  const moves = () => wc.sent.filter(m => m.channel === 'game:hunt-select').map(m => m.payload.slug);
  const reads = () => wc.sent.filter(m => m.channel === 'game:automation-packet' &&
    m.payload.packet.t === 'topcatch.pedir').map(m => m.payload.packet);
  assert.equal(state.slots[id].chase.status, 'syncing');
  assert.deepEqual(reads(), [{ t: 'topcatch.pedir' }]);
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-21', n: 1, e: [[1, 0]] });
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, e: [] });
  assert.equal((await sessionOf(id)).chase.status, 'syncing');
  assert.deepEqual(moves(), []);
  sendPacket(wc, id, { t: 'topCatch', s: '1969-12-28', n: 1, m: 1, e: [['6', 0]] });
  for (let i = 0; i < 200 && !moves().length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(moves(), ['low']);
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'low' } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'low' });
  assert.equal((await sessionOf(id)).chase.tier, 20);
  sendPacket(wc, id, { t: 'estado', estado: { loja: { boosts: { xp: 160000, shiny: 160000 } } } });
  const run = (await sessionOf(id)).chase;
  assert.equal(run.boosts, 'both');
  assert.equal(run.effectiveFirst, 'gold');
  assert.equal(run.origin, 'high');
  assert.equal(run.tier, 20);
  assert.deepEqual(moves(), ['low']);
  sendPacket(wc, id, { t: 'batalha', ev: [
    { k: 'capturado', pokemon: { speciesId: 1 } },
    { k: 'topCatchNova', s: '1969-12-28', chave: '1', m: 444, n: 2, pontua: true },
  ] });
  assert.equal((await sessionOf(id)).chase.progress, 1);
  assert.deepEqual(moves(), ['low', 'high']);
  assert.equal(reads().length, 1);
  // The trip to the final evolution crosses the weekly reset. Recheck base stages on arrival.
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'high',
    servidorAgora: Date.parse('1970-01-04T03:00:00Z') } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'high' });
  assert.equal((await sessionOf(id)).chase.status, 'syncing');
  assert.equal(reads().length, 2);
  sendPacket(wc, id, { t: 'topCatch', s: '1970-01-04', n: 0, m: 0, e: [] });
  const reset = await harness.invoke('client:get-state');
  assert.deepEqual(reset.config.gameAutomation[id].chase.run,
    { week: '1970-01-04', baseline: 0, origin: 'high' });
  assert.equal(reset.slots[id].chase.progress, 0);
  assert.equal(reset.slots[id].chase.weeklyCount, 0);
  assert.deepEqual(moves(), ['low', 'high', 'low']);
  const shinyUntil = Date.parse('1970-01-04T04:00:00Z');
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'low', loja: { boosts: { shiny: shinyUntil } } } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'low' });
  sendPacket(wc, id, { t: 'topCatch', s: '1970-01-04', n: 2, m: 2, e: [['1', 0], ['3', 0]] });
  const fallback = (await sessionOf(id)).chase;
  assert.equal(fallback.status, 'switching');
  assert.equal(fallback.progress, 2);
  assert.deepEqual(moves(), ['low', 'high', 'low', 'enraged_typhlosion']);
  sendPacket(wc, id, { t: 'estado', estado: { servidorAgora: shinyUntil } });
  assert.deepEqual(moves(), ['low', 'high', 'low', 'enraged_typhlosion']);
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'enraged_typhlosion' } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'enraged_typhlosion' });
  const catches = { t: 'topCatch', s: '1970-01-04', n: 3, m: 3, e: [['1', 0], ['3', 0], ['2022', 0]] };
  sendPacket(wc, id, catches);
  sendPacket(wc, id, catches);
  assert.equal((await sessionOf(id)).chase.status, 'returning');
  sendPacket(wc, id, { t: 'estado', estado: { huntSlug: 'high' } });
  sendPacket(wc, id, { t: 'campo.init', slug: 'high' });
  const completed = await harness.invoke('client:get-state');
  assert.equal(completed.slots[id].chase.status, 'complete');
  assert.equal(completed.config.gameAutomation[id].chase.enabled, false);
  assert.deepEqual(moves(), ['low', 'high', 'low', 'enraged_typhlosion', 'high']);
});

test('tray restore and notification click reveal the intended view and account', async (t) => {
  await new Promise(resolve => setImmediate(resolve));
  const win = harness.windows[0];
  const tray = harness.trays[0];
  const prefs = (await harness.invoke('client:get-state')).config;
  t.after(async () => {
    tray.destroyed = false;
    win.restore();
    win.show();
    await harness.invoke('client:set-view-mode', 'dashboard');
    await harness.invoke('client:slot-action', { slotId: 'farm-3', action: 'hibernate' });
    await harness.invoke('client:save-config', prefs);
  });
  const accounts = prefs.accounts.map(a => a.id === 'farm-3' ? { ...a, name: 'South Ridge' } : a);
  await harness.invoke('client:save-config', {
    minimizeToTray: true, closeToTray: true, accounts, notifications: { enabled: true, shinyCatch: true },
  });
  const game = await startSlot('farm-3');
  win.show();
  win.minimized = true;
  for (const fn of win.listeners.get('minimize')) fn();
  assert.equal(win.isVisible(), false);
  tray.listeners.get('click')();
  assert.ok(win.isVisible() && win.isFocused() && !win.isMinimized());
  let prevented = false;
  for (const fn of win.listeners.get('close')) fn({ preventDefault() { prevented = true; } });
  assert.ok(prevented && !win.isVisible());
  for (const [index, view] of [[3, 'grid'], [2, 'dashboard']]) {
    tray.menu[index].click();
    assert.ok(win.isVisible() && win.isFocused());
    assert.equal((await harness.invoke('client:get-state')).viewMode, view);
  }
  const count = harness.notices.length;
  sendPacket(game, 'farm-3', { t: 'welcome', estado: PLAYER });
  const capture = { t: 'batalha', ev: [{ k: 'capturado', shiny: true, speciesId: 7 }] };
  sendPacket(game, 'farm-3', capture);
  sendPacket(game, 'farm-3', capture);
  assert.equal(harness.notices.length, count + 1);
  assert.match(harness.notices.at(-1).options.body, /South Ridge/);
  win.hide();
  harness.notices.at(-1).click();
  assert.ok(win.isVisible() && win.isFocused());
  assert.equal((await harness.invoke('client:get-state')).viewMode, 'farm-3');
  tray.destroyed = true;
  win.minimized = true;
  for (const fn of win.listeners.get('minimize')) fn();
  assert.equal(win.isVisible(), true, 'An unavailable tray must not hide a minimized window');
  prevented = false;
  for (const fn of win.listeners.get('close')) fn({ preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'An unavailable tray must not trap a close');
});

test('notification clicks address the affected Automation and Stream Farm controls once', async t => {
  const prefs = (await harness.invoke('client:get-state')).config;
  const win = harness.windows[0];
  const id = 'farm-2';
  t.after(async () => {
    await harness.invoke('client:set-view-mode', 'dashboard');
    await harness.invoke('client:set-locale', 'en');
    await harness.invoke('client:slot-action', { slotId: id, action: 'hibernate' });
    await harness.invoke('client:save-config', prefs);
  });
  await harness.invoke('client:save-config', { notifications: { enabled: true, restockWarning: true, streamAlert: true } });
  await harness.invoke('client:set-locale', 'it');
  const wc = await startSlot(id);
  const count = harness.notices.length;
  sendPacket(wc, id, { t: 'welcome', itensNossos: [REVIVE], estado: { ...PLAYER, gold: 0 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(buyRequests(wc).length, 0);
  harness.streamAlert('farm-3', 'kick');
  assert.equal(harness.notices.length, count + 2);
  const { bundles } = await harness.invoke('client:get-locales');
  for (const [notice, mode, target] of [
    [harness.notices[count], 'automation', { slotId: id }],
    [harness.notices[count + 1], 'streams', { slotId: 'farm-3', platform: 'kick' }],
  ]) {
    const start = win.webContents.sent.length;
    win.hide();
    notice.click();
    assert.ok(win.isVisible() && win.isFocused());
    const message = win.webContents.sent.slice(start).find(m => m.channel === 'client:state-changed');
    assert.deepEqual(message?.payload.notificationTarget, target);
    assert.equal(message.payload.viewMode, mode);
    assert.equal((await harness.invoke('client:get-state')).notificationTarget, undefined);
  }
  assert.ok(harness.notices[count + 1].options.body.includes(bundles.it['streams.status.signed-out']));
});

test('tray follows the shell language without rebuilding the menu on every sample', async () => {
  await new Promise(resolve => setImmediate(resolve));
  const tray = harness.trays[0];
  const { names, bundles } = await harness.invoke('client:get-locales');
  for (const code of [...Object.keys(names), 'en']) {
    await harness.invoke('client:set-locale', code);
    const menu = tray.menu;
    for (const [index, key] of [[2, 'nav.dashboard'], [3, 'nav.grid'], [5, 'dashboard.startAll'],
      [6, 'dashboard.hibernateFarms'], [7, 'diagnostics.trimBtn'], [9, 'tray.quit']]) {
      assert.equal(menu[index].label, bundles[code][key]);
    }
    await harness.invoke('client:set-locale', code);
    assert.equal(tray.menu, menu);
  }
  await assert.rejects(async () => harness.invoke('client:set-locale', 'invalid'), /locale/i);
});

test('a failed restart request leaves close to tray active', async t => {
  await new Promise(resolve => setImmediate(resolve));
  const win = harness.windows[0];
  const prefs = (await harness.invoke('client:get-state')).config;
  t.after(async () => {
    win.show();
    await harness.invoke('client:save-config', prefs);
  });
  await harness.invoke('client:save-config', { closeToTray: true, notifications: { enabled: false } });
  const failed = await harness.invoke('client:check-for-updates');
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'simulated outage');
  assert.equal((await harness.invoke('client:install-update')).ok, false);
  harness.fakeUpdater.emit('update-downloaded', { version: 'fixture' });
  await assert.rejects(async () => harness.invoke('client:install-update'), /simulated launch failure/);
  win.show();
  let prevented = false;
  for (const fn of win.listeners.get('close')) fn({ preventDefault() { prevented = true; } });
  assert.ok(prevented && !win.isVisible(), 'A failed restart was treated as a successful quit');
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
