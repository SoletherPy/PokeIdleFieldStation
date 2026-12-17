'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');

const { createTrayController } = require('../electron/tray');
const { createAutoUpdater } = require('../electron/auto-update');
const { normalizeClientConfig } = require('../electron/config-store');
const { createNotificationManager } = require('../electron/notifications');
const { buildProfilePerformancePolicyScript } = require('../electron/profile-performance-policy');
const { resolveEquippedBike } = require('../electron/scout/rewards');
const { evaluateBountyBoard } = require('../electron/scout/route-evaluator');
const { normalizeRankingMode } = require('../electron/scout/state-store');
const { createLiteScheduler } = require('../electron/stream-farm/lite/scheduler');
const { createBalanceHistory } = require('../electron/stream-farm/lite/balance-history');
const { buildTwitchWorkerBootstrapScript } = require('../electron/stream-farm/lite/twitch-worker');
const { buildKickWorkerBootstrapScript } = require('../electron/stream-farm/lite/kick-worker');
const { rewriteMasterPlaylist } = require('../electron/stream-farm/hls');
const { createStreamFarm } = require('../electron/stream-farm/manager');

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'pifm-040-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 1. electron/tray.js + package.json
// ---------------------------------------------------------------------------

test('package.json packages and unpacks station.ico and Tray falls back to PNG on win32', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('field-station/art/icons/station.ico'));
  assert.ok(pkg.build.asarUnpack.includes('field-station/art/icons/station.ico'));

  const attempts = [];
  class FallbackTray extends EventEmitter {
    constructor(icon) {
      super();
      attempts.push(icon);
      if (icon === 'C:\\app\\station.ico') {
        throw new Error('Failed to load ICO');
      }
    }
    setContextMenu() {}
    setToolTip() {}
    isDestroyed() { return false; }
    destroy() {}
  }

  const controller = createTrayController({
    Tray: FallbackTray,
    Menu: { buildFromTemplate: (template) => ({ template }) },
    nativeImage: {
      createFromPath: (p) => ({ source: p, isEmpty: () => false, resize: () => ({ resizedFrom: p }) }),
      createEmpty: () => ({ empty: true }),
    },
    iconIcoPath: 'C:\\app\\station.ico',
    iconPngPath: 'C:\\app\\station.png',
    platform: 'win32',
    existsSync: () => true,
  });

  assert.equal(controller.supported, true);
  assert.equal(attempts[0], 'C:\\app\\station.ico');
  assert.deepEqual(attempts[1], { resizedFrom: 'C:\\app\\station.png' });
  controller.destroy();
});

// ---------------------------------------------------------------------------
// 2. electron/auto-update.js
// ---------------------------------------------------------------------------

test('createAutoUpdater.checkNow is a no-op while status is checking or downloading', async () => {
  const emitter = new EventEmitter();
  let checkCalls = 0;
  emitter.checkForUpdatesAndNotify = async () => {
    checkCalls += 1;
  };
  const emitted = [];

  const updater = createAutoUpdater({
    app: { isPackaged: true },
    updater: emitter,
    platform: 'win32',
    checkIntervalMs: 0,
    onStatus: (s) => emitted.push(s),
  });

  emitter.emit('checking-for-update');
  const countAfterChecking = emitted.length;
  const whileChecking = await updater.checkNow();
  assert.equal(whileChecking.status, 'checking');
  assert.equal(checkCalls, 0);
  assert.equal(emitted.length, countAfterChecking);

  emitter.emit('download-progress', { percent: 42 });
  const countAfterDownloading = emitted.length;
  const whileDownloading = await updater.checkNow();
  assert.equal(whileDownloading.status, 'downloading');
  assert.equal(whileDownloading.percent, 42);
  assert.equal(checkCalls, 0);
  assert.equal(emitted.length, countAfterDownloading);

  updater.dispose();
});

// ---------------------------------------------------------------------------
// 3. electron/config-store.js
// ---------------------------------------------------------------------------

test('normalizeClientConfig omits windowBounds.x/y when null, empty string, or false', () => {
  for (const invalidCoord of [null, '', '   ', false, true]) {
    const normalized = normalizeClientConfig({
      windowBounds: { x: invalidCoord, y: invalidCoord, width: 1200, height: 800 },
    });
    assert.equal('x' in normalized.windowBounds, false, `x should be omitted for ${String(invalidCoord)}`);
    assert.equal('y' in normalized.windowBounds, false, `y should be omitted for ${String(invalidCoord)}`);
    assert.equal(normalized.windowBounds.width, 1200);
    assert.equal(normalized.windowBounds.height, 800);
  }
  const withZero = normalizeClientConfig({ windowBounds: { x: 0, y: 0, width: 1200, height: 800 } });
  assert.equal(withZero.windowBounds.x, 0);
  assert.equal(withZero.windowBounds.y, 0);
});

// ---------------------------------------------------------------------------
// 4. electron/notifications.js
// ---------------------------------------------------------------------------

test('createNotificationManager with cooldownMs: 0 disables cooldowns', () => {
  let shownCount = 0;
  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    show() { shownCount += 1; }
  }

  let now = 1_000_000;
  const mgr = createNotificationManager({
    Notification: FakeNotification,
    configGetter: () => ({ notifications: { enabled: true, slotCrash: true } }),
    nowFn: () => now,
    cooldownMs: 0,
  });

  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'Crashed 1' }), true);
  assert.equal(mgr.notify({ category: 'slotCrash', slotId: 'main', title: 'Crashed 2' }), true);
  assert.equal(shownCount, 2);
});

// ---------------------------------------------------------------------------
// 5. electron/profile-performance-policy.js
// ---------------------------------------------------------------------------

test('profile performance policy does not hide #modal or click #modal-fechar when #btn-config is missing', () => {
  const storageValues = new Map([['cfg-ultra', '0']]);
  const storage = {
    getItem: (k) => (storageValues.has(k) ? storageValues.get(k) : null),
    setItem: (k, v) => storageValues.set(k, String(v)),
    removeItem: (k) => storageValues.delete(k),
  };

  let closeClicks = 0;
  const modal = {
    style: { visibility: '', pointerEvents: '' },
    classList: { contains: (cls) => cls === 'hidden' },
  };
  const closeBtn = {
    click() { closeClicks += 1; },
  };
  const timers = [];

  vm.runInNewContext(buildProfilePerformancePolicyScript({ lowRamMode: true, ultraSaver: true }), {
    globalThis: {},
    window: {},
    localStorage: storage,
    console: { warn() {} },
    document: {
      getElementById(id) {
        if (id === 'modal') return modal;
        if (id === 'modal-fechar') return closeBtn;
        return null; // #cfg-corpo and #btn-config are absent
      },
    },
    setTimeout(cb) {
      timers.push(cb);
      return timers.length;
    },
  });

  assert.equal(modal.style.visibility, '');
  assert.equal(modal.style.pointerEvents, '');
  assert.equal(closeClicks, 0);
});

// ---------------------------------------------------------------------------
// 6. electron/scout/rewards.js
// ---------------------------------------------------------------------------

test('resolveEquippedBike returns null when equipped/equipada is explicitly false', () => {
  assert.equal(resolveEquippedBike({ bike: { equipped: false, rarity: 'rare' } }), null);
  assert.equal(resolveEquippedBike({ bike: { equipped: false, equippedRarity: 'epic' } }), null);
  assert.equal(resolveEquippedBike({ bicicleta: { equipada: false, equipadaRar: 'rara' } }), null);
  assert.equal(resolveEquippedBike({ bicicleta: { equipada: false, rarity: 'rare' } }), null);
  assert.ok(resolveEquippedBike({ bike: { equipped: true, rarity: 'rare' } }));
});

// ---------------------------------------------------------------------------
// 7. electron/scout/route-evaluator.js
// ---------------------------------------------------------------------------

test('evaluateBountyBoard does not let an earlier locked zone shadow a later accessible zone', () => {
  const speciesCatalog = new Map([
    [1, {
      pokeId: 1,
      name: 'Bulbasaur',
      type1: 'GRASS',
      baseHp: 45,
      baseAtk: 49,
      baseDef: 49,
      baseSpAtk: 65,
      baseSpDef: 65,
      baseSpeed: 45,
      catchTier: 100,
      attacks: [{ name: 'Vine Whip', type: 'GRASS', category: 'PHYSICAL', power: 45, cooldownMs: 10000, learnLevel: 1 }],
    }],
    [10, {
      pokeId: 10,
      name: 'Caterpie',
      type1: 'BUG',
      baseHp: 45,
      baseAtk: 30,
      baseDef: 35,
      baseSpAtk: 20,
      baseSpDef: 20,
      baseSpeed: 45,
      catchTier: 100,
      attacks: [{ name: 'Tackle', type: 'NORMAL', category: 'PHYSICAL', power: 40, cooldownMs: 10000, learnLevel: 1 }],
    }],
  ]);

  // Locked high-level zone appears BEFORE the accessible low-level zone for species 10.
  const allZones = [
    {
      slug: 'locked-high',
      name: 'Locked High',
      area: 'kanto',
      level: 80,
      spawns: [{ pokeId: 10, weight: 100 }],
    },
    {
      slug: 'accessible-low',
      name: 'Accessible Low',
      area: 'kanto',
      level: 5,
      spawns: [{ pokeId: 10, weight: 100 }],
    },
  ];

  const partner = {
    id: 'p1',
    speciesId: 1,
    name: 'Bulbasaur',
    level: 20,
    types: ['GRASS'],
    stats: { hp: 100, atk: 60, def: 50, spAtk: 65, spDef: 65, speed: 55 },
    ivs: { hp: 16, atk: 16, def: 16, spAtk: 16, spDef: 16, speed: 16 },
  };

  const player = {
    level: 20,
    activeId: 'p1',
    pokemons: [partner],
    automation: {
      bounties: {
        dateKey: '2026-07-01',
        slots: [{
          category: 'damage',
          stars: 3,
          candidateIds: [10],
          activeSpeciesId: 10,
        }],
      },
    },
  };

  const report = evaluateBountyBoard(
    partner,
    { player, allZones, speciesCatalog },
    { rankingMode: 'xp', timestamp: Date.UTC(2026, 6, 1, 12, 0, 0) },
  );

  const slot0 = report.slots[0];
  assert.equal(slot0.candidates.length, 1);
  assert.equal(slot0.candidates[0].accessible, true);
  assert.equal(slot0.candidates[0].zone.slug, 'accessible-low');
});

// ---------------------------------------------------------------------------
// 8. electron/scout/state-store.js
// ---------------------------------------------------------------------------

test('normalizeRankingMode rejects inherited Object.prototype keys like toString', () => {
  assert.equal(normalizeRankingMode('toString'), 'xp');
  assert.equal(normalizeRankingMode('constructor'), 'xp');
  assert.equal(normalizeRankingMode('__proto__'), 'xp');
  assert.equal(normalizeRankingMode('gold'), 'gold');
});

// ---------------------------------------------------------------------------
// 9. electron/stream-farm/lite/scheduler.js
// ---------------------------------------------------------------------------

test('LiteScheduler keeps live=true & watching=false out of watching, accrues 0 watchMs, and passes loadedAt for rate-drop', async () => {
  let nowMs = 1_000_000;
  let totalWatchMs = 0;
  const fallbackCalls = [];
  const dataDir = makeTempDir('lite-sched-');
  const history = createBalanceHistory({ dataDir, now: () => nowMs });

  const scheduler = createLiteScheduler({
    BrowserWindow: class {},
    prepareSession: () => 'persist:main',
    history,
    createHost: () => ({
      sync: async () => ({
        ok: true,
        loggedIn: true,
        challenged: false,
        channels: {
          alpha: { live: true, watching: false, heartbeats: 0, lastHeartbeatAt: 0 },
        },
        events: [],
      }),
      claimChest: async () => ({ ok: false }),
      reload: async () => {},
      getWebContents: () => null,
      destroy: () => {},
    }),
    onWatchTime: (_slot, _plat, delta) => { totalWatchMs += delta; },
    onFallback: (slot, plat, reason) => fallbackCalls.push({ slot, plat, reason }),
    now: () => nowMs,
  });

  // 1) Initial sync: live=true, watching=false -> status 'loading', not 'watching', 0 watchMs
  await scheduler.syncWatcher({
    slotId: 'main',
    platform: 'twitch',
    info: { channels: [{ login: 'alpha', name: 'Alpha', live: true }] },
    desiredLogins: ['alpha'],
    eligibleLogins: ['alpha'],
  });
  let stream = scheduler.getStreams('main', 'twitch')[0];
  assert.notEqual(stream.status, 'watching');
  assert.equal(stream.status, 'loading');
  assert.equal(stream.playing, false);
  assert.equal(totalWatchMs, 0);

  // 2) Record stagnant balance across 26 minutes while watching=false; loadedAt triggers rate-drop fallback
  history.recordBalance('main', 'twitch', 'alpha', 100, nowMs);
  nowMs += 26 * 60_000;
  history.recordBalance('main', 'twitch', 'alpha', 100, nowMs);

  const afterFallback = await scheduler.syncWatcher({
    slotId: 'main',
    platform: 'twitch',
    info: { channels: [{ login: 'alpha', name: 'Alpha', live: true }] },
    desiredLogins: ['alpha'],
    eligibleLogins: ['alpha'],
  });
  assert.equal(afterFallback.length, 0);
  assert.equal(totalWatchMs, 0);
  assert.deepEqual(fallbackCalls, [{ slot: 'main', plat: 'twitch', reason: 'rate-drop' }]);

  scheduler.dispose();
});

// ---------------------------------------------------------------------------
// 10. electron/stream-farm/lite/twitch-worker.js
// ---------------------------------------------------------------------------

test('Twitch worker handles gqlRequest network error, persisted fallback HTTP 500 without flipping live=false, and null/empty balance', async () => {
  let fetchHandler = null;
  const scope = {
    document: { title: 'Twitch' },
    cookieStore: {
      get: async (name) => {
        if (name === 'twilight-user') return { value: JSON.stringify({ id: '99', login: 'viewer', authToken: 'tok123456' }) };
        if (name === 'unique_id') return { value: 'device_12345678' };
        return null;
      },
    },
    fetch: (url, init) => fetchHandler(url, init),
    setTimeout: (fn) => { const t = setTimeout(fn, 1000); t.unref?.(); return t; },
    clearTimeout,
  };
  vm.runInNewContext(buildTwitchWorkerBootstrapScript({ heartbeatIntervalMs: 600_000 }), scope);
  const worker = scope.__fsLite;

  // (a) Network error on first sync must not crash sync()
  fetchHandler = async () => { throw new Error('ECONNRESET'); };
  const netErrSync = await worker.sync({ channels: ['alpha'], pollNow: true });
  assert.equal(netErrSync.ok, true);
  assert.equal(netErrSync.channels.alpha.error, 'ECONNRESET');

  // (b) Live channel with null/empty balance does not coerce to 0
  fetchHandler = async (url, init) => {
    if (String(url).includes('gql.twitch.tv')) {
      const body = JSON.parse(init.body);
      if (Array.isArray(body) && body[0]?.operationName === 'LitePointsAndLiveContext') {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify([{
            data: {
              currentUser: { id: '99', login: 'viewer' },
              user: {
                id: '123',
                login: 'alpha',
                stream: { id: '555', viewersCount: 10 },
                channel: { id: '123', self: { communityPoints: { balance: '', availableClaim: null } } },
              },
            },
          }]),
        };
      }
      if (body?.operationName === 'PlaybackAccessToken_Template') {
        return { status: 500, ok: false, text: async () => '{}' };
      }
    }
    return { status: 200, ok: true, text: async () => '' };
  };
  const liveSync = await worker.sync({ channels: ['alpha'], pollNow: true });
  assert.equal(liveSync.channels.alpha.live, true);
  assert.equal(liveSync.channels.alpha.balance, null);

  // Also check explicit null balance
  fetchHandler = async (url, init) => {
    if (String(url).includes('gql.twitch.tv')) {
      const body = JSON.parse(init.body);
      if (Array.isArray(body) && body[0]?.operationName === 'LitePointsAndLiveContext') {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify([{
            data: {
              currentUser: { id: '99', login: 'viewer' },
              user: {
                id: '123',
                login: 'alpha',
                stream: { id: '555', viewersCount: 10 },
                channel: { id: '123', self: { communityPoints: { balance: null, availableClaim: null } } },
              },
            },
          }]),
        };
      }
    }
    return { status: 500, ok: false, text: async () => '{}' };
  };
  const nullBalSync = await worker.sync({ channels: ['alpha'], pollNow: true });
  assert.equal(nullBalSync.channels.alpha.live, true);
  assert.equal(nullBalSync.channels.alpha.balance, null);

  // (c) Trigger persisted fallback, then return HTTP 500 -> channel must stay live: true (not flipped to live: false)
  let persistedCalls = 0;
  fetchHandler = async (url, init) => {
    if (String(url).includes('gql.twitch.tv')) {
      const body = JSON.parse(init.body);
      if (Array.isArray(body) && body[0]?.operationName === 'LitePointsAndLiveContext') {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify([{ errors: [{ message: 'PersistedQueryOnly' }] }]),
        };
      }
      if (Array.isArray(body) && body[0]?.operationName === 'UseLive') {
        persistedCalls += 1;
        return { status: 500, ok: false, text: async () => 'Internal Server Error' };
      }
    }
    return { status: 500, ok: false, text: async () => '' };
  };
  const fallback500Sync = await worker.sync({ channels: ['alpha'], pollNow: true });
  assert.ok(persistedCalls >= 1);
  assert.equal(fallback500Sync.channels.alpha.live, true);
  assert.match(fallback500Sync.channels.alpha.error, /gql-http-500/);

  worker.stop();
});

// ---------------------------------------------------------------------------
// 11. electron/stream-farm/lite/kick-worker.js
// ---------------------------------------------------------------------------

test('Kick worker enters challenged state when 404 underscore slug retries hyphenated slug and gets 403 Cloudflare challenge', async () => {
  const requestedUrls = [];
  const scope = {
    fetch: async (url) => {
      requestedUrls.push(url);
      if (url.includes('/api/internal/settings/global')) {
        return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, text: async () => '{}' };
      }
      if (url.includes('/channels/foo_bar/info')) {
        return { ok: false, status: 404, headers: { 'content-type': 'application/json' }, text: async () => '{}' };
      }
      if (url.includes('/channels/foo-bar/info')) {
        return { ok: false, status: 403, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }, text: async () => '<html>Just a moment...</html>' };
      }
      return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, text: async () => '{}' };
    },
    cookieStore: { get: async () => null },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  };
  scope.window = scope;

  vm.runInNewContext(buildKickWorkerBootstrapScript(), scope);
  const res = await scope.__fsLite.sync({ channels: ['foo_bar'], pollNow: true });
  assert.ok(requestedUrls.some((u) => u.includes('/channels/foo_bar/info')));
  assert.ok(requestedUrls.some((u) => u.includes('/channels/foo-bar/info')));
  assert.equal(res.challenged, true);
  assert.equal(res.ok, false);
  assert.notEqual(res.channels.foo_bar.error, 'channel-not-found');
  assert.ok(res.events.some((ev) => ev.kind === 'challenge'));
  scope.__fsLite.stop();
});

// ---------------------------------------------------------------------------
// 12. electron/stream-farm/hls.js
// ---------------------------------------------------------------------------

test('rewriteMasterPlaylist preserves $1 and $& replacement tokens in #EXT-X-MEDIA URI', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",URI="audio/$1_$&/media.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=284x160,AUDIO="aud"',
    'video/160p/index.m3u8',
  ].join('\n');

  const rewritten = rewriteMasterPlaylist(playlist, 'https://usher.ttvnw.net/api/v2/channel/hls/test.m3u8');
  assert.ok(rewritten);
  assert.ok(rewritten.text.includes('URI="https://usher.ttvnw.net/api/v2/channel/hls/audio/$1_$&/media.m3u8"'));
});

// ---------------------------------------------------------------------------
// 13. electron/stream-farm/manager.js
// ---------------------------------------------------------------------------

test('StreamFarm manager: retargetStream resets keepPainting & liveMasterAt, prepareWatcher respects watcher.busy, and cancelled redemptions skip failure backoff', async () => {
  const dataDir = makeTempDir('sf-mgr-');
  const windows = [];

  class FakeWebContents {
    constructor(win) {
      this.win = win;
      this.destroyed = false;
      this.urls = [];
      this.debugger = { isAttached: () => false, attach() {}, detach() {}, on() {}, removeAllListeners() {}, sendCommand: async () => ({}) };
    }
    isDestroyed() { return this.destroyed; }
    setFrameRate() {}
    setAudioMuted() {}
    setImageAnimationPolicy() {}
    setWindowOpenHandler() {}
    on() {}
    removeAllListeners() {}
    loadURL(u) { this.urls.push(u); return Promise.resolve(); }
    getURL() { return this.urls.at(-1) || 'https://www.twitch.tv/alpha'; }
    startPainting() {}
    stopPainting() {}
    invalidate() {}
    sendInputEvent() {}
    async executeJavaScriptInIsolatedWorld(_world, [{ code }]) {
      if (code.includes('redeem')) return { ok: true, title: 'XP' };
      return { liveSignal: true, loggedIn: true, balance: 1500, playing: true, currentTime: 10 };
    }
  }
  class FakeBrowserWindow {
    constructor() {
      this.destroyed = false;
      this.webContents = new FakeWebContents(this);
      this.events = {};
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.webContents.destroyed = true; this.events.closed?.(); }
    on(ev, fn) { this.events[ev] = fn; }
  }

  let mode = 'browser';
  let hibernated = false;
  let nowMs = 1_000_000;
  let resolveSlowRedeem = null;
  let player = {
    twitch: {
      vinculado: true,
      login: 'viewer',
      pct: 25,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 1000 }],
      bonus: { xp: 0 },
      oficiais: [
        { login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 10 },
      ],
    },
  };

  const farm = createStreamFarm({
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: class {},
    accountIds: ['main'],
    prepareSession: () => 'persist:main',
    getPlayer: () => player,
    getConfig: () => ({
      accounts: {
        main: { twitch: { enabled: true, mode, maxChannels: 1, bonuses: ['xp'] } },
      },
    }),
    updateConfig: () => {},
    isAllowed: () => true,
    isSlotHibernated: () => hibernated,
    dataDir,
    logger: { info() {}, warn() {} },
    now: () => nowMs,
  });

  // Start browser stream on alpha
  await farm.tick();
  assert.equal(windows.length, 1);
  const firstWin = windows[0];

  // Simulate stream having keepPainting=true and liveMasterAt > 0, then switch to beta -> retargetStream resets both
  // Access liveMasterAt/keepPainting behavior observably via retargeting on channel switch:
  player.twitch.oficiais = [{ login: 'beta', nome: 'Beta', aoVivo: true, ativo: true, espectadores: 10 }];
  // First mark alpha offline in manager by letting locate/probe or direct switch happen via offlineUntil / new channel:
  // Actually let's use a second channel preference to force retargetStream or slow redeem test.
  // Even better: check manager.js's retargetStream via vm or via stream state? Let's test via observable browser behavior AND busy/cancelled redemption!
  // Let's also check retargetStream directly from manager.js source for exact field resets (`keepPainting = false`, `liveMasterAt = 0`) + observable retarget!
  const mgrSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'stream-farm', 'manager.js'), 'utf8');
  const retargetStart = mgrSrc.indexOf('function retargetStream(');
  const retargetEnd = mgrSrc.indexOf('\n  // Watch time is added', retargetStart);
  assert.notEqual(retargetStart, -1);
  const retargetSandbox = {
    accrueWatchTime() {},
    ensureStreamPainting() {},
    now: () => 5000,
    isAlive: () => true,
    channelUrl: (p, l) => `https://${p}.tv/${l}`,
    addLog() {},
  };
  vm.runInNewContext(`${mgrSrc.slice(retargetStart, retargetEnd)}\nglobalThis.retargetStream = retargetStream;`, retargetSandbox);
  const mockStream = {
    platform: 'twitch',
    slotId: 'main',
    keepPainting: true,
    liveMasterAt: 99999,
    wc: { loadURL: async () => {} },
  };
  retargetSandbox.retargetStream(mockStream, { login: 'beta', name: 'Beta' });
  assert.equal(mockStream.keepPainting, false);
  assert.equal(mockStream.liveMasterAt, 0);

  // Now test prepareWatcher + cancelled redemptions with the real farm instance:
  // Force a slow redemption by monkey-patching executeJavaScriptInIsolatedWorld on firstWin.webContents
  firstWin.webContents.executeJavaScriptInIsolatedWorld = (_world, [{ code }]) => {
    if (code.includes('actions')) {
      // locate script -> return found points button
      return Promise.resolve({ found: true, click: { x: 10, y: 10 }, balance: 1500, items: [{ title: 'XP', cost: 1000, canAfford: true }] });
    }
    return new Promise((resolve) => {
      resolveSlowRedeem = resolve;
    });
  };

  // Trigger manual redeem on beta/alpha so watcher.busy becomes true
  const redeemPromise = farm.redeemNow('main', 'twitch', 'xp');
  await new Promise((resolve) => setImmediate(resolve));

  // Switch mode to 'lite' while watcher.busy === true -> prepareWatcher must NOT destroy Browser stream
  mode = 'lite';
  await farm.tick();
  assert.equal(firstWin.isDestroyed(), false, 'Browser stream must not be destroyed while watcher.busy is true');

  // Now hibernate slot while redemption is in flight -> cancelled redemption ('hibernated' / 'stopped') must NOT record failure/backoff
  hibernated = true;
  resolveSlowRedeem?.({ ok: false, detail: 'hibernated' });
  await redeemPromise;

  const snap = farm.getPublicState();
  const watcherState = snap.accounts.main.twitch;
  assert.equal(watcherState.blockedUntil, null);
  assert.equal(watcherState.lastFailure, null);

  farm.dispose();
});

// ---------------------------------------------------------------------------
// 14. electron/ui/modules/command-palette.js, shortcuts.js, resource-monitor.js
// ---------------------------------------------------------------------------

test('UI modules: Command Palette Escape stopPropagation & close aria-expanded, shortcuts onShortcut editable guard, resource-monitor formatCpu', async () => {
  const modulesDir = path.join(REPO_ROOT, 'electron', 'ui', 'modules');
  const loadUi = (file) => {
    const win = {};
    const sandbox = { window: win, globalThis: win, Intl, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync(path.join(modulesDir, file), 'utf8'), sandbox, { filename: file });
    return win.FieldStation;
  };

  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: tag,
      open: false,
      hidden: false,
      value: '',
      children: [],
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
      dispatchEvent: (ev) => {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      focus() {},
      showModal() { this.open = true; },
      close() {
        this.open = false;
        this.dispatchEvent({ type: 'close' });
      },
    };
  };

  // (a) command-palette.js
  const cpMod = loadUi('command-palette.js').commandPalette;
  const dialogEl = makeEl('DIALOG');
  const inputEl = makeEl('INPUT');
  const listEl = makeEl('UL');
  const palette = cpMod.init({
    dialogEl,
    inputEl,
    listEl,
    getCommands: () => [{ id: 'view-grid', title: 'Grid' }],
  });
  palette.open();
  assert.equal(inputEl.getAttribute('aria-expanded'), 'true');

  let inputStopProp = 0;
  inputEl.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() {},
    stopPropagation() { inputStopProp += 1; },
  });
  assert.equal(inputStopProp, 1);
  assert.equal(inputEl.getAttribute('aria-expanded'), 'false');

  // Native dialog close (e.g. Esc on dialog) also resets aria-expanded="false"
  palette.open();
  assert.equal(inputEl.getAttribute('aria-expanded'), 'true');
  let dialogStopProp = 0;
  dialogEl.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() {},
    stopPropagation() { dialogStopProp += 1; },
  });
  assert.equal(dialogStopProp, 1);
  assert.equal(inputEl.getAttribute('aria-expanded'), 'false');
  palette.destroy();

  // (b) shortcuts.js
  const shortcutsMod = loadUi('shortcuts.js').shortcuts;
  let clientShortcutListener = null;
  const receivedCommands = [];
  const docMock = {
    activeElement: { tagName: 'INPUT', isContentEditable: false },
    addEventListener() {},
    removeEventListener() {},
  };
  const shortcuts = shortcutsMod.init({
    document: docMock,
    window: { addEventListener() {}, removeEventListener() {} },
    client: {
      onShortcut: (cb) => {
        clientShortcutListener = cb;
        return () => {};
      },
    },
    onCommand: (id) => receivedCommands.push(id),
  });
  clientShortcutListener({ id: 'view-grid' }); // blocked in editable input
  clientShortcutListener({ id: 'toggle-mute' }); // blocked in editable input
  clientShortcutListener({ id: 'close-modal' }); // allowed in editable input
  clientShortcutListener({ id: 'open-palette' }); // allowed in editable input
  assert.deepEqual(receivedCommands, ['close-modal', 'open-palette']);
  shortcuts.destroy();

  // (c) resource-monitor.js: formatCpu(null) renders '—' in diagnostics process table
  const rmMod = loadUi('resource-monitor.js').resourceMonitor;
  const processesBodyEl = makeEl('TBODY');
  processesBodyEl.innerHTML = '';
  const monitor = rmMod.init({
    processesBodyEl,
    client: {
      getDiagnostics: async () => ({
        totalMB: 120,
        sharedMB: 120,
        slotsMB: 0,
        streamsMB: 0,
        bySlot: {},
        processes: [{ role: 'main', pid: 101, memoryMB: 120, cpuPercent: null }],
        streams: [],
        history: [],
      }),
      getStorageUsage: async () => ({ totalBytes: 0, bySlot: {} }),
    },
  });
  await monitor.refreshDiagnostics();
  assert.ok(processesBodyEl.innerHTML.includes('—'));
  assert.ok(!processesBodyEl.innerHTML.includes('null%'));
  monitor.destroy();
});

// ---------------------------------------------------------------------------
// 15. electron/ui/styles/components.css & styles.css
// ---------------------------------------------------------------------------

test('CSS grid layout overrides (.layout-focus, .layout-1x2) have higher specificity than .viewport-stage.grid-mode', () => {
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'ui', 'styles.css'), 'utf8');
  const componentsCss = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'ui', 'styles', 'components.css'), 'utf8');

  assert.match(stylesCss, /\.viewport-stage\.grid-mode\s*\{/);
  assert.match(componentsCss, /\.viewport-stage\.grid-mode\.layout-focus\s*\{/);
  assert.match(componentsCss, /\.viewport-stage\.grid-mode\.layout-1x2\s*\{/);
});

// ---------------------------------------------------------------------------
// 16. electron/ui/locales/pt-BR.json
// ---------------------------------------------------------------------------

test('pt-BR locale uses MELHOR ROTA for scout.bestRouteRibbon', () => {
  const ptBr = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'pt-BR.json'), 'utf8'));
  assert.equal(ptBr['scout.bestRouteRibbon'], 'MELHOR ROTA');
});

// ---------------------------------------------------------------------------
// 17. electron/main.js fixes
// ---------------------------------------------------------------------------

test('main.js: resetSlotGameSession bumps pokemonListRevision when hadPokemonList', () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
  const start = mainSrc.indexOf('function resetSlotGameSession(');
  const end = mainSrc.indexOf('\nfunction sendAutomationPacket(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const EMPTY_POKEMON_LIST = Object.freeze([]);
  const sandbox = {
    EMPTY_POKEMON_LIST,
    computeSlotExtraSpawns() {},
    scheduleTelemetrySave() {},
    invalidateAutoRestockScoutCache() {},
    cancelAutoCaptureDispatch() {},
    resetAutoCaptureGameState() {},
    clearAutomationActions() {},
    clearAutoSwitchXpTimers() {},
    resetAutoSwitchXpEvaluation() {},
  };
  vm.runInNewContext(`${mainSrc.slice(start, end)}\nglobalThis.resetSlotGameSession = resetSlotGameSession;`, sandbox);

  const makeRuntime = (overrides = {}) => ({
    sessionEpoch: 1,
    currentZone: null,
    telemetry: { finalizeVisit() {} },
    stateStore: { reset() {} },
    sessionSummary: { reset() {} },
    pokemonById: new Map(),
    pokemonListSource: EMPTY_POKEMON_LIST,
    pokemonListActiveId: null,
    pokemonListRevision: 3,
    autoCapture: {},
    autoSwitchXp: {},
    autoRestock: {},
    autoBattlePass: {},
    automationRequests: new Map(),
    ...overrides,
  });

  // When list was empty and activeId was null, revision stays 3
  const rtEmpty = makeRuntime();
  sandbox.resetSlotGameSession(rtEmpty);
  assert.equal(rtEmpty.pokemonListRevision, 3);

  // When pokemonListSource had data, revision bumps to 4
  const rtWithList = makeRuntime({ pokemonListSource: [{ id: 1 }], pokemonListActiveId: 1 });
  sandbox.resetSlotGameSession(rtWithList);
  assert.equal(rtWithList.pokemonListSource, EMPTY_POKEMON_LIST);
  assert.equal(rtWithList.pokemonListActiveId, null);
  assert.equal(rtWithList.pokemonListRevision, 4);
});

test('main.js: applyAutoSwitchXp respects scoutReqSeq and preserves retryAfter across evaluations', async () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
  const start = mainSrc.indexOf('async function applyAutoSwitchXp(');
  const end = mainSrc.indexOf('\nfunction clearAutoBattlePassTimer(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  let resolvers = [];
  let sentSwitches = 0;
  const sandbox = {
    Date,
    console: { error() {}, warn() {}, log() {} },
    configStore: { peek: () => ({ gameUrl: 'https://pokeidle.io/app' }) },
    isOfficialPokeIdleUrl: (u) => String(u).startsWith('https://pokeidle.io/'),
    clearAutoSwitchXpTimers() {},
    ensureAutoSwitchXpReevaluation() {},
    getAutoSwitchXpSignatures: () => ({ major: 'maj-1', minor: 'min-1' }),
    AUTO_SWITCH_XP_FORCED_REFRESH_MS: 60_000,
    AUTO_SWITCH_XP_MIN_REEVALUATE_MS: 5_000,
    AUTO_SWITCH_XP_MAX_ATTEMPTS: 3,
    AUTO_SWITCH_XP_RETRY_COOLDOWN_MS: 30_000,
    scheduleAutoSwitchXpDeferredEvaluation() {},
    prepareSlotScout: () => ({
      request: { slotId: 'main', catalogVersion: '1', trainerLevel: 50, partner: { id: 1 }, preferences: {} },
    }),
    scoutWorker: null,
    sharedCatalog: null,
    evaluateAutoScoutAsync: () => new Promise((resolve) => {
      resolvers.push(resolve);
    }),
    evaluatePreparedSlotScout: () => null,
    resolveBestXpRoute: (rep) => rep?.best ?? null,
    clearAutoSwitchXpRequest(rt) {
      rt.autoSwitchXp.pendingSlug = null;
      rt.autoSwitchXp.pendingRequestId = null;
    },
    isAtPokemonCenter: () => false,
    getHuntSwitchLockDelayMs: () => 0,
    scheduleAutoSwitchXpRetry() {},
    scheduleAutoSwitchXpConfirmationTimeout() {},
    clearAutoSwitchXpDeferredTimer() {},
  };
  vm.runInNewContext(`${mainSrc.slice(start, end)}\nglobalThis.applyAutoSwitchXp = applyAutoSwitchXp;`, sandbox);

  // 1) scoutReqSeq ignores superseded async result without clobbering lastScoutError
  const runtime1 = {
    status: 'running',
    url: 'https://pokeidle.io/app',
    welcome: {},
    player: { level: 50, huntSlug: 'route-1' },
    currentZone: 'route-1',
    nextGameRequestId: 0,
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://pokeidle.io/app',
        send: () => { sentSwitches += 1; },
      },
    },
    autoSwitchXp: {
      enabled: true,
      scoutSignature: null,
      minorSignature: null,
      lastEvaluatedAt: 0,
      scoutReqSeq: 0,
      lastScoutError: null,
      retryCount: 0,
      retryAfter: 0,
      combatFreeAt: 0,
      huntSwitchFreeAt: 0,
    },
  };

  const p1 = sandbox.applyAutoSwitchXp('main', runtime1);
  const p2 = sandbox.applyAutoSwitchXp('main', runtime1);
  assert.equal(resolvers.length, 2);
  // Resolve #2 first (winner), then #1 with error (superseded)
  resolvers[1]({ stale: false, result: { ready: true, report: { best: { slug: 'route-2' } } } });
  const r2 = await p2;
  assert.equal(r2.status, 'sent');
  assert.equal(r2.slug, 'route-2');

  resolvers[0]({ stale: false, result: { ready: false, reason: 'error', error: 'stale-boom' } });
  const r1 = await p1;
  assert.equal(r1.status, 'queued');
  assert.equal(runtime1.autoSwitchXp.lastScoutError, null);
  assert.equal(runtime1.autoSwitchXp.bestSlug, 'route-2');

  // 2) retryAfter is preserved across forced refresh when major signature has NOT changed
  resolvers = [];
  sentSwitches = 0;
  const futureCooldown = Date.now() + 25_000;
  runtime1.autoSwitchXp.scoutSignature = 'maj-1';
  runtime1.autoSwitchXp.minorSignature = 'min-1';
  runtime1.autoSwitchXp.lastEvaluatedAt = Date.now() - 120_000; // triggers forced refresh
  runtime1.autoSwitchXp.retryAfter = futureCooldown;
  runtime1.autoSwitchXp.pendingSlug = null;

  const p3 = sandbox.applyAutoSwitchXp('main', runtime1);
  resolvers[0]({ stale: false, result: { ready: true, report: { best: { slug: 'route-2' } } } });
  const r3 = await p3;
  assert.equal(r3.status, 'pending');
  assert.equal(runtime1.autoSwitchXp.retryAfter, futureCooldown);
  assert.equal(sentSwitches, 0);
});

test('main.js: game:needs-catalog checks version mismatch, OAuth URL preserves automation, and client:get-diagnostics evaluates policies', async () => {
  const ipcOn = new Map();
  const ipcHandle = new Map();
  const windows = [];
  const views = [];
  const sessions = new Map();

  function createWebContents() {
    const listeners = new Map();
    let url = '';
    return {
      mainFrame: { get origin() { return url ? new URL(url).origin : 'null'; } },
      sent: [],
      send(channel, payload) { this.sent.push({ channel, payload }); },
      on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); return this; },
      once(ev, fn) { return this.on(ev, fn); },
      removeListener() { return this; },
      emit(ev, ...args) { for (const fn of listeners.get(ev) || []) fn(...args); },
      isDestroyed: () => false,
      getURL: () => url,
      setURL(next) { url = next; },
      loadURL(next) { url = next; return Promise.resolve(); },
      reload() {},
      close() {},
      setAudioMuted() {},
      setWindowOpenHandler() {},
      setBackgroundThrottling() {},
      setImageAnimationPolicy() {},
      sendInputEvent() {},
      capturePage: async () => null,
      debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({}) },
      getOSProcessId: () => 1000,
      getUserAgent: () => 'Mozilla/5.0 Chrome/140 Electron/45',
      setUserAgent() {},
      executeJavaScript: () => Promise.resolve({}),
    };
  }

  class BrowserWindow {
    constructor(opts) {
      this.options = opts;
      this.destroyed = false;
      this.listeners = new Map();
      this.webContents = createWebContents();
      this.contentView = { addChildView() {}, removeChildView() {} };
      windows.push(this);
    }
    static getAllWindows() { return windows; }
    loadFile() { return Promise.resolve(); }
    on(ev, fn) { this.listeners.set(ev, [...(this.listeners.get(ev) || []), fn]); return this; }
    destroy() { this.destroyed = true; }
    close() { this.destroy(); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return false; }
    isMinimized() { return false; }
    isFocused() { return false; }
    show() {}
    focus() {}
    restore() {}
    hide() {}
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
    getContentBounds() { return this.getBounds(); }
  }

  class WebContentsView {
    constructor({ webPreferences }) {
      this.webContents = createWebContents();
      this.webPreferences = webPreferences;
      views.push(this);
    }
    setVisible() {}
    setBounds() {}
    setBackgroundColor() {}
  }

  let metricWorkingSetKB = 100 * 1024;
  const shownNotifications = [];
  const electronMock = {
    app: {
      isPackaged: false,
      userAgentFallback: 'Mozilla/5.0 Chrome/140 Electron/45 Safari/537.36',
      setPath() {},
      requestSingleInstanceLock: () => true,
      isReady: () => true,
      on() {},
      whenReady: () => Promise.resolve(),
      getAppMetrics: () => [{ pid: 1000, type: 'Browser', memory: { workingSetSize: metricWorkingSetKB }, cpu: { percentCPUUsage: 0 } }],
      disableHardwareAcceleration() {},
      commandLine: { appendSwitch() {} },
      setAppUserModelId() {},
      dock: { setIcon() {} },
      quit() {},
    },
    BrowserWindow,
    WebContentsView,
    Tray: class { on() { return this; } setContextMenu() {} setToolTip() {} isDestroyed() { return false; } destroy() {} },
    Menu: { buildFromTemplate: (t) => ({ t }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }), createEmpty: () => ({}) },
    Notification: class {
      constructor(opts) { this.opts = opts; }
      static isSupported() { return true; }
      on() { return this; }
      show() { shownNotifications.push(this.opts); }
    },
    dialog: { showErrorBox() {} },
    ipcMain: {
      on: (ch, fn) => ipcOn.set(ch, fn),
      handle: (ch, fn) => ipcHandle.set(ch, fn),
    },
    net: { fetch: async () => ({ ok: false, status: 404 }) },
    screen: { getAllDisplays: () => [] },
    session: {
      fromPartition: (p) => {
        if (!sessions.has(p)) {
          sessions.set(p, {
            getUserAgent: () => 'x',
            setUserAgent() {},
            clearCache: async () => {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          });
        }
        return sessions.get(p);
      },
    },
    shell: { openExternal: async () => {}, openPath: async () => '' },
  };

  const prevDataDir = process.env.POKEIDLE_DATA_DIR;
  process.env.POKEIDLE_DATA_DIR = makeTempDir('pifm-main-040-');
  const mainModulePath = require.resolve('../electron/main.js');
  delete require.cache[mainModulePath];

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'electron-updater') return { autoUpdater: { on() {}, checkForUpdatesAndNotify: async () => null } };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    require('../electron/main.js');
  } finally {
    Module._load = originalLoad;
    if (prevDataDir === undefined) delete process.env.POKEIDLE_DATA_DIR;
    else process.env.POKEIDLE_DATA_DIR = prevDataDir;
  }

  await new Promise((resolve) => setImmediate(resolve));
  const shellEvent = { sender: windows[0].webContents, senderFrame: windows[0].webContents.mainFrame };
  const invoke = (ch, ...args) => ipcHandle.get(ch)(shellEvent, ...args);

  // Start slot 'main'
  await invoke('client:slot-action', { slotId: 'main', action: 'start' });
  const view = views.findLast((v) => v.webPreferences.partition === 'persist:pokeidle-main');
  const slotEvent = { sender: view.webContents, senderFrame: view.webContents.mainFrame };

  // (a) game:needs-catalog version mismatch
  ipcOn.get('game:catalog')(slotEvent, {
    version: '1.0.0',
    species: [{ pokeId: 1, name: 'Bulbasaur' }],
  });
  ipcOn.get('game:item-catalog')(slotEvent, {
    items: [{ id: 205, name: 'Revive', category: 'revive', npcPrice: 100 }],
  });

  assert.deepEqual(
    await ipcHandle.get('game:needs-catalog')(slotEvent, '1.0.0'),
    { species: false, items: false },
  );
  assert.deepEqual(
    await ipcHandle.get('game:needs-catalog')(slotEvent, '1.0.1'),
    { species: true, items: true },
  );
  assert.deepEqual(
    await ipcHandle.get('game:needs-catalog')(slotEvent, 'live'),
    { species: false, items: false },
  );

  // (b) OAuth configuredUrl protection keeps automation enabled when slot is temporarily on accounts.google.com
  view.webContents.setURL('https://accounts.google.com/o/oauth2/v2/auth');
  const xpRes = await invoke('client:set-auto-switch-xp', { slotId: 'main', enabled: true });
  const passRes = await invoke('client:set-auto-redeem-pass', { slotId: 'main', enabled: true });
  const restockRes = await invoke('client:set-auto-restock', { slotId: 'main', kind: 'refillPotions', enabled: true });
  assert.equal(xpRes.status, 'queued');
  assert.equal(xpRes.enabled, true);
  assert.equal(passRes.status, 'queued');
  assert.equal(passRes.enabled, true);
  assert.equal(restockRes.status, 'queued');
  assert.equal(restockRes.enabled, true);

  // (c) client:get-diagnostics calls evaluatePolicies -> triggers configured ramGuard alert
  await invoke('client:save-config', {
    ramGuard: { enabled: true, thresholdMB: 1000, action: 'notify', cooldownSec: 300 },
  });
  assert.equal(shownNotifications.length, 0);
  metricWorkingSetKB = 3000 * 1024;
  await invoke('client:get-diagnostics');
  assert.ok(
    shownNotifications.some((n) => /RAM Guard/i.test(n.title)),
    'client:get-diagnostics should evaluate RAM Guard / Watchdog policies',
  );
});
