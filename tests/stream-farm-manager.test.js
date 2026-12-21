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
  STREAM_BLOCKED_URLS,
  BROKER_BLOCKED_MEDIA_URLS,
} = require('../electron/stream-farm/manager');

// Minimal stand-ins for Electron's BrowserWindow / WebContents used by the farm.
function createFakeElectron({ probe = () => ({}), locate = () => ({ found: false, detail: 'points-button-missing' }) } = {}) {
  const windows = [];
  class FakeWebContents {
    constructor(win) {
      this.win = win;
      this.destroyed = false;
      this.urls = [];
      this.inputs = [];
      this.handlers = {};
      this.responseBodies = new Map();
      this.debuggerListeners = {};
      this.debuggerCommands = [];
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        detach: () => { this.debugger.attached = false; },
        on: (event, handler) => { this.debuggerListeners[event] = handler; },
        sendCommand: async (method, params, sessionId) => {
          this.debuggerCommands.push({ method, params, sessionId });
          if (method === 'Fetch.getResponseBody') return { body: this.responseBodies.get(params.requestId) ?? '', base64Encoded: false };
          return {};
        },
      };
    }
    // Simulates the player fetching an HLS master playlist through the quality guard.
    async servePlaylist(url, body, { status = 200 } = {}) {
      const requestId = `req-${this.responseBodies.size + 1}`;
      this.responseBodies.set(requestId, body);
      await this.debuggerListeners.message?.({}, 'Fetch.requestPaused', {
        requestId,
        request: { url },
        responseStatusCode: status,
        responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
      }, undefined);
    }
    isDestroyed() { return this.destroyed; }
    setFrameRate(fps) { this.fps = fps; }
    setAudioMuted(muted) { this.muted = muted; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
    on(event, handler) { this.handlers[event] = handler; }
    loadURL(url) { this.urls.push(url); return Promise.resolve(); }
    sendInputEvent(event) { this.inputs.push(event); }
    close() { this.destroyed = true; }
    async executeJavaScriptInIsolatedWorld(_world, [{ code }]) {
      const options = JSON.parse(code.slice(code.lastIndexOf(')(') + 2, -1));
      return options.mode ? locate(options, this) : { liveSignal: true, ...probe(options, this) };
    }
  }
  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.destroyedFlag = false;
      this.webContents = new FakeWebContents(this);
      this.events = {};
      windows.push(this);
    }
    isDestroyed() { return this.destroyedFlag; }
    destroy() { this.destroyedFlag = true; this.webContents.destroyed = true; this.events.closed?.(); }
    on(event, handler) { this.events[event] = handler; }
  }
  class FakeWebContentsView {
    constructor(options) {
      this.options = options;
      this.webContents = new FakeWebContents(this);
    }
  }
  return { windows, BrowserWindow: FakeBrowserWindow, WebContentsView: FakeWebContentsView };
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
    BrowserWindow: fake.BrowserWindow,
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

test('an enabled farm opens one hidden, muted, offscreen player per channel', async () => {
  const { farm, fake } = makeFarm();
  await farm.tick();
  assert.equal(fake.windows.length, 1);
  const [win] = fake.windows;
  assert.equal(win.options.show, false);
  assert.equal(win.options.webPreferences.offscreen, true);
  assert.equal(win.options.webPreferences.autoplayPolicy, 'no-user-gesture-required');
  assert.equal(win.options.webPreferences.partition, 'persist:pokeidle-main');
  assert.equal(win.webContents.muted, true);
  assert.equal(win.webContents.fps, 1);
  assert.equal(win.webContents.debugger.attached, true);
  const blockedCmd = win.webContents.debuggerCommands.find((c) => c.method === 'Network.setBlockedURLs');
  assert.deepEqual(blockedCmd?.params?.urls, [...STREAM_BLOCKED_URLS]);
  assert.equal(
    BROKER_BLOCKED_MEDIA_URLS.some((p) => blockedCmd?.params?.urls.includes(p)),
    false,
    'Browser-mode streams must not include brokerOnly HLS media-segment block patterns',
  );
  assert.equal(win.webContents.debuggerCommands.some((c) => c.method === 'Target.setAutoAttach'), false);
  assert.equal(win.webContents.debuggerCommands.some((c) => c.method === 'Fetch.enable'), true);
  assert.deepEqual(win.webContents.urls, ['https://www.twitch.tv/alpha']);
  const state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.streams[0].login, 'alpha');
  assert.equal(state.accounts.main.kick.status, 'disabled');
  farm.dispose();
});

test('players progress, claim chests through real clicks and track points', async () => {
  let time = 0;
  let balance = 500;
  let now = 1_000_000;
  const { farm, fake } = makeFarm({
    now: () => now,
    probe: () => {
      time += 20;
      return {
        video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 },
        loggedIn: true,
        balance,
        clicks: [{ x: 10, y: 20, reason: 'chest' }],
      };
    },
  });
  await farm.tick();
  // Rapid repeat within 15s chest debounce must still yield 1 chest click.
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.streams[0].chests, 1);
  now += 20_000;
  await farm.tick();
  balance = 560;
  now += 20_000;
  await farm.tick();
  const stream = farm.getPublicState().accounts.main.twitch.streams[0];
  assert.equal(stream.status, 'watching');
  assert.deepEqual(stream.quality, { width: 284, height: 160 });
  assert.equal(stream.balance, 560);
  assert.equal(stream.earned, 60);
  assert.equal(stream.chests, 3);
  const inputs = fake.windows[0].webContents.inputs;
  assert.deepEqual(inputs.slice(0, 3).map((event) => event.type), ['mouseMove', 'mouseDown', 'mouseUp']);
  farm.dispose();
});

test('channels going offline switch the player, and disabling closes it', async () => {
  const { farm, fake, setPlayer } = makeFarm();
  await farm.tick();
  setPlayer(samplePlayer([
    { login: 'alpha', nome: 'Alpha', aoVivo: false, ativo: true },
    { login: 'beta', nome: 'Beta', aoVivo: true, ativo: true },
  ]));
  await farm.tick();
  assert.equal(fake.windows.length, 1, 'the existing player is reused');
  assert.equal(fake.windows[0].webContents.urls.at(-1), 'https://www.twitch.tv/beta');

  setPlayer(samplePlayer([{ login: 'beta', nome: 'Beta', aoVivo: false, ativo: true }]));
  await farm.tick();
  assert.equal(fake.windows[0].isDestroyed(), true);
  assert.equal(farm.getPublicState().accounts.main.twitch.status, 'no-live');

  setPlayer(samplePlayer());
  await farm.tick();
  assert.equal(fake.windows.length, 2);
  farm.setOptions('main', 'twitch', { enabled: false });
  await farm.tick();
  assert.equal(fake.windows[1].isDestroyed(), true);
  assert.equal(farm.listWebContents().length, 0);
  farm.dispose();
});

test('every live partner channel is watched, opened a few at a time, and followed as they go live or offline', async () => {
  const live = (logins) => samplePlayer(logins.map((login) => ({ login, nome: login.toUpperCase(), aoVivo: true, ativo: true, espectadores: 5 })));
  const { farm, fake, setPlayer } = makeFarm({
    config: { maxTotalStreams: 0, accounts: { main: { twitch: { enabled: true } } } },
    player: live(['a1', 'a2', 'a3', 'a4', 'a5']),
  });
  await farm.tick();
  assert.equal(fake.windows.length, 3, 'new players are staggered');
  await farm.tick();
  assert.equal(fake.windows.length, 5);
  let twitch = farm.getPublicState().accounts.main.twitch;
  assert.deepEqual(twitch.streams.map((stream) => stream.login).sort(), ['a1', 'a2', 'a3', 'a4', 'a5']);
  assert.ok(twitch.liveChannels.every((channel) => channel.watched));
  assert.equal(twitch.limited, false);

  // a2 goes offline and b1 comes online: a2's player moves to b1, nothing else restarts.
  setPlayer(live(['a1', 'a3', 'a4', 'a5', 'b1']));
  await farm.tick();
  assert.equal(fake.windows.length, 5);
  twitch = farm.getPublicState().accounts.main.twitch;
  assert.deepEqual(twitch.streams.map((stream) => stream.login).sort(), ['a1', 'a3', 'a4', 'a5', 'b1']);
  const stop = farm.getPublicState().log.find((entry) => entry.code === 'watch-stop');
  assert.deepEqual(stop.params, { channel: 'A2', reason: 'offline' });

  // Two channels end: their players close.
  setPlayer(live(['a1', 'b1', 'a5']));
  await farm.tick();
  assert.equal(farm.listWebContents().length, 3);
  farm.dispose();
});

test('the farm-wide stream limit is shared between accounts', async () => {
  const live = (prefix) => samplePlayer([1, 2, 3, 4].map((n) => ({ login: `${prefix}${n}`, nome: `${prefix}${n}`, aoVivo: true, ativo: true })));
  const { farm } = makeFarm({
    config: {
      maxTotalStreams: 3,
      accounts: { main: { twitch: { enabled: true } }, 'farm-1': { twitch: { enabled: true, maxStreams: 1 } } },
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

test('auto-redeem walks the rewards panel and waits for the game confirmation', async () => {
  let time = 0;
  const steps = [];
  const { farm, fake, setPlayer } = makeFarm({
    probe: () => {
      time += 20;
      return { video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 }, loggedIn: true, balance: 1500, clicks: [] };
    },
    locate: (options) => {
      steps.push(options.mode);
      if (options.mode === 'opener') return { found: true, point: { x: 1, y: 1 }, panelOpen: false };
      if (options.mode === 'reward') {
        assert.equal(options.cost, 1000);
        return { found: true, point: { x: 2, y: 2 }, title: 'PokeIdle +25% XP', items: [] };
      }
      if (options.mode === 'confirm') return { found: true, point: { x: 3, y: 3 } };
      return { found: true, errorText: null };
    },
  });
  await farm.tick();
  await farm.tick();
  assert.deepEqual(steps, ['opener', 'reward', 'confirm', 'result']);
  let twitch = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitch.pending.type, 'xp');
  const clicks = fake.windows[0].webContents.inputs.filter((event) => event.type === 'mouseUp');
  assert.deepEqual(clicks.map((event) => [event.x, event.y]), [[1, 1], [2, 2], [3, 3]]);

  // The game reports the bonus: the redemption is recorded and nothing else is redeemed.
  farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'alpha', ate: Date.now() + 3_600_000 }]);
  twitch = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitch.pending, null);
  assert.equal(twitch.totals.redemptions, 1);
  assert.equal(twitch.redemptions[0].type, 'xp');

  // The game state has not caught up yet (bonus still 0): the bonus is not bought twice.
  await farm.tick();
  assert.equal(steps.length, 4, 'a just-redeemed bonus counts until the game state catches up');

  const active = samplePlayer();
  active.twitch.bonus.xp = Date.now() + 3_600_000;
  setPlayer(active);
  await farm.tick();
  assert.equal(steps.length, 4, 'an active bonus is not redeemed again');
  farm.dispose();
});

test('a failed redemption backs off instead of retrying every tick', async () => {
  let time = 0;
  let attempts = 0;
  const { farm } = makeFarm({
    probe: () => {
      time += 20;
      return { video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 }, loggedIn: true, balance: 5000, clicks: [] };
    },
    locate: () => {
      attempts += 1;
      return { found: false, detail: 'points-button-missing' };
    },
  });
  await farm.tick();
  await farm.tick();
  await farm.tick();
  assert.equal(attempts, 1);
  const twitch = farm.getPublicState().accounts.main.twitch;
  assert.ok(twitch.blockedUntil > Date.now());
  assert.equal(twitch.lastFailure.detail, 'points-button-missing');
  assert.equal(farm.getPublicState().log[0].code, 'redeem-failed');
  farm.dispose();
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

test('signed-out players report it, ignore the anonymous balance and refuse manual redemption', async () => {
  const { farm } = makeFarm({
    probe: () => ({ video: { width: 284, height: 160, paused: false, currentTime: Math.random() * 1000, readyState: 4 }, loggedIn: false, balance: 0, clicks: [] }),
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

test('watcher.pending is armed before clicking confirm so synchronous balance drops still confirm', async () => {
  let time = 0;
  let balance = 1500;
  let pendingBeforeConfirmClick = null;
  const { farm, fake } = makeFarm({
    probe: () => {
      time += 20;
      return { video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 }, loggedIn: true, balance, clicks: [] };
    },
    locate: (options) => {
      if (options.mode === 'opener') return { found: true, point: { x: 1, y: 1 }, panelOpen: false };
      if (options.mode === 'reward') return { found: true, point: { x: 2, y: 2 }, title: 'PokeIdle +25% XP', items: [] };
      if (options.mode === 'confirm') return { found: true, point: { x: 3, y: 3 } };
      return { found: false, errorText: null };
    },
  });
  await farm.tick();
  const wc = fake.windows[0].webContents;
  const origSendInput = wc.sendInputEvent.bind(wc);
  wc.sendInputEvent = (event) => {
    if (event.type === 'mouseDown' && event.x === 3 && event.y === 3) {
      pendingBeforeConfirmClick = farm.getPublicState().accounts.main.twitch.pending;
      balance = 500;
    }
    return origSendInput(event);
  };
  const res = await farm.redeemNow('main', 'twitch', 'xp');
  assert.ok(pendingBeforeConfirmClick, 'pending armed prior to confirm click');
  assert.equal(res.status, 'sent');
  farm.dispose();
});

test('raid or SPA navigation away from the assigned channel reloads back to it', async () => {
  let time = 0;
  const { farm, fake } = makeFarm({
    probe: () => {
      time += 20;
      return {
        video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 },
        loggedIn: true,
        balance: 100,
        clicks: [],
        href: 'https://www.twitch.tv/unrelated_raided_channel',
      };
    },
  });
  await farm.tick();
  await farm.tick();
  await farm.tick();
  assert.equal(fake.windows[0].webContents.urls.filter((u) => u === 'https://www.twitch.tv/alpha').length >= 2, true);
  farm.dispose();
});

const LIVE_MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=9155964,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000',
  'https://example.playlist.live-video.net/v1/playlist/source.m3u8',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="160p30",NAME="160p",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="160p30",FRAME-RATE=30.000',
  'https://example.playlist.live-video.net/v1/playlist/160p.m3u8',
  '',
].join('\n');

test('an offline channel page playing a VOD or preview is not counted and gets rested', async () => {
  let now = 1_000_000;
  let time = 0;
  const { farm, fake, setPlayer } = makeFarm({
    now: () => now,
    // Offline Kick/Twitch pages autoplay a VOD or preview (often 1080p) without a LIVE badge.
    probe: (_options, wc) => {
      time += 20;
      const onBeta = wc.urls.at(-1)?.endsWith('/beta');
      return {
        video: { width: onBeta ? 284 : 1920, height: onBeta ? 160 : 1080, paused: false, currentTime: time, readyState: 4 },
        liveSignal: onBeta,
        loggedIn: true,
        balance: 50,
        clicks: [],
      };
    },
  });
  setPlayer(samplePlayer([
    { login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 50 },
    { login: 'beta', nome: 'Beta', aoVivo: true, ativo: true, espectadores: 5 },
  ]));
  farm.setOptions('main', 'twitch', { maxStreams: 1 });
  await farm.tick();
  now += 20_000;
  await farm.tick();
  let stream = farm.getPublicState().accounts.main.twitch.streams[0];
  assert.equal(stream.login, 'alpha');
  assert.notEqual(stream.status, 'watching', 'a VOD on an offline page is not watching');
  assert.equal(stream.watchingSince, null);
  assert.equal(stream.live, false);

  now += 60_000;
  await farm.tick();
  const state = farm.getPublicState().accounts.main.twitch;
  assert.ok(state.totals.watchMs === 0, 'no watch time was credited to the offline channel');
  assert.ok(farm.getPublicState().log.some((entry) => entry.code === 'channel-not-live'));

  await farm.tick();
  assert.equal(fake.windows[0].webContents.urls.at(-1), 'https://www.twitch.tv/beta', 'the player moves to a live channel');
  now += 20_000;
  await farm.tick();
  now += 20_000;
  await farm.tick();
  stream = farm.getPublicState().accounts.main.twitch.streams[0];
  assert.equal(stream.status, 'watching');
  assert.equal(stream.live, true);
  farm.dispose();
});

test('the live master playlist through the quality guard confirms a live stream without a LIVE badge', async () => {
  let now = 1_000_000;
  let time = 0;
  const { farm, fake } = makeFarm({
    now: () => now,
    probe: () => {
      time += 20;
      return { video: { width: 284, height: 160, paused: false, currentTime: time, readyState: 4 }, liveSignal: false, loggedIn: true, balance: 10, clicks: [] };
    },
  });
  await farm.tick();
  const wc = fake.windows[0].webContents;
  await wc.servePlaylist('https://usher.ttvnw.net/api/v2/channel/hls/alpha.m3u8?sig=1', LIVE_MASTER);
  now += 20_000;
  await farm.tick();
  now += 70_000;
  await farm.tick();
  const stream = farm.getPublicState().accounts.main.twitch.streams[0];
  assert.equal(stream.live, true);
  assert.equal(stream.status, 'watching');
  assert.equal(stream.rendition.height, 160);
  assert.ok(!farm.getPublicState().log.some((entry) => entry.code === 'channel-not-live'));
  farm.dispose();
});

test('a failed live master request (offline channel) does not confirm the stream', async () => {
  let now = 1_000_000;
  let time = 0;
  const { farm, fake } = makeFarm({
    now: () => now,
    probe: () => {
      time += 20;
      return { video: { width: 1920, height: 1080, paused: false, currentTime: time, readyState: 4 }, liveSignal: false, loggedIn: true, balance: 10, clicks: [] };
    },
  });
  await farm.tick();
  await fake.windows[0].webContents.servePlaylist('https://usher.ttvnw.net/api/v2/channel/hls/alpha.m3u8', 'Not found', { status: 404 });
  now += 61_000;
  await farm.tick();
  assert.ok(farm.getPublicState().log.some((entry) => entry.code === 'channel-not-live'));
  farm.dispose();
});
