'use strict';

// Run with Node. The supervisor owns the temporary profile and the loopback game.
// The Electron child loads the normal entry point, including both production preloads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { ACCOUNT_IDS, createConfigStore } = require('../electron/config-store');

const gridMemory = process.argv.includes('--grid-memory');
const gridTrace = process.argv.includes('--grid-trace');
const shellHeap = process.argv.includes('--shell-heap');
const stateReads = process.argv.includes('--state-reads');
const benchmark = gridMemory || process.argv.includes('--benchmark');
const restartGrid = process.argv.includes('--restart-grid');
const staticPage = process.argv.includes('--static-page');
const minimalPreload = process.argv.includes('--minimal-preload');
const soakOnly = process.argv.includes('--soak-only');
const option = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.split('=')[1];
const layoutChanges = process.argv.includes('--single-layout') ? 1 : Number(option('layout-changes') ?? 110);
const gridRounds = Number(option('grid-rounds') ?? 1);
const dashboardControl = option('dashboard-control');
const dashboardMotion = option('dashboard-motion') ?? 'full';
const dashboardRepeats = Number(option('dashboard-repeats') ?? 1);
const skipSnapshots = layoutChanges !== 110 || gridRounds > 1 || process.argv.includes('--skip-snapshots');
const gridSamples = Number(option('grid-samples') ?? 1);
const settleMs = Number(option('settle-ms') ?? 15000);
const soakMs = Number(option('soak-ms') ?? 0);
const quietMs = Number(option('quiet-ms') ?? 0);
const cycles = Number(option('cycles') ?? 1);
const tickMs = Number(option('tick-ms') ?? 500);
const cachedCatalog = process.argv.includes('--cached-catalog');
const catalogRequests = Number(option('catalog-requests') ?? 0);
const display = option('display');
const lifecycle = process.argv.includes('--lifecycle');
const farmCycles = process.argv.includes('--farm-cycles');
const backgroundCycles = process.argv.includes('--background-cycles');
const heapProbe = process.argv.includes('--heap');

// Only the isolated static-page control uses this path. Keep the same socket,
// raw IPC frames, trim and FPS policies, but omit the production observer,
// message port, catalog extraction and commands. Never replace a checkout file.
function prepareControl(profile) {
  const project = path.resolve(__dirname, '..');
  const control = path.join(profile, 'control');
  const root = path.join(control, 'electron');
  fs.cpSync(path.join(project, 'electron'), root, { recursive: true });
  fs.copyFileSync(path.join(project, 'package.json'), path.join(control, 'package.json'));
  fs.cpSync(path.join(__dirname, 'art', 'icons'), path.join(control, 'field-station', 'art', 'icons'), { recursive: true });
  // Electron ignores NODE_PATH outside the app directory. Resolve the same
  // installed dependency for this temporary tree without copying node_modules.
  fs.mkdirSync(path.join(control, 'node_modules'));
  fs.writeFileSync(path.join(control, 'node_modules', 'electron-updater.js'),
    'module.exports = require(' + JSON.stringify(require.resolve('electron-updater')) + ');');
  const file = path.join(root, 'game-preload.js');
  const source = fs.readFileSync(file, 'utf8');
  const endHeader = source.indexOf('function createChannelSecret(');
  const startPolicy = source.indexOf("ipcRenderer.on('client:performance-policy'");
  const endPolicy = source.indexOf('// The main process asks for a fresh extraction', startPolicy);
  assert.ok(endHeader > 0 && startPolicy > endHeader && endPolicy > startPolicy, 'Check preload policy boundaries');
  fs.writeFileSync(file, source.slice(0, endHeader) + `
if (shouldObserveCurrentOrigin() && location.hostname === '127.0.0.1') {
  window.addEventListener('station-frame', event => {
    const rawPayload = event.detail;
    const packetType = rawPayload.startsWith('{"t":"welcome"') ? 'welcome' : 'estado';
    ipcRenderer.send('game:packet', { slotId, packetType, rawPayload, socketRevision: 'control' });
  });
  ${source.slice(startPolicy, endPolicy)}
}`);
}

async function run() {
  if (gridTrace) assert.ok(gridMemory && !soakMs && !shellHeap && layoutChanges === 1,
    'Use --grid-trace with --grid-memory --single-layout and no soak or shell heap probe');
  if (shellHeap || option('layout-changes') != null || option('grid-rounds') != null) {
    assert.ok(gridMemory, 'Grid diagnostics require --grid-memory');
  }
  assert.ok(!process.argv.includes('--single-layout') || option('layout-changes') == null,
    'Use --single-layout or --layout-changes, not both');
  assert.ok([1, 10, 110].includes(layoutChanges));
  if (stateReads) assert.ok(layoutChanges === 1, '--state-reads requires --single-layout');
  assert.ok(Number.isSafeInteger(gridRounds) && gridRounds > 0);
  if (option('dashboard-motion') != null) {
    assert.ok(dashboardControl && ['full', 'off'].includes(dashboardMotion));
  }
  if (option('dashboard-repeats') != null) {
    assert.ok(dashboardControl && Number.isSafeInteger(dashboardRepeats) && dashboardRepeats > 0,
      'Use --dashboard-repeats with a positive count and --dashboard-control');
  }
  if (dashboardControl != null) {
    assert.ok(['hold', 'restore'].includes(dashboardControl));
    assert.ok(gridMemory && gridRounds === 1 && layoutChanges === 1 && !soakMs && !shellHeap && !stateReads,
      'Use --dashboard-control with one --grid-memory --single-layout replay');
  }
  if (gridRounds > 1) assert.ok(!soakMs && !quietMs && cycles === 1, 'Keep Grid rounds separate from soaks');
  if (skipSnapshots) assert.ok(gridMemory, '--skip-snapshots requires --grid-memory');
  if (option('grid-samples') != null) assert.ok(gridMemory, '--grid-samples requires --grid-memory');
  assert.ok(Number.isSafeInteger(gridSamples) && gridSamples > 0);
  const { WebSocketServer } = require('ws');
  assert.ok(Number.isSafeInteger(settleMs) && settleMs >= 0);
  assert.ok(Number.isSafeInteger(soakMs) && soakMs >= 0);
  assert.ok(Number.isSafeInteger(quietMs) && quietMs >= 0);
  assert.ok(Number.isSafeInteger(cycles) && cycles >= 1);
  assert.ok(Number.isSafeInteger(tickMs) && tickMs >= 20);
  if (display != null) {
    assert.ok(['system', '1', '1.25', '2'].includes(display) && !benchmark && !soakMs);
  }
  if (lifecycle) assert.ok(!benchmark && !soakMs && !display, 'Keep lifecycle faults separate from timings');
  if (farmCycles) assert.ok(!benchmark && !soakMs && !display && !lifecycle, 'Use a separate farm fixture');
  if (restartGrid) assert.ok(!benchmark && !soakMs && !display && !lifecycle && !farmCycles, 'Use a separate Grid restart');
  if (backgroundCycles) {
    assert.ok(!benchmark && !soakMs && !display && !lifecycle && !farmCycles && !restartGrid, 'Use separate background cycles');
  }
  if (cycles > 1 || tickMs !== 500) assert.ok(soakOnly && quietMs, 'Cycle probes require --soak-only and --quiet-ms');
  if (heapProbe || quietMs) assert.ok(soakMs > 0 && !benchmark, 'Memory probes need --soak-ms without --benchmark');
  if (soakOnly) assert.ok(soakMs > 0 && !benchmark, '--soak-only needs --soak-ms without --benchmark');
  if (minimalPreload) assert.ok(soakOnly && staticPage, '--minimal-preload requires --soak-only --static-page');
  if (cachedCatalog || option('catalog-requests') != null) {
    assert.ok(soakOnly && !minimalPreload, 'Catalog controls require --soak-only with the production preload');
    assert.ok(Number.isSafeInteger(catalogRequests) && catalogRequests >= 0 && catalogRequests * 200 < soakMs,
      'Allow at least 200 ms per catalog request during active traffic');
  }
  let catalogFetches = 0;
  const server = http.createServer((request, response) => {
    if (request.url === '/assets/creatures.json' || request.url === '/assets/items.json') catalogFetches++;
    if (request.url !== '/app' && !(backgroundCycles && request.url === '/app?second')) {
      return response.writeHead(404).end();
    }
    if (lifecycle && fs.existsSync(path.join(profile, 'hold-load'))) {
      fs.writeFileSync(path.join(profile, 'load-started'), '');
      return; // The fixture hibernates the slot while this response is pending.
    }
    if (lifecycle && fs.existsSync(path.join(profile, 'fail-load'))) return response.destroy();
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(`<!doctype html><title>Local session</title>
      <body style="background:#2266aa;color:white">
      <script>
        const socket = new WebSocket('ws://' + location.host);
        socket.onmessage = event => {
          ${minimalPreload ? "window.dispatchEvent(new CustomEvent('station-frame', { detail: event.data }));" : ''}
          ${staticPage ? '' : "document.body.textContent = 'Local session ' + JSON.parse(event.data).estado.xp;"}
        };
      </script>`);
  });
  const sockets = new WebSocketServer({ server });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'station-native-'));
  const pauseFile = path.join(profile, 'pause-fixture');
  sockets.on('connection', (socket, request) => {
    if (request.url === '/replay') {
      // Only the loopback test page opens these sockets. Echo each synthetic
      // frame so it crosses the real observer, isolated preload and main IPC.
      socket.on('message', data => socket.send(data.toString()));
      return;
    }
    let xp = 0;
    socket.send(JSON.stringify({ t: 'welcome', estado: { level: 8, xp, xpProximo: 100000, pokemons: [] } }));
    const timer = setInterval(() => {
      if (quietMs && fs.existsSync(pauseFile)) return;
      socket.send(JSON.stringify({ t: 'estado', estado: { xp: ++xp } }));
    }, tickMs);
    socket.on('close', () => clearInterval(timer));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const config = createConfigStore(profile);
    if (cachedCatalog) {
      const { CATALOG_CACHE_FILENAME, saveCatalogCache } = require('../electron/catalog-cache');
      assert.ok(saveCatalogCache(path.join(profile, CATALOG_CACHE_FILENAME), {
        version: 'live', species: [{ pokeId: 1, name: 'Local species' }],
        items: [{ id: 205, name: 'Revive', category: 'revive' }],
      }));
    }
    const { accounts } = config.get();
    accounts[1].name = 'Northern Highlands Farm';
    config.update({
      accounts, gameUrl: 'http://127.0.0.1:' + server.address().port + '/app',
      windowBounds: { width: 1280, height: 800 }, heroCycle: 'day',
      ...(dashboardControl ? { motionMode: dashboardMotion } : {}),
      ...(lifecycle || backgroundCycles ? { notifications: { enabled: false } } : {}),
    });
    const env = { ...process.env, POKEIDLE_DATA_DIR: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.POKEIDLE_SMOKE_TEST;
    const args = [__filename, '--user-data-dir=' + profile, '--settle-ms=' + settleMs, '--soak-ms=' + soakMs];
    if (benchmark) args.push(gridMemory ? '--grid-memory' : '--benchmark');
    if (gridTrace) args.push('--grid-trace');
    if (gridMemory) args.push('--grid-samples=' + gridSamples, '--layout-changes=' + layoutChanges, '--grid-rounds=' + gridRounds);
    if (dashboardControl) args.push('--dashboard-control=' + dashboardControl, '--dashboard-motion=' + dashboardMotion,
      '--dashboard-repeats=' + dashboardRepeats);
    if (skipSnapshots) args.push('--skip-snapshots');
    if (shellHeap) args.push('--shell-heap');
    if (stateReads) args.push('--state-reads');
    if (lifecycle) args.push('--lifecycle', '--trace-warnings');
    if (farmCycles) args.push('--farm-cycles', '--trace-warnings');
    if (backgroundCycles) args.push('--background-cycles', '--trace-warnings');
    if (staticPage) args.push('--static-page');
    if (minimalPreload) {
      prepareControl(profile);
      args.push('--minimal-preload');
    }
    if (soakOnly) args.push('--soak-only');
    if (catalogRequests) args.push('--catalog-requests=' + catalogRequests);
    if (heapProbe) args.push('--heap');
    if (quietMs) args.push('--quiet-ms=' + quietMs);
    args.push('--cycles=' + cycles, '--tick-ms=' + tickMs);
    if (display) {
      args.push('--display=' + display);
      if (display !== 'system') args.push('--force-device-scale-factor=' + display);
      if (option('captures')) args.push('--captures=' + path.resolve(option('captures')));
    }
    if (process.platform === 'linux') args.unshift('--no-sandbox');
    for (const phase of restartGrid ? ['save', 'restore'] : [null]) {
      const child = spawn(require('electron'), phase ? [...args, '--grid-phase=' + phase] : args, {
        env, stdio: 'inherit', windowsHide: true,
        timeout: 90000 + cycles * (soakMs + quietMs + 5000) + (benchmark ? settleMs * 4 : 0) + (gridSamples - 1) * 3000
          + (gridRounds - 1) * (settleMs + gridSamples * 3000 + 20000)
          + (dashboardRepeats - 1) * (settleMs + 10000),
      });
      const [code, signal] = await once(child, 'exit');
      assert.equal(code, 0, 'Native stage check failed (' + (signal || code) + ')');
      if (soakOnly && !minimalPreload) {
        console.log('CATALOG:' + JSON.stringify({ cachedCatalog, catalogRequests, catalogFetches }));
        if (cachedCatalog) assert.equal(catalogFetches, 0, 'Cached fixture retried a missing catalog');
        else if (catalogRequests) assert.ok(catalogFetches > 0, 'Expected missing catalog requests');
      }
      if (backgroundCycles) {
        await until(() => sockets.clients.size === 0, 'application quit released all loopback sockets');
        console.log('PASS  Electron exited cleanly and released all loopback sockets');
      }
    }
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

async function until(check, label) {
  const deadline = Date.now() + 8000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await delay(40);
  }
}

function stageGeometry() {
  const rect = el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return { x: left, y: top, width, height };
  };
  const stage = document.querySelector('#viewport-stage');
  const canvas = document.querySelector('#stage-overlay-canvas');
  const cells = Object.fromEntries([...stage.children].map(cell => [cell.dataset.stageSlot, rect(cell)]));
  return {
    stage: rect(stage), cells, overlay: rect(canvas),
    frame: canvas.classList.contains('has-frame'), visible: canvas.classList.contains('visible'),
    buffer: [canvas.width, canvas.height], focus: document.activeElement.id,
  };
}

function assertAligned(actual, expected, label) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(actual[key] - expected[key]) <= 1,
      label + ' ' + key + ' was ' + actual[key] + ', expected ' + expected[key]);
  }
}

async function checkStage(win, evaluate, click) {
  const { session } = require('electron');
  const sessions = new Map(ACCOUNT_IDS.map(id => [session.fromPartition('persist:pokeidle-' + id), id]));
  const geometry = () => evaluate('(' + stageGeometry.toString() + ')()');
  const frames = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  async function checkLayout(layout) {
    await until(() => evaluate('document.querySelector("#viewport-stage").classList.contains("layout-' + layout + '")'), layout);
    await frames();
    const { cells } = await geometry();
    // A quick return from 1×2 can reuse hidden views for 250 ms. Only
    // the selected pair may be visible, even during that interval.
    const views = win.contentView.children.filter(view => view.getVisible());
    assert.equal(views.length, layout === '1x2' ? 2 : 4);
    assert.equal(Object.keys(cells).length, views.length);
    for (const view of views) {
      const id = sessions.get(view.webContents.session);
      assert.ok(cells[id], 'Unexpected native view for ' + id);
      assertAligned(view.getBounds(), cells[id], layout + ' ' + id);
    }
  }

  for (const width of [1280, 960]) {
    win.setSize(width, width === 1280 ? 800 : 620);
    // Restore both hidden panes at their previous bounds before changing the pair.
    await click('[data-grid-layout="2x2"]');
    await checkLayout('2x2');
    const panes = win.contentView.children.map(view => view.webContents);
    for (const wc of panes) {
      await wc.executeJavaScript(`
        window.hiddenDuringSwitch = 0;
        document.addEventListener('visibilitychange', window.countHides = () => {
          if (document.hidden) window.hiddenDuringSwitch++;
        });
      `);
    }
    for (const layout of ['1x2', '2x2']) {
      await click('[data-grid-layout="' + layout + '"]');
      await checkLayout(layout);
    }
    for (const wc of panes) {
      const hides = await wc.executeJavaScript(`
        document.removeEventListener('visibilitychange', window.countHides);
        window.hiddenDuringSwitch
      `);
      if (win.isFocused()) assert.equal(hides, 0, 'Brief pair selection suspended ' + sessions.get(wc.session));
      assert.equal(wc.getBackgroundThrottling(), true, 'Balanced throttling after quick return');
    }
    for (const layout of ['1x2', 'focus']) {
      await click('[data-grid-layout="' + layout + '"]');
      await checkLayout(layout);
      if (layout === '1x2') {
        await until(() => win.contentView.children.length === 2, 'settled pair detaches both hidden panes');
        assert.ok(panes.every(wc => wc.getBackgroundThrottling()), 'Balanced throttling after detachment');
        await checkLayout(layout);
        const pair = width === 1280 ? ['farm-2', 'farm-3'] : ['main', 'farm-1'];
        for (const [i, id] of pair.entries()) {
          await evaluate(`{
            const select = document.getElementById('grid-pair-${i ? 'b' : 'a'}');
            select.value = '${id}';
            select.dispatchEvent(new Event('change', { bubbles: true }));
          }`);
          await until(() => evaluate(`document.querySelectorAll('[data-stage-slot]')[${i}]?.dataset.stageSlot === '${id}'`), 'pair change');
          await checkLayout(layout);
        }
      }
    }
    await evaluate(`{
      const select = document.querySelector('#grid-focus-select');
      select.value = 'farm-1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }`);
    await until(() => evaluate('document.querySelector("[data-stage-slot]").dataset.stageSlot === "farm-1"'), 'focus swap');
    await checkLayout('focus');
    await click('#toggle-scout-drawer');
    await until(() => evaluate('document.querySelector(\'[data-scout-slot="farm-1"]\')?.getAttribute("aria-pressed") === "true"'), 'Scout target');
    await frames();
    await checkLayout('focus');
    await click('#scout-expand');
    assert.equal(await evaluate(`document.querySelector('#scout-drawer').getAnimations()
      .some(a => a.transitionProperty === 'width')`), false, 'Native stage width must change in one step');
    await frames();
    await checkLayout('focus');
    // Four non-empty bitmaps can still contain the window background after resize.
    // Sample the existing readiness capture so a failed overlay identifies which
    // fixture pane changed. Keep the same timing and require every final pixel.
    let beforePalette;
    await until(async () => {
      beforePalette = await evaluate(`pokeidleClient.captureStageFrame().then(frame =>
        frame?.slots.map(({ slotId, bitmapWidth, bitmapHeight, buffer }) => {
          const center = 4 * (Math.floor(bitmapHeight / 2) * bitmapWidth + Math.floor(bitmapWidth / 2));
          return [slotId, ...buffer.slice(center, center + 4)];
        }))`);
      return beforePalette?.length === 4;
    }, 'all stage bitmaps');
    await evaluate('document.getElementById("open-command-palette").focus()');
    await click('#open-command-palette');
    await until(() => evaluate('document.getElementById("command-palette").open'), 'palette');
    assert.equal(win.contentView.children.length, 0, 'Views still covering the dialog');
    const snapshot = await geometry();
    assert.ok(snapshot.frame, 'Missing Grid snapshot');
    assertAligned(snapshot.overlay, snapshot.stage, 'Palette backdrop');
    const readCenters = () => evaluate(`(() => {
      const canvas = document.getElementById('stage-overlay-canvas');
      const ctx = canvas.getContext('2d');
      const stage = canvas.getBoundingClientRect();
      return [...document.querySelectorAll('[data-stage-slot]')].map(cell => {
        const r = cell.getBoundingClientRect();
        const pixel = ctx.getImageData(r.left - stage.left + r.width / 2, r.top - stage.top + r.height / 2, 1, 1);
        return [cell.dataset.stageSlot, ...pixel.data];
      });
    })()`);
    const checkCenters = async phase => {
      const pixels = await readCenters();
      assert.equal(pixels.length, 4, 'Expected four local sessions in snapshot');
      for (const [slot, ...pixel] of pixels) {
        assert.deepEqual(pixel, [34, 102, 170, 255],
          'Missing local session in snapshot ' + JSON.stringify({ phase, width, slot, beforePalette, pixels }));
      }
    };
    await checkCenters('first open');
    win.setSize(width === 1280 ? 960 : 1280, 720);
    await frames();
    const resized = await geometry();
    assertAligned(resized.overlay, resized.stage, 'Resized backdrop');
    await click('#command-palette-close');
    await until(async () => !(await geometry()).visible, 'backdrop release');
    const closed = await geometry();
    assert.deepEqual(closed.buffer, [0, 0]);
    assert.equal(closed.focus, 'open-command-palette');
    await checkLayout('focus');
    await click('#open-command-palette');
    await until(() => evaluate('document.getElementById("command-palette").open'), 'palette for monitor');
    await checkCenters('reopen after resize');
    await click('[data-command-id="open-monitor"]');
    await until(() => evaluate('!!document.querySelector("#resource-monitor-dialog[open] #rm-processes-body tr")'), 'monitor from palette');
    await frames();
    assert.equal(win.contentView.children.length, 0, 'Native panes covering monitor');
    assert.ok((await geometry()).frame, 'Palette to monitor lost the Grid snapshot');
    await click('#rm-close-btn');
    await until(async () => !(await geometry()).visible, 'monitor overlay release');
    assert.deepEqual((await geometry()).buffer, [0, 0]);
    assert.equal((await geometry()).focus, 'open-command-palette');
    await checkLayout('focus');
    await click('#scout-expand');
    await click('#scout-close');
    await frames();
    await checkLayout('focus');
  }
}

async function checkGridRecovery({ win, profile, evaluate, click, xp }) {
  win.setSize(960, 620);
  await click('[data-grid-layout="focus"]');
  await until(() => evaluate('document.querySelector(".layout-focus [data-stage-slot]")?.dataset.stageSlot === "main"'), 'Main focus pane');
  await click('#toggle-scout-drawer');
  await click('#scout-expand');
  await click('#grid-subbar [data-slot-id="farm-3"]');
  const start = '[data-stage-slot="farm-3"] [data-slot-action="start"]';
  const reload = '[data-stage-slot="farm-2"] [data-slot-action="reload"]';
  await until(() => evaluate(`!!document.querySelector('${start}')`), 'sleeping Farm 3');
  const fail = path.join(profile, 'fail-load');
  fs.writeFileSync(fail, '');
  try {
    await evaluate('pokeidleClient.slotAction("farm-2", "reload").then(() => true)');
    await until(() => evaluate(`!!document.querySelector('${reload}')`), 'failed Farm 2');
  } finally {
    fs.unlinkSync(fail);
  }
  // Recover the bottom two panes independently before the automatic retry.
  win.webContents.focus();
  await evaluate(`document.querySelector('${start}').focus()`);
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Space' });
  await until(async () => Number.isFinite((await xp())[3]), 'keyboard Start');
  assert.equal(await evaluate('document.activeElement.dataset.gridFocus'), 'farm-3');
  const point = await evaluate(`(() => {
    const el = document.querySelector('${reload}');
    const r = el.getBoundingClientRect();
    const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  assert.ok(point, 'Reload outside the visible Focus pane');
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  await until(() => evaluate('document.activeElement.dataset.gridFocus === "farm-2"'), 'mouse Reload');
  await until(async () => (await xp()).every(Number.isFinite) && win.contentView.children.length === 4, 'four active panes');
  assert.equal(await evaluate('document.querySelector("[data-grid-focus][aria-pressed=true]").dataset.gridFocus'), 'main');
  assert.equal(await evaluate('document.querySelector("[data-scout-slot][aria-pressed=true]").dataset.scoutSlot'), 'main');
  await click('#scout-expand');
  await click('#scout-close');
  await click('[data-grid-layout="2x2"]');
  await until(() => evaluate('!!document.querySelector("#viewport-stage.layout-2x2")'), 'Grid reset');
  console.log('PASS  Compact Grid recovery with wide Scout, keyboard Start and mouse Reload');
}

async function checkReconnect(win, evaluate, switchView) {
  const { session } = require('electron');
  const read = () => evaluate('pokeidleClient.getState().then(s => s.slots)');
  const before = await read();
  const channels = [];
  const player = xp => ({ level: 8, xp, xpProximo: 100000, pokemons: [] });
  const kill = { t: 'batalha', ev: [{ k: 'morte', quem: 'selvagem', xpTreinador: 10, xpPokemon: 5, ouro: 3 }] };
  await Promise.all(['main', 'farm-2'].map(async (id, index) => {
    const partition = session.fromPartition('persist:pokeidle-' + id);
    const view = win.contentView.children.find(v => v.webContents.session === partition);
    const page = script => view.webContents.executeJavaScript(script);
    const open = name => page(`new Promise(resolve => {
      const ws = window.${name} = new WebSocket('ws://' + location.host + '/replay');
      ws.onopen = () => resolve(true);
    })`);
    const close = name => page(`new Promise(resolve => {
      ${name}.onclose = () => resolve(true);
      ${name}.close();
    })`);
    const send = (name, packet) => page(`new Promise(resolve => {
      ${name}.onmessage = () => resolve(true);
      ${name}.send(${JSON.stringify(JSON.stringify(packet))});
    })`);
    const slot = async () => (await read())[id];
    const xp = 1000 + index * 100;
    const first = before[id].welcomeRevision;
    await open('older');
    await send('older', { t: 'welcome', estado: player(xp) });
    await send('older', kill);
    await until(async () => (await slot()).sessionSummary?.defeats === 1, id + ' first kill');
    await open('newer');
    await send('newer', { t: 'welcome', estado: player(xp + 1) });
    await send('older', { t: 'estado', estado: { xp: 9999 } });
    await send('older', kill);
    await send('older', { t: 'welcome', estado: player(9999) });
    await close('older');
    await send('newer', { t: 'campo.init', slug: 'route', sl: 7 });
    await send('newer', { t: 'campo.init', slug: 'late', sl: 6 });
    await send('newer', kill);
    await until(async () => (await slot()).sessionSummary?.defeats === 2, id + ' second kill');
    const active = await slot();
    assert.equal(active.trainerXp, xp + 1);
    assert.equal(active.welcomeRevision, first + 2);
    assert.equal(active.currentZone, 'route');
    const { trainerXp, pokemonXp, netProfit } = active.sessionSummary;
    assert.deepEqual([trainerXp, pokemonXp, netProfit], [20, 10, 6]);
    await close('newer');
    await until(async () => !(await slot()).connected, id + ' socket closure');
    assert.equal((await slot()).currentZone, null);
    await open('replacement');
    await send('replacement', { t: 'welcome' });
    await send('replacement', { t: 'estado', estado: { xp: 8888 } });
    await until(async () => (await slot()).welcomeRevision === first + 3, id + ' empty welcome');
    assert.equal((await slot()).trainerXp, null);
    await send('replacement', { t: 'estado', estado: { full: true, ...player(xp + 2) } });
    await until(async () => (await slot()).trainerXp === xp + 2, id + ' full player');
    assert.equal((await slot()).sessionSummary.defeats, 2);
    // The observer has retired the previous connection even if main rejects
    // the replacement's player list. Its deltas must not patch the old player.
    await open('malformed');
    await send('malformed', { t: 'welcome', estado: { pokemons: [null] } });
    await send('malformed', { t: 'estado', estado: { xp: 3333 } });
    await until(async () => (await slot()).trainerXp !== xp + 2, id + ' rejected welcome');
    assert.equal((await slot()).trainerXp, null, id + ' mixed two connections');
    await send('malformed', { t: 'welcome', estado: player(xp + 3) });
    await until(async () => (await slot()).trainerXp === xp + 3, id + ' recovered welcome');
    channels[index] = estado => send('malformed', { t: 'estado', estado });
  }));
  await until(async () => {
    const slots = await read();
    return ['farm-1', 'farm-3'].every(id => slots[id].trainerXp > before[id].trainerXp &&
      slots[id].welcomeRevision === before[id].welcomeRevision && slots[id].sessionSummary.defeats === 0);
  }, 'uninterrupted peers');
  console.log('PASS  Concurrent reconnect, late frames, socket close, recovery and session totals');
  await switchView('dashboard');
  const checkXp = async expected => {
    await until(() => evaluate(`['main','farm-2'].every((id,i) => {
      const card = document.querySelector('[data-card-slot="' + id + '"]');
      const readings = ['.xp-percent', '.trainer-xp-percent'].map(sel => {
        const el = card.querySelector(sel);
        return el.getClientRects().length && el.textContent;
      });
      return readings.join('/') === ${JSON.stringify(expected)}[i];
    })`), 'Dashboard XP ' + expected.join(', '));
  };
  await Promise.all(channels.map((send, i) => send({ activeId: 7, xp: i ? 20 : 80, xpProximo: 80, pokemons: [
    { id: 7, name: 'Peak', level: 8, xp: 35, xpProximo: 100 },
  ] })));
  await checkXp(['35%/100%', '35%/25%']);
  await channels[0]({ level: 9, xp: 0 });
  await checkXp(['35%/0%', '35%/25%']);
  await channels[1]({ updatedPokemons: [{ id: 7, xp: 60 }] });
  await channels[0]({ pkMud: [{ id: '7', xp: 40 }] });
  await checkXp(['40%/0%', '60%/25%']);
  await channels[0]({ xpNivel: 1000000, xp: 1000250, xpProximo: 1001000,
    pkMud: [{ id: 7, xpNivel: 900000, xp: 900120, xpProximo: 900200 }] });
  await checkXp(['60%/25%', '60%/25%']);
  await channels[0]({ level: 10, xpNivel: 1001000, xp: 1001000, xpProximo: 1002200,
    updatedPokemons: [{ id: 7, xp: 900150 }] });
  await checkXp(['75%/0%', '60%/25%']);
  console.log('PASS  Independent partner and trainer XP after reconnect on Main and Farm 2');
}

async function checkLifecycle({ win, profile, evaluate, switchView, count }) {
  const { session } = require('electron');
  const read = () => evaluate('pokeidleClient.getState().then(s => s.slots)');
  const action = (id, name) => evaluate(`pokeidleClient.slotAction("${id}", "${name}").then(() => true)`);
  const hold = path.join(profile, 'hold-load');
  const fail = path.join(profile, 'fail-load');
  fs.writeFileSync(hold, '');
  await action('main', 'start');
  await until(() => fs.existsSync(path.join(profile, 'load-started')), 'held page request');
  assert.equal((await read()).main.status, 'loading');
  await action('main', 'hibernate');
  fs.unlinkSync(hold);
  await until(() => count() === 1, 'release while loading');

  for (const id of ACCOUNT_IDS) {
    const slot = async () => (await read())[id];
    await action(id, 'start');
    await switchView(id);
    // The local welcome can arrive before the next frame sends the stage bounds.
    await until(async () => (await slot()).connected && count() === 2 &&
      win.contentView.children.length === 1, id + ' alone and attached');
    const state = await read();
    assert.ok(ACCOUNT_IDS.every(key => key === id || state[key].status === 'hibernated'));
    const page = win.contentView.children[0].webContents;
    assert.equal(page.session, session.fromPartition('persist:pokeidle-' + id));
    assert.equal(new URL(page.getURL()).hostname, '127.0.0.1');
    await action(id, 'toggle-mute');
    assert.equal(page.isAudioMuted(), !state[id].muted);
    await action(id, 'toggle-mute');
    const revision = state[id].welcomeRevision;
    if (id === 'farm-1') {
      // Only crash the isolated test renderer. Do not disturb any other app.
      page.forcefullyCrashRenderer();
      await until(async () => (await slot()).status === 'crashed', 'renderer crash');
      assert.equal((await slot()).connected, false);
      assert.equal(win.contentView.children.length, 0);
    } else if (id === 'farm-2') {
      fs.writeFileSync(fail, '');
      let failures = 0;
      const failed = (_event, code, _description, _url, mainFrame) => {
        if (mainFrame && code !== -3) failures++;
      };
      page.on('did-fail-load', failed);
      await action(id, 'reload');
      await until(async () => failures >= 2 && (await slot()).recovering, 'failed automatic retry');
      page.removeListener('did-fail-load', failed);
      fs.unlinkSync(fail);
      assert.equal((await slot()).status, 'failed');
      assert.equal((await slot()).connected, false);
      await action(id, 'reload');
    } else {
      await action(id, 'reload');
    }
    await until(async () => {
      const s = await slot();
      return s.connected && s.welcomeRevision > revision && !s.recovering &&
        win.contentView.children.length === 1;
    }, id + ' recovery');
    assert.equal(win.contentView.children[0].webContents.session, session.fromPartition('persist:pokeidle-' + id));
    await switchView('dashboard');
    await action(id, 'hibernate');
    await until(() => count() === 1, id + ' hibernation');
    console.log('PASS  Solo ' + id + ' reload/recovery, mute and hibernation');
  }
}

// Timed in the renderer. The class changes after setGridLayout has applied the native
// bounds, written the preferences and returned the new config over IPC.
async function replay(skipSnapshots, layoutChanges, stateReads) {
  const stage = document.getElementById('viewport-stage');
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const captures = [];
  let captureBytes = 0;
  for (let i = 0; !skipSnapshots && i < 22; i++) {
    await nextFrame();
    const start = performance.now();
    const frame = await window.pokeidleClient.captureStageFrame();
    if (i >= 2 && frame?.slots.length === 4) {
      captures.push(performance.now() - start);
      captureBytes = frame.slots.reduce((sum, slot) => sum + slot.buffer.byteLength, 0);
    }
  }
  const clicks = [];
  const byLayout = { focus: [], '1x2': [], '2x2': [] };
  for (let i = 0; i < 110; i++) {
    // Keep the frame count and end in the same pair as the full replay.
    if (i < 110 - layoutChanges) {
      await nextFrame();
      if (stateReads) await window.pokeidleClient.getState();
      await nextFrame();
      continue;
    }
    const layout = ['focus', '1x2', '2x2'][i % 3];
    const button = document.querySelector('[data-grid-layout="' + layout + '"]');
    await nextFrame();
    const changed = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (stage.classList.contains('layout-' + layout)) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(stage, { attributes: true, attributeFilter: ['class'] });
    });
    const start = performance.now();
    button.click();
    await changed;
    stage.getBoundingClientRect();
    if (i >= 10) {
      const elapsed = performance.now() - start;
      clicks.push(elapsed);
      byLayout[layout].push(elapsed);
    }
    await nextFrame();
  }
  return {
    captureSamples: captures.length, captureP95Ms: skipSnapshots ? null : p95(captures), captureBytes,
    clickSamples: clicks.length, clickP95Ms: layoutChanges < 110 ? null : p95(clicks),
    layoutP95Ms: layoutChanges < 110 ? null : Object.fromEntries(Object.entries(byLayout).map(([key, times]) => [key, p95(times)])),
  };
}

const rendererRoles = new Map();
async function recordShellHeap(win, label) {
  const page = win.webContents;
  const pid = page.getOSProcessId();
  const liveNodes = await page.executeJavaScript('document.querySelectorAll("*").length');
  const probe = page.debugger;
  probe.attach();
  try {
    const heap = await probe.sendCommand('Runtime.getHeapUsage');
    const dom = await probe.sendCommand('Memory.getDOMCounters');
    console.log('SHELL:' + JSON.stringify({ label, pid, at: Date.now(), liveNodes, ...heap, ...dom }));
  } finally {
    probe.detach();
  }
}

// Diagnostic only. Attach just long enough to read aggregate counters from
// our local pages. Leave normal samples and automated timings uninstrumented.
async function recordHeaps(win, label, collect = false) {
  const { app, webContents } = require('electron');
  const rows = [];
  for (const page of webContents.getAllWebContents()) {
    const pid = page.getOSProcessId();
    const role = rendererRoles.get(pid);
    if (!role) continue;
    assert.equal(new URL(page.getURL()).hostname, '127.0.0.1');
    const probe = page.debugger;
    probe.attach();
    try {
      if (collect) await probe.sendCommand('HeapProfiler.collectGarbage');
      const heap = await probe.sendCommand('Runtime.getHeapUsage');
      const dom = await probe.sendCommand('Memory.getDOMCounters');
      rows.push({ pid, role, ...heap, ...dom });
    } finally {
      probe.detach();
    }
  }
  assert.equal(rows.length, ACCOUNT_IDS.length);
  console.log('HEAP:' + JSON.stringify({ label, staticPage, at: Date.now(), rows }));
  recordProcesses(win, label, app.getAppMetrics());
}

function recordProcesses(win, label, metrics) {
  const rows = metrics.map(p => ({
    pid: p.pid,
    role: p.pid === win.webContents.getOSProcessId() ? 'shell' : rendererRoles.get(p.pid) || p.name || p.type,
    type: p.type,
    privateMB: Number.isFinite(p.memory.privateBytes) ? +(p.memory.privateBytes / 1024).toFixed(2) : null,
  }));
  console.log('PROCESSES:' + JSON.stringify({ label, staticPage, at: Date.now(), rows }));
}

async function sample(win, label, durationMs) {
  const { app, ipcMain } = require('electron');
  // Browser CPU includes other Chromium threads. Keep main-thread time and
  // the count of loopback deliveries separate from process-wide samples.
  const traceGrid = gridMemory && label === 'grid';
  let packets = 0;
  const increment = () => { packets++; };
  if (traceGrid) ipcMain.on('game:packet', increment);
  const thread = traceGrid && process.threadCpuUsage?.();
  const start = performance.now();
  const before = new Map(app.getAppMetrics().map(p => [p.pid, p.cpu.cumulativeCPUUsage]));
  await delay(durationMs);
  const metrics = app.getAppMetrics();
  const elapsed = (performance.now() - start) / 1000;
  const delta = thread && process.threadCpuUsage(thread);
  if (traceGrid) ipcMain.removeListener('game:packet', increment);
  const cpu = p => (p.cpu.cumulativeCPUUsage - (before.get(p.pid) ?? p.cpu.cumulativeCPUUsage)) / elapsed * 100;
  const round = n => Math.round(n * 100) / 100;
  const shell = metrics.find(p => p.pid === win.webContents.getOSProcessId());
  const snapshot = {
    label, seconds: round(elapsed), renderers: metrics.filter(p => p.type === 'Tab').length,
    privateMB: metrics.every(p => Number.isFinite(p.memory.privateBytes))
      ? round(metrics.reduce((sum, p) => sum + p.memory.privateBytes, 0) / 1024) : null,
    cpu: round(metrics.reduce((sum, p) => sum + cpu(p), 0)), shellCpu: round(cpu(shell)),
    ...(traceGrid ? {
      packets, mainThreadCpu: delta ? round((delta.user + delta.system) / (elapsed * 10000)) : null,
    } : {}),
    processCpu: metrics.map(p => ({
      role: p === shell ? 'shell' : rendererRoles.get(p.pid) || p.name || p.type,
      pid: p.pid, cpu: round(cpu(p)),
    })),
    focused: win.isFocused(), minimized: win.isMinimized(),
  };
  console.log('SAMPLE:' + JSON.stringify(snapshot));
  if (soakMs || gridMemory) recordProcesses(win, label, metrics);
  assert.equal(snapshot.minimized, ['minimized', 'quiet'].includes(label), 'Window state changed during ' + label);
  return snapshot;
}

async function checkMinimized(win, evaluate, xp) {
  assert.ok(await evaluate('!!document.querySelector(".hero-scene .hero-cloud")'), 'Missing Dashboard scene');
  if (dashboardControl) {
    // The active-view marker can change before the hero's frame runs.
    await until(async () => await evaluate('document.querySelector(".hero-scene").classList.contains("paused")') ===
      (dashboardMotion === 'off'), 'Dashboard motion ' + dashboardMotion);
    console.log('CONTROL:' + JSON.stringify({ dashboardControl, dashboardMotion }));
  }
  // On Windows an occluded, unminimized window can become hidden as soon
  // as throttling resumes. Check the visible Dashboard mode first.
  win.webContents.setBackgroundThrottling(true);
  win.minimize();
  // Electron can keep the document visible when embedded views are present.
  // Check computed motion even when the pause comes from the window blur rule.
  const paused = () => evaluate(`[...document.querySelectorAll('.hero-cloud,.hero-glint,.hero-star')].every(el =>
    getComputedStyle(el).animationPlayState === 'paused' || getComputedStyle(el).animationName === 'none')`);
  await until(() => win.isMinimized() && paused(), 'paused scene');
  if (gridMemory) recordProcesses(win, 'minimize-start', require('electron').app.getAppMetrics());
  if (heapProbe) await recordHeaps(win, 'initial');
  for (let cycle = 1; cycle <= cycles; cycle++) {
    if (cycles > 1) console.log('CYCLE:' + JSON.stringify({ cycle, cycles, tickMs, soakMs, quietMs }));
    await trafficCycle(win, xp, paused);
  }
  if (shellHeap) await recordShellHeap(win, 'minimized');
  if (dashboardControl === 'hold') {
    // Match the three-second gaps without ever restoring the window.
    for (let repeat = 1; repeat <= dashboardRepeats; repeat++) {
      console.log('DASHBOARD:' + JSON.stringify({ dashboardControl, repeat, dashboardRepeats }));
      await delay(3000);
      await trafficCycle(win, xp, paused);
    }
  }
  win.restore();
  win.webContents.setBackgroundThrottling(false);
  const scene = dashboardMotion === 'off' ? '.hero-scene.paused' : '.hero-scene:not(.paused)';
  await until(() => !win.isMinimized() && evaluate('!!document.querySelector("' + scene + '") && !document.hidden'), 'restored scene');
}

async function trafficCycle(win, xp, paused) {
  const pauseFile = path.join(process.env.POKEIDLE_DATA_DIR, 'pause-fixture');
  const initial = await xp();
  if (fs.existsSync(pauseFile)) fs.unlinkSync(pauseFile);
  let last = initial;
  const start = Date.now();
  // Repeat only the production preload's catalog request on two local pages.
  // Their peers see the same XP load and keep the normal retry schedule.
  let retryTimer;
  let sent = 0;
  if (catalogRequests) {
    const targets = require('electron').webContents.getAllWebContents()
      .filter(page => ['main', 'farm-2'].includes(rendererRoles.get(page.getOSProcessId())));
    assert.equal(targets.length, 2);
    for (const page of targets) assert.equal(new URL(page.getURL()).hostname, '127.0.0.1');
    retryTimer = setInterval(() => {
      for (const page of targets) page.send('game:request-catalog');
      if (++sent === catalogRequests) clearInterval(retryTimer);
    }, 200);
  }
  const duration = Math.max(soakMs, benchmark ? settleMs + 3000 : 0);
  let interval = 0;
  if (dashboardControl) {
    for (const ms of [0, 1000, 3000, 5000, 10000, 15000, 20000]) {
      if (ms >= settleMs) break;
      if (ms) await delay(Math.max(0, start + ms - Date.now()));
      recordProcesses(win, 'settle-' + ms, require('electron').app.getAppMetrics());
    }
    await delay(Math.max(0, start + settleMs - Date.now()));
  } else if (benchmark) await delay(settleMs);
  do {
    const ms = Math.max(1000, Math.min(60000, start + duration - Date.now()));
    const result = await sample(win, 'minimized', ms);
    assert.ok(result.minimized);
    assert.ok(await paused(), 'Scene resumed while minimized');
    assert.equal(result.renderers, 5);
    const current = await xp();
    assert.ok(current.every((value, i) => value > last[i]), 'Stalled session while minimized');
    last = current;
    interval++;
    if (heapProbe && (interval % 5 === 0 || Date.now() - start >= duration)) {
      await recordHeaps(win, 'active-' + interval);
    }
  } while (Date.now() - start < duration);
  if (catalogRequests) {
    clearInterval(retryTimer);
    assert.equal(sent, catalogRequests, 'Catalog replay did not finish before quiet interval');
  }
  console.log('TICKS:' + JSON.stringify({ elapsedMs: Date.now() - start, ticks: last.map((n, i) => n - initial[i]) }));
  if (quietMs) {
    fs.writeFileSync(pauseFile, '');
    await delay(1500); // Let the last in-flight packet reach the main process.
    const baseline = await xp();
    assert.ok(baseline.every(Number.isFinite));
    const end = Date.now() + quietMs;
    do {
      const result = await sample(win, 'quiet', Math.min(60000, Math.max(1, end - Date.now())));
      assert.equal(result.renderers, 5);
      assert.ok(await paused());
      assert.deepEqual(await xp(), baseline, 'Unexpected activity or disconnect during quiet tail');
    } while (Date.now() < end);
    if (heapProbe) {
      await recordHeaps(win, 'quiet-end');
      // Separate the intervention from all observations of normal behavior.
      await recordHeaps(win, 'after-gc', true);
    }
  }
}

async function exercise() {
  const { app, BrowserWindow } = require('electron');
  const profile = process.env.POKEIDLE_DATA_DIR;
  assert.ok(profile && path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('station-native-'));
  assert.ok(process.argv.includes('--user-data-dir=' + profile));
  const checkFarm = farmCycles && require('./native-farm.cjs').install();
  const checkBackground = backgroundCycles && require('./native-background.cjs').install();
  if (minimalPreload) {
    console.log('CONTROL: static loopback with minimal preload');
    require(path.join(profile, 'control', 'electron', 'main.js'));
  } else require('../electron/main.js');
  await app.whenReady();
  const [win] = BrowserWindow.getAllWindows();
  // Keep repeated measurements and the long soak out of the user's window switcher.
  if ((benchmark || soakMs) && process.platform === 'win32') {
    win.setFocusable(false);
    if (soakMs) win.setSkipTaskbar(true);
  }
  // The host desktop can cover the test window and suspend the shell's animation frames.
  // Leave the four game views on the production policy, including hidden-slot trimming.
  win.webContents.setBackgroundThrottling(false);
  await until(() => win.webContents.getURL().endsWith('/index.html') && !win.webContents.isLoading(), 'dashboard');
  if (!win.isVisible()) win.showInactive();
  const evaluate = script => win.webContents.executeJavaScript(script);
  const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const switchView = async view => {
    await click('#topbar-nav [data-view="' + view + '"]');
    await until(() => evaluate('document.getElementById("client-app").dataset.activeView === "' + view + '"'), view);
  };
  const xp = () => evaluate('pokeidleClient.getState().then(state => Object.values(state.slots).map(s => s.connected ? s.trainerXp : null))');
  const count = () => app.getAppMetrics().filter(p => p.type === 'Tab').length;
  await until(() => evaluate('document.querySelectorAll(".account-card").length === 4'), 'roster');
  assert.equal(count(), 1);
  if (lifecycle) await checkLifecycle({ win, profile, evaluate, switchView, count });
  if (benchmark && !gridMemory) {
    await delay(settleMs);
    await sample(win, 'idle', 3000);
  }
  await evaluate('Promise.all(' + JSON.stringify(ACCOUNT_IDS) + '.map(id => pokeidleClient.slotAction(id, "start"))).then(() => true)');
  await until(async () => (await xp()).every(Number.isFinite), 'four local welcome packets');
  if (checkBackground) return checkBackground({ win, evaluate, until, click, switchView, xp, count });
  const gridPhase = option('grid-phase');
  if (gridPhase) {
    const { session } = require('electron');
    const saved = { gridLayout: '1x2', gridPairSlots: ['farm-3', 'farm-2'], gridFocusSlot: 'farm-1' };
    if (gridPhase === 'save') {
      await evaluate('pokeidleClient.setGridLayout(' + JSON.stringify(saved) + ').then(() => true)');
    }
    const config = await evaluate('pokeidleClient.getState().then(s => s.config)');
    for (const [key, value] of Object.entries(saved)) assert.deepEqual(config[key], value);
    await switchView('grid');
    await until(() => win.contentView.children.length === 2, 'saved pair');
    const { cells } = await evaluate('(' + stageGeometry.toString() + ')()');
    assert.deepEqual(Object.keys(cells), saved.gridPairSlots);
    for (const id of saved.gridPairSlots) {
      const partition = session.fromPartition('persist:pokeidle-' + id);
      const view = win.contentView.children.find(v => v.webContents.session === partition);
      assertAligned(view.getBounds(), cells[id], 'saved pair ' + id);
    }
    await click('[data-grid-layout="focus"]');
    await until(() => evaluate('document.querySelector("[data-stage-slot]")?.dataset.stageSlot === "farm-1"'), 'saved focus');
    await click('[data-grid-layout="1x2"]');
    await until(() => win.contentView.children.length === 2, 'pair after focus');
    for (const id of ACCOUNT_IDS) await evaluate('pokeidleClient.slotAction("' + id + '", "hibernate").then(() => true)');
    await until(() => count() === 1, 'single shell after Grid');
    console.log('PASS  Grid ' + gridPhase + ' with saved layout, pair, focus and hibernation');
    return;
  }
  if (checkFarm) {
    await checkFarm({ win, evaluate, until, click, switchView, xp, count });
    for (const id of ACCOUNT_IDS) await evaluate('pokeidleClient.slotAction("' + id + '", "hibernate").then(() => true)');
    await until(() => count() === 1, 'single shell after farm cycles');
    console.log('PASS  Farm lifecycle and hibernation');
    return;
  }
  if (display) {
    const checkDisplay = require('./native-display.cjs');
    await checkDisplay({ win, evaluate, until, switchView, xp, display, captures: option('captures') });
  }
  if (benchmark && !gridMemory) {
    await switchView('main');
    await delay(settleMs);
    await sample(win, 'oneVisible', 3000);
  }
  await switchView('grid');
  await until(() => win.contentView.children.length === 4 && count() === 5, 'four visible game views');
  if (lifecycle) {
    await checkGridRecovery({ win, profile, evaluate, click, xp });
    for (const id of [...ACCOUNT_IDS, ...ACCOUNT_IDS.toReversed()]) {
      await switchView(id);
      assert.equal(win.contentView.children.length, 1);
      await switchView('grid');
      assert.equal(win.contentView.children.length, 4);
    }
    assert.ok((await xp()).every(Number.isFinite));
  }
  if (soakMs || gridMemory) {
    const { session } = require('electron');
    for (const { webContents } of win.contentView.children) {
      const id = ACCOUNT_IDS.find(id => webContents.session === session.fromPartition('persist:pokeidle-' + id));
      assert.ok(id);
      rendererRoles.set(webContents.getOSProcessId(), id);
    }
    if (soakMs) recordProcesses(win, 'grid', app.getAppMetrics());
  }
  for (let round = 1; round <= gridRounds; round++) {
    if (gridMemory) console.log('ROUND:' + JSON.stringify({ round, gridRounds, layoutChanges, stateReads }));
    if (round > 1) {
      await switchView('grid');
      await click('[data-grid-layout="2x2"]');
      await until(() => win.contentView.children.length === 4 && count() === 5, 'four visible game views');
    }
    if (benchmark) {
      await delay(gridMemory ? 2000 : settleMs);
      for (let i = 0; i < gridSamples; i++) {
        if (gridTrace) await require('./native-grid-trace.cjs')(win, sample, i + 1);
        else await sample(win, 'grid', 3000);
      }
      if (shellHeap) await recordShellHeap(win, 'grid');
      const result = await evaluate('(' + replay.toString() + ')(' + skipSnapshots + ',' + layoutChanges + ',' + stateReads + ')');
      if (gridMemory) recordProcesses(win, 'after-replay', app.getAppMetrics());
      if (shellHeap) await recordShellHeap(win, 'after-replay');
      assert.equal(result.captureSamples, skipSnapshots ? 0 : 20);
      assert.equal(result.clickSamples, Math.min(100, layoutChanges));
      if (gridMemory) {
        await until(() => win.contentView.children.length === 2, 'detach panes outside the final pair');
        assert.deepEqual(win.contentView.children.map(v => rendererRoles.get(v.webContents.getOSProcessId())).sort(),
          ACCOUNT_IDS.slice(0, 2).sort(), 'same final Grid pair');
      }
      console.log('GRID:' + JSON.stringify(result));
    } else if (!soakOnly) {
      await checkStage(win, evaluate, click);
      if (!soakMs) await checkReconnect(win, evaluate, switchView);
    }
    await switchView('dashboard');
    if (benchmark || soakMs) await checkMinimized(win, evaluate, xp);
    else win.webContents.setBackgroundThrottling(true);
    if (soakMs || gridMemory) recordProcesses(win, 'restored', app.getAppMetrics());
    if (dashboardControl === 'restore') {
      for (let repeat = 1; repeat <= dashboardRepeats; repeat++) {
        console.log('DASHBOARD:' + JSON.stringify({ dashboardControl, repeat, dashboardRepeats }));
        await sample(win, 'dashboard', 3000);
        await checkMinimized(win, evaluate, xp);
        recordProcesses(win, 'restored', app.getAppMetrics());
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    await click('#open-resource-monitor');
    try {
      await until(() => evaluate('!!document.querySelector("#resource-monitor-dialog[open] #rm-processes-body tr")'),
        'diagnostics on opening ' + (i + 1));
    } catch (error) {
      const state = await evaluate(`({
        open: document.getElementById('resource-monitor-dialog').open,
        hidden: document.hidden,
        view: document.getElementById('client-app').dataset.activeView,
        readFailed: !document.getElementById('rm-diagnostics-error').hidden,
        rows: document.querySelectorAll('#rm-processes-body tr').length,
        storageRows: document.querySelectorAll('#rm-storage-body tr').length
      })`);
      console.error('MONITOR:' + JSON.stringify({ opening: i + 1, ...state }));
      throw error;
    }
    await click('#rm-close-btn');
    await until(() => evaluate('!document.querySelector("dialog[open]")'), 'monitor close');
    assert.equal(count(), 5);
  }
  if (shellHeap) await recordShellHeap(win, 'before-hibernation');
  for (const id of ACCOUNT_IDS) await evaluate('pokeidleClient.slotAction("' + id + '", "hibernate").then(() => true)');
  await until(() => count() === 1, 'hibernation');
  if (soakMs || gridMemory) recordProcesses(win, 'hibernated', app.getAppMetrics());
  if (shellHeap) await recordShellHeap(win, 'hibernated');
  console.log('PASS  Native Grid, Resource Monitor and hibernation');
}

if (process.versions.electron) {
  const { app } = require('electron');
  exercise().then(() => app.quit(), error => {
    console.error(error);
    app.exit(1);
  });
} else if (require.main === module) {
  run().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { run };
