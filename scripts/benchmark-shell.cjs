'use strict';

// node scripts/benchmark-shell.cjs work/before
// Use the offline preview to replay state through the normal renderer listener.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startPreview } = require('../field-station/preview.cjs');

async function prepareFixture() {
  const client = window.fieldStationPreview;
  const deadline = performance.now() + 5000;
  while (document.querySelectorAll('.account-card').length !== 4) {
    if (performance.now() > deadline) throw new Error('Dashboard failed to initialize');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const { config } = await client.getState();
  config.accounts[1].name = 'Northern Highlands Farm';
  await client.saveConfig({ accounts: config.accounts, heroCycle: 'day', motionMode: 'off' });
  await client.startAllSlots();
  await client.slotAction('farm-3', 'hibernate');
  await client.setStreamFarmOptions('main', 'kick', { enabled: true });
}

async function showFixture(view) {
  const client = window.fieldStationPreview;
  const state = await client.setViewMode(view);
  if (state.streamFarm) {
    const kick = state.streamFarm.accounts.main.kick;
    state.streamFarm.watching -= kick.streams.length;
    state.streamFarm.openStreams -= kick.streams.length;
    kick.status = 'signed-out';
    kick.streams = [];
    kick.liveChannels.forEach(channel => { channel.watched = false; });
    kick.limited = false;
    kick.wanted = 0;
    state.streamSummary.watching = state.streamFarm.watching;
    state.streamSummary.openStreams = state.streamFarm.openStreams;
  }
  // Automation only receives the summary. Match the signed-out example in
  // Stream Farm even when the detailed watcher data is absent.
  if (state.streamFarm || view === 'automation') {
    Object.assign(state.streamSummary.accounts.main.kick, { status: 'signed-out', hasError: true });
    state.streamSummary.hasError = true;
    client.replayState(state);
  }
  await document.fonts.ready;
  await new Promise(resolve => setTimeout(resolve, 350));
  return state;
}

async function replayTelemetry(state) {
  const client = window.fieldStationPreview;
  const times = [];
  const frames = [];
  const active = Object.values(state.slots).filter(slot => slot.connected);
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const panel = document.getElementById(state.viewMode + '-panel');
  if (panel.hidden || active.length !== 4) throw new Error('Unexpected replay fixture');
  // Keep data generation outside the timed interval. Each IPC packet has fresh references.
  delete state.config;
  for (let tick = 0; tick < 110; tick++) {
    const slot = active[tick % active.length];
    slot.activePokemon.xp = (slot.activePokemon.xp + 13) % 560;
    slot.sessionSummary.elapsedMs += 1000;
    if (state.streamFarm && tick % 4 === 0) {
      state.streamFarm.accounts.main.twitch.streams[0].balance++;
      state.streamFarm.accounts.main.twitch.totals.earned++;
    }
    if (tick % 20 === 0) {
      state.memory.totalMB++;
      state.memory.sharedMB++;
      state.memory.history.push({ totalMB: state.memory.totalMB });
    }
    const packet = structuredClone(state);
    await nextFrame();
    const start = performance.now();
    client.replayState(packet);
    panel.getBoundingClientRect();
    const layout = performance.now();
    // The following frame is a proxy for presentation, subject to refresh-rate quantization.
    await nextFrame();
    if (tick >= 10) {
      times.push(layout - start);
      frames.push(performance.now() - start);
    }
  }
  return { samples: times.length, layoutP95Ms: p95(times), nextFrameP95Ms: p95(frames) };
}

async function runReplay({ evaluate, capture, expanded = false }) {
  await evaluate(prepareFixture);
  for (const view of ['dashboard', 'grid', 'streams', 'market']) {
    await evaluate(showFixture, view);
    await capture(view);
  }
  await evaluate(() => window.fieldStationPreview.startAllSlots());
  const results = [];
  for (const view of expanded ? ['dashboard'] : ['dashboard', 'streams']) {
    for (let run = 1; run <= 3; run++) {
      const state = await evaluate(showFixture, view);
      if (expanded) {
        await evaluate(async () => {
          document.querySelectorAll('.account-session-summary').forEach(el => { el.open = true; });
          await new Promise(resolve => setTimeout(resolve, 100));
        });
      }
      results.push({ view, expanded, run, ...await evaluate(replayTelemetry, state) });
    }
  }
  return results;
}

async function replayGrid() {
  const client = window.fieldStationPreview;
  await client.startAllSlots();
  await client.setViewMode('grid');
  await client.setGridLayout({ gridLayout: '2x2' });
  await document.fonts.ready;
  const stage = document.getElementById('viewport-stage');
  const layouts = ['focus', '1x2', '2x2'];
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const times = [];
  const frames = [];
  for (let i = 0; i < 110; i++) {
    const layout = layouts[i % layouts.length];
    const button = document.querySelector('[data-grid-layout="' + layout + '"]');
    await nextFrame();
    const start = performance.now();
    button.click();
    // Let the preview bridge and the async click handler apply the new config.
    await Promise.resolve();
    const bounds = stage.getBoundingClientRect();
    const elapsed = performance.now() - start;
    const cells = [...stage.querySelectorAll('[data-stage-slot]')];
    if (!stage.classList.contains('layout-' + layout) || cells.length !== (layout === '1x2' ? 2 : 4)) {
      throw new Error('Grid did not switch to ' + layout);
    }
    for (const cell of cells) {
      const box = cell.getBoundingClientRect();
      if (!box.width || !box.height || box.left < bounds.left - 1 || box.right > bounds.right + 1 ||
          box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1) throw new Error('Grid cell outside ' + layout);
    }
    await nextFrame();
    if (i >= 10) {
      times.push(elapsed);
      frames.push(performance.now() - start);
    }
  }
  return { samples: times.length, layoutP95Ms: p95(times), nextFrameP95Ms: p95(frames) };
}

// Use the same offline fixture to refresh the illustrated guides independently of timing.
async function captureGuides(driver) {
  const { evaluate } = driver;
  await evaluate(prepareFixture);
  for (const locale of ['en', 'es', 'it', 'pt-BR']) {
    await evaluate(async language => {
      const selector = document.getElementById('language');
      selector.value = language;
      selector.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 400));
      if (document.documentElement.lang !== language) throw new Error('Missing locale ' + language);
    }, locale);
    const suffix = locale === 'en' ? '' : '-' + locale;
    await captureLanguage(evaluate, name => driver.capture(name + suffix), locale);
  }
}

async function captureLanguage(evaluate, capture, locale) {
  for (const [view, name] of [
    ['dashboard', 'dashboard'], ['grid', 'grid'], ['streams', 'stream-farm'],
    ['automation', 'automation'], ['market', 'market'], ['settings', 'settings'],
  ]) {
    await evaluate(showFixture, view);
    if (view === 'automation') {
      await evaluate(signedOut => {
        if (document.getElementById('activity-streamKick').textContent !== signedOut) {
          throw new Error('Automation and Stream Farm must both show Main signed out of Kick');
        }
      }, require('../electron/ui/locales/' + locale + '.json')['streams.status.signed-out']);
    }
    await capture('full-' + name);
  }
  await evaluate(showFixture, 'dashboard');
  await evaluate(async () => {
    document.querySelector('[data-open-scout]').click();
    await new Promise(resolve => setTimeout(resolve, 500));
    if (!document.getElementById('scout-close').getClientRects().length) throw new Error('Scout did not open');
  });
  await capture('full-route-scout');
  await evaluate(async () => {
    document.getElementById('scout-close').click();
    document.getElementById('open-resource-monitor').click();
    await new Promise(resolve => setTimeout(resolve, 450));
    if (!document.querySelector('dialog[open]')) throw new Error('Resource Monitor did not open');
  });
  await capture('full-resource-monitor');
  await evaluate(() => document.querySelector('dialog[open]').close());
}

async function benchmark(output) {
  const { app, BrowserWindow } = require('electron');
  await app.whenReady();
  const { server, url } = await startPreview();
  try {
    const guides = process.argv.includes('--screenshots');
    const win = new BrowserWindow({
      show: false, frame: false, width: guides ? 1440 : 1280, height: guides ? 960 : 800, useContentSize: true,
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, offscreen: true },
    });
    const wc = win.webContents;
    wc.session.webRequest.onBeforeRequest((request, done) => done({ cancel: !request.url.startsWith(url) }));
    await win.loadURL(url);
    fs.mkdirSync(output, { recursive: true });
    const driver = {
      evaluate: (fn, arg) => wc.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')'),
      async capture(view) {
        // A slow first paint can leave the roster halfway through its entrance.
        await driver.evaluate(async () => {
          await document.fonts.ready;
          const transitions = document.getAnimations().filter(animation =>
            animation.playState === 'running' && animation.effect?.getComputedTiming().endTime <= 1000);
          await Promise.allSettled(transitions.map(animation => animation.finished));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        const image = await wc.capturePage();
        if (image.isEmpty()) throw new Error('Empty screenshot for ' + view);
        fs.writeFileSync(path.join(output, view + '.png'), image.toPNG());
      },
    };
    if (guides) return await captureGuides(driver);
    if (process.argv.includes('--components')) {
      const { inspectComponents } = require('./inspect-components.cjs');
      return await inspectComponents(win, driver, prepareFixture, output);
    }
    const inspection = process.argv.find(arg => ['--inventory', '--dashboard', '--stages', '--scout', '--automation', '--streams', '--settings', '--feedback'].includes(arg));
    if (inspection) {
      const inspect = {
        '--dashboard': require('./inspect-dashboard.cjs'),
        '--inventory': require('./inspect-screens.cjs').inspectScreens,
        '--stages': require('./inspect-screens.cjs').inspectStages,
        '--scout': require('./inspect-scout.cjs'),
        '--automation': require('./inspect-automation.cjs'),
        '--streams': require('./inspect-streams.cjs'),
        '--settings': require('./inspect-settings.cjs'),
        '--feedback': require('./inspect-feedback.cjs'),
      }[inspection];
      const report = [];
      for (const [width, height] of [[1280, 800], [960, 620], [390, 844]]) {
        win.setContentSize(width, height);
        await win.loadURL(url);
        await inspect(driver, width, report, prepareFixture);
      }
      fs.writeFileSync(path.join(output, 'inventory.json'), JSON.stringify(report, null, 2));
      console.log(report.length + ' offline states captured');
      if (report.some(state => state.errors?.length)) {
        throw new Error(inspection + ' checks failed. See inventory.json');
      }
      return;
    }
    const results = [];
    const trainer = process.argv.includes('--paint-trainer');
    if (process.argv.includes('--paint') || trainer) {
      const { measurePaint } = require('./measure-paint.cjs');
      await driver.evaluate(prepareFixture);
      await driver.evaluate(() => window.fieldStationPreview.startAllSlots());
      const views = [['dashboard', false], ['dashboard', true]];
      if (!trainer) views.push(['streams', false]);
      for (const [view, expanded] of views) {
        await driver.evaluate(showFixture, view);
        const samples = await measurePaint(wc, driver.evaluate, { view, expanded, ...(trainer ? { trainer } : {}) });
        results.push(...samples);
      }
    } else if (process.argv.includes('--grid')) {
      await driver.evaluate(prepareFixture);
      for (let run = 1; run <= 3; run++) {
        results.push({ view: 'grid', run, ...await driver.evaluate(replayGrid) });
      }
    } else {
      results.push(...await runReplay({ ...driver, expanded: process.argv.includes('--expanded') }));
    }
    fs.writeFileSync(path.join(output, 'timings.json'), JSON.stringify(results, null, 2));
    console.table(results);
  } finally {
    server.close();
  }
}

// Electron's default app imports the entry script, so require.main can be its launcher.
if (require.main === module || (process.versions.electron && process.argv[1] === __filename)) {
  if (process.versions.electron) {
    const { app } = require('electron');
    benchmark(process.argv[2]).then(() => app.exit(0), error => {
      console.error(error);
      app.exit(1);
    });
  } else {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'field-station-replay-'));
    try {
      const output = path.resolve(process.argv[2] || 'work/shell-benchmark');
      const flags = process.argv.slice(3).filter(arg => ['--expanded', '--screenshots', '--grid', '--inventory', '--dashboard', '--stages', '--scout', '--automation', '--streams', '--settings', '--feedback', '--paint', '--paint-trainer', '--components'].includes(arg));
      const result = spawnSync(require('electron'), [__filename, output, '--user-data-dir=' + profile, ...flags], {
        stdio: 'inherit', windowsHide: true, timeout: 120000,
      });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8 });
    }
  }
}

module.exports = { runReplay };
