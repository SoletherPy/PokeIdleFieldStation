'use strict';

// Installed only in native-test's disposable Electron child. The shell, game
// views, workers, broker and viewer are real. No provider traffic leaves it.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { session } = require('electron');
const { ACCOUNT_IDS } = require('../electron/config-store');

const bonus = {
  vinculado: true, login: 'viewer', minutos: 60, pct: 25, bonus: { xp: 0 },
  recompensas: [{ tipo: 'xp', custo: 1000 }],
  oficiais: [{ login: 'alpha', aoVivo: true, ativo: true }],
};
const worker = {
  buildWorkerBootstrapScript: () => 'true',
  buildWorkerSyncScript: () => '(' + JSON.stringify({
    ok: true, loggedIn: true, events: [], channels: { alpha: { live: true, watching: true, balance: 2500 } },
  }) + ')',
};

function install() {
  const manager = require('../electron/stream-farm/manager');
  const memory = require('../electron/memory-monitor');
  const { createStreamFarm } = manager;
  const { createMemoryMonitor } = memory;
  let farm, gate, probe;
  let intercepted = false;
  let confirmations = 0;
  const samples = [];
  memory.createMemoryMonitor = options => {
    const monitor = createMemoryMonitor(options);
    const read = monitor.getDiagnostics;
    monitor.getDiagnostics = () => {
      const sample = read();
      samples.push(sample.processes.filter(p => p.role === 'stream').map(p => p.mode).sort());
      return sample;
    };
    return monitor;
  };
  manager.createStreamFarm = options => {
    farm = createStreamFarm({
      ...options,
      isAllowed: () => intercepted,
      getPlayer: id => options.getPlayer(id) && { twitch: bonus, kick: bonus },
      liteOptions: {
        workerBuilders: { twitch: worker, kick: worker },
        brokerOptions: {
          maxOpenMs: 10000, readinessTimeoutMs: 9000,
          async probeChannelWindow(stream) {
            probe = stream.wc;
            await gate.promise;
            return { loggedIn: true, balance: 2500, hasPointsButton: true };
          },
          async runRedeemSteps(_stream, _plan, confirm) {
            confirmations++;
            confirm('XP');
            return { ok: true, title: 'XP' };
          },
        },
      },
    });
    return farm;
  };

  return async ({ win, evaluate, until, click, switchView, xp, count }) => {
    const partition = id => session.fromPartition('persist:pokeidle-' + id);
    let heldPage;
    for (const id of ACCOUNT_IDS) {
      partition(id).protocol.handle('https', () => {
        if (heldPage) {
          heldPage.started.resolve(id);
          return heldPage.response.promise;
        }
        return new Response('<!doctype html><title>Fixture</title>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" },
        });
      });
    }
    intercepted = true;
    // No worker is active here. Hold only the synthetic viewer navigation.
    const back = '[data-stream-action="close-viewer"]';
    const target = '[data-stream-card="farm-1"] [data-stream-platform="kick"] [data-stream-action="viewer"]';
    const focused = selector => evaluate('document.activeElement.matches(' + JSON.stringify(selector) + ')');
    const key = async keyCode => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode });
      await evaluate('new Promise(done => requestAnimationFrame(() => done(true)))');
    };
    for (const width of [1280, 960]) {
      win.setSize(width, width === 1280 ? 800 : 620);
      await switchView('streams');
      win.focus();
      win.webContents.focus();
      await evaluate('document.querySelector(' + JSON.stringify(target) + ').focus()');
      heldPage = { started: Promise.withResolvers(), response: Promise.withResolvers() };
      await key('Space');
      await until(() => farm.getViewer()?.status === 'loading' && focused(back), 'keyboard viewer launch');
      assert.equal(await heldPage.started.promise, 'farm-1');
      const initial = farm.getViewer().view.webContents;
      assert.equal(initial.session, partition('farm-1'));
      if (width === 1280) {
        heldPage.response.resolve(Response.error());
        heldPage = null;
        await until(() => farm.getViewer()?.status === 'failed' && win.contentView.children.length === 0 &&
          evaluate('!!document.querySelector("#viewport-stage [role=alert]")'), 'detached failed viewer');
        assert.ok(await focused(back));
        await key('Tab');
        assert.ok(await focused('#viewport-stage [data-stream-action="viewer"][data-platform="kick"]'));
        await key('Space');
        await until(() => initial.isDestroyed() && farm.getViewer()?.status === 'ready' && focused(back), 'viewer retry');
        assert.equal(farm.getViewer().view.webContents.session, partition('farm-1'));
        assert.equal(farm.getViewer().platform, 'kick');
      }
      await key('Space');
      await until(() => !farm.getViewer() && !win.contentView.children.length && focused(target), 'return to watcher');
      heldPage?.response.resolve(Response.error());
      heldPage = null;
      await until(() => initial.isDestroyed() && count() === 5, 'viewer cleanup after back');
      console.log('PASS  Keyboard viewer ' + width + (width === 1280 ? ' failure and retry' : ' close while loading'));
    }
    const listeners = () => ['minimize', 'restore', 'show', 'hide'].map(event => win.listenerCount(event));
    const baseline = listeners();
    const open = async () => {
      const before = samples.length;
      await click('#open-resource-monitor');
      await until(() => samples.length > before && evaluate('!!document.querySelector("dialog[open] #rm-processes-body tr")'), 'monitor sample');
      return samples.at(-1);
    };
    const close = async () => {
      await click('#rm-close-btn');
      await until(() => evaluate('!document.querySelector("dialog[open]")'), 'monitor close');
    };
    for (const [id, platform, outcome] of [
      ['farm-1', 'twitch', 'cancel'], ['farm-2', 'kick', 'success'], ['farm-3', 'twitch', 'timeout'],
    ]) {
      const action = type => evaluate('pokeidleClient.slotAction("' + id + '","' + type + '").then(() => true)');
      gate = Promise.withResolvers();
      probe = null;
      assert.equal(farm.setOptions(id, platform, { enabled: true, autoRedeem: false }).status, 'ok');
      await farm.tick();
      await until(() => farm.getPublicState().watching === 1 && count() === 6, 'one worker');
      await switchView('streams');
      await click('[data-stream-card="' + id + '"] [data-stream-platform="' + platform + '"] [data-stream-action="viewer"]');
      await until(() => farm.getViewer()?.status === 'ready' && win.contentView.children.length === 1, 'viewer ready');
      const viewer = farm.getViewer().view.webContents;
      assert.equal(viewer.session, partition(id));
      assert.equal(viewer.getTitle(), 'Fixture');
      const redeem = () => farm.redeemNow(id, platform, 'xp');
      const pending = redeem();
      await until(() => probe && probe.getTitle() === 'Fixture' && count() === 8, 'one held broker');
      assert.equal(probe.session, partition(id));
      assert.equal((await redeem()).status, 'busy');
      assert.deepEqual(await open(), ['broker', 'lite', 'viewer']);
      const prior = samples.length;
      const start = await xp();
      win.webContents.setBackgroundThrottling(true);
      win.minimize();
      await until(() => win.isMinimized(), 'minimize with monitor');
      await delay(4100);
      const hiddenReads = samples.length - prior;
      const visibility = await evaluate('document.visibilityState');
      const ticks = (await xp()).map((value, i) => value - start[i]);
      assert.ok(ticks.every(n => n > 0));
      win.restore();
      win.webContents.setBackgroundThrottling(false);
      await until(() => !win.isMinimized() && samples.length > prior + hiddenReads, 'resumed monitor');
      await close();
      if (outcome === 'cancel') await action('hibernate');
      if (outcome === 'success') gate.resolve();
      const result = await pending;
      gate.resolve(); // A cancelled or timed-out probe may still finish.
      if (outcome === 'success') {
        assert.equal(result.status, 'sent');
        assert.equal((await redeem()).status, 'busy');
        farm.handleGameEvents(id, [{ k: platform + 'Bonus', tipo: 'xp' }]);
      } else assert.notEqual(result.status, 'sent');
      assert.equal(farm.getPublicState().accounts[id][platform].pending, null);
      if (outcome !== 'cancel') await action('hibernate');
      await until(() => viewer.isDestroyed() && probe.isDestroyed() && !farm.listWebContents().length &&
        !win.contentView.children.length && count() === 4, 'viewer, worker, broker and game cleanup');
      farm.setOptions(id, platform, { enabled: false });
      await switchView('dashboard');
      await action('start');
      await until(async () => count() === 5 && (await xp()).every(Number.isFinite), 'four games after restart');
      assert.deepEqual(await open(), []);
      await close();
      const after = samples.length;
      await delay(3300);
      assert.equal(samples.length, after, 'monitor polled after close');
      assert.deepEqual(listeners(), baseline);
      console.log('FARM:' + JSON.stringify({ id, platform, outcome, status: result.status, ticks, hiddenReads,
        visibility, samples: samples.length, confirmations, listeners: listeners(), renderers: count() }));
      assert.equal(hiddenReads, 0, 'monitor polled while minimized');
      assert.equal(confirmations, outcome === 'cancel' ? 0 : 1);
    }
  };
}

module.exports = { install };
