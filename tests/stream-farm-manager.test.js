'use strict';

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const {
  createStreamFarm,
  isAllowedStreamUrl,
} = require('../electron/stream-farm/manager');

// A worker stand-in records lifecycle and partition use. No real network or login.
function createFakeElectron(options) {
  const windows = [];
  class Viewer {
    constructor(opts) {
      this.options = opts;
      this.webContents = {
        setAudioMuted() {}, setWindowOpenHandler() {}, on() {},
        loadURL: async () => options.loadViewer?.(),
        isDestroyed: () => this.closed,
        close: () => { this.closed = true; },
      };
    }
  }
  function createHost({ slotId, platform, prepareSession }) {
    const host = {
      partition: prepareSession(slotId), platform, destroyed: false, reloads: 0,
      async sync({ channels }) {
        const sample = options.probe?.() || { balance: 100 };
        return {
          loggedIn: sample.loggedIn !== false, events: [],
          channels: Object.fromEntries(channels.map(login => [login, {
            live: true, watching: true, balance: sample.balance,
          }])),
        };
      },
      async reload() { host.reloads++; },
      getWebContents: () => host,
      destroy() { host.destroyed = true; },
      isDestroyed: () => host.destroyed,
    };
    windows.push(host);
    return host;
  }
  return { windows, createHost, WebContentsView: Viewer };
}

function samplePlayer(channels = [{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 10 }]) {
  return {
    twitch: {
      vinculado: true,
      login: 'viewer',
      pct: 25,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 1000 }],
      bonus: { xp: 0 },
      oficiais: channels,
    },
  };
}

function makeFarm(options = {}) {
  const fake = createFakeElectron(options);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-farm-'));
  tempDirs.push(dataDir);
  const rawConfig = options.config ?? { accounts: { main: { twitch: { enabled: true } } } };
  const accounts = {};
  for (const [slotId, entry] of Object.entries(rawConfig.accounts || {})) {
    accounts[slotId] = {};
    for (const [platform, prefs] of Object.entries(entry || {})) {
      accounts[slotId][platform] = { mode: 'browser', ...prefs };
    }
  }
  let config = { ...rawConfig, accounts };
  let player = options.player ?? samplePlayer();
  const farm = createStreamFarm({
    BrowserWindow: class { constructor() { throw new Error('Unexpected channel window'); } },
    liteOptions: { createHost: fake.createHost },
    WebContentsView: fake.WebContentsView,
    accountIds: ['main', 'farm-1'],
    prepareSession: (slotId) => `persist:pokeidle-${slotId}`,
    getPlayer: (slotId) => (options.players ? options.players[slotId] ?? null : (slotId === 'main' ? player : null)),
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    isSlotHibernated: options.isSlotHibernated,
    now: options.now,
    dataDir,
    logger: { info() {}, warn() {} },
  });
  return {
    farm,
    fake,
    dataDir,
    setPlayer: (next) => { player = next; },
    getConfig: () => config,
  };
}

test('stream URLs stay on the platform and its sign-in providers', () => {
  assert.equal(isAllowedStreamUrl('https://www.twitch.tv/alpha', 'twitch'), true);
  assert.equal(isAllowedStreamUrl('https://id.twitch.tv/oauth2/authorize', 'twitch'), true);
  assert.equal(isAllowedStreamUrl('https://accounts.google.com/o/oauth2', 'kick'), true);
  assert.equal(isAllowedStreamUrl('https://kick.com/alpha', 'twitch'), false);
  assert.equal(isAllowedStreamUrl('http://www.twitch.tv/alpha', 'twitch'), false);
  assert.equal(isAllowedStreamUrl('https://evil.example/twitch.tv', 'twitch'), false);
});

test('legacy Browser settings use one worker across multiple channels and release it on disable', async () => {
  const { farm, fake } = makeFarm({
    player: samplePlayer(['alpha', 'beta', 'gamma'].map(login => ({ login, aoVivo: true, ativo: true }))),
  });
  await farm.tick();
  assert.equal(farm.getPublicState().watching, 2);
  assert.equal(fake.windows.length, 1);
  assert.equal(fake.windows[0].partition, 'persist:pokeidle-main');
  farm.setOptions('main', 'twitch', { enabled: false });
  await farm.tick();
  assert.equal(farm.listWebContents().length, 0);
  assert.ok(fake.windows[0].destroyed);
  farm.dispose();
});

test('legacy profiles normalize twice without resetting preferences, balances or partitions', () => {
  const { createConfigStore } = require('../electron/config-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-upgrade-'));
  tempDirs.push(dir);
  const ids = ['main', 'farm-1', 'farm-2', 'farm-3'];
  const accounts = {};
  for (const [i, id] of ids.entries()) {
    accounts[id] = {
      twitch: { enabled: true, mode: ['browser', 'lite', undefined, 'browser'][i],
        maxStreams: i + 1, reservePoints: 123 + i, concurrencyCap: 4, bonuses: ['shiny', 'xp'] },
      kick: { enabled: false, mode: 'browser', preferredChannels: ['alpha'] },
    };
    const partition = path.join(dir, 'Partitions', 'pokeidle-' + id);
    fs.mkdirSync(partition, { recursive: true });
    fs.writeFileSync(path.join(partition, 'marker'), id);
  }
  const statePath = path.join(dir, 'stream-farm-state.json');
  const saved = JSON.stringify({ balances: { main: { twitch: { alpha: { balance: 777 } } } } });
  fs.writeFileSync(statePath, saved);
  fs.writeFileSync(path.join(dir, 'client-config.json'), JSON.stringify({
    streamFarm: { maxTotalStreams: 9, hideChat: false, accounts },
  }));
  const first = createConfigStore(dir);
  const migrated = first.get().streamFarm;
  first.update({});
  assert.deepEqual(createConfigStore(dir).get().streamFarm, migrated);
  assert.equal(migrated.maxTotalStreams, 9);
  assert.ok(!('hideChat' in migrated));
  for (const id of ids) {
    for (const platform of ['twitch', 'kick']) {
      const expected = { ...accounts[id][platform], mode: 'lite' };
      for (const [k,v] of Object.entries(expected)) assert.deepEqual(migrated.accounts[id][platform][k], v);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'Partitions', 'pokeidle-' + id, 'marker'), 'utf8'), id);
  }
  assert.equal(fs.readFileSync(statePath, 'utf8'), saved);
});

test('the farm-wide stream limit is shared between accounts', async () => {
  const live = (prefix) => samplePlayer([1, 2, 3, 4].map((n) => ({ login: `${prefix}${n}`, nome: `${prefix}${n}`, aoVivo: true, ativo: true })));
  const { farm } = makeFarm({
    config: {
      maxTotalStreams: 3,
      accounts: { main: { twitch: { enabled: true, concurrencyCap: 0 } }, 'farm-1': { twitch: { enabled: true, maxStreams: 1 } } },
    },
    players: { main: live('m'), 'farm-1': live('f') },
  });
  await farm.tick();
  const state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.streams.length, 2);
  assert.equal(state.accounts['farm-1'].twitch.streams.length, 1, 'the per-account cap also applies');
  assert.equal(state.accounts.main.twitch.limited, true);
  assert.equal(state.accounts['farm-1'].twitch.limited, false);
  assert.equal(state.openStreams, 3);

  // Raising the limit opens the remaining channels.
  farm.setGlobalOptions({ maxTotalStreams: 0 });
  await farm.tick();
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.streams.length, 4);
  farm.dispose();
});

test('a disconnected account honors lower Lite limits and never starts extra channels on stale info', async t => {
  let now = 1_000_000;
  const { farm, setPlayer } = makeFarm({
    now: () => now,
    probe: () => ({ balance: Math.floor(now / 60_000) }),
    player: samplePlayer(['alpha', 'beta', 'gamma'].map(login => ({ login, aoVivo: true, ativo: true }))),
    config: { accounts: { main: { twitch: { enabled: true, concurrencyCap: 0 } } } },
  });
  t.after(() => farm.dispose());
  await farm.tick();
  assert.equal(farm.getPublicState().openStreams, 3);
  setPlayer(null);
  now += 31 * 60_000;
  farm.setOptions('main', 'twitch', { maxStreams: 2 });
  await farm.tick();
  assert.equal(farm.getPublicState().openStreams, 2);
  farm.setGlobalOptions({ maxTotalStreams: 1 });
  await farm.tick();
  assert.equal(farm.getPublicState().openStreams, 1);
  farm.setGlobalOptions({ maxTotalStreams: 0 });
  await farm.tick();
  assert.equal(farm.getPublicState().openStreams, 1);
});

test('unlinked accounts and paused farms keep no players open', async () => {
  const { farm, fake, setPlayer } = makeFarm();
  setPlayer({ twitch: { vinculado: false, oficiais: [{ login: 'alpha', aoVivo: true, ativo: true }] } });
  await farm.tick();
  assert.equal(fake.windows.length, 0);
  assert.equal(farm.getPublicState().accounts.main.twitch.status, 'not-linked');

  setPlayer(samplePlayer());
  await farm.tick();
  assert.equal(fake.windows.length, 1);
  farm.pause();
  assert.equal(fake.windows[0].isDestroyed(), true);
  await farm.tick();
  assert.equal(fake.windows.length, 1);
  assert.equal(farm.getPublicState().accounts.main.twitch.status, 'paused');
  farm.dispose();
});

test('signed-out workers report it, ignore the anonymous balance and refuse manual redemption', async () => {
  const { farm } = makeFarm({
    probe: () => ({ loggedIn: false, balance: 0, clicks: [] }),
  });
  await farm.tick();
  await farm.tick();
  const twitch = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitch.status, 'signed-out');
  assert.equal(twitch.streams[0].balance, null);
  assert.deepEqual(await farm.redeemNow('main', 'twitch', 'xp'), { status: 'signed-out' });
  farm.dispose();
});

test('the viewer reuses the account partition and farm state persists to disk', async () => {
  const { farm, dataDir } = makeFarm({
    probe: () => ({ video: null, loggedIn: true, balance: 777, clicks: [] }),
  });
  await farm.tick();
  const opened = farm.openViewer('main', 'twitch');
  assert.equal(opened.url, 'https://www.twitch.tv/alpha');
  assert.equal(farm.getViewer().view.options.webPreferences.partition, 'persist:pokeidle-main');
  assert.equal(farm.getPublicState().viewer.platform, 'twitch');
  farm.closeViewer();
  assert.equal(farm.getViewer(), null);
  farm.dispose();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'stream-farm-state.json'), 'utf8'));
  assert.equal(saved.balances.main.twitch.alpha.balance, 777);
});

test('hibernated slots tear down streams immediately and skip stream allocation', async () => {
  let hibernated = false;
  const { farm, fake } = makeFarm({ isSlotHibernated: () => hibernated });
  await farm.tick();
  assert.equal(fake.windows.length, 1);

  hibernated = true;
  await farm.tick();
  assert.equal(fake.windows[0].isDestroyed(), true);
  assert.equal(farm.getPublicState().accounts.main.twitch.status, 'waiting-game');
  farm.dispose();
});

test('a late viewer failure cannot replace a different account and hibernation releases the matching viewer', async t => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const third = Promise.withResolvers();
  const loads = [first, second, third];
  const { farm } = makeFarm({ loadViewer: () => loads.shift().promise });
  t.after(() => farm.dispose());
  farm.openViewer('main', 'twitch');
  const prior = farm.getViewer().view;
  farm.openViewer('farm-1', 'kick');
  const next = farm.getViewer().view;
  assert.ok(prior.closed);
  first.reject(Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(farm.getPublicState().viewer.status, 'loading');
  farm.hibernateSlot('main');
  assert.equal(farm.getViewer().view, next);
  second.reject(Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(farm.getSummaryState().viewer.status, 'failed');
  farm.hibernateSlot('farm-1');
  assert.ok(next.closed);
  assert.equal(farm.getViewer(), null);
  assert.equal(farm.listWebContents().some(entry => entry.viewer), false);
  farm.openViewer('main', 'twitch');
  const opening = farm.getViewer().view;
  farm.hibernateSlot('main');
  assert.ok(opening.closed);
  third.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(farm.getPublicState().viewer, null);
});

test('closing a sign-in viewer reloads only the intended watcher', async () => {
  const { farm, fake } = makeFarm({
    config: { accounts: { main: { twitch: { enabled: true } }, 'farm-1': { twitch: { enabled: true } } } },
    players: { main: samplePlayer(), 'farm-1': samplePlayer() },
  });
  await farm.tick();
  farm.openViewer('farm-1', 'twitch');
  const viewer = farm.getViewer().view;
  assert.equal(viewer.options.webPreferences.partition, 'persist:pokeidle-farm-1');
  assert.equal(farm.listWebContents().length, 3);
  farm.closeViewer();
  assert.ok(viewer.closed);
  assert.equal(farm.listWebContents().length, 2);
  assert.deepEqual(fake.windows.map(w => w.reloads), [0, 1]);
  farm.dispose();
});
