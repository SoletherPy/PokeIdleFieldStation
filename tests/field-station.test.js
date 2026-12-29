'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { inflateSync } = require('node:zlib');

const ui = path.join(__dirname, '..', 'electron', 'ui');
const read = name => fs.readFileSync(path.join(ui, name), 'utf8');
const html = read('index.html');
const stylesheet = read('styles.css');
const renderer = read('app.js');
const ids = ['main', 'farm-1', 'farm-2', 'farm-3'];

function readUiDir(subdir, ext) {
  const dir = path.join(ui, subdir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(ext))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => ({
      name: entry.name,
      relPath: path.posix.join(subdir, entry.name),
      dir,
      content: fs.readFileSync(path.join(dir, entry.name), 'utf8'),
    }));
}

function preview(fetchResource) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'field-station', 'preview-client.js'), 'utf8');
  return vm.runInNewContext(source + '\nwindow.fieldStationPreview', { structuredClone, window: {}, fetch: fetchResource });
}

test('the shell uses its own scripts, images, CSS and system fonts', () => {
  const styleFiles = readUiDir('styles', '.css');
  const moduleFiles = readUiDir('modules', '.js');
  const cssRefs = (baseDir, cssText) => Array.from(
    cssText.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g),
    match => ({ baseDir, ref: match[1] }),
  );
  const refs = [
    ...Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), match => ({ baseDir: ui, ref: match[1] })),
    ...cssRefs(ui, stylesheet),
    ...styleFiles.flatMap(file => cssRefs(file.dir, file.content)),
  ];
  for (const { baseDir, ref } of refs) {
    const relative = path.relative(ui, path.resolve(baseDir, ref));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), ref);
    assert.ok(fs.statSync(path.join(ui, relative)).isFile(), ref);
  }
  assert.match(html, /img-src 'self'/);
  assert.match(html, /connect-src 'self';/);
  assert.doesNotMatch(html, /preview-client|messages\.js/);
  assert.match(html, /font-src 'none'/);
  assert.doesNotMatch(
    [renderer, html, stylesheet, ...styleFiles.map(f => f.content), ...moduleFiles.map(f => f.content)].join('\n'),
    /web[\\/]assets|getPokemonSprite|@font-face/,
  );
  const pkg = require('../package.json');
  assert.equal(pkg.productName, 'PokeIdle Field Station');
  assert.equal(pkg.build.appId, 'io.github.soletherpy.pokeidlefarmmanager');
  assert.equal(pkg.build.linux.icon, 'electron/ui/assets/station.png');
  const root = path.join(__dirname, '..');
  const ico = fs.readFileSync(path.join(root, pkg.build.win.icon));
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
  assert.deepEqual(sizes, [16, 20, 24, 32, 48, 64, 128, 256]);
  for (const [i, size] of sizes.entries()) {
    const entry = 6 + i * 16;
    const offset = ico.readUInt32LE(entry + 12);
    const png = ico.subarray(offset, offset + ico.readUInt32LE(entry + 8));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    // The pixel-art generator uses RGBA scanlines without PNG filtering.
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    assert.equal(pixels.length, size * (size * 4 + 1));
    for (let y = 0; y < size; y++) {
      const row = y * (size * 4 + 1);
      assert.equal(pixels[row], 0);
      for (let x = 1; x <= size; x++) assert.ok([0, 255].includes(pixels[row + 4 * x]));
    }
  }
  const icns = fs.readFileSync(path.join(root, pkg.build.mac.icon));
  assert.equal(icns.toString('ascii', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  const icon = fs.readFileSync(path.join(ui, 'assets', 'station.png'));
  assert.equal(icon.readUInt32BE(16), 1024);
  assert.equal(icon.readUInt32BE(20), 1024);
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  for (const name of fs.readdirSync(path.join(ui, 'assets'))) {
    const png = fs.readFileSync(path.join(ui, 'assets', name));
    assert.ok(png.subarray(0, 8).equals(signature), name);
    const data = [];
    for (let offset = 8; offset < png.length;) {
      const size = png.readUInt32BE(offset);
      if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') data.push(png.subarray(offset + 8, offset + 8 + size));
      offset += 12 + size;
    }
    const rowBytes = 1 + png.readUInt32BE(16) * 4;
    assert.equal(inflateSync(Buffer.concat(data)).length, rowBytes * png.readUInt32BE(20), name);
  }
  const portraits = ids.map(id => fs.readFileSync(path.join(ui, 'assets', id + '.png')));
  assert.equal(new Set(portraits.map(p => p.toString('base64'))).size, 4);
  for (const file of fs.readdirSync(ui).filter(f => f.endsWith('.js'))) new vm.Script(read(file), { filename: file });
  for (const file of moduleFiles) new vm.Script(file.content, { filename: file.relPath });
});

test('all static controls and icon names resolve in each supported language', () => {
  const moduleFiles = readUiDir('modules', '.js');
  const locales = Object.keys(JSON.parse(read('locales/index.json')));
  const keys = new Set(Array.from(html.matchAll(/data-i18n="([^"]+)"/g), m => m[1]));
  for (const [, pairs] of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of pairs.split(';')) keys.add(pair.split(':')[1]);
  }
  for (const source of [renderer, ...moduleFiles.map(f => f.content)]) {
    for (const [, key] of source.matchAll(/\bt\(\s*['"]([\w.-]+)['"]\s*[,)]/g)) keys.add(key);
  }
  for (const file of moduleFiles) {
    for (const [, key] of file.content.matchAll(/data-i18n=['"]([^'"]+)['"]/g)) keys.add(key);
    for (const [, pairs] of file.content.matchAll(/data-i18n-attr=['"]([^'"]+)['"]/g)) {
      for (const pair of pairs.split(';')) keys.add(pair.split(':')[1]);
    }
  }
  for (const locale of locales) {
    const labels = JSON.parse(read('locales/' + locale + '.json'));
    for (const key of keys) assert.ok(labels[key], locale + ' is missing ' + key);
  }
  const icon = vm.runInNewContext(read('icons.js') + '\nstationGlyph', { document: { querySelectorAll: () => [] } });
  for (const [, name] of html.matchAll(/data-glyph="([^"]+)"/g)) assert.match(icon(name), /<path d=/, name);
  for (const file of moduleFiles) {
    for (const [, name] of file.content.matchAll(/data-glyph=['"]([^'"]+)['"]/g)) {
      assert.match(icon(name), /<path d=/, `${file.relPath}: ${name}`);
    }
    for (const [, name] of file.content.matchAll(/\bstationGlyph\(\s*['"]([\w.-]+)['"]\s*[,)]/g)) {
      assert.match(icon(name), /<path d=/, `${file.relPath}: ${name}`);
    }
  }
  const idsInHtml = Array.from(html.matchAll(/\bid="([^"]+)"/g), m => m[1]);
  assert.equal(new Set(idsInHtml).size, idsInHtml.length, 'Duplicate control ID');
});

test('the local browser preview serves the production dashboard and all its translated messages', async (t) => {
  const { startPreview } = require('../field-station/preview.cjs');
  const { url, server } = await startPreview();
  t.after(() => new Promise(resolve => server.close(resolve)));
  const load = resource => fetch(new URL(resource, url));
  const page = await (await load('/')).text();
  const previewScript = '<script defer src="preview-client.js"></script>';
  assert.ok(page.includes(previewScript));
  assert.equal(page.replace(previewScript + '\n  ', ''), html);
  assert.equal(await (await load('app.js')).text(), renderer);
  const { names, bundles } = await preview(load).getLocales();
  assert.deepEqual(names, JSON.parse(read('locales/index.json')));
  for (const code of Object.keys(names)) assert.deepEqual(bundles[code], JSON.parse(read(`locales/${code}.json`)));
});

test('preview navigation and power controls maintain four separate sessions', async () => {
  const client = preview();
  const initial = await client.getState();
  assert.ok(ids.every(id => initial.slots[id].status === 'hibernated'));
  let state = await client.setViewMode('grid');
  assert.equal(state.slots.main.status, 'running');
  await client.startAllSlots();
  state = await client.slotAction('farm-1', 'toggle-mute');
  assert.equal(state.slots['farm-1'].muted, false);
  assert.equal(state.slots['farm-2'].muted, true);
  state = await client.hibernateFarmSlots();
  assert.ok(ids.slice(1).every(id => state.slots[id].status === 'hibernated'));
  assert.equal(state.slots.main.status, 'running');
  state = await client.setViewMode('farm-3');
  assert.equal(state.slots['farm-3'].activePokemon.name, 'Cavern Snail');
  assert.equal(state.activeSlot, 'farm-3');
  assert.ok(state.slots.main.sessionSummary.pokemonXp > 0);
});

test('preview migrates Browser requests to Lite and shares the global channel budget', async () => {
  const client = preview();
  await client.startAllSlots();
  await client.setStreamFarmOptions('main', 'kick', { enabled: true, mode: 'browser' });
  await client.setStreamFarmOptions('farm-1', 'kick', { enabled: true });
  await client.setStreamFarmGlobal({ maxTotalStreams: 3 });
  const state = await client.setViewMode('streams');
  const farm = state.streamFarm;
  assert.equal(farm.watching, 3);
  assert.equal(farm.accounts.main.kick.prefs.mode, 'lite');
  for (const entry of [farm.accounts.main.twitch, farm.accounts.main.kick, farm.accounts['farm-1'].kick]) {
    assert.equal(entry.streams.length, 1);
    assert.equal(entry.liveChannels.filter(ch => ch.watched).length, 1);
    assert.equal(entry.limited, true);
  }
  await client.setStreamFarmGlobal({ maxTotalStreams: 0 });
  assert.equal((await client.getState()).streamFarm.watching, 6);
});

test('preview settings can be edited, cancelled by the caller, and reset', async () => {
  const client = preview();
  const state = await client.getState();
  state.config.accounts[0].name = 'North plot';
  assert.equal((await client.getState()).config.accounts[0].name, 'Main');
  const saved = await client.saveConfig({ accounts: state.config.accounts, farmFpsCap: 30 });
  assert.equal(saved.config.accounts[0].name, 'North plot');
  assert.equal(saved.config.farmFpsCap, 30);
  const reset = await client.resetConfig();
  assert.equal(reset.config.accounts[0].name, 'Main');
  assert.equal(reset.config.farmFpsCap, 15);
});

test('Scout handles resting sessions, route ranking, filters, partners and bounty slots', async () => {
  const client = preview();
  const params = { slotId: 'main', rankingMode: 'xp', accessibleOnly: true, region: '' };
  assert.equal((await client.evaluateScout(params)).reason, 'not-started');
  await client.slotAction('main', 'start');
  const list = await client.getPokemonList('main');
  assert.equal(list.pokemonList[0].name, 'Mossback');
  const xp = await client.evaluateScout(params);
  assert.equal(xp.report.routes[0].title, 'Heather Ridge');
  const gold = await client.evaluateScout({ ...params, rankingMode: 'gold', includeBountyBoard: true });
  assert.equal(gold.report.routes[0].title, 'Brook Pass');
  assert.equal(gold.bountyBoard.slots.length, 2);
  const unlocked = await client.evaluateScout({ ...params, accessibleOnly: false, region: 'kanto' });
  assert.equal(unlocked.report.routes[0].title, 'Fogbank Trail');
  assert.ok(unlocked.report.routes.every(r => r.region === 'kanto'));
});

test('Scout ignores results from a previous account or a closed drawer and follows roster revisions', async () => {
  const lists = [], evaluations = [];
  const client = {
    getPokemonList() { const call = Promise.withResolvers(); lists.push(call); return call.promise; },
    evaluateScout() { const call = Promise.withResolvers(); evaluations.push(call); return call.promise; },
  };
  const headers = new Set(['view-name', 'client-version', 'client-edition']);
  const document = {
    getElementById: id => headers.has(id) ? {} : null, querySelectorAll: () => [], querySelector: () => null,
  };
  const appState = { slots: { main: { pokemonListRevision: 1 }, 'farm-1': { pokemonListRevision: 1 } } };
  const bootstrap = renderer.indexOf('  if (document.readyState');
  assert.ok(bootstrap > 0);
  const { scoutUi, toggleScoutDrawer } = vm.runInNewContext(renderer.slice(0, bootstrap) +
    'appState = window.state; return { scoutUi, toggleScoutDrawer }; })()', {
    window: { pokeidleClient: client, state: appState }, document, setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  scoutUi.partnerLists.main = { revision: 1, pokemonList: [] };
  toggleScoutDrawer(true, 'main');
  toggleScoutDrawer(true, 'farm-1');
  evaluations[0].resolve({ ready: true, slotId: 'main' });
  await settle();
  assert.equal(scoutUi.result, null);
  assert.equal(scoutUi.loading, true);
  appState.slots['farm-1'].pokemonListRevision = 2;
  lists[0].resolve({ revision: 1, pokemonList: [] });
  await settle();
  assert.equal(lists.length, 2);
  lists[1].resolve({ revision: 2, pokemonList: [] });
  await settle();
  assert.equal(evaluations.length, 2);
  toggleScoutDrawer(false);
  evaluations[1].resolve({ ready: true, slotId: 'farm-1' });
  await settle();
  assert.equal(scoutUi.result, null);
});

test('preview client implements 0.4.0 bridge methods, state metadata, and listeners', async () => {
  const client = preview();
  const stateEvents = [];
  const offState = client.onStateChanged(next => stateEvents.push(next));

  const initial = await client.getState();
  assert.equal(typeof initial.configRevision, 'number');
  assert.ok(initial.configRevision >= 1);
  assert.equal(initial.streamMode, 'summary');
  assert.ok(initial.streamSummary && typeof initial.streamSummary.enabledCount === 'number');
  assert.equal(initial.platform, 'preview');
  assert.deepEqual(structuredClone(initial.update), {
    status: 'idle', version: null, percent: null, error: null, manualOnly: true,
  });
  assert.ok(Array.isArray(structuredClone(initial.memory?.history)));
  assert.equal(initial.slots.main.automations.autoCapture, false);

  const streamsState = await client.setViewMode('streams');
  assert.equal(streamsState.streamMode, 'full');

  await client.slotAction('main', 'start');
  const diag = await client.getDiagnostics();
  assert.equal(diag.platform, 'preview');
  assert.equal(diag.slots.main.connected, true);
  assert.ok(diag.slots.main.memoryMB > 0);
  assert.equal(diag.slots['farm-1'].connected, false);

  const storage = await client.getStorageUsage();
  assert.ok(storage.totalBytes > 0);
  assert.deepEqual(Object.keys(storage.bySlot), ids);

  const trimmed = await client.trimMemory();
  assert.equal(trimmed.ok, true);
  assert.deepEqual(structuredClone(trimmed.trimmed), ['main']);

  const cleared = await client.clearAllCaches();
  assert.equal(cleared.ok, true);
  assert.deepEqual(structuredClone(cleared.cleared), ids);

  assert.equal(await client.captureStageFrame(), null);

  const revBefore = (await client.getState()).configRevision;
  const gridState = await client.setGridLayout({
    gridLayout: 'focus',
    gridFocusSlot: 'farm-2',
    gridPairSlots: ['farm-1', 'farm-3'],
  });
  assert.equal(gridState.config.gridLayout, 'focus');
  assert.equal(gridState.config.gridFocusSlot, 'farm-2');
  assert.deepEqual(structuredClone(gridState.config.gridPairSlots), ['farm-1', 'farm-3']);
  assert.equal(gridState.configRevision, revBefore + 1);

  const invalidGrid = await client.setGridLayout({
    gridLayout: 'invalid',
    gridFocusSlot: 'unknown',
    gridPairSlots: ['farm-2', 'farm-2'],
  });
  assert.equal(invalidGrid.config.gridLayout, 'focus');
  assert.equal(invalidGrid.config.gridFocusSlot, 'farm-2');
  assert.deepEqual(structuredClone(invalidGrid.config.gridPairSlots), ['farm-1', 'farm-3']);

  const themeRes = await client.setThemeOverlay('midnight');
  assert.deepEqual(structuredClone(themeRes), { ok: true, theme: 'midnight' });
  assert.equal((await client.getState()).config.theme, 'lookout');
  const invalidThemeRes = await client.setThemeOverlay('not-a-theme');
  assert.deepEqual(structuredClone(invalidThemeRes), { ok: true, theme: 'lookout' });

  const syncedPerf = await client.saveConfig({ performanceProfile: 'ultra-eco' });
  assert.equal(syncedPerf.config.lowRamMode, true);
  assert.equal(syncedPerf.config.unfocusedFpsCap, 1);
  const syncedLowRam = await client.saveConfig({ lowRamMode: false });
  assert.equal(syncedLowRam.config.performanceProfile, 'performance');
  assert.equal(syncedLowRam.config.unfocusedFpsCap, 0);

  const updateEvents = [];
  const offUpdate = client.onUpdateStatus(u => updateEvents.push(u));
  const noopUpdateOff = client.onUpdateStatus('not-a-fn');
  noopUpdateOff();
  const checked = await client.checkForUpdates();
  assert.equal(checked.status, 'idle');
  assert.equal(checked.manualOnly, true);
  assert.equal(updateEvents.length, 1);
  offUpdate();
  await client.checkForUpdates();
  assert.equal(updateEvents.length, 1);

  assert.deepEqual(structuredClone(await client.installUpdate()), { ok: false, reason: 'preview' });

  const offShortcut = client.onShortcut(() => {});
  assert.equal(typeof offShortcut, 'function');
  offShortcut();
  client.onShortcut(null)();

  offState();
  assert.ok(stateEvents.length >= 6);
});
