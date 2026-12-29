'use strict';

// node scripts/check-stream-upgrade.cjs
// Real Electron partitions, windows and worker hosts. All page and points data is synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const release = 'eb8aac0d6c59485c52bfbd77cf346654b2824c60'; // v0.4.6
const root = path.resolve(__dirname, '..');
const platforms = ['twitch', 'kick'];
const channels = ['alpha', 'beta', 'gamma'];
const markerUrl = 'https://station.invalid/';
const partition = id => 'persist:pokeidle-' + id;

function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'station-upgrade-'));
  try {
    // Extract only the old config and farm implementation. Never switch branches.
    const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
    const files = git('ls-tree', '-r', '--name-only', release, '--', 'electron/config-store.js', 'electron/stream-farm')
      .toString().trim().split(/\r?\n/);
    for (const file of files) {
      if (!/^electron\/(?:config-store|stream-farm\/(?:lite\/)?[a-z-]+)\.js$/.test(file)) continue;
      const out = path.join(tmp, file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, git('show', release + ':' + file));
    }
    for (const step of ['legacy-lite', 'legacy-browser', 'upgrade', 'reopen', 'reset', 'after-reset']) {
      const profile = path.join(tmp, step === 'legacy-lite' ? 'reference' : 'migrating');
      const env = { ...process.env, POKEIDLE_DATA_DIR: profile };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawnSync(require('electron'), [__filename, step, '--user-data-dir=' + profile], {
        env, stdio: 'inherit', timeout: 90000, windowsHide: true,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, 'Failed at ' + step);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

async function until(check, description) {
  const end = Date.now() + 8000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('Timed out waiting for ' + description);
    await delay(50);
  }
}

function sample(app) {
  const tabs = app.getAppMetrics().filter(m => m.type === 'Tab');
  const privateMB = tabs.every(m => Number.isFinite(m.memory.privateBytes))
    ? Math.round(tabs.reduce((sum, m) => sum + m.memory.privateBytes, 0) / 1024 * 100) / 100
    : null;
  return { renderers: tabs.length, privateMB };
}

function fixture(mode, ids) {
  const accounts = {};
  for (const [i, id] of ids.entries()) {
    accounts[id] = {};
    for (const platform of platforms) {
      accounts[id][platform] = {
        enabled: id === 'main', mode, autoRedeem: false,
        reservePoints: 123 + i, concurrencyCap: 3, maxStreams: i + 3,
        bonuses: ['shiny', 'xp'], preferredChannels: ['beta'],
      };
    }
  }
  return { maxTotalStreams: 9, hideChat: false, accounts };
}

const worker = {
  buildWorkerBootstrapScript: () => 'true',
  buildWorkerSyncScript: ({ channels: selected }) => '(' + JSON.stringify({
    ok: true, loggedIn: true, events: [],
    channels: Object.fromEntries(selected.map(login => [login, { live: true, watching: true, balance: 2500 }])),
  }) + ')',
};

async function exercise(step, profile) {
  const { app, BrowserWindow, WebContentsView, session, webContents } = require('electron');
  const legacy = step.startsWith('legacy-');
  const source = path.join(legacy ? path.dirname(profile) : root, 'electron');
  const { createConfigStore, defaultClientConfig, ACCOUNT_IDS: ids } = require(path.join(source, 'config-store'));
  const { createStreamFarm } = require(path.join(source, 'stream-farm/manager'));
  const { createBalanceHistory } = require(path.join(source, 'stream-farm/lite/balance-history'));
  const config = createConfigStore(profile);
  const history = createBalanceHistory({ dataDir: profile });
  const defaults = defaultClientConfig();
  const accounts = defaults.accounts.map(slot => ({ ...slot, name: 'Test ' + slot.id }));
  if (legacy) config.update({ accounts, streamFarm: fixture(step.slice(7), ids) });
  assert.deepEqual(config.get().accounts, step === 'after-reset' ? defaults.accounts : accounts);
  const expected = path.join(path.dirname(profile), 'expected.json');
  if (step === 'legacy-browser') {
    const saved = config.get().streamFarm;
    delete saved.hideChat;
    for (const account of Object.values(saved.accounts)) {
      for (const prefs of Object.values(account)) prefs.mode = 'lite';
    }
    fs.writeFileSync(expected, JSON.stringify(saved));
  } else if (!legacy) {
    const streamFarm = JSON.parse(fs.readFileSync(expected, 'utf8'));
    assert.deepEqual(config.get().streamFarm, streamFarm);
    // The old release has no game automation record. Save distinct offline
    // guards after migration and check them on both restarts and after reset.
    const gameAutomation = defaultClientConfig().gameAutomation;
    for (const [i, id] of ids.entries()) {
      gameAutomation[id].submitted = [800 + i];
      gameAutomation[id].lastBuy = 2000 + i;
      gameAutomation[id].market.enabled = i === 1;
      gameAutomation[id].market.rules = [
        { itemId: 7 + i, currency: 'gold', maxPrice: 42, qty: 6, bought: i, enabled: true },
      ];
    }
    if (step === 'upgrade') {
      assert.deepEqual(config.get().gameAutomation, defaults.gameAutomation);
      config.update({ gameAutomation });
    }
    assert.deepEqual(config.get().gameAutomation, gameAutomation);
    if (step === 'reset') {
      config.reset();
      assert.deepEqual(config.get().accounts, defaults.accounts);
      assert.deepEqual(config.get().streamFarm, streamFarm);
      assert.deepEqual(config.get().gameAutomation, gameAutomation);
    }
  }
  for (const [i, id] of ids.entries()) {
    const ses = session.fromPartition(partition(id));
    // No remote page, video, script, sign-in or transaction is needed for this test.
    ses.protocol.handle('https', () => new Response('<!doctype html><title>Fixture</title>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" },
    }));
    if (legacy) {
      await ses.cookies.set({ url: markerUrl, name: 'fixture', value: id, expirationDate: Date.now() / 1000 + 3600 });
      await ses.cookies.flushStore();
    }
    const markers = await ses.cookies.get({ url: markerUrl, name: 'fixture' });
    assert.deepEqual(markers.map(c => c.value), [id]);
    for (const platform of platforms) {
      if (legacy) history.recordBalance(id, platform, 'history', 777 + i);
      assert.equal(history.getSamples(id, platform, 'history').at(-1)?.[1], 777 + i);
    }
  }
  history.dispose();
  const info = {
    vinculado: true, login: 'viewer', minutos: 60, pct: 25, bonus: { xp: 0 },
    recompensas: [{ tipo: 'xp', custo: 1000 }],
    oficiais: channels.map(login => ({ login, aoVivo: true, ativo: true })),
  };
  let sleeping = false;
  let brokerVisits = 0;
  const farm = createStreamFarm({
    BrowserWindow, WebContentsView, accountIds: ids, dataDir: profile, prepareSession: partition,
    logger: { info() {}, warn: console.warn },
    getPlayer: id => id === 'main' && !sleeping ? { twitch: info, kick: info } : null,
    isSlotHibernated: id => sleeping || id !== 'main',
    getConfig: () => config.get().streamFarm,
    updateConfig: streamFarm => config.update({ streamFarm }),
    liteOptions: {
      workerBuilders: { twitch: worker, kick: worker },
      brokerOptions: {
        async probeChannelWindow(stream) {
          await until(() => !stream.wc.isLoading() && stream.wc.getTitle() === 'Fixture', 'local rewards page');
          assert.equal(stream.wc.session, session.fromPartition(partition('main')));
          assert.equal(farm.listWebContents().filter(entry => entry.broker).length, 1);
          assert.ok(diagnostics().some(p => p.mode === 'broker' && p.platform === stream.platform));
          brokerVisits++;
          return { loggedIn: true, balance: 2500, hasPointsButton: true };
        },
        async runRedeemSteps(_stream, _plan, confirm) {
          confirm('XP');
          return { ok: true, title: 'XP' };
        },
      },
    },
  });
  const { createMemoryMonitor } = require('../electron/memory-monitor');
  const monitor = createMemoryMonitor({ app, ACCOUNT_IDS: ids, getStreamFarm: () => farm });
  const diagnostics = () => monitor.getDiagnostics().processes.filter(p => p.role === 'stream');
  const empty = () => !webContents.getAllWebContents().length && !sample(app).renderers;
  try {
    await farm.tick();
    // The release staggers creation at three players per tick.
    if (step === 'legacy-browser') await farm.tick();
    const count = step === 'legacy-browser' ? 6 : 2;
    assert.equal(farm.getPublicState().openStreams, 6);
    assert.equal(farm.listWebContents().length, count);
    await until(() => farm.listWebContents().every(e => !e.webContents.isLoading()), 'page loads');
    await delay(2000);
    const steady = sample(app);
    assert.equal(steady.renderers, count, 'unexpected renderer count at rest');
    if (step === 'legacy-browser') {
      assert.ok(farm.listWebContents().every(e => e.webContents.getTitle() === 'Fixture'));
    } else {
      assert.equal(farm.getPublicState().watching, 6);
      assert.ok(farm.listWebContents().every(e => e.lite && !e.webContents.debugger.isAttached()));
    }
    if (step === 'upgrade') {
      assert.deepEqual(diagnostics().map(p => p.mode), ['lite', 'lite']);
      for (const [i, id] of ids.entries()) {
        const platform = platforms[i % 2];
        farm.openViewer(id, platform);
        const wc = farm.getViewer().view.webContents;
        await until(() => wc.getTitle() === 'Fixture', 'local viewer');
        assert.equal(wc.session, session.fromPartition(partition(id)));
        assert.ok(diagnostics().some(p => p.mode === 'viewer' && p.slotId === id && p.platform === platform));
        farm.closeViewer();
        await until(() => wc.isDestroyed() && sample(app).renderers === steady.renderers, 'viewer cleanup');
      }
      for (const platform of platforms) {
        const result = await farm.redeemNow('main', platform, 'xp');
        assert.equal(result.status, 'sent', JSON.stringify(result));
        farm.handleGameEvents('main', [{ k: platform + 'Bonus', tipo: 'xp' }]);
        assert.equal(farm.getPublicState().accounts.main[platform].pending, null);
        await until(() => sample(app).renderers === steady.renderers, 'reward cleanup');
        sleeping = true;
        farm.hibernateSlot('main');
        await until(empty, 'hibernation');
        sleeping = false;
        await farm.tick();
        assert.equal(farm.getPublicState().watching, 6);
      }
      assert.equal(brokerVisits, 2);
    }
    farm.pause();
    await until(empty, 'farm shutdown');
    assert.deepEqual(diagnostics(), []);
    console.log(JSON.stringify({ step, partitions: ids.length, histories: ids.length * platforms.length, channels: 6, windows: count, ...steady,
      brokerVisits, idleRenderers: sample(app).renderers, electron: process.versions.electron }));
  } finally {
    farm.dispose();
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  const profile = process.env.POKEIDLE_DATA_DIR;
  assert.ok(profile && path.basename(path.dirname(profile)).startsWith('station-upgrade-'));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  app.on('window-all-closed', () => {});
  app.whenReady().then(() => exercise(process.argv[2], profile)).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
} else if (require.main === module) {
  run();
}
