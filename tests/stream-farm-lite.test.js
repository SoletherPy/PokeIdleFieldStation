'use strict';

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const {
  ORIGIN_WORKER_URLS,
  ORIGIN_WORKER_HTML,
  ISOLATED_WORLD_ID,
  ALLOWED_WORKER_EVENT_KINDS,
  assertNoCredentialLeak,
  validateWorkerEnvelope,
  createOriginHost,
} = require('../electron/stream-farm/lite/origin-host');
const { createRedemptionBroker, dismissBlockingPopups } = require('../electron/stream-farm/lite/redemption-broker');
const {
  HISTORY_FILE,
  SAMPLE_INTERVAL_MS,
  RETENTION_MS,
  MAX_CHANNELS_PER_PLATFORM,
  COUNTED_WARMUP_MS,
  RATE_DROP_PAUSE_MS,
  createBalanceHistory,
} = require('../electron/stream-farm/lite/balance-history');
const {
  TWITCH_WEB_CLIENT_ID,
  TWITCH_STATIC_SPADE_URL,
  parseTwitchMasterSessionData,
  buildMinuteWatchedPayload,
  buildTwitchWorkerBootstrapScript,
  buildTwitchWorkerSyncScript,
  buildTwitchWorkerClaimScript,
  buildTwitchWorkerStopScript,
} = require('../electron/stream-farm/lite/twitch-worker');
const {
  KICK_PUBLIC_WS_CLIENT_TOKEN,
  parseKickChannelInfo,
  parseKickPointsBalance,
  parseKickChannelRewards,
  buildKickViewerFrames,
  buildKickWorkerBootstrapScript,
  buildKickWorkerSyncScript,
  buildKickWorkerClaimScript,
} = require('../electron/stream-farm/lite/kick-worker');
const {
  effectiveChannelBudget,
  filterFreshBalances,
  pickChannels,
  readPlatformInfo,
} = require('../electron/stream-farm/planner');
const {
  createStreamFarm,
  KICK_BROKER_VIEWPORT,
  STREAM_BLOCKED_URLS,
  BROKER_BLOCKED_MEDIA_URLS,
} = require('../electron/stream-farm/manager');

const REPO_ROOT = path.resolve(__dirname, '..');
const STREAM_FARM_DIR = path.join(REPO_ROOT, 'electron', 'stream-farm');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'stream-farm-lite-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listJsFilesRecursive(rootDir) {
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listJsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

// ============================================================================
// 1. Static Security & Guardrail Audit (§8 items 2 & 3)
// ============================================================================

test('static security audit: main-process stream-farm modules never read cookies or send Authorization headers', () => {
  const mainProcessFiles = [
    'manager.js',
    'planner.js',
    'hls.js',
    path.join('lite', 'origin-host.js'),
    path.join('lite', 'redemption-broker.js'),
    path.join('lite', 'balance-history.js'),
    path.join('lite', 'scheduler.js'),
  ].map((rel) => path.join(STREAM_FARM_DIR, rel));

  const forbiddenPatterns = [
    { name: 'cookies.get', re: /\bcookies\s*\.\s*get\b/ },
    { name: 'document.cookie', re: /\bdocument\s*(?:\.\s*cookie|\[\s*['"`]cookie['"`]\s*\])/ },
    { name: 'cookieStore', re: /\bcookieStore\b/ },
    { name: 'Authorization header', re: /['"`]?Authorization['"`]?\s*:/i },
  ];

  for (const filePath of mainProcessFiles) {
    assert.equal(fs.existsSync(filePath), true, `Expected file to exist: ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(REPO_ROOT, filePath);
    for (const { name, re } of forbiddenPatterns) {
      assert.equal(
        re.test(content),
        false,
        `Forbidden ${name} pattern found in main-process file ${rel}`,
      );
    }
  }
});

test('static guardrail audit: no alternate TV/mobile client IDs or Client-Integrity / Kasada header forging', () => {
  const allFiles = listJsFilesRecursive(STREAM_FARM_DIR);
  assert.ok(allFiles.length >= 10, 'expected all stream-farm and lite modules to be scanned');
  assert.equal(TWITCH_WEB_CLIENT_ID, 'kimne78kx3ncx6brgo4mv6wki5h1ko');

  const forbiddenClientIdsAndFlows = [
    'ue6666qo983tsx6so1t0vnawi233wa',
    'kd1unb4b3q4t58fwlpcbzcbnm76a8fp',
    '85lcqzxpb9b635661356',
    'twitch.tv/activate',
  ];

  const forbiddenHeaderForgingPatterns = [
    { name: 'quoted Client-Integrity header', re: /['"`]Client-Integrity['"`]/i },
    { name: 'Client-Integrity header assignment', re: /Client-Integrity['"`]?\s*:/i },
    { name: 'Kasada x-kpsdk-ct header', re: /x-kpsdk-ct/i },
    { name: 'Kasada x-kpsdk-* header', re: /x-kpsdk-/i },
  ];

  for (const filePath of allFiles) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const codeOnly = stripJsComments(raw);
    const rel = path.relative(REPO_ROOT, filePath);

    for (const needle of forbiddenClientIdsAndFlows) {
      assert.equal(
        raw.toLowerCase().includes(needle.toLowerCase()),
        false,
        `Forbidden alternate client ID / device flow "${needle}" found in ${rel}`,
      );
    }

    for (const { name, re } of forbiddenHeaderForgingPatterns) {
      assert.equal(
        re.test(codeOnly),
        false,
        `Forbidden ${name} found in ${rel}`,
      );
    }
  }
});

// ============================================================================
// 2. Runtime Credential Boundary & Envelope Validation (origin-host.js)
// ============================================================================

test('assertNoCredentialLeak blocks tokens, cookies, forbidden keys and excessive nesting while allowing telemetry', () => {
  assert.doesNotThrow(() => {
    assertNoCredentialLeak({
      ok: true,
      loggedIn: true,
      login: 'ash_ketchum',
      userId: '123456',
      challenged: false,
      channels: {
        alpha: { live: true, watching: true, balance: 1420, heartbeats: 5, availableClaimId: 'claim-uuid-1' },
      },
      events: [{ kind: 'points-earned', channel: 'alpha', gained: 10, balance: 1420, at: 1_700_000_000 }],
    });
  });

  // Circular safe graphs do not loop infinitely.
  const circular = { ok: true };
  circular.self = circular;
  assert.doesNotThrow(() => assertNoCredentialLeak(circular));

  const badPayloads = [
    'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'OAuth abcdef0123456789xyz',
    'foo=1; auth-token=abcdef0123456789; bar=2',
    'auth-token=9876543210abcdef',
    { cookie: 'sid=1' },
    { Authorization: 'anything' },
    { access_token: 'short' },
    { 'Client-Integrity': 'tok' },
    { 'x-csrf-token': 'csrf123' },
    { nested: [{ deep: new Set(['OAuth secretTokenValue12345']) }] },
    new Map([['authorization', 'val']]),
    new Map([['safeKey', 'Bearer superSecretTokenValue123']]),
  ];

  for (const payload of badPayloads) {
    assert.throws(
      () => assertNoCredentialLeak(payload),
      /Credential boundary violation/,
    );
  }

  // Depth > 16 triggers credential boundary violation.
  let deep = { leaf: 'ok' };
  for (let i = 0; i < 18; i += 1) {
    deep = { child: deep };
  }
  assert.throws(() => assertNoCredentialLeak(deep), /Credential boundary violation/);
});

test('validateWorkerEnvelope strips unknown properties, blocks prototype pollution, and normalizes telemetry & events', () => {
  assert.deepEqual(validateWorkerEnvelope(null), {
    ok: false,
    loggedIn: null,
    login: null,
    userId: null,
    challenged: false,
    detail: 'invalid-envelope',
    channels: {},
    events: [],
  });
  assert.equal(validateWorkerEnvelope(['array']).detail, 'invalid-envelope');

  const rawMalicious = JSON.parse(JSON.stringify({
    ok: 1,
    loggedIn: true,
    login: '  Trainer_Red\u0000 ',
    userId: 424242,
    challenged: 0,
    detail: 'ok',
    extraSecretField: 'stripped',
    channels: {
      constructor: { live: true, balance: 999 },
      prototype: { live: true, balance: 999 },
      '  Alpha_Chan ': {
        live: true,
        watching: 1,
        broadcastId: '998877',
        channelId: 112233,
        balance: 512.6,
        balanceAt: 1000,
        availableClaimId: 'claim-77',
        lastHeartbeatAt: 950,
        heartbeats: -4,
        viewerCount: 128.4,
        error: null,
        rogueProp: 'dropped',
      },
    },
    events: [
      ...ALLOWED_WORKER_EVENT_KINDS.map((kind, idx) => ({
        kind,
        channel: 'Alpha_Chan',
        gained: 10.4,
        balance: 500 + idx,
        claimId: 'c1',
        detail: 'note',
        at: 100 + idx,
        unknownEventField: 'dropped',
      })),
      { kind: 'non-allowlisted-event', channel: 'alpha_chan', at: 999 },
    ],
  }));
  // Explicitly attach own __proto__ key via defineProperty to test prototype-pollution guard.
  Object.defineProperty(rawMalicious.channels, '__proto__', {
    value: { polluted: true, live: true },
    enumerable: true,
    configurable: true,
  });

  const clean = validateWorkerEnvelope(rawMalicious);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'extraSecretField'), false);
  assert.equal(clean.ok, true);
  assert.equal(clean.loggedIn, true);
  assert.equal(clean.login, 'Trainer_Red');
  assert.equal(clean.userId, '424242');
  assert.deepEqual(Object.keys(clean.channels), ['alpha_chan']);
  assert.equal(Object.prototype.hasOwnProperty.call(clean.channels, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean.channels, 'prototype'), false);
  assert.deepEqual(clean.channels.alpha_chan, {
    live: true,
    watching: true,
    broadcastId: '998877',
    channelId: '112233',
    balance: 513,
    balanceAt: 1000,
    availableClaimId: 'claim-77',
    lastHeartbeatAt: 950,
    heartbeats: 0,
    viewerCount: 128,
    error: null,
  });
  assert.equal(clean.events.length, ALLOWED_WORKER_EVENT_KINDS.length);
  assert.equal(clean.events.every((ev) => !('unknownEventField' in ev)), true);

  assert.throws(
    () => validateWorkerEnvelope({ ok: true, detail: 'Bearer abcdefghijklmnop12345' }),
    /Credential boundary violation/,
  );
});

test('createOriginHost enforces 64x64 non-offscreen window, CDP synthetic document, navigation lock, world 1207, and 4-crash permanent failure', async () => {
  const createdWindows = [];
  const cdpCommands = [];
  let now = 1_000_000;

  class HostFakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.winEvents = {};
      this.wcEvents = {};
      this.debuggerEvents = {};
      this.isolatedCalls = [];
      this.loadedUrls = [];
      this.windowOpenHandler = null;
      this.webContents = {
        isDestroyed: () => this.destroyed,
        setAudioMuted: (m) => { this.muted = m; },
        setImageAnimationPolicy: (p) => { this.animPolicy = p; },
        setWindowOpenHandler: (fn) => { this.windowOpenHandler = fn; },
        on: (ev, fn) => { this.wcEvents[ev] = fn; },
        removeAllListeners: () => { this.wcEvents = {}; },
        loadURL: async (url) => {
          this.loadedUrls.push(url);
          if (this.debuggerEvents.message) {
            await this.debuggerEvents.message({}, 'Fetch.requestPaused', {
              requestId: 'synthetic-doc-1',
              request: { url },
            });
            await this.debuggerEvents.message({}, 'Fetch.requestPaused', {
              requestId: 'other-api-2',
              request: { url: 'https://gql.twitch.tv/gql' },
            });
          }
        },
        executeJavaScriptInIsolatedWorld: async (worldId, [{ code }]) => {
          this.isolatedCalls.push({ worldId, code });
          const parsed = JSON.parse(code);
          if (parsed.op === 'sync') {
            return {
              ok: true,
              loggedIn: true,
              login: 'viewer',
              userId: '77',
              challenged: false,
              channels: { alpha: { live: true, watching: true, balance: 250, heartbeats: 2 } },
              events: [],
              ignoredExtra: true,
            };
          }
          if (parsed.op === 'claim') {
            return { ok: false, gated: true, detail: 'integrity-required' };
          }
          return { ok: true };
        },
        debugger: {
          attached: false,
          isAttached: function isAttached() { return this.attached; },
          attach: function attach(ver) { this.attached = true; this.version = ver; },
          detach: function detach() { this.attached = false; },
          on: (ev, fn) => { this.debuggerEvents[ev] = fn; },
          removeAllListeners: () => { this.debuggerEvents = {}; },
          sendCommand: async (method, params) => {
            cdpCommands.push({ method, params });
            return {};
          },
        },
      };
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      this.winEvents.closed?.();
    }
    on(ev, fn) { this.winEvents[ev] = fn; }
  }

  const crashes = [];
  const host = createOriginHost({
    BrowserWindow: HostFakeBrowserWindow,
    slotId: 'main',
    platform: 'twitch',
    prepareSession: (slot) => `persist:pokeidle-${slot}`,
    buildWorkerBootstrapScript: ({ slotId, platform }) => JSON.stringify({ op: 'bootstrap', slotId, platform }),
    buildWorkerSyncScript: (cmd) => JSON.stringify({ op: 'sync', cmd }),
    buildWorkerClaimScript: (params) => JSON.stringify({ op: 'claim', params }),
    onCrash: (info) => crashes.push(info),
    logger: { warn() {}, info() {} },
    now: () => now,
  });

  const envelope = await host.sync({ channels: ['alpha'], pollNow: true });
  assert.equal(envelope.ok, true);
  assert.equal('ignoredExtra' in envelope, false);
  assert.equal(envelope.channels.alpha.balance, 250);

  const win1 = createdWindows[0];
  assert.equal(win1.options.width, 64);
  assert.equal(win1.options.height, 64);
  assert.equal(win1.options.show, false);
  assert.equal(win1.options.webPreferences.offscreen, false);
  assert.equal(win1.options.webPreferences.partition, 'persist:pokeidle-main');
  assert.equal(win1.options.webPreferences.sandbox, true);
  assert.equal(win1.options.webPreferences.contextIsolation, true);
  assert.equal(win1.options.webPreferences.nodeIntegration, false);
  assert.deepEqual(win1.windowOpenHandler({ url: 'https://www.twitch.tv/alpha' }), { action: 'deny' });
  assert.deepEqual(win1.loadedUrls, [ORIGIN_WORKER_URLS.twitch]);

  // CDP Fetch fulfills /__field_station_lite__ with ORIGIN_WORKER_HTML and continues other requests.
  const fulfillCmd = cdpCommands.find((c) => c.method === 'Fetch.fulfillRequest');
  assert.ok(fulfillCmd);
  assert.equal(fulfillCmd.params.responseCode, 200);
  assert.equal(Buffer.from(fulfillCmd.params.body, 'base64').toString('utf8'), ORIGIN_WORKER_HTML);
  assert.ok(cdpCommands.some((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'other-api-2'));

  // Navigation lock blocks non-target URLs and allows target / about:blank.
  let prevented = 0;
  win1.wcEvents['will-navigate']({ preventDefault: () => { prevented += 1; } }, 'https://www.twitch.tv/directory');
  win1.wcEvents['will-redirect']({ preventDefault: () => { prevented += 1; } }, 'https://evil.example/');
  win1.wcEvents['will-navigate']({ preventDefault: () => { prevented += 1; } }, `${ORIGIN_WORKER_URLS.twitch}?x=1`);
  win1.wcEvents['will-navigate']({ preventDefault: () => { prevented += 1; } }, 'about:blank');
  assert.equal(prevented, 2);

  // Isolated world 1207 used for bootstrap, sync, and claimChest.
  const claimRes = await host.claimChest({ login: 'alpha', channelId: '1', claimId: 'c1' });
  assert.deepEqual(claimRes, { ok: false, gated: true, balance: null, detail: 'integrity-required' });
  assert.ok(win1.isolatedCalls.every((call) => call.worldId === ISOLATED_WORLD_ID && call.worldId === 1207));

  // Up to 3 crashes within 10 minutes recover; 4th crash permanently fails.
  const expectedBackoffs = [5_000, 15_000, 45_000];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const activeWin = createdWindows.at(-1);
    activeWin.wcEvents['render-process-gone']({}, { reason: `oom-${attempt}` });
    assert.equal(crashes.at(-1).permanent, false);
    assert.equal(crashes.at(-1).attempt, attempt);
    assert.equal(crashes.at(-1).delayMs, expectedBackoffs[attempt - 1]);
    assert.equal(host.getState().status, 'restarting');

    // Before backoff elapses, sync rejects.
    await assert.rejects(() => host.sync({ channels: ['alpha'] }), /waiting for crash recovery backoff/);

    // Advance logical clock past backoff and recover.
    now += expectedBackoffs[attempt - 1] + 10;
    const recovered = await host.sync({ channels: ['alpha'] });
    assert.equal(recovered.ok, true);
    assert.equal(host.getState().status, 'ready');
    assert.equal(host.getState().restarts, attempt);
  }

  // 4th crash within 10-minute window -> permanent failure.
  now += 1_000;
  createdWindows.at(-1).wcEvents['render-process-gone']({}, { reason: 'oom-4' });
  assert.equal(crashes.length, 4);
  assert.deepEqual(crashes[3], {
    slotId: 'main',
    platform: 'twitch',
    reason: 'oom-4',
    permanent: true,
  });
  assert.equal(host.getState().status, 'failed');
  await assert.rejects(() => host.sync({ channels: ['alpha'] }), /failed permanently/);

  // Manual reload resets crash history and brings host back.
  await host.reload();
  assert.equal(host.getState().status, 'ready');
  assert.equal(host.getState().recentCrashes, 0);

  host.destroy();
  assert.equal(host.isAlive(), false);
});

// ============================================================================
// 3. RedemptionBroker (redemption-broker.js)
// ============================================================================

test('RedemptionBroker serializes jobs per slotId across platforms, tracks listWebContents, and deduplicates claimChest', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  const openCountBySlot = new Map();
  const maxOpenBySlot = new Map();
  const openedOrder = [];
  let totalOpened = 0;

  let brokerRef = null;
  const observedBusyLists = [];

  const broker = createRedemptionBroker({
    pollIntervalMs: 10,
    cooldownMs: 5,
    maxOpenMs: 5_000,
    readinessTimeoutMs: 500,
    logger: { warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      totalOpened += 1;
      const cur = (openCountBySlot.get(slotId) || 0) + 1;
      openCountBySlot.set(slotId, cur);
      maxOpenBySlot.set(slotId, Math.max(maxOpenBySlot.get(slotId) || 0, cur));
      openedOrder.push(`${slotId}:${platform}:${channel.login}`);
      const wc = { id: totalOpened, isDestroyed: () => false };
      return { slotId, platform, login: channel.login, wc };
    },
    probeChannelWindow: async (stream) => {
      observedBusyLists.push(brokerRef.listWebContents().map((e) => `${e.slotId}:${e.platform}:${e.login}`));
      await new Promise((r) => setTimeout(r, 15));
      return {
        loggedIn: true,
        balance: stream.login === 'alpha' ? 650 : 1200,
        clicks: stream.login === 'alpha' ? [{ x: 15, y: 25, reason: 'chest' }] : [],
      };
    },
    runRedeemSteps: async (_stream, plan, onConfirmClick) => {
      await new Promise((r) => setTimeout(r, 15));
      onConfirmClick?.(`PokeIdle ${plan.type}`);
      return { ok: true, title: `PokeIdle ${plan.type}` };
    },
    destroyChannelWindow: async (stream) => {
      openCountBySlot.set(stream.slotId, (openCountBySlot.get(stream.slotId) || 1) - 1);
    },
  });
  brokerRef = broker;

  // Fire concurrent jobs:
  // - Two duplicate claimChest calls for main:twitch:alpha (must deduplicate to 1 window!)
  // - One Kick redeem on the same slot 'main' (must queue behind main:twitch:alpha!)
  // - One Twitch claimChest on different slot 'farm-1' (allowed in parallel with 'main')
  const pClaim1 = broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'Alpha' });
  const pClaim2 = broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'alpha' });
  assert.equal(pClaim1, pClaim2, 'concurrent claimChest for same slotId:platform:login shares in-flight promise');

  let confirmArmed = false;
  const pRedeemKick = broker.redeem({
    slotId: 'main',
    platform: 'kick',
    login: 'kick_partner',
    plan: { type: 'xp', login: 'kick_partner', cost: 1000 },
    onConfirmClick: () => { confirmArmed = true; },
  });
  const pOtherSlot = broker.claimChest({ slotId: 'farm-1', platform: 'twitch', login: 'alpha' });

  assert.equal(broker.isBusy('main'), true);
  const [resClaim1, resClaim2, resKick, resOther] = await settleWithFakeTimers(
    t,
    Promise.all([pClaim1, pClaim2, pRedeemKick, pOtherSlot]),
    100,
    60,
  );

  assert.deepEqual(resClaim1, { ok: true, balance: 650 });
  assert.deepEqual(resClaim2, { ok: true, balance: 650 });
  assert.equal(resKick.ok, true);
  assert.equal(confirmArmed, true);
  assert.equal(resOther.ok, true);

  // At most 1 transient window was open at any moment for 'main' across Twitch + Kick,
  // and only 2 windows total were opened for 'main' (1 deduplicated chest + 1 kick redeem).
  assert.equal(maxOpenBySlot.get('main'), 1);
  assert.equal(openedOrder.filter((x) => x.startsWith('main:')).length, 2);
  assert.ok(observedBusyLists.some((list) => list.includes('main:twitch:alpha')));
  assert.ok(observedBusyLists.some((list) => list.includes('main:kick:kick_partner')));
  assert.deepEqual(broker.listWebContents(), []);
  assert.equal(broker.isBusy('main'), false);
  assert.equal(broker.isBusy(), false);
  broker.dispose();
});

for (const platform of ['twitch', 'kick']) {
  for (const reason of ['hibernated', 'timeout']) {
    test(`RedemptionBroker releases a late ${platform} page after ${reason}`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
      const latePage = { wc: { isDestroyed: () => false } };
      const closed = [];
      let finishOpening;
      const broker = createRedemptionBroker({
        maxOpenMs: 200,
        openChannelWindow: () => new Promise(resolve => { finishOpening = resolve; }),
        probeChannelWindow: () => assert.fail('abandoned page must not be used'),
        runRedeemSteps: () => assert.fail('abandoned redemption must not be sent'),
        destroyChannelWindow: stream => closed.push(stream),
      });
      const result = broker.redeem({ slotId: 'main', platform, login: 'alpha', plan: { type: 'xp' } });
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(finishOpening);
      if (reason === 'hibernated') broker.cancelSlot('main', reason);
      else t.mock.timers.tick(201);
      assert.deepEqual(await result, { ok: false, detail: reason });
      finishOpening(latePage);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(closed, [latePage]);
      assert.equal(broker.isBusy('main'), false);
      assert.deepEqual(broker.listWebContents(), []);
      broker.dispose();
    });
  }
}

test('RedemptionBroker clicks gate/consent targets, aborts on signed-out, enforces maxOpenMs deadline, and always destroys windows', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const clickedReasons = [];
  let destroyedCount = 0;
  let mode = 'gates-then-signed-out';
  let probeCalls = 0;

  const broker = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 2,
    maxOpenMs: 45,
    readinessTimeoutMs: 30,
    logger: { warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => ({
      slotId,
      platform,
      login: channel.login,
      wc: { isDestroyed: () => false },
    }),
    probeChannelWindow: async () => {
      probeCalls += 1;
      if (mode === 'gates-then-signed-out') {
        if (probeCalls === 1) {
          return {
            loggedIn: null,
            balance: null,
            clicks: [
              { x: 1, y: 2, reason: 'gate' },
              { x: 3, y: 4, reason: 'consent' },
              { x: 5, y: 6, reason: 'ignored' },
            ],
          };
        }
        return { loggedIn: false, balance: null, clicks: [] };
      }
      if (mode === 'hang') {
        await new Promise((r) => setTimeout(r, 250));
        return { loggedIn: true, balance: 1000, clicks: [] };
      }
      return { loggedIn: true, balance: 1000, clicks: [] };
    },
    runRedeemSteps: async () => {
      if (mode === 'throw') throw new Error('dom-exploded');
      await new Promise((r) => setTimeout(r, 250));
      return { ok: true };
    },
    clickPoint: (_stream, click) => {
      clickedReasons.push(click.reason);
    },
    destroyChannelWindow: async () => {
      destroyedCount += 1;
    },
  });

  // 1. Clicks gate & consent, then aborts when loggedIn === false.
  const signedOutRes = await settleWithFakeTimers(t, broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'xp', login: 'alpha', cost: 500 },
  }), 5);
  assert.deepEqual(signedOutRes, { ok: false, detail: 'signed-out' });
  assert.deepEqual(clickedReasons, ['gate', 'consent']);
  assert.equal(destroyedCount, 1);

  // 2. Enforces maxOpenMs hard deadline when probe/redeem hangs and still destroys the window.
  mode = 'hang';
  const timeoutRes = await settleWithFakeTimers(t, broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'alpha' }), 5);
  assert.equal(timeoutRes.ok, false);
  assert.equal(destroyedCount, 2);

  // 3. Destroys window even when runRedeemSteps throws.
  mode = 'throw';
  const errRes = await settleWithFakeTimers(t, broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'xp', login: 'alpha', cost: 500 },
  }), 5);
  assert.deepEqual(errRes, { ok: false, detail: 'dom-exploded' });
  assert.equal(destroyedCount, 3);
  assert.deepEqual(broker.listWebContents(), []);
  broker.dispose();
});

test('RedemptionBroker waits for hasPointsButton after loggedIn becomes true and settles gate/consent clicks', async () => {
  let probeCalls = 0;
  let redeemCalls = 0;
  const clicked = [];
  const broker = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 500,
    readinessTimeoutMs: 250,
    logger: { warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => ({
      slotId,
      platform,
      login: channel.login,
      wc: { isDestroyed: () => false },
    }),
    probeChannelWindow: async () => {
      probeCalls += 1;
      if (probeCalls === 1) return { loggedIn: true, balance: null, hasPointsButton: false, clicks: [] };
      if (probeCalls === 2) return { loggedIn: true, balance: 4790, hasPointsButton: true, clicks: [{ x: 10, y: 20, reason: 'consent' }] };
      return { loggedIn: true, balance: 4790, hasPointsButton: true, clicks: [] };
    },
    clickPoint: (_stream, click) => { clicked.push(click.reason); },
    runRedeemSteps: async () => {
      redeemCalls += 1;
      return { ok: true, title: 'Bônus +15% XP PokeIdle' };
    },
    destroyChannelWindow: async () => {},
  });

  const res = await broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 300 },
  });
  assert.deepEqual(res, { ok: true, title: 'Bônus +15% XP PokeIdle' });
  assert.equal(probeCalls, 3);
  assert.equal(redeemCalls, 1);
  assert.deepEqual(clicked, ['consent']);
  broker.dispose();

  // Stubborn consent banners stop being clicked after 2 rounds instead of stalling redemption.
  let stubbornProbes = 0;
  const stubbornClicks = [];
  const stubbornBroker = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 500,
    readinessTimeoutMs: 250,
    logger: { warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => ({
      slotId,
      platform,
      login: channel.login,
      wc: { isDestroyed: () => false },
    }),
    probeChannelWindow: async () => {
      stubbornProbes += 1;
      return { loggedIn: true, balance: 300, hasPointsButton: true, clicks: [{ x: 1, y: 1, reason: 'consent' }] };
    },
    clickPoint: (_stream, click) => { stubbornClicks.push(click.reason); },
    runRedeemSteps: async () => ({ ok: true, title: 'XP' }),
    destroyChannelWindow: async () => {},
  });
  const stubbornRes = await stubbornBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 300 },
  });
  assert.equal(stubbornRes.ok, true);
  assert.equal(stubbornClicks.length, 2);
  assert.equal(stubbornProbes, 3);
  stubbornBroker.dispose();
});

// ============================================================================
// 4. BalanceHistory, planner.js & Per-Channel +N Counter Reset
// ============================================================================

test('BalanceHistory keeps the redemption offset through a delayed pre-spend balance and an unchanged poll', () => {
  const start = 100_000_000;
  const history = createBalanceHistory({ now: () => start });
  const target = ['main', 'twitch', 'alpha'];
  history.recordBalance(...target, 900, start);
  history.recordSpend(...target, 300, start + 240_000);
  history.recordBalance(...target, 890, start - 1000);
  history.recordBalance(...target, 900, start + 300_000);
  history.recordBalance(...target, 610, start + 360_000);
  const metrics = history.getChannelMetrics(...target, { now: start + 360_000, watchingSince: start });
  assert.equal(metrics.gainedWindow, 10);
  assert.equal(metrics.ptsPerHour, 100);
  assert.deepEqual(history.getSamples(...target).at(-1), [start + 360_000, 610, 300]);
  history.dispose();
});

test('BalanceHistory waits through a points gain before applying a confirmed spend', () => {
  const start = 100_000_000;
  const history = createBalanceHistory({ now: () => start + 360_000 });
  const target = ['main', 'twitch', 'alpha'];
  history.recordBalance(...target, 900, start);
  history.recordSpend(...target, 300, start + 240_000);
  history.recordBalance(...target, 910, start + 300_000);
  history.recordBalance(...target, 620, start + 360_000);
  assert.equal(history.getChannelMetrics(...target).gainedWindow, 20);
  assert.deepEqual(history.getSamples(...target).map(s => s[2]), [0, 0, 300]);
  history.dispose();
});

test('BalanceHistory settles queued spends separately or together across restart', () => {
  const start = 100_000_000;
  const options = { dataDir: makeTempDir(), now: () => start + 360_000 };
  const history = createBalanceHistory(options);
  for (const id of ['alpha', 'beta']) {
    const target = ['main', 'twitch', id];
    history.recordBalance(...target, 2500, start);
    history.recordSpend(...target, 1000, start + 1000);
    history.recordSpend(...target, 300, start + 2000);
    history.recordBalance(...target, 2499, start + 3000);
  }
  history.dispose();
  const reopened = createBalanceHistory(options);
  const alpha = ['main', 'twitch', 'alpha'];
  const beta = ['main', 'twitch', 'beta'];
  assert.equal(reopened.getPendingSpend(...alpha), 1300);
  reopened.recordBalance(...alpha, 1510, start + 300_000);
  assert.equal(reopened.getPendingSpend(...alpha), 300);
  reopened.recordBalance(...alpha, 1220, start + 360_000);
  reopened.recordBalance(...beta, 1220, start + 360_000);
  for (const target of [alpha, beta]) {
    assert.equal(reopened.getPendingSpend(...target), 0);
    assert.equal(reopened.getChannelMetrics(...target).gainedWindow, 20);
  }
  reopened.dispose();
});

test('BalanceHistory credits a drop already observed when the reward is confirmed', () => {
  const start = 100_000_000;
  const history = createBalanceHistory({ now: () => start });
  const target = ['main', 'twitch', 'alpha'];
  history.recordBalance(...target, 900, start);
  history.recordBalance(...target, 610, start + 300_000);
  history.recordSpend(...target, 300, start + 305_000, { balanceBefore: 900, submittedAt: start + 290_000 });
  history.recordBalance(...target, 620, start + 360_000);
  const metrics = history.getChannelMetrics(...target, { now: start + 360_000, watchingSince: start });
  assert.equal(metrics.gainedWindow, 20);
  assert.equal(metrics.ptsPerHour, 200);
  assert.deepEqual(history.getSamples(...target).slice(1), [[start + 300_000, 610, 300], [start + 360_000, 620, 0]]);
  history.dispose();
});

test('BalanceHistory isolates consecutive rewards across restart and accounts on the same channel', () => {
  const start = 100_000_000;
  const options = { dataDir: makeTempDir(), now: () => start + 360_000 };
  const main = ['main', 'twitch', 'alpha'];
  const farm = ['farm-1', 'twitch', 'alpha'];
  const history = createBalanceHistory(options);
  for (const account of [main, farm]) history.recordBalance(...account, 2500, start);
  history.recordBalance(...main, 1510, start + 300_000);
  history.recordSpend(...main, 1000, start + 301_000, { balanceBefore: 2500, submittedAt: start + 280_000 });
  history.recordSpend(...main, 1000, start + 325_000, { balanceBefore: 1510, submittedAt: start + 320_000 });
  history.recordBalance(...main, 1510, start + 330_000);
  history.dispose();

  const reopened = createBalanceHistory(options);
  reopened.recordBalance(...farm, 2550, start + 360_000);
  reopened.recordBalance(...main, 530, start + 360_000);
  reopened.recordBalance(...main, 530, start + 360_000);
  assert.equal(reopened.getChannelMetrics(...main).gainedWindow, 30);
  assert.equal(reopened.getChannelMetrics(...farm).gainedWindow, 50);
  assert.deepEqual(reopened.getSamples(...main).map(sample => sample[2]), [0, 1000, 1000]);
  assert.deepEqual(reopened.getSamples(...farm).map(sample => sample[2]), [0, 0]);
  reopened.dispose();
});

test('BalanceHistory starts at the watch baseline without importing gains from an earlier session', t => {
  const start = 100_000_000;
  const history = createBalanceHistory({ dataDir: makeTempDir('watch-window-'), now: () => start });
  t.after(() => history.dispose());
  const target = ['main', 'twitch', 'alpha'];
  const minute = 60_000;
  history.recordBalance(...target, 100, start - 4 * minute);
  for (const [min, value] of [[0, 115], [5, 115], [10, 115], [12, 115], [15, 120], [30, 130], [45, 130]]) {
    history.recordBalance(...target, value, start + min * minute, { force: true });
  }
  const read = min => history.getChannelMetrics(...target, { watchingSince: start, now: start + min * minute });
  assert.equal(read(12).counted, false);
  assert.equal(read(12).gainedWindow, 0);
  assert.equal(read(15).ptsPerHour, 20);
  assert.equal(read(30).gainedWindow, 15);
  assert.equal(read(45).gainedWindow, 10);
  assert.equal(read(45).ptsPerHour, 20);
});

test('BalanceHistory handles 5m sampling, 7d pruning, LRU cap, persistence, recordSpend offset, counted badge, and 25m rate-drop', () => {
  const dataDir = makeTempDir('balance-history-');
  let now = 100_000_000;
  const history = createBalanceHistory({ dataDir, now: () => now, logger: { warn() {} } });

  // 1. 5-minute sampling interval when balance is unchanged.
  assert.equal(history.recordBalance('main', 'twitch', 'sample_only', 500, now), true);
  assert.equal(history.recordBalance('main', 'twitch', 'sample_only', 500, now + 60_000), false);
  assert.equal(history.recordBalance('main', 'twitch', 'sample_only', 500, now + SAMPLE_INTERVAL_MS - 1), false);
  assert.equal(history.recordBalance('main', 'twitch', 'sample_only', 500, now + SAMPLE_INTERVAL_MS), true);
  assert.equal(history.getSamples('main', 'twitch', 'sample_only').length, 2);

  // 2. Post-redemption recordSpend compensation: 900 -> spend 300 -> 610 yields +10 earned and positive ptsPerHour!
  const watchStart = now + SAMPLE_INTERVAL_MS;
  assert.equal(history.recordBalance('main', 'twitch', 'alpha', 900, watchStart), true);
  history.recordSpend('main', 'twitch', 'alpha', 300, watchStart + 4 * 60_000);
  now = watchStart + 5 * 60_000;
  assert.equal(history.recordBalance('main', 'twitch', 'alpha', 610, now), true);

  const postSpendMetrics = history.getChannelMetrics('main', 'twitch', 'alpha', {
    now,
    watchingSince: watchStart,
  });
  assert.equal(postSpendMetrics.gainedWindow, 10);
  assert.equal(postSpendMetrics.ptsPerHour, 120);
  assert.equal(postSpendMetrics.counted, null, 'still in warmup (< 12m)');

  // 3. counted transitions: null during warmup -> true after >= 12m earning -> false after >= 12m with 0 points.
  now = watchStart + 10 * 60_000;
  history.recordBalance('main', 'twitch', 'alpha', 620, now);
  now = watchStart + COUNTED_WARMUP_MS; // 12m
  history.recordBalance('main', 'twitch', 'alpha', 620, now, { force: true });
  const earningMetrics = history.getChannelMetrics('main', 'twitch', 'alpha', {
    now,
    watchingSince: watchStart,
  });
  assert.equal(earningMetrics.counted, true);
  assert.ok(earningMetrics.ptsPerHour > 0);

  // Flat 0-point channel 'stagnant' across 0..25 minutes.
  const flatStart = now;
  for (let min = 0; min <= 25; min += 5) {
    now = flatStart + min * 60_000;
    history.recordBalance('main', 'twitch', 'stagnant_a', 500, now);
    history.recordBalance('main', 'twitch', 'stagnant_b', 800, now);
  }
  const at15m = flatStart + 15 * 60_000;
  const flatMetrics15m = history.getChannelMetrics('main', 'twitch', 'stagnant_a', {
    now: at15m,
    watchingSince: flatStart,
  });
  assert.equal(flatMetrics15m.counted, false);
  assert.equal(flatMetrics15m.ptsPerHour, 0);

  // Rate-drop fallback: false before 25m, false if at least one live channel is earning, true at >= 25m when all live channels earn 0.
  assert.equal(
    history.shouldPauseForRateDrop(
      'main',
      'twitch',
      [{ login: 'stagnant_a', live: true, watchingSince: flatStart }],
      { now: flatStart + 20 * 60_000 },
    ),
    false,
  );
  assert.equal(
    history.shouldPauseForRateDrop(
      'main',
      'twitch',
      [
        { login: 'stagnant_a', live: true, watchingSince: flatStart },
        { login: 'stagnant_b', live: true, watchingSince: flatStart },
      ],
      { now: flatStart + RATE_DROP_PAUSE_MS },
    ),
    true,
  );

  // 4. 7-day retention pruning.
  now += RETENTION_MS + 10 * 60_000;
  history.recordBalance('main', 'twitch', 'alpha', 700, now);
  const prunedAlpha = history.getSamples('main', 'twitch', 'alpha');
  assert.equal(prunedAlpha.length, 1);
  assert.equal(prunedAlpha[0][1], 700);

  // 5. MAX_CHANNELS_PER_PLATFORM (60) LRU eviction.
  for (let idx = 0; idx < MAX_CHANNELS_PER_PLATFORM + 5; idx += 1) {
    now += 1_000;
    history.recordBalance('main', 'kick', `ch_${String(idx).padStart(3, '0')}`, 100 + idx, now);
  }
  assert.deepEqual(history.getSamples('main', 'kick', 'ch_000'), [], 'oldest Kick channel evicted');
  assert.deepEqual(history.getSamples('main', 'kick', 'ch_004'), [], '5th oldest Kick channel evicted');
  assert.equal(history.getSamples('main', 'kick', 'ch_005').length, 1, '6th channel retained');
  assert.equal(history.getSamples('main', 'kick', 'ch_064').length, 1, 'newest channel retained');

  // 6. Disk persistence (flush + reload).
  history.flush();
  assert.equal(fs.existsSync(path.join(dataDir, HISTORY_FILE)), true);
  history.dispose();

  const reloaded = createBalanceHistory({ dataDir, now: () => now, logger: { warn() {} } });
  assert.equal(reloaded.getSamples('main', 'twitch', 'alpha')[0][1], 700);
  assert.equal(reloaded.getSamples('main', 'kick', 'ch_064')[0][1], 164);
  reloaded.dispose();
});

test('planner effectiveChannelBudget and filterFreshBalances enforce lite concurrencyCap and drop >1h stale balances', () => {
  assert.equal(effectiveChannelBudget({ mode: 'browser', maxStreams: 0, concurrencyCap: 2 }, 'twitch'), 2);
  assert.equal(effectiveChannelBudget({ mode: 'browser', maxStreams: 3, concurrencyCap: 2 }, 'twitch'), 2);
  assert.equal(effectiveChannelBudget({ mode: 'lite', maxStreams: 0, concurrencyCap: 2 }, 'twitch'), 2);
  assert.equal(effectiveChannelBudget({ mode: 'lite', maxStreams: 1, concurrencyCap: 2 }, 'twitch'), 1);
  assert.equal(effectiveChannelBudget({ mode: 'lite', maxStreams: 0, concurrencyCap: 0 }, 'kick'), Infinity);

  const now = 50_000_000;
  const fresh = filterFreshBalances(
    {
      FreshChan: { balance: 450, at: now - 30 * 60_000 },
      BoundaryChan: { balance: 300, at: now - 60 * 60_000 },
      StaleOffline: { balance: 99_999, at: now - 61 * 60_000 },
      NumericLegacy: 200,
    },
    { now },
  );
  assert.deepEqual(fresh, {
    freshchan: 450,
    boundarychan: 300,
    numericlegacy: 200,
  });

  const info = readPlatformInfo({
    twitch: {
      vinculado: true,
      login: 'viewer',
      oficiais: [
        { login: 'staleoffline', nome: 'Stale', aoVivo: true, ativo: true, espectadores: 10 },
        { login: 'freshchan', nome: 'Fresh', aoVivo: true, ativo: true, espectadores: 20 },
      ],
    },
  }, 'twitch');
  assert.deepEqual(pickChannels(info, { count: 1, balances: fresh, now }), ['freshchan']);
});

// ============================================================================
// Helpers for createStreamFarm tests (Section 4.3 & Section 7)
// ============================================================================

function createHybridFakeElectron({
  probe = () => ({}),
  locate = () => ({ found: false, detail: 'points-button-missing' }),
  liteSync = () => ({ ok: true, loggedIn: true, channels: {}, events: [] }),
  liteClaim = () => ({ ok: false, gated: true, detail: 'integrity-required' }),
} = {}) {
  const windows = [];

  class FakeWebContents {
    constructor(win) {
      this.win = win;
      this.destroyed = false;
      this.urls = [];
      this.inputs = [];
      this.handlers = {};
      this.debuggerListeners = {};
      this.debuggerCommands = [];
      this.setFrameRateCalls = 0;
      this.localStorageWrites = [];
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        detach: () => { this.debugger.attached = false; },
        on: (event, handler) => { this.debuggerListeners[event] = handler; },
        removeAllListeners: () => { this.debuggerListeners = {}; },
        sendCommand: async (method, params, sessionId) => {
          this.debuggerCommands.push({ method, params, sessionId });
          return {};
        },
      };
    }
    isDestroyed() { return this.destroyed; }
    setFrameRate(fps) {
      this.fps = fps;
      this.setFrameRateCalls += 1;
    }
    setAudioMuted(muted) { this.muted = muted; }
    setImageAnimationPolicy(policy) { this.imagePolicy = policy; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
    on(event, handler) { this.handlers[event] = handler; }
    removeAllListeners() { this.handlers = {}; }
    loadURL(url) { this.urls.push(url); return Promise.resolve(); }
    sendInputEvent(event) { this.inputs.push(event); }
    close() { this.destroyed = true; }
    async executeJavaScriptInIsolatedWorld(_world, [{ code }]) {
      const trimmed = String(code || '').trim();
      if (trimmed.startsWith('{')) {
        const msg = JSON.parse(trimmed);
        if (msg.__liteOp === 'bootstrap') return { ok: true };
        if (msg.__liteOp === 'sync') return liteSync(msg.command, this, msg);
        if (msg.__liteOp === 'claim') return liteClaim(msg.params, this, msg);
      }
      if (trimmed.startsWith('try{localStorage')) {
        this.localStorageWrites.push(trimmed);
        return null;
      }
      const options = JSON.parse(trimmed.slice(trimmed.lastIndexOf(')(') + 2, -1));
      return options.mode ? locate(options, this) : { liveSignal: true, ...(await probe(options, this)) };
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
    destroy() {
      this.destroyedFlag = true;
      this.webContents.destroyed = true;
      this.events.closed?.();
    }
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

const TEST_LITE_WORKER_BUILDERS = Object.freeze({
  twitch: Object.freeze({
    buildWorkerBootstrapScript: ({ slotId, platform }) => JSON.stringify({ __liteOp: 'bootstrap', slotId, platform }),
    buildWorkerSyncScript: (command) => JSON.stringify({ __liteOp: 'sync', platform: 'twitch', command }),
    buildWorkerClaimScript: (params) => JSON.stringify({ __liteOp: 'claim', platform: 'twitch', params }),
  }),
  kick: Object.freeze({
    buildWorkerBootstrapScript: ({ slotId, platform }) => JSON.stringify({ __liteOp: 'bootstrap', slotId, platform }),
    buildWorkerSyncScript: (command) => JSON.stringify({ __liteOp: 'sync', platform: 'kick', command }),
    buildWorkerClaimScript: (params) => JSON.stringify({ __liteOp: 'claim', platform: 'kick', params }),
  }),
});

function sampleTwitchPlayer(channels, overrides = {}) {
  return {
    twitch: {
      vinculado: true,
      login: 'viewer_ash',
      pct: 25,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 1000 }],
      bonus: { xp: 0 },
      oficiais: channels,
      ...overrides,
    },
  };
}

test('Migrated Lite worker rotates channels and resets per-channel stream.earned and stream.chests while preserving lifetime totals', async () => {
  let now = 1_000_000;
  const channelBalances = { alpha: 100, beta: 300 };
  let giveChest = true;
  const fake = createHybridFakeElectron({
    liteSync: ({ channels }) => ({
      ok: true, loggedIn: true, events: [],
      channels: Object.fromEntries(channels.map(login => [login, {
        live: true, watching: true, balance: channelBalances[login],
        availableClaimId: giveChest ? 'chest-1' : null,
      }])),
    }),
    liteClaim: () => ({ ok: true }),
  });

  let config = { accounts: { main: { twitch: { enabled: true, mode: 'browser', autoRedeem: false } } } };
  let player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    now: () => now,
    logger: { info() {}, warn() {} },
    liteOptions: { workerBuilders: TEST_LITE_WORKER_BUILDERS },
  });

  await farm.tick(); // initial balance 100 + 1 chest
  giveChest = false;
  channelBalances.alpha = 150;
  now += 20_000;
  await farm.tick(); // +50 earned on alpha

  let twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.streams[0].login, 'alpha');
  assert.equal(twitchState.streams[0].earned, 50);
  assert.equal(twitchState.streams[0].chests, 1);
  assert.equal(twitchState.totals.earned, 50);
  assert.equal(twitchState.totals.chests, 1);

  // Alpha goes offline, Beta comes online -> one worker switches to Beta.
  player = sampleTwitchPlayer([
    { login: 'alpha', nome: 'Alpha', aoVivo: false, ativo: true },
    { login: 'beta', nome: 'Beta', aoVivo: true, ativo: true },
  ]);
  now += 20_000;
  await farm.tick();

  assert.equal(fake.windows.length, 1, 'reused the Lite worker');
  twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.streams[0].login, 'beta');
  assert.equal(twitchState.streams[0].earned, 0, 'stream.earned reset to 0 on channel B');
  assert.equal(twitchState.streams[0].chests, 0, 'stream.chests reset to 0 on channel B');
  assert.equal(twitchState.totals.earned, 50, 'totals.earned preserved channel A lifetime points');
  assert.equal(twitchState.totals.chests, 1, 'totals.chests preserved channel A lifetime chests');

  // Beta earns +25 points: stream.earned becomes 25 while totals.earned becomes 75.
  channelBalances.beta = 325;
  now += 20_000;
  await farm.tick();
  twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.streams[0].earned, 25);
  assert.equal(twitchState.totals.earned, 75);
  farm.dispose();
});

// ============================================================================
// 5. twitch-worker.js Protocol & Isolated VM Tests
// ============================================================================

test('parseTwitchMasterSessionData and buildMinuteWatchedPayload decode Rufio Spade URL, enforce host allowlist, and pick 160p30', () => {
  const validRufio = 'https://video-edge-835140.sao01.abs.hls.ttvnw.net/v1/spade/beacon?token=abc';
  const validRufioB64 = Buffer.from(validRufio, 'utf8').toString('base64');

  const master = [
    '#EXTM3U',
    '#EXT-X-TWITCH-INFO:ORIGIN="sao01",CLUSTER="sao01"',
    '#EXT-X-SESSION-DATA:DATA-ID="BROADCAST-ID",VALUE="31999888777"',
    '#EXT-X-SESSION-DATA:DATA-ID="VIDEO-SESSION-ID",VALUE="vsess-42"',
    '#EXT-X-SESSION-DATA:DATA-ID="SERVING-ID",VALUE="serv-99"',
    '#EXT-X-SESSION-DATA:DATA-ID="CLUSTER",VALUE="sao01"',
    '#EXT-X-SESSION-DATA:DATA-ID="NODE",VALUE="video-edge-835140.sao01"',
    '#EXT-X-SESSION-DATA:DATA-ID="MANIFEST-CLUSTER",VALUE="weaver_sao01"',
    '#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="1765955000.25"',
    `#EXT-X-SESSION-DATA:DATA-ID="C",VALUE="${validRufioB64}"`,
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60",AUTOSELECT=YES,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000',
    'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/1080p60.m3u8',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="160p30",NAME="160p",AUTOSELECT=YES,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="160p30",FRAME-RATE=30.000',
    '160p30.m3u8',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only",AUTOSELECT=NO,DEFAULT=NO',
    '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
    'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/audio_only.m3u8',
  ].join('\n');

  const parsed = parseTwitchMasterSessionData(
    master,
    'https://usher.ttvnw.net/api/v2/channel/hls/alpha.m3u8',
  );
  assert.ok(parsed);
  assert.equal(parsed.broadcastId, '31999888777');
  assert.equal(parsed.videoSessionId, 'vsess-42');
  assert.equal(parsed.rufioUrl, validRufio);
  assert.equal(parsed.spadeUrl, validRufio);
  assert.equal(parsed.variantCount, 3);
  assert.equal(parsed.rendition.height, 160);
  assert.equal(parsed.rendition.width, 284);
  assert.equal(parsed.rendition.video, '160p30');
  assert.equal(parsed.mediaPlaylistUrl, 'https://usher.ttvnw.net/api/v2/channel/hls/160p30.m3u8');

  // Disallowed Rufio host is rejected to null.
  const evilB64 = Buffer.from('https://evil.example.com/collect', 'utf8').toString('base64');
  const evilMaster = `#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="C",VALUE="${evilB64}"\n`;
  assert.equal(parseTwitchMasterSessionData(evilMaster).rufioUrl, null);
  assert.equal(parseTwitchMasterSessionData('not a playlist'), null);

  const payload = buildMinuteWatchedPayload({
    channelLogin: 'Alpha',
    channelId: '111',
    broadcastId: parsed.broadcastId,
    userId: '998877',
    deviceId: 'dev123',
    playSessionId: 'psess123',
    sessionData: parsed,
    rendition: parsed.rendition,
    minutesLogged: 1,
    userAgent: 'Mozilla/5.0 Chrome/136.0.0.0 Electron/41.2.0',
    nowMs: 1_765_955_060_000,
  });
  assert.equal(payload.eventObject.event, 'minute-watched');
  assert.equal(payload.eventObject.properties.broadcast_id, '31999888777');
  assert.equal(payload.eventObject.properties.channel_id, '111');
  assert.equal(payload.eventObject.properties.user_id, 998877);
  assert.equal(payload.eventObject.properties.quality, '160p30');
  assert.equal(payload.eventObject.properties.vid_height, 160);
  assert.equal(payload.eventObject.properties.browser_family, 'electron');
  assert.equal(payload.eventObject.properties.url, 'https://www.twitch.tv/alpha');
  assert.ok(payload.encodedBody.startsWith('data='));
  const decoded = JSON.parse(Buffer.from(payload.encodedBody.slice(5), 'base64').toString('utf8'));
  assert.deepEqual(decoded, payload.eventObject);
});

test('installTwitchOriginWorker in isolated vm handles GQL context, Usher v2 + GET 160p30 + HEAD .ts + Rufio & GQL sendSpadeEvents 204, Hermes events, and single-probe IntegrityCheckFailed cache', async () => {
  let now = 1_765_955_000_000;
  const PRIVATE_SECRET = 'secret_oauth_tok_1234567890abcdef';
  const RUFIO_URL = 'https://video-edge-1.sao01.abs.hls.ttvnw.net/v1/spade/track';
  const MEDIA_160P_URL = 'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/160p30.m3u8';
  const SEG_160P_URL = 'https://video-edge-1.sao01.hls.ttvnw.net/v1/segment/latest.ts';

  const fetchCalls = [];
  const gqlSpadeBatches = [];
  let claimGqlCount = 0;
  const sockets = [];
  const timers = new Map();
  let nextTimerId = 1;

  class FakeHermesWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      sockets.push(this);
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    async receive(obj) {
      await this.onmessage?.({ data: JSON.stringify(obj) });
    }
  }

  const fakeCookieStore = {
    get: async (name) => {
      if (name === 'twilight-user') {
        return {
          value: encodeURIComponent(JSON.stringify({
            authToken: PRIVATE_SECRET,
            id: '998877',
            login: 'trainer_ash',
          })),
        };
      }
      if (name === 'auth-token') return { value: PRIVATE_SECRET };
      if (name === 'unique_id') return { value: 'device_id_1234567890abcdef' };
      return null;
    },
  };

  const fakeFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    fetchCalls.push({ url: String(url), method, headers: init.headers || {}, body: init.body || null });

    // Verify worker never forges Client-Integrity or Kasada headers.
    const headerKeys = Object.keys(init.headers || {}).map((k) => k.toLowerCase());
    assert.equal(headerKeys.includes('client-integrity'), false);
    assert.equal(headerKeys.some((k) => k.startsWith('x-kpsdk')), false);

    if (String(url) === 'https://gql.twitch.tv/gql') {
      assert.equal(init.headers['Client-Id'], TWITCH_WEB_CLIENT_ID);
      assert.equal(init.headers.Authorization, `OAuth ${PRIVATE_SECRET}`);
      const parsedBody = JSON.parse(init.body);

      if (Array.isArray(parsedBody) && parsedBody[0]?.operationName === 'LitePointsAndLiveContext') {
        const out = parsedBody.map((op) => {
          const login = op.variables.login;
          if (login === 'live_partner') {
            return {
              data: {
                currentUser: { id: '998877', login: 'trainer_ash' },
                user: {
                  id: '111',
                  login: 'live_partner',
                  stream: { id: 'bcast_555', type: 'live', viewersCount: 320, createdAt: '2026-12-17T07:00:00Z' },
                  channel: {
                    id: '111',
                    self: { communityPoints: { balance: 1200, availableClaim: null } },
                  },
                },
              },
            };
          }
          return {
            data: {
              currentUser: { id: '998877', login: 'trainer_ash' },
              user: {
                id: login === 'offline_partner' ? '222' : '333',
                login,
                stream: null,
                channel: {
                  id: login === 'offline_partner' ? '222' : '333',
                  self: { communityPoints: { balance: 450, availableClaim: null } },
                },
              },
            },
          };
        });
        return { ok: true, status: 200, text: async () => JSON.stringify(out) };
      }

      if (parsedBody?.operationName === 'PlaybackAccessToken_Template') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            data: {
              streamPlaybackAccessToken: {
                value: JSON.stringify({ channel_id: 111, expires: Math.floor(now / 1000) + 1200 }),
                signature: 'sig_abc123',
                authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' },
              },
            },
          }),
        };
      }

      if (parsedBody?.operationName === 'SendEvents') {
        assert.equal(init.headers['Content-Type'], 'application/json');
        assert.equal(parsedBody.variables.input.encoding, 'GZIP_B64');
        assert.equal(parsedBody.variables.input.repository, 'twilight');
        const decoded = JSON.parse(
          zlib.gunzipSync(Buffer.from(parsedBody.variables.input.data, 'base64')).toString('utf8'),
        );
        gqlSpadeBatches.push(decoded);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: { sendSpadeEvents: { statusCode: 204 } } }),
        };
      }

      if (parsedBody?.operationName === 'ClaimCommunityPoints') {
        claimGqlCount += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            errors: [{
              message: 'failed integrity check',
              extensions: { code: 'IntegrityCheckFailed' },
            }],
          }),
        };
      }
    }

    if (String(url).startsWith('https://usher.ttvnw.net/api/v2/channel/hls/live_partner.m3u8')) {
      const rufioB64 = Buffer.from(RUFIO_URL, 'utf8').toString('base64');
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-SESSION-DATA:DATA-ID="BROADCAST-ID",VALUE="bcast_555"',
        '#EXT-X-SESSION-DATA:DATA-ID="CLUSTER",VALUE="sao01"',
        `#EXT-X-SESSION-DATA:DATA-ID="C",VALUE="${rufioB64}"`,
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked"',
        'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/1080p60.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="160p30",FRAME-RATE=30.000',
        MEDIA_160P_URL,
        '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
        'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/audio_only.m3u8',
      ].join('\n');
      return { ok: true, status: 200, text: async () => m3u8 };
    }

    if (String(url) === MEDIA_160P_URL && method === 'GET') {
      return {
        ok: true,
        status: 200,
        text: async () => `#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.000,\n${SEG_160P_URL}\n`,
      };
    }

    if (String(url) === SEG_160P_URL && method === 'HEAD') {
      return { ok: true, status: 200, text: async () => '' };
    }

    if ((String(url) === RUFIO_URL || String(url) === TWITCH_STATIC_SPADE_URL) && method === 'POST') {
      return { ok: true, status: 204, text: async () => '' };
    }

    throw new Error(`Unexpected fetch in Twitch VM test: ${method} ${url}`);
  };

  const sandbox = {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    AbortController,
    CompressionStream,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    navigator: { userAgent: 'Mozilla/5.0 Chrome/136.0.0.0 Electron/41.2.0' },
    document: { title: 'lite', querySelector: () => null },
    cookieStore: fakeCookieStore,
    fetch: fakeFetch,
    WebSocket: FakeHermesWebSocket,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const bootRes = vm.runInContext(
    buildTwitchWorkerBootstrapScript({ heartbeatIntervalMs: 60_000, heartbeatJitterMs: 0 }),
    ctx,
  );
  assert.equal(bootRes.installed, true);

  // Sync 1: polls live_partner (live), offline_partner (stream: null), and checkLogin cand_offline (stream: null).
  const env1 = await vm.runInContext(
    buildTwitchWorkerSyncScript({
      channels: ['live_partner', 'offline_partner'],
      checkLogins: ['cand_offline'],
      pollNow: true,
    }),
    ctx,
  );

  // Output passes credential leak & schema validation, and secret is never attached to window.
  assertNoCredentialLeak(env1);
  const validated1 = validateWorkerEnvelope(env1);
  assert.equal(JSON.stringify(Object.keys(sandbox)).includes(PRIVATE_SECRET), false);
  assert.equal(JSON.stringify(sandbox.__fsLite).includes(PRIVATE_SECRET), false);

  assert.equal(validated1.ok, true);
  assert.equal(validated1.loggedIn, true);
  assert.equal(validated1.login, 'trainer_ash');
  assert.equal(validated1.userId, '998877');
  assert.equal(validated1.channels.live_partner.live, true);
  assert.equal(validated1.channels.live_partner.watching, true);
  assert.equal(validated1.channels.live_partner.heartbeats, 1);
  assert.equal(validated1.channels.live_partner.balance, 1200);
  assert.equal(validated1.channels.offline_partner.live, false);
  assert.equal(validated1.channels.offline_partner.watching, false);
  assert.equal(validated1.channels.offline_partner.heartbeats, 0);
  assert.equal(validated1.channels.cand_offline.live, false);

  // Verify Usher v2 + GET 160p30 + HEAD .ts + Rufio 204 + GQL sendSpadeEvents (and zero GET .ts downloads).
  assert.ok(fetchCalls.some((c) => c.url.includes('usher.ttvnw.net/api/v2/channel/hls/live_partner.m3u8')));
  assert.ok(fetchCalls.some((c) => c.method === 'GET' && c.url === MEDIA_160P_URL));
  assert.ok(fetchCalls.some((c) => c.method === 'HEAD' && c.url === SEG_160P_URL));
  assert.ok(fetchCalls.some((c) => c.method === 'POST' && c.url === RUFIO_URL && String(c.body).startsWith('data=')));
  assert.equal(fetchCalls.some((c) => c.method === 'GET' && /\.ts(\?|$)/i.test(c.url)), false);
  assert.equal(fetchCalls.some((c) => c.url.includes('offline_partner.m3u8')), false);
  assert.equal(gqlSpadeBatches.length, 1);
  assert.deepEqual(
    gqlSpadeBatches[0].map((e) => e.event),
    ['player_state_update', 'video-play', 'minute-watched'],
  );
  const mwProps = gqlSpadeBatches[0][2].properties;
  assert.equal(mwProps.channel, 'live_partner');
  assert.equal(mwProps.logged_in, true);
  assert.equal(mwProps.login, 'trainer_ash');
  assert.equal(mwProps.user_id, 998877);
  assert.equal(mwProps.minutes_logged, 1);

  // Hermes WebSocket: welcome -> authenticate -> subscribe -> points-earned, claim-available, stream-down.
  assert.equal(sockets.length, 1);
  const hermesWs = sockets[0];
  hermesWs.open();
  await hermesWs.receive({ type: 'welcome', welcome: { keepaliveSec: 30 } });
  const authFrame = hermesWs.sent.find((f) => f.type === 'authenticate');
  assert.equal(authFrame.authenticate.token, PRIVATE_SECRET);

  await hermesWs.receive({ type: 'authenticateResponse', authenticateResponse: { result: 'ok' } });
  const subFrames = hermesWs.sent.filter((f) => f.type === 'subscribe');
  const pointsSub = subFrames.find((f) => f.subscribe.pubsub.topic === 'community-points-user-v1.998877');
  const playbackSub = subFrames.find((f) => f.subscribe.pubsub.topic === 'video-playback-by-id.111');
  assert.ok(pointsSub);
  assert.ok(playbackSub);

  await hermesWs.receive({
    type: 'notification',
    notification: {
      subscription: { id: pointsSub.subscribe.id },
      pubsub: JSON.stringify({
        type: 'points-earned',
        data: {
          channel_id: '111',
          point_gain: { total_points: 10 },
          balance: { channel_id: '111', balance: 1210 },
        },
      }),
    },
  });
  await hermesWs.receive({
    type: 'notification',
    notification: {
      subscription: { id: pointsSub.subscribe.id },
      pubsub: JSON.stringify({
        type: 'claim-available',
        data: { claim: { id: 'claim_xyz', channel_id: '111' } },
      }),
    },
  });
  await hermesWs.receive({
    type: 'notification',
    notification: {
      subscription: { id: playbackSub.subscribe.id },
      pubsub: JSON.stringify({ type: 'stream-down', server_time: 1765955100 }),
    },
  });

  const env2 = await vm.runInContext(
    buildTwitchWorkerSyncScript({ channels: ['live_partner'], pollNow: false }),
    ctx,
  );
  assertNoCredentialLeak(env2);
  const validated2 = validateWorkerEnvelope(env2);
  assert.equal(validated2.channels.live_partner.balance, 1210);
  assert.equal(validated2.channels.live_partner.availableClaimId, 'claim_xyz');
  assert.equal(validated2.channels.live_partner.live, false);
  assert.equal(validated2.channels.live_partner.watching, false);
  assert.deepEqual(
    validated2.events.map((e) => e.kind),
    ['points-earned', 'claim-available', 'stream-down'],
  );

  // Single-probe ClaimCommunityPoints IntegrityCheckFailed caching.
  const claim1 = await vm.runInContext(
    buildTwitchWorkerClaimScript({ login: 'live_partner', channelId: '111', claimId: 'claim_xyz' }),
    ctx,
  );
  assertNoCredentialLeak(claim1);
  assert.deepEqual(structuredClone(claim1), { ok: false, gated: true, detail: 'integrity-required' });
  assert.equal(claimGqlCount, 1);

  const claim2 = await vm.runInContext(
    buildTwitchWorkerClaimScript({ login: 'live_partner', channelId: '111', claimId: 'claim_second' }),
    ctx,
  );
  assertNoCredentialLeak(claim2);
  assert.deepEqual(structuredClone(claim2), { ok: false, gated: true, detail: 'integrity-required' });
  assert.equal(claimGqlCount, 1, 'second claim uses cached IntegrityCheckFailed result without hitting GQL');

  const stopRes = vm.runInContext(buildTwitchWorkerStopScript(), ctx);
  assert.equal(stopRes.stopped, true);
  assert.equal(timers.size, 0);
});

test('installTwitchOriginWorker in isolated vm handles persisted GQL fallback, playlist GET + Rufio -> static Spade fallback, and signed-out state', async () => {
  const seenOps = [];
  const touchCalls = [];
  const spadeCalls = [];
  let hasCookie = true;

  const RUFIO_FAIL_URL = 'https://video-edge-9.sao01.abs.hls.ttvnw.net/v1/spade/fail';
  const MEDIA_URL = 'https://video-weaver.sao01.hls.ttvnw.net/v1/playlist/160p30.m3u8';

  const sandbox = {
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    AbortController,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    navigator: { userAgent: 'Mozilla/5.0 Electron/41.2.0' },
    document: { title: 'lite', querySelector: () => null },
    cookieStore: {
      get: async (name) => {
        if (!hasCookie) return null;
        if (name === 'auth-token') return 'valid_token_123456789';
        if (name === 'unique_id') return 'device_1234567890';
        return null;
      },
    },
    fetch: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (url === 'https://gql.twitch.tv/gql') {
        const body = JSON.parse(init.body);
        if (Array.isArray(body) && body[0]?.operationName === 'LitePointsAndLiveContext') {
          seenOps.push('LitePointsAndLiveContext');
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([{ errors: [{ message: 'Raw queries disabled' }] }]),
          };
        }
        if (Array.isArray(body) && body[0]?.operationName === 'UseLive') {
          seenOps.push('UseLive+ChannelPointsContext');
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([
              { data: { user: { id: '444', stream: { id: 'b444', createdAt: '2026-12-17T00:00:00Z' } } } },
              {
                data: {
                  currentUser: { id: '888', login: 'ash' },
                  community: {
                    id: '444',
                    channel: { self: { communityPoints: { balance: 777, availableClaim: { id: 'claim_p1' } } } },
                  },
                },
              },
            ]),
          };
        }
        if (body?.operationName === 'PlaybackAccessToken_Template') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              data: {
                streamPlaybackAccessToken: {
                  value: JSON.stringify({ channel_id: 444 }),
                  signature: 'sig444',
                  authorization: { isForbidden: false },
                },
              },
            }),
          };
        }
      }
      if (String(url).startsWith('https://usher.ttvnw.net/api/v2/channel/hls/fallback_ch.m3u8')) {
        const cB64 = Buffer.from(RUFIO_FAIL_URL, 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          text: async () => `#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="C",VALUE="${cB64}"\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=284x160,VIDEO="160p30"\n${MEDIA_URL}\n`,
        };
      }
      if (url === MEDIA_URL) {
        touchCalls.push(method);
        return { ok: true, status: 200, text: async () => '' };
      }
      if (url === RUFIO_FAIL_URL) {
        spadeCalls.push(url);
        return { ok: false, status: 502, text: async () => '' };
      }
      if (url === TWITCH_STATIC_SPADE_URL) {
        spadeCalls.push(url);
        return { ok: true, status: 204, text: async () => '' };
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(buildTwitchWorkerBootstrapScript({}), ctx);
  const env = validateWorkerEnvelope(
    await vm.runInContext(buildTwitchWorkerSyncScript({ channels: ['fallback_ch'], pollNow: true }), ctx),
  );

  assert.deepEqual(seenOps, ['LitePointsAndLiveContext', 'UseLive+ChannelPointsContext']);
  assert.deepEqual(touchCalls, ['GET']);
  assert.deepEqual(spadeCalls, [RUFIO_FAIL_URL, TWITCH_STATIC_SPADE_URL]);
  assert.equal(env.loggedIn, true);
  assert.equal(env.channels.fallback_ch.watching, true);
  assert.equal(env.channels.fallback_ch.balance, 777);
  assert.equal(env.channels.fallback_ch.availableClaimId, 'claim_p1');

  // Signed-out cookie state tears down cleanly with loggedIn: false.
  hasCookie = false;
  const signedOutEnv = validateWorkerEnvelope(
    await vm.runInContext(buildTwitchWorkerSyncScript({ channels: ['fallback_ch'], pollNow: true }), ctx),
  );
  assert.equal(signedOutEnv.loggedIn, false);
  assert.equal(signedOutEnv.channels.fallback_ch.watching, false);
});

// ============================================================================
// 6. kick-worker.js Protocol & Isolated VM Tests
// ============================================================================

test('parseKickChannelInfo ignores offline playback_url when livestream is null, and parseKickPointsBalance & buildKickViewerFrames match protocol', () => {
  const offlineWithPlaybackUrl = parseKickChannelInfo({
    id: 505,
    slug: 'DenisSnider',
    playback_url: 'https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/offline-channel.m3u8',
    livestream: null,
  });
  assert.deepEqual(offlineWithPlaybackUrl, {
    slug: 'denissnider',
    channelId: 505,
    live: false,
    livestreamId: null,
    vodId: null,
    viewerCount: 0,
  });

  const liveInfo = parseKickChannelInfo({
    data: {
      id: 707,
      slug: 'KickPartner',
      playback_url: 'https://ivs.live-video.net/master.m3u8',
      livestream: { id: 99001, is_live: true, vod_id: 'vod-uuid-99', viewer_count: 88 },
    },
  });
  assert.deepEqual(liveInfo, {
    slug: 'kickpartner',
    channelId: 707,
    live: true,
    livestreamId: 99001,
    vodId: 'vod-uuid-99',
    viewerCount: 88,
  });

  assert.equal(parseKickPointsBalance({ data: { points: 1340 } }), 1340);
  assert.equal(parseKickPointsBalance({ balance: '420' }), 420);
  assert.equal(parseKickPointsBalance({ data: { points: null } }), null);
  assert.equal(parseKickPointsBalance(null), null);

  const frames = buildKickViewerFrames({ channelId: 707, livestreamId: 99001, vodId: 'vod-uuid-99' });
  assert.deepEqual(frames.ping, { type: 'ping' });
  assert.deepEqual(frames.handshake, {
    type: 'channel_handshake',
    data: { message: { channelId: '707' } },
  });
  assert.deepEqual(frames.disconnect, {
    type: 'channel_disconnect',
    data: { message: { channelId: '707' } },
  });
  assert.deepEqual(frames.watchEvent, {
    type: 'user_event',
    data: {
      message: {
        name: 'tracking.user.watch.livestream',
        channel_id: 707,
        livestream_id: 99001,
        vod_id: 'vod-uuid-99',
      },
    },
  });
  assert.equal(buildKickViewerFrames({ channelId: 707, livestreamId: 99001, vodId: '' }).watchEvent, null);
});

test('installKickOriginWorker in isolated vm manages per-channel viewer sockets, frames, 401 teardown, and Cloudflare 403/cf-mitigated halt', async () => {
  let now = 2_000_000;
  let pointsStatus = 200;
  let alphaPoints = 300;
  let triggerCloudflare = false;
  const fetchUrls = [];
  const sockets = [];
  const intervals = new Map();
  let nextTimerId = 1;

  class FakeKickWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1; // synchronous open supported by kick-worker
      this.sent = [];
      this.closed = false;
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }

  const makeRes = (status, bodyObj, headers = { 'content-type': 'application/json' }) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers[String(k).toLowerCase()] ?? null,
    },
    text: async () => (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)),
  });

  const fakeFetch = async (url, init = {}) => {
    fetchUrls.push(String(url));
    if (triggerCloudflare) {
      return makeRes(403, '<!doctype html><title>Just a moment...</title>', {
        'content-type': 'text/html',
        'cf-mitigated': 'challenge',
      });
    }
    if (url === 'https://kick.com/api/internal/settings/global') {
      return makeRes(200, { events: { 'tracking.user.watch.livestream': { interval: 120 } } });
    }
    if (url === 'https://kick.com/api/v2/channels/k_alpha/info') {
      return makeRes(200, {
        id: 101,
        slug: 'k_alpha',
        livestream: { id: 5001, is_live: true, vod_id: 'vod-a', viewer_count: 40 },
      });
    }
    if (url === 'https://kick.com/api/v2/channels/k_beta/info') {
      return makeRes(200, {
        id: 102,
        slug: 'k_beta',
        livestream: { id: 5002, is_live: true, vod_id: 'vod-b', viewer_count: 25 },
      });
    }
    if (url === 'https://kick.com/api/v2/channels/k_off/info') {
      return makeRes(200, {
        id: 103,
        slug: 'k_off',
        playback_url: 'https://offline.playback.live-video.net/master.m3u8',
        livestream: null,
      });
    }
    if (String(url).endsWith('/points')) {
      if (pointsStatus === 401) return makeRes(401, { message: 'Unauthenticated.' });
      return makeRes(200, { data: { points: String(url).includes('k_alpha') ? alphaPoints : 100 } });
    }
    if (url === 'https://websockets.kick.com/viewer/v1/token') {
      assert.equal(init.headers['X-CLIENT-TOKEN'], KICK_PUBLIC_WS_CLIENT_TOKEN);
      return makeRes(200, { data: { token: `ticket_${sockets.length + 1}` } });
    }
    throw new Error(`Unexpected Kick fetch: ${url}`);
  };

  const sandbox = {
    fetch: fakeFetch,
    WebSocket: FakeKickWebSocket,
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: () => nextTimerId++,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(buildKickWorkerBootstrapScript({}), ctx);
  // Override now inside options by re-bootstrapping with deterministic intervals.
  const env1 = await vm.runInContext(
    buildKickWorkerSyncScript({
      channels: ['k_alpha', 'k_beta', 'k_off'],
      pollNow: true,
    }),
    ctx,
  );
  assertNoCredentialLeak(env1);
  const v1 = validateWorkerEnvelope(env1);
  assert.equal(v1.ok, true);
  assert.equal(v1.loggedIn, true);
  assert.equal(v1.channels.k_alpha.live, true);
  assert.equal(v1.channels.k_alpha.watching, true);
  assert.equal(v1.channels.k_alpha.heartbeats, 1);
  assert.equal(v1.channels.k_alpha.balance, 300);
  assert.equal(v1.channels.k_beta.live, true);
  assert.equal(v1.channels.k_beta.watching, true);
  assert.equal(v1.channels.k_off.live, false);
  assert.equal(v1.channels.k_off.watching, false);

  // Dedicated per-channel viewer WebSockets opened ONLY for the 2 live channels.
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets[0].sent.map((f) => f.type), ['channel_handshake', 'user_event']);
  assert.equal(sockets[0].sent[1].data.message.name, 'tracking.user.watch.livestream');

  // Fire periodic handshake (15s), ping (30s), and watch (120s) interval callbacks on k_alpha's socket.
  for (const timer of intervals.values()) {
    timer.fn();
  }
  assert.ok(sockets[0].sent.some((f) => f.type === 'ping'));
  assert.ok(sockets[0].sent.filter((f) => f.type === 'channel_handshake').length >= 2);
  assert.ok(sockets[0].sent.filter((f) => f.type === 'user_event').length >= 2);

  // Removing k_beta sends channel_disconnect on k_beta's socket; +10 balance on k_alpha emits points-earned.
  alphaPoints = 310;
  const env2 = await vm.runInContext(
    buildKickWorkerSyncScript({ channels: ['k_alpha'], pollNow: true }),
    ctx,
  );
  const v2 = validateWorkerEnvelope(env2);
  assert.equal(sockets[1].closed, true);
  assert.deepEqual(sockets[1].sent.at(-1), {
    type: 'channel_disconnect',
    data: { message: { channelId: '102' } },
  });
  assert.equal(v2.channels.k_alpha.balance, 310);
  assert.equal(v2.channels.k_alpha.heartbeats, 2);
  assert.ok(v2.events.some((e) => e.kind === 'points-earned' && e.gained === 10 && e.balance === 310));

  // /points 401 -> signed-out teardown closes open viewer sockets and emits auth-error.
  pointsStatus = 401;
  const env401 = await vm.runInContext(
    buildKickWorkerSyncScript({ channels: ['k_alpha'], pollNow: true }),
    ctx,
  );
  const v401 = validateWorkerEnvelope(env401);
  assert.equal(v401.loggedIn, false);
  assert.equal(v401.channels.k_alpha.watching, false);
  assert.ok(v401.events.some((e) => e.kind === 'auth-error'));
  assert.equal(sockets[0].closed, true);

  // Cloudflare 403 / cf-mitigated immediate halt -> challenged: true and zero subsequent fetches.
  triggerCloudflare = true;
  const envCf = await vm.runInContext(
    buildKickWorkerSyncScript({ channels: ['k_alpha'], pollNow: true }),
    ctx,
  );
  const vCf = validateWorkerEnvelope(envCf);
  assert.equal(vCf.ok, false);
  assert.equal(vCf.challenged, true);
  assert.ok(vCf.events.some((e) => e.kind === 'challenge'));

  const fetchesBeforeHaltCheck = fetchUrls.length;
  const envAfterHalt = await vm.runInContext(
    buildKickWorkerSyncScript({ channels: ['k_alpha'], pollNow: true }),
    ctx,
  );
  assert.equal(envAfterHalt.challenged, true);
  assert.equal(fetchUrls.length, fetchesBeforeHaltCheck, 'halted Kick worker makes zero network calls after challenge');

  const claimRes = await vm.runInContext(buildKickWorkerClaimScript({ login: 'k_alpha' }), ctx);
  assertNoCredentialLeak(claimRes);
  assert.deepEqual(structuredClone(claimRes), { ok: false, gated: false, detail: 'unsupported' });
  assert.equal(now, 2_000_000);
});

test('installKickOriginWorker in isolated vm retries underscore-to-hyphen slugs and recovers missing vod_id from /api/v1/channels/<slug>/livestream', async () => {
  const sockets = [];
  const requestedUrls = [];

  class FakeWs {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    addEventListener() {}
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
  }

  const makeJson = (status, obj) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(obj),
  });

  const sandbox = {
    WebSocket: FakeWs,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async (url) => {
      requestedUrls.push(String(url));
      if (url === 'https://kick.com/api/internal/settings/global') return makeJson(200, {});
      if (url === 'https://kick.com/api/v2/channels/poke_partner/info') return makeJson(404, {});
      if (url === 'https://kick.com/api/v2/channels/poke-partner/info') {
        return makeJson(200, {
          id: 303,
          slug: 'poke-partner',
          livestream: { id: 8801, is_live: true, vod_id: null, viewer_count: 19 },
        });
      }
      if (url === 'https://web.kick.com/api/v1/channels/poke-partner/livestream') {
        return makeJson(200, { data: { livestream: { id: 'recovered-vod-8801' } } });
      }
      if (url === 'https://kick.com/api/v2/channels/poke-partner/points') {
        return makeJson(200, { data: { points: 515 } });
      }
      if (url === 'https://websockets.kick.com/viewer/v1/token') {
        return makeJson(200, { data: { token: 'tk_303' } });
      }
      throw new Error(`Unexpected Kick fetch: ${url}`);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(buildKickWorkerBootstrapScript({}), ctx);
  const env = validateWorkerEnvelope(
    await vm.runInContext(buildKickWorkerSyncScript({ channels: ['poke_partner'], pollNow: true }), ctx),
  );
  assert.equal(env.ok, true);
  assert.equal(env.channels.poke_partner.live, true);
  assert.equal(env.channels.poke_partner.watching, true);
  assert.equal(env.channels.poke_partner.balance, 515);
  assert.equal(env.channels.poke_partner.heartbeats, 1);
  assert.ok(requestedUrls.includes('https://web.kick.com/api/v1/channels/poke-partner/livestream'));
  const watchFrame = sockets[0].sent.find((f) => f.type === 'user_event');
  assert.equal(watchFrame.data.message.vod_id, 'recovered-vod-8801');
});

// ============================================================================
// 7. End-to-End createStreamFarm Lite Mode Integration (manager.js + scheduler.js)
// ============================================================================

async function settleWithFakeTimers(t, promise, stepMs = 250, maxSteps = 50) {
  let settled = false;
  const tracked = Promise.resolve(promise).finally(() => {
    settled = true;
  });
  for (let i = 0; i < maxSteps && !settled; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (settled) break;
    t.mock.timers.tick(stepMs);
  }
  return tracked;
}

test('createStreamFarm defaults to Lite mode, ignores legacy Browser selection (concurrencyCap: 2, limited, ptsPerHour, counted)', async () => {
  let now = 10_000_000;
  const liteBalances = { a1: 400, a2: 300, a3: 200, a4: 100 };

  const fake = createHybridFakeElectron({
    liteSync: (command) => {
      const channels = {};
      for (const slug of command.channels || []) {
        channels[slug] = {
          live: true,
          watching: true,
          channelId: `id-${slug}`,
          broadcastId: `b-${slug}`,
          balance: liteBalances[slug] ?? 100,
          balanceAt: now,
          heartbeats: 1,
          lastHeartbeatAt: now,
        };
      }
      return { ok: true, loggedIn: true, login: 'viewer_ash', userId: '99', challenged: false, channels, events: [] };
    },
  });

  const fourChannels = ['a1', 'a2', 'a3', 'a4'].map((login, i) => ({
    login,
    nome: login.toUpperCase(),
    aoVivo: true,
    ativo: true,
    espectadores: 100 - i * 10,
  }));
  let config = { accounts: { main: { twitch: { enabled: true, autoRedeem: false } } } };
  const player = sampleTwitchPlayer(fourChannels);

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    now: () => now,
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 2_000 },
    },
  });

  // Default mode is Lite mode: opens 1 tiny 64x64 origin-host window, enforces concurrencyCap: 2, watches 2 streams.
  await farm.tick();
  const liteHostWindowsInitial = fake.windows.filter((w) => w.options.width === 64 && !w.isDestroyed());
  assert.equal(liteHostWindowsInitial.length, 1, 'only 1 tiny 64x64 origin-host window open by default');

  let state = farm.getPublicState();
  let tw = state.accounts.main.twitch;
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.prefs.concurrencyCap, 2);
  assert.equal(tw.streams.length, 2, 'watching 2 of 4 live partner channels');
  assert.equal(tw.liveChannels.length, 4);
  assert.equal(tw.liveChannels.filter((c) => c.watched).length, 2);

  // A stale renderer still sending the removed option cannot launch players or bypass caps.
  farm.setOptions('main', 'twitch', { enabled: true, mode: 'browser' });
  await farm.tick();
  await farm.tick();
  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.prefs.mode, 'lite');
  assert.equal(tw.streams.length, 2);
  assert.deepEqual(fake.windows, liteHostWindowsInitial);
  assert.equal(fake.windows[0].isDestroyed(), false);

  // Farm-wide cap below wanted (maxTotalStreams: 1 < wanted: 2) sets limited: true.
  farm.setGlobalOptions({ maxTotalStreams: 1 });
  await farm.tick();
  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.streams.length, 1);
  assert.equal(tw.wanted, 2);
  assert.equal(tw.limited, true);

  farm.setGlobalOptions({ maxTotalStreams: 12 });
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.streams.length, 2);

  // Advance 5m, 10m, 12m with +10 points every 5m to verify ptsPerHour & counted: true in Lite mode.
  for (const stepMin of [5, 10, 12]) {
    now = 10_000_000 + stepMin * 60_000;
    if (stepMin <= 10) {
      liteBalances.a1 += 10;
      liteBalances.a2 += 10;
    }
    await farm.tick();
  }
  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.streams[0].counted, true);
  assert.ok(tw.streams[0].ptsPerHour > 0);
  assert.equal(tw.streams[0].earned, 20);
  assert.ok(tw.totals.watchMs > 0);
  farm.dispose();
});

test('Lite mode platform-reported offline channels accrue 0 watchMs, log channel-not-live, rest 15m, and rotate to next live channel', async () => {
  let now = 20_000_000;
  const platformLive = { stale_offline: false, real_live: true };

  const fake = createHybridFakeElectron({
    liteSync: (command) => {
      const channels = {};
      for (const slug of command.channels || []) {
        const isLive = platformLive[slug] === true;
        channels[slug] = {
          live: isLive,
          watching: isLive,
          channelId: `id-${slug}`,
          balance: 200,
          balanceAt: now,
          heartbeats: isLive ? 1 : 0,
        };
      }
      return { ok: true, loggedIn: true, channels, events: [] };
    },
  });

  // Game lags and still lists stale_offline as aoVivo: true with higher viewers.
  const player = sampleTwitchPlayer([
    { login: 'stale_offline', nome: 'StaleOffline', aoVivo: true, ativo: true, espectadores: 900 },
    { login: 'real_live', nome: 'RealLive', aoVivo: true, ativo: true, espectadores: 50 },
  ]);
  let config = {
    accounts: { main: { twitch: { enabled: true, mode: 'lite', concurrencyCap: 1, autoRedeem: false } } },
  };

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    now: () => now,
    logger: { info() {}, warn() {} },
    liteOptions: { workerBuilders: TEST_LITE_WORKER_BUILDERS },
  });

  // Tick 1 picks stale_offline; worker reports live: false -> 0 watchMs, channel-not-live logged, rested 15m.
  await farm.tick();
  let state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.totals.watchMs, 0);
  assert.ok(state.log.some((e) => e.code === 'channel-not-live' && e.params.channel === 'StaleOffline'));

  // Tick 2 (1 minute later): stale_offline is still rested, farm rotates to real_live.
  now += 60_000;
  await farm.tick();
  state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.streams.length, 1);
  assert.equal(state.accounts.main.twitch.streams[0].login, 'real_live');
  assert.equal(state.accounts.main.twitch.streams[0].status, 'watching');

  // At +14 minutes stale_offline is still excluded from liveChannels; after >15 minutes its cooldown expires.
  now = 20_000_000 + 14 * 60_000;
  await farm.tick();
  assert.equal(
    farm.getPublicState().accounts.main.twitch.liveChannels.some((c) => c.login === 'stale_offline'),
    false,
  );

  platformLive.stale_offline = true;
  now = 20_000_000 + 15 * 60_000 + 1_000;
  await farm.tick();
  assert.equal(
    farm.getPublicState().accounts.main.twitch.liveChannels.some((c) => c.login === 'stale_offline'),
    true,
  );
  farm.dispose();
});

test('Lite mode delegates integrity-gated chests and auto-redemptions to RedemptionBroker temporary full page and closes it afterwards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 30_000_000 });

  let liteBalance = 1500;
  let pendingClaimId = 'claim-chest-1';
  let fullPageBalance = 1550;
  let pendingArmedBeforeConfirmMouseDown = null;
  let farmRef = null;

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'viewer_ash',
      channels: {
        alpha: {
          live: true,
          watching: true,
          channelId: '111',
          broadcastId: 'b1',
          balance: liteBalance,
          balanceAt: Date.now(),
          availableClaimId: pendingClaimId,
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
        },
      },
      events: [],
    }),
    liteClaim: () => {
      pendingClaimId = null;
      return { ok: false, gated: true, detail: 'integrity-required' };
    },
    probe: (_opts, wc) => {
      // Intercept confirm click (x: 33, y: 44) once to verify watcher.pending is armed BEFORE mouseDown.
      if (!wc.__hooked) {
        wc.__hooked = true;
        const origSend = wc.sendInputEvent.bind(wc);
        wc.sendInputEvent = (ev) => {
          if (ev.type === 'mouseDown' && ev.x === 33 && ev.y === 44) {
            pendingArmedBeforeConfirmMouseDown = farmRef.getPublicState().accounts.main.twitch.pending;
          }
          return origSend(ev);
        };
      }
      return {
        loggedIn: true,
        balance: fullPageBalance,
        clicks: [{ x: 10, y: 20, reason: 'chest' }],
      };
    },
    locate: (opts) => {
      if (opts.mode === 'opener') return { found: true, point: { x: 11, y: 22 }, panelOpen: false };
      if (opts.mode === 'reward') return { found: true, point: { x: 22, y: 33 }, title: 'PokeIdle +25% XP', items: [] };
      if (opts.mode === 'confirm') return { found: true, point: { x: 33, y: 44 } };
      return { found: true, errorText: null };
    },
  });

  let config = {
    accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: false } } },
  };
  const player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 15_000 },
    },
  });
  farmRef = farm;

  // 1. Integrity-gated chest triggers broker-chest -> temporary 960x540 page -> trusted click -> closed -> chests === 1.
  await settleWithFakeTimers(t, farm.tick());
  // Pump fake timers for the fire-and-forget broker.claimChest post-click settle window.
  for (let i = 0; i < 10; i += 1) {
    t.mock.timers.tick(200);
    await new Promise((r) => setImmediate(r));
  }

  let state = farm.getPublicState();
  let tw = state.accounts.main.twitch;
  assert.ok(state.log.some((e) => e.code === 'broker-chest'));
  assert.ok(state.log.some((e) => e.code === 'chest'));
  assert.equal(tw.streams[0].chests, 1);
  assert.equal(tw.totals.chests, 1);
  assert.equal(tw.streams[0].balance, 1550);
  assert.equal(
    fake.windows.filter((w) => w.options.width === 960 && !w.isDestroyed()).length,
    0,
    'temporary chest window destroyed after claim',
  );

  // 2. Enable autoRedeem in Lite mode: opens 1 temporary full-page window via broker-redeem, arms pending before confirm click, closes window.
  liteBalance = 1550;
  farm.setOptions('main', 'twitch', { autoRedeem: true });
  await settleWithFakeTimers(t, farm.tick());

  state = farm.getPublicState();
  tw = state.accounts.main.twitch;
  assert.ok(state.log.some((e) => e.code === 'broker-redeem'));
  assert.ok(pendingArmedBeforeConfirmMouseDown, 'watcher.pending armed before confirm mouseDown');
  assert.equal(pendingArmedBeforeConfirmMouseDown.type, 'xp');
  assert.equal(tw.pending.type, 'xp');
  assert.equal(
    fake.windows.filter((w) => w.options.width === 960 && !w.isDestroyed()).length,
    0,
    'zero full-page windows remain open after Lite redemption',
  );
  assert.equal(farm.listWebContents().every((e) => e.lite === true), true);

  // Settle redemption via game event and verify BalanceHistory recorded spend compensation.
  const bonusUntil = Date.now() + 3_600_000;
  farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'alpha', ate: bonusUntil }]);

  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.pending, null);
  assert.equal(tw.totals.redemptions, 1);
  assert.equal(tw.redemptions[0].type, 'xp');

  // Post-redemption balance drops by 1000 cost + 20 earned = 570 after 5m -> ptsPerHour remains positive!
  liteBalance = 570;
  fullPageBalance = 570;
  t.mock.timers.tick(5 * 60_000);
  await settleWithFakeTimers(t, farm.tick());
  tw = farm.getPublicState().accounts.main.twitch;
  assert.ok(tw.streams[0].ptsPerHour > 0, 'recordSpend compensated post-redemption drop in BalanceHistory');

  farm.dispose();
});

test('Lite ignores older balances without rewinding the account or double counting points', async t => {
  let now = 40_000_000;
  const alpha = { live: true, watching: true, channelId: '1', balance: 500, balanceAt: now };
  const fake = createHybridFakeElectron({
    liteSync: () => ({ ok: true, loggedIn: true, channels: { alpha }, events: [] }),
  });
  const player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);
  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow, WebContentsView: fake.WebContentsView, accountIds: ['main'],
    prepareSession: s => 'persist:pokeidle-' + s,
    getPlayer: () => player,
    getConfig: () => ({ accounts: { main: { twitch: { enabled: true, autoRedeem: false } } } }),
    now: () => now, logger: { info() {}, warn() {} },
    liteOptions: { workerBuilders: TEST_LITE_WORKER_BUILDERS },
  });
  t.after(() => farm.dispose());
  const balances = [];
  for (const [balance, offset] of [[500, 0], [520, 0], [450, -90_000], [520, 0], [470, 0]]) {
    now += 60_000;
    Object.assign(alpha, { balance, balanceAt: now + offset });
    await farm.tick();
    const { streams, totals } = farm.getPublicState().accounts.main.twitch;
    balances.push([streams[0].balance, streams[0].earned, totals.earned]);
  }
  assert.deepEqual(balances, [[500, 0, 0], [520, 20, 20], [520, 20, 20], [520, 20, 20], [470, 20, 20]]);
  farm.hibernateSlot('main');
  Object.assign(alpha, { balance: 390, balanceAt: now - 60_000 });
  now += 60_000;
  await farm.tick();
  const restarted = farm.getPublicState().accounts.main.twitch;
  assert.equal(restarted.knownBalances[0].balance, 470);
  assert.equal(restarted.streams[0].balance, null, 'wait for a fresh reading after hibernation');
  now += 60_000;
  Object.assign(alpha, { balance: 470, balanceAt: now });
  await farm.tick();
  const resumed = farm.getPublicState().accounts.main.twitch;
  assert.equal(resumed.streams[0].balance, 470);
  assert.equal(resumed.totals.earned, 20);
});

test('Lite pauses without players after challenge, 25m rate drop or repeated crashes and resumes on user action', async () => {
  let now = 40_000_000;
  let simulateChallenge = false;
  let balanceAlpha = 500;

  const fake = createHybridFakeElectron({
    probe: () => ({
      video: { width: 284, height: 160, paused: false, currentTime: 25, readyState: 4 },
      loggedIn: true,
      balance: balanceAlpha,
      clicks: [],
    }),
    liteSync: () => {
      if (simulateChallenge) {
        return {
          ok: false,
          loggedIn: true,
          challenged: true,
          channels: {},
          events: [{ kind: 'challenge', channel: 'alpha', detail: 'cloudflare-challenge', at: now }],
        };
      }
      return {
        ok: true,
        loggedIn: true,
        challenged: false,
        channels: {
          alpha: { live: true, watching: true, channelId: '1', balance: balanceAlpha, balanceAt: now, heartbeats: 1 },
        },
        events: [],
      };
    },
  });

  let config = {
    accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: false } } },
  };
  const player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    now: () => now,
    logger: { info() {}, warn() {} },
    liteOptions: { workerBuilders: TEST_LITE_WORKER_BUILDERS },
  });

  // 1. Verification waits for the account viewer.
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');

  simulateChallenge = true;
  now += 20_000;
  await farm.tick();
  let tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.pauseReason, 'challenge');
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.status, 'paused');
  assert.equal(tw.streams.length, 0);
  assert.equal(farm.getSummaryState().accounts.main.twitch.hasError, true);
  assert.ok(fake.windows.every(w => w.options.width === 64 && w.isDestroyed()));
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'watch-paused' && e.params.reason === 'challenge'));

  simulateChallenge = false;
  assert.equal(farm.reloadStreams('main', 'twitch').status, 'sign-in-required');
  farm.setOptions('main', 'twitch', { enabled: true, mode: 'browser' });
  farm.openViewer('main', 'kick');
  farm.closeViewer();
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, 'challenge');
  assert.equal(farm.listWebContents().length, 0);
  farm.openViewer('main', 'twitch');
  const viewer = farm.getViewer().view;
  assert.equal(viewer.options.webPreferences.partition, 'persist:pokeidle-main');
  farm.closeViewer();
  assert.ok(viewer.webContents.isDestroyed());
  assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, null);
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');
  await farm.tick();
  assert.equal(fake.windows.some((w) => w.options.width === 960 && !w.isDestroyed()), false);

  // 2. Rate-drop pause after 25+ minutes of 0 points on all live watched channels.
  const rateWatchStart = now;
  for (let min = 5; min <= 20; min += 5) {
    now = rateWatchStart + min * 60_000;
    await farm.tick();
  }
  assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, null, 'no fallback at 20m');

  now = rateWatchStart + RATE_DROP_PAUSE_MS; // 25m with 0 points earned
  await farm.tick();
  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.pauseReason, 'rate-drop');
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.status, 'paused');
  assert.equal(tw.streams.length, 0);
  assert.equal(farm.getSummaryState().accounts.main.twitch.hasError, true);
  assert.ok(fake.windows.every(w => w.options.width === 64 && w.isDestroyed()));
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'watch-paused' && e.params.reason === 'rate-drop'));

  // Retry via reloadStreams and resume Lite mode.
  balanceAlpha = 520;
  now += 60_000;
  farm.reloadStreams('main', 'twitch');
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');
  assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, null);

  // 3. 4th worker crash within 10 minutes pauses the worker.
  const backoffs = [5_000, 15_000, 45_000];
  for (let i = 0; i < 3; i += 1) {
    const hostWin = fake.windows.find((w) => w.options.width === 64 && !w.isDestroyed());
    assert.ok(hostWin);
    hostWin.webContents.handlers['render-process-gone']({}, { reason: 'crashed' });
    assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, null);
    now += backoffs[i] + 100;
    await farm.tick();
  }
  const fourthHostWin = fake.windows.find((w) => w.options.width === 64 && !w.isDestroyed());
  assert.ok(fourthHostWin);
  fourthHostWin.webContents.handlers['render-process-gone']({}, { reason: 'crashed-4th' });

  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.pauseReason, 'worker-crashed');
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.status, 'paused');
  assert.equal(tw.streams.length, 0);
  assert.equal(farm.getSummaryState().accounts.main.twitch.hasError, true);
  assert.ok(fake.windows.every(w => w.options.width === 64 && w.isDestroyed()));
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'watch-paused' && e.params.reason === 'worker-crashed'));

  await farm.tick();
  assert.ok(fake.windows.every(w => w.options.width === 64 && w.isDestroyed()));

  farm.reloadStreams('main', 'twitch');
  assert.equal(farm.getPublicState().accounts.main.twitch.pauseReason, null);
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');

  farm.dispose();
});

test('createStreamFarm runs real DEFAULT_WORKER_BUILDERS (Twitch + Kick) in per-window isolated VMs, supports openViewer, and tears down on hibernation', async () => {
  let now = 50_000_000;
  let hibernated = false;
  const windows = [];

  function makeVmSandboxForOrigin(originUrl) {
    const isTwitch = originUrl.includes('twitch.tv');
    const sandbox = {
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      AbortController,
      btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
      atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
      navigator: { userAgent: 'Mozilla/5.0 Electron/41.2.0' },
      document: { title: 'lite', querySelector: () => null },
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      WebSocket: class FakeWs {
        constructor() { this.readyState = 1; }
        addEventListener() {}
        send() {}
        close() { this.readyState = 3; }
      },
      cookieStore: isTwitch
        ? {
            get: async (name) => {
              if (name === 'auth-token') return 'real_builder_tok_12345';
              if (name === 'unique_id') return 'device_builder_12345';
              return null;
            },
          }
        : undefined,
      fetch: async (url, init = {}) => {
        if (isTwitch) {
          if (url === 'https://gql.twitch.tv/gql') {
            const body = JSON.parse(init.body);
            if (Array.isArray(body)) {
              return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify(body.map((op) => ({
                  data: {
                    currentUser: { id: '900', login: 'ash' },
                    user: {
                      id: '777',
                      login: op.variables.login,
                      stream: { id: 'b777', type: 'live', viewersCount: 42 },
                      channel: { id: '777', self: { communityPoints: { balance: 640, availableClaim: null } } },
                    },
                  },
                }))),
              };
            }
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                data: {
                  streamPlaybackAccessToken: {
                    value: JSON.stringify({ channel_id: 777 }),
                    signature: 'sig777',
                    authorization: { isForbidden: false },
                  },
                },
              }),
            };
          }
          if (String(url).startsWith('https://usher.ttvnw.net/api/v2/channel/hls/')) {
            const b64 = Buffer.from(TWITCH_STATIC_SPADE_URL, 'utf8').toString('base64');
            return {
              ok: true,
              status: 200,
              text: async () => `#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="C",VALUE="${b64}"\n#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,VIDEO="160p30"\nhttps://video-weaver.sao01.hls.ttvnw.net/160p30.m3u8\n`,
            };
          }
          return { ok: true, status: 204, text: async () => '' };
        }
        // Kick origin
        const jsonRes = (obj) => ({
          ok: true,
          status: 200,
          headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
          text: async () => JSON.stringify(obj),
        });
        if (String(url).endsWith('/info')) {
          return jsonRes({
            id: 808,
            slug: 'kick_live',
            livestream: { id: 4401, is_live: true, vod_id: 'vod-4401', viewer_count: 15 },
          });
        }
        if (String(url).endsWith('/points')) return jsonRes({ data: { points: 810 } });
        if (String(url).endsWith('/token')) return jsonRes({ data: { token: 'kick_ws_tok' } });
        return jsonRes({});
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    return vm.createContext(sandbox);
  }

  class VmBrowserWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.events = {};
      this.vmCtx = null;
      this.webContents = {
        isDestroyed: () => this.destroyed,
        setAudioMuted: () => {},
        setFrameRate: () => {},
        setImageAnimationPolicy: () => {},
        setWindowOpenHandler: () => {},
        on: () => {},
        removeAllListeners: () => {},
        debugger: {
          isAttached: () => true,
          attach: () => {},
          detach: () => {},
          on: () => {},
          removeAllListeners: () => {},
          sendCommand: async () => ({}),
        },
        loadURL: async (url) => {
          this.vmCtx = makeVmSandboxForOrigin(url);
        },
        executeJavaScriptInIsolatedWorld: async (_worldId, [{ code }]) => {
          const result = await vm.runInContext(code, this.vmCtx);
          return structuredClone(result);
        },
      };
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.events.closed?.(); }
    on(ev, fn) { this.events[ev] = fn; }
  }

  class FakeViewer {
    constructor(options) {
      this.options = options;
      this.closed = false;
      this.webContents = {
        isDestroyed: () => this.closed,
        setAudioMuted: () => {},
        setWindowOpenHandler: () => {},
        on: () => {},
        loadURL: async (u) => { this.url = u; },
        close: () => { this.closed = true; },
      };
    }
  }

  let config = {
    accounts: {
      main: {
        twitch: { enabled: true, mode: 'lite', autoRedeem: false },
        kick: { enabled: true, mode: 'lite', autoRedeem: false },
      },
    },
  };
  const player = {
    twitch: {
      vinculado: true,
      login: 'ash',
      recompensas: [],
      bonus: {},
      oficiais: [{ login: 'tw_live', nome: 'TwLive', aoVivo: true, ativo: true }],
    },
    kick: {
      vinculado: true,
      login: 'ash_kick',
      recompensas: [],
      bonus: {},
      oficiais: [{ login: 'kick_live', nome: 'KickLive', aoVivo: true, ativo: true }],
    },
  };

  const farm = createStreamFarm({
    BrowserWindow: VmBrowserWindow,
    WebContentsView: FakeViewer,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    isSlotHibernated: () => hibernated,
    now: () => now,
    logger: { info() {}, warn() {} },
  });

  await farm.tick();
  const state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.status, 'watching');
  assert.equal(state.accounts.main.twitch.streams[0].balance, 640);
  assert.equal(state.accounts.main.twitch.streams[0].heartbeats, 1);
  assert.equal(state.accounts.main.kick.status, 'watching');
  assert.equal(state.accounts.main.kick.streams[0].balance, 810);
  assert.equal(state.accounts.main.kick.streams[0].heartbeats, 1);
  assert.equal(farm.listWebContents().length, 2, '1 Twitch + 1 Kick Lite origin host webContents');

  // openViewer in Lite mode opens the currently watched virtual stream URL in the slot partition.
  const viewerRes = farm.openViewer('main', 'twitch');
  assert.equal(viewerRes.url, 'https://www.twitch.tv/tw_live');
  farm.closeViewer({ reload: false });

  // Slot hibernation tears down both Lite origin hosts immediately.
  hibernated = true;
  await farm.tick();
  assert.equal(farm.listWebContents().length, 0);
  assert.equal(windows.every((w) => w.isDestroyed()), true);

  farm.dispose();
});

test('kick-worker attaches URL-decoded session_token Bearer header in-origin on /points and /viewer/v1/token without leaking credentials', async () => {
  const seenHeaders = new Map();
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      setImmediate(() => this.onopen?.());
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    cookieStore: {
      async get(name) {
        if (name === 'session_token') return { name, value: '987654%7Ckick_sanctum_secret_token_xyz123' };
        return null;
      },
    },
    async fetch(url, init = {}) {
      seenHeaders.set(url, init.headers || {});
      if (url.endsWith('/api/internal/settings/global')) {
        return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), text: async () => '{"events":{"tracking.user.watch.livestream":{"interval":120}}}' };
      }
      if (url.endsWith('/api/v2/channels/rodil/info')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          text: async () => JSON.stringify({ id: 7812884, slug: 'rodil', livestream: { id: 144174283, is_live: true, viewer_count: 500, vod_id: '01a2-uuid' } }),
        };
      }
      if (url.endsWith('/api/v2/channels/rodil/points')) {
        const auth = init.headers?.Authorization || '';
        if (auth !== 'Bearer 987654|kick_sanctum_secret_token_xyz123') {
          return { ok: false, status: 401, headers: new Map([['content-type', 'application/json']]), text: async () => '{"message":"Unauthenticated."}' };
        }
        return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), text: async () => '{"data":{"points":170}}' };
      }
      if (url === 'https://websockets.kick.com/viewer/v1/token') {
        assert.equal(init.headers?.Authorization, 'Bearer 987654|kick_sanctum_secret_token_xyz123');
        assert.equal(init.headers?.['x-app-platform'], 'web');
        return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), text: async () => '{"data":{"token":"vt_authenticated_1234567890"}}' };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    WebSocket: FakeWS,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(buildKickWorkerBootstrapScript(), ctx);
  const raw = await vm.runInContext(buildKickWorkerSyncScript({ channels: ['rodil'] }), ctx);
  const envelope = validateWorkerEnvelope(raw);
  assert.equal(envelope.loggedIn, true);
  assert.equal(envelope.channels.rodil.balance, 170);
  assert.equal(envelope.channels.rodil.live, true);
  assert.equal(seenHeaders.get('https://kick.com/api/v2/channels/rodil/points').Authorization, 'Bearer 987654|kick_sanctum_secret_token_xyz123');
  assert.equal(JSON.stringify(envelope).includes('kick_sanctum_secret'), false);
});

test('Lite mode broker redemption retries loading opener, dismisses Twitch FTUE, and switches to Rewards tab', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 60_000_000 });
  let openerCalls = 0;
  let rewardCalls = 0;
  const preferTabFlags = [];

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'viewer',
      channels: {
        rodil: {
          live: true,
          watching: true,
          channelId: '1',
          broadcastId: 'b1',
          balance: 1000,
          balanceAt: Date.now(),
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
        },
      },
      events: [],
    }),
    probe: () => ({ loggedIn: true, balance: 1000, hasPointsButton: true, clicks: [] }),
    locate: (opts) => {
      if (opts.mode === 'opener') {
        openerCalls += 1;
        if (openerCalls === 1) return { found: false, detail: 'points-button-loading', panelOpen: false };
        return { found: true, point: { x: 10, y: 10 }, panelOpen: false };
      }
      if (opts.mode === 'reward') {
        rewardCalls += 1;
        preferTabFlags.push(opts.preferRewardsTab);
        if (rewardCalls === 1) return { found: false, detail: 'rewards-onboarding', items: [], point: { x: 20, y: 20 } };
        if (rewardCalls === 2) return { found: false, detail: 'rewards-filter-tab', items: [], point: { x: 30, y: 30 } };
        return { found: true, point: { x: 40, y: 40 }, title: 'Bônus +15% XP PokeIdle', items: [] };
      }
      if (opts.mode === 'confirm') return { found: true, point: { x: 50, y: 50 } };
      return { found: true, errorText: null };
    },
  });

  let config = { accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: false } } } };
  const player = sampleTwitchPlayer([{ login: 'rodil', nome: 'Rodil', aoVivo: true, ativo: true }]);
  player.twitch.recompensas = [{ tipo: 'xp', custo: 300 }];

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  await settleWithFakeTimers(t, farm.tick());
  const res = await settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'), 250, 80);
  assert.deepEqual(res, { status: 'sent' });
  assert.equal(openerCalls, 2);
  assert.equal(rewardCalls, 3);
  assert.deepEqual(preferTabFlags, [true, true, false]);
  const fullWin = fake.windows.find((w) => w.options.width === 960);
  const clicks = fullWin.webContents.inputs.filter((ev) => ev.type === 'mouseUp').map((ev) => [ev.x, ev.y]);
  assert.deepEqual(clicks, [[10, 10], [20, 20], [30, 30], [40, 40], [50, 50]]);
  assert.equal(fullWin.isDestroyed(), true);
  farm.dispose();
});

test('kick-worker polls /rewards?is_enabled=true, excludes disabled/paused/input rewards, and validates cleanly', async () => {
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      setImmediate(() => this.onopen?.());
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
  }
  const rewardList = [
    { id: '1', title: 'Bônus +15% XP PokeIdle', cost: 200, is_enabled: false, is_paused: false, is_user_input_required: false },
    { id: '2', title: 'Bônus +15% XP PokeIdle (3h)', cost: 600, is_enabled: true, is_paused: false, is_user_input_required: false },
    { id: '3', title: 'Bônus +15% XP PokeIdle (5h)', cost: 1000, is_enabled: true, is_paused: true, is_user_input_required: false },
    { id: '4', title: 'Custom Shoutout', cost: 500, is_enabled: true, is_paused: false, is_user_input_required: true },
  ];
  assert.deepEqual(parseKickChannelRewards({ data: rewardList }), [
    { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
  ]);

  let rewardsFetches = 0;
  const makeJson = (obj) => ({
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'application/json']]),
    text: async () => JSON.stringify(obj),
  });
  const sandbox = {
    async fetch(url) {
      if (url.endsWith('/api/internal/settings/global')) return makeJson({});
      if (url.endsWith('/api/v2/channels/denissnider/info')) {
        return makeJson({ id: 55, slug: 'denissnider', livestream: { id: 901, is_live: true, vod_id: 'vod-55', viewer_count: 100 } });
      }
      if (url.endsWith('/api/v2/channels/denissnider/points')) return makeJson({ data: { points: 1250 } });
      if (url.endsWith('/api/v2/channels/denissnider/rewards?is_enabled=true')) {
        rewardsFetches += 1;
        return makeJson({ data: rewardList });
      }
      if (url === 'https://websockets.kick.com/viewer/v1/token') return makeJson({ data: { token: 'ws_tok_55' } });
      throw new Error(`Unexpected URL: ${url}`);
    },
    WebSocket: FakeWS,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(buildKickWorkerBootstrapScript(), ctx);
  const raw1 = await vm.runInContext(buildKickWorkerSyncScript({ channels: ['denissnider'], pollNow: true }), ctx);
  const env1 = validateWorkerEnvelope(raw1);
  assert.equal(rewardsFetches, 1);
  assert.deepEqual(env1.channels.denissnider.rewards, [{ title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 }]);

  // Subsequent sync within the 10-minute rewards TTL uses cached rewards without refetching.
  const raw2 = await vm.runInContext(buildKickWorkerSyncScript({ channels: ['denissnider'], pollNow: true }), ctx);
  const env2 = validateWorkerEnvelope(raw2);
  assert.equal(rewardsFetches, 1);
  assert.deepEqual(env2.channels.denissnider.rewards, [{ title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 }]);
});

test('Kick Lite broker uses 1080x640 desktop viewport, recovers from occluded/missed opener clicks, and routes around channels missing 1h rewards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 70_000_000 });
  let openerCalls = 0;
  let rewardCalls = 0;
  let probeCallsOnChannel = 0;
  let overlayDismissed = false;
  let panelOpened = false;

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'kick_viewer',
      channels: {
        denissnider: {
          live: true,
          watching: true,
          channelId: '10',
          broadcastId: 'b10',
          balance: 1250,
          balanceAt: Date.now(),
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
          rewards: [
            { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
            { title: 'Bônus +15% XP PokeIdle (5h)', cost: 1000 },
          ],
        },
        yetz: {
          live: true,
          watching: true,
          channelId: '20',
          broadcastId: 'b20',
          balance: 500,
          balanceAt: Date.now(),
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
          rewards: [
            { title: 'Bônus +15% XP PokeIdle', cost: 200 },
            { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
          ],
        },
      },
      events: [],
    }),
    probe: (_opts, wc) => {
      probeCallsOnChannel += 1;
      const dismissed = wc.inputs.some((ev) => ev.type === 'mouseUp' && ev.x === 88 && ev.y === 99);
      const clicks = !dismissed && openerCalls >= 1 ? [{ x: 88, y: 99, reason: 'consent' }] : [];
      return { loggedIn: true, balance: 500, hasPointsButton: true, clicks };
    },
    locate: (opts, wc) => {
      const dismissed = wc.inputs.some((ev) => ev.type === 'mouseUp' && ev.x === 88 && ev.y === 99);
      if (dismissed) overlayDismissed = true;
      if (opts.mode === 'opener') {
        openerCalls += 1;
        // Simulate opener click #1 missing because overlay appeared, then overlay dismissed -> click #2 opens panel.
        if (openerCalls === 2 && !dismissed) {
          return { found: false, detail: 'points-button-occluded', occluder: 'div#onetrust-banner-sdk', panelOpen: false };
        }
        return { found: true, point: { x: 15, y: 25 }, panelOpen: panelOpened };
      }
      if (opts.mode === 'reward') {
        rewardCalls += 1;
        const openerClicks = wc.inputs.filter((ev) => ev.type === 'mouseUp' && ev.x === 15 && ev.y === 25).length;
        if (openerClicks < 2) {
          return { found: false, detail: 'rewards-panel-missing' };
        }
        panelOpened = true;
        return { found: true, point: { x: 45, y: 55 }, title: 'Bônus +15% XP PokeIdle', items: [] };
      }
      if (opts.mode === 'confirm') return { found: true, point: { x: 65, y: 75 } };
      return { found: true, errorText: null };
    },
  });

  let config = {
    accounts: { main: { kick: { enabled: true, mode: 'lite', autoRedeem: true, bonuses: ['xp'] } } },
  };
  const player = {
    kick: {
      vinculado: true,
      login: 'kick_viewer',
      pct: 15,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 200 }],
      pacotes: [3, 5, 10],
      bonus: { xp: 0 },
      oficiais: [
        { slug: 'denissnider', nome: 'DenisSnider', aoVivo: true, ativo: true, espectadores: 500 },
        { slug: 'yetz', nome: 'yetz', aoVivo: true, ativo: true, espectadores: 400 },
      ],
    },
  };

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  const kickState = farm.getPublicState().accounts.main.kick;
  const startLog = farm.getPublicState().log.find((entry) => entry.code === 'redeem-start');
  assert.ok(kickState.pending, 'redemption succeeded after skipping DenisSnider and recovering from occluded opener');
  assert.equal(kickState.pending.channel, 'yetz');
  assert.equal(startLog.params.cost, 200);
  assert.equal(overlayDismissed, true, 'dismissed late-arriving consent overlay during opener retry');
  assert.ok(openerCalls >= 3, 're-located opener after panel failed to open on first click');

  const kickBrokerWin = fake.windows.find((w) => w.options.width === KICK_BROKER_VIEWPORT.width);
  assert.ok(kickBrokerWin, 'Kick broker opened with desktop 1080x640 viewport');
  assert.equal(kickBrokerWin.options.height, KICK_BROKER_VIEWPORT.height);
  assert.equal(kickBrokerWin.webContents.urls[0], 'https://kick.com/yetz');
  assert.equal(kickBrokerWin.isDestroyed(), true);
  assert.ok(probeCallsOnChannel >= 2);
  assert.ok(rewardCalls >= 2);
  farm.dispose();
});

test('Reactive reward-not-found caches channel items, switches to alternate watched channel without long backoff, and falls back to enabled 3h pack', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 80_000_000 });
  let yetzBalance = 500;
  const redeemedUrls = [];

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'kick_viewer',
      channels: {
        // Simulate worker without pre-fetched rewards (or Browser-mode-style unknown rewards)
        denissnider: { live: true, watching: true, channelId: '10', balance: 1250, balanceAt: Date.now(), heartbeats: 2 },
        yetz: { live: true, watching: true, channelId: '20', balance: yetzBalance, balanceAt: Date.now(), heartbeats: 2 },
      },
      events: [],
    }),
    probe: () => ({ loggedIn: true, balance: 1250, hasPointsButton: true, clicks: [] }),
    locate: (opts, wc) => {
      const url = wc.urls.at(-1) || '';
      if (opts.mode === 'opener') return { found: true, point: { x: 10, y: 10 }, panelOpen: false };
      if (opts.mode === 'reward') {
        if (url.endsWith('/denissnider') && opts.cost === 200) {
          return {
            found: false,
            detail: 'reward-not-found',
            items: [
              { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
              { title: 'Bônus +15% XP PokeIdle (5h)', cost: 1000 },
            ],
          };
        }
        redeemedUrls.push(`${url}#${opts.cost}`);
        return { found: true, point: { x: 20, y: 20 }, title: `XP (${opts.cost})`, items: [] };
      }
      if (opts.mode === 'confirm') return { found: true, point: { x: 30, y: 30 } };
      return { found: true, errorText: null };
    },
  });

  let config = {
    accounts: { main: { kick: { enabled: true, mode: 'lite', autoRedeem: true, bonuses: ['xp'] } } },
  };
  const player = {
    kick: {
      vinculado: true,
      login: 'kick_viewer',
      pct: 15,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 200 }],
      pacotes: [3, 5, 10],
      bonus: { xp: 0 },
      oficiais: [
        { slug: 'denissnider', nome: 'DenisSnider', aoVivo: true, ativo: true, espectadores: 500 },
        { slug: 'yetz', nome: 'yetz', aoVivo: true, ativo: true, espectadores: 400 },
      ],
    },
  };

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  // Tick 1: tries richest channel (DenisSnider @ 200) -> reward-not-found, caches DenisSnider's 3h/5h items,
  // marks denissnider:xp:200 unavailable, and does NOT set watcher-wide blockedUntil because yetz can pay 200.
  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  let kickState = farm.getPublicState().accounts.main.kick;
  assert.equal(kickState.blockedUntil, null, 'no watcher-wide backoff when alternate channel can redeem');

  // Tick 2: immediately redeems 200 pts on yetz!
  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  kickState = farm.getPublicState().accounts.main.kick;
  assert.equal(kickState.pending.channel, 'yetz');
  assert.equal(farm.getPublicState().log.find((entry) => entry.code === 'redeem-start').params.cost, 200);
  assert.deepEqual(redeemedUrls, ['https://kick.com/yetz#200']);

  // Settle yetz redemption, drain yetz below 200, expire bonus, and trigger manual redeemNow -> picks DenisSnider 3h pack (600 pts)!
  farm.handleGameEvents('main', [{ k: 'kickBonus', tipo: 'xp', canal: 'yetz', ate: Date.now() + 3_600_000 }]);
  yetzBalance = 50;
  await settleWithFakeTimers(t, farm.tick(), 250, 60);
  const manualRes = await settleWithFakeTimers(t, farm.redeemNow('main', 'kick', 'xp'), 250, 120);
  assert.deepEqual(manualRes, { status: 'sent' });
  kickState = farm.getPublicState().accounts.main.kick;
  assert.equal(kickState.pending.channel, 'DenisSnider');
  assert.equal(farm.getPublicState().log.find((entry) => entry.code === 'redeem-start').params.cost, 600);
  assert.deepEqual(redeemedUrls, ['https://kick.com/yetz#200', 'https://kick.com/denissnider#600']);
  farm.dispose();
});

function makeStrictProbeDom(tree, {
  href = 'https://www.twitch.tv/rodil',
  width = 960,
  height = 540,
  elementFromPoint = null,
} = {}) {
  const selectorErrors = [];
  let scrollIntoViewCalls = 0;

  const parseSimple = (raw) => {
    let rest = raw.trim();
    if (!rest) throw new SyntaxError(`Empty selector segment: ${raw}`);
    const parts = [];
    const tagMatch = /^[a-z][a-z0-9-]*/i.exec(rest);
    if (tagMatch) {
      parts.push({ kind: 'tag', value: tagMatch[0].toUpperCase() });
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = /^#([a-z0-9_-]+)/i.exec(rest);
        if (!m) throw new SyntaxError(`Invalid ID selector: ${raw}`);
        parts.push({ kind: 'id', value: m[1] });
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest);
        if (!m) throw new SyntaxError(`Invalid class selector: ${raw}`);
        parts.push({ kind: 'class', value: m[1] });
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = /^\[([a-z0-9_-]+)(?:(\*?=)"([^"]*)"(\s+i)?)?\]/i.exec(rest);
        if (!m) throw new SyntaxError(`Invalid attribute selector: ${raw}`);
        parts.push({ kind: 'attr', attr: m[1], op: m[2] || null, value: m[3] ?? '', ci: Boolean(m[4]) });
        rest = rest.slice(m[0].length);
      } else {
        throw new SyntaxError(`Unsupported or invalid CSS selector: ${raw}`);
      }
    }
    return parts;
  };

  const parseSelectorList = (selectorList) => {
    try {
      const items = String(selectorList || '').split(',');
      if (!items.length) throw new SyntaxError(`Empty selector list: ${selectorList}`);
      return items.map((item) => {
        const trimmed = item.trim();
        if (!trimmed) throw new SyntaxError(`Empty selector in list: ${selectorList}`);
        const tokens = trimmed.match(/(?:\[[^\]]*\]|[^\s])+/g);
        if (!tokens || !tokens.length) throw new SyntaxError(`Invalid selector: ${trimmed}`);
        return tokens.map(parseSimple);
      });
    } catch (error) {
      selectorErrors.push({ selector: String(selectorList), error: error.message });
      throw error;
    }
  };

  const matchSimple = (node, parts) => parts.every((part) => {
    if (part.kind === 'tag') return node.tagName === part.value;
    if (part.kind === 'id') return node.id === part.value;
    if (part.kind === 'class') return String(node.className || '').split(/\s+/).filter(Boolean).includes(part.value);
    if (part.kind === 'attr') {
      if (!node.hasAttribute(part.attr)) return false;
      if (!part.op) return true;
      const actual = String(node.getAttribute(part.attr) ?? '');
      const a = part.ci ? actual.toLowerCase() : actual;
      const b = part.ci ? part.value.toLowerCase() : part.value;
      return part.op === '=' ? a === b : a.includes(b);
    }
    return false;
  });

  const matchChain = (node, chain) => {
    if (!matchSimple(node, chain[chain.length - 1])) return false;
    let cur = node.parentElement;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      while (cur && !matchSimple(cur, chain[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const matchParsed = (node, parsed) => parsed.some((chain) => matchChain(node, chain));

  const build = (spec, parent = null) => {
    const attrs = { ...(spec.attrs || {}) };
    if (spec.id != null) attrs.id = spec.id;
    if (spec.cls != null) attrs.class = spec.cls;
    const style = { display: 'block', visibility: 'visible', opacity: '1', ...(spec.style || {}) };
    const node = {
      tagName: (spec.tag || 'div').toUpperCase(),
      id: attrs.id || '',
      className: attrs.class || '',
      type: attrs.type || '',
      disabled: Boolean(spec.disabled),
      parentElement: parent,
      children: [],
      _style: style,
      _text: spec.text || '',
      _shown: spec.shown !== false,
      _rect: spec.rect || { left: 100, top: 100, width: 120, height: 40 },
      get childElementCount() { return this.children.length; },
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
      getClientRects() { return this._shown ? [this._rect] : []; },
      getBoundingClientRect() { return this._shown ? this._rect : { left: 0, top: 0, width: 0, height: 0 }; },
      scrollIntoView() { scrollIntoViewCalls += 1; },
      matches(sel) {
        const parsed = parseSelectorList(sel);
        return matchParsed(this, parsed);
      },
      closest(sel) {
        const parsed = parseSelectorList(sel);
        let cur = this;
        while (cur) {
          if (matchParsed(cur, parsed)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelectorAll(sel) {
        const parsed = parseSelectorList(sel);
        const out = [];
        const walk = (n) => {
          for (const child of n.children) {
            if (matchParsed(child, parsed)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    for (const childSpec of spec.children || []) node.children.push(build(childSpec, node));
    return node;
  };

  const root = build({ tag: 'body', children: tree });
  const styleNode = { id: 'field-station-stream-farm-style', textContent: '', remove() {} };
  const doc = {
    title: 'Test Channel',
    head: { appendChild() {} },
    documentElement: root,
    getElementById: (id) => (id === 'field-station-stream-farm-style' ? styleNode : null),
    createElement: () => styleNode,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    ...(elementFromPoint ? { elementFromPoint: (x, y) => elementFromPoint(x, y, root) } : {}),
  };
  const win = {
    innerWidth: width,
    innerHeight: height,
    getComputedStyle: (el) => el?._style || { display: 'block', visibility: 'visible', opacity: '1' },
  };
  return {
    root,
    selectorErrors,
    get scrollIntoViewCalls() { return scrollIntoViewCalls; },
    run(script) {
      return JSON.parse(JSON.stringify(vm.runInNewContext(script, {
        document: doc,
        window: win,
        location: { href },
        Array,
        Boolean,
        Number,
        Object,
        RegExp,
        Set,
        String,
        Math,
      })));
    },
  };
}

test('streamPageProbe classifyPopups executes valid CSS in VM, protects GDPR/gates/rewards/chests, filters controls, and never calls scrollIntoView', () => {
  const { buildProbeScript } = require('../electron/stream-farm/page-scripts');

  // 1. GDPR consent banner mentioning "security" and "authentication" stays safeToDismiss: true
  //    even when preceded by a hidden OneTrust wrapper, and skips <a>, disabled, and occluded buttons.
  const gdprDom = makeStrictProbeDom([
    {
      tag: 'div',
      id: 'onetrust-banner-sdk',
      shown: false,
      style: { display: 'none' },
      children: [{ tag: 'button', text: 'Reject All' }],
    },
    {
      tag: 'div',
      cls: 'cookie-banner',
      attrs: { role: 'dialog' },
      text: 'We use strictly necessary cookies for account security, verification, and authentication.',
      rect: { left: 20, top: 20, width: 600, height: 180 },
      children: [
        { tag: 'a', attrs: { role: 'button', href: '/cookies' }, text: 'Close', rect: { left: 40, top: 140, width: 80, height: 32 } },
        { tag: 'button', disabled: true, text: 'Reject', rect: { left: 130, top: 140, width: 80, height: 32 } },
        { tag: 'button', attrs: { 'aria-disabled': 'true' }, text: 'Decline', rect: { left: 220, top: 140, width: 80, height: 32 } },
        { tag: 'button', id: 'occluded-reject', text: 'Reject All', rect: { left: 310, top: 140, width: 100, height: 32 } },
        { tag: 'button', id: 'fg-dismiss', text: 'Not now', rect: { left: 430, top: 140, width: 100, height: 32 } },
      ],
    },
    { tag: 'div', id: 'overlay-shield', rect: { left: 300, top: 130, width: 120, height: 50 } },
  ], {
    elementFromPoint: (x, _y, root) => (x < 420
      ? root.querySelector('#overlay-shield')
      : root.querySelector('#fg-dismiss')),
  });
  const gdprProbe = gdprDom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
  assert.deepEqual(gdprDom.selectorErrors, [], 'all selectors in classifyPopups must be valid CSS');
  assert.equal(gdprDom.scrollIntoViewCalls, 0, 'read-only probe must never call scrollIntoView');
  assert.equal(gdprProbe.blockingPopups.length, 1);
  assert.equal(gdprProbe.blockingPopups[0].type, 'cookie-consent');
  assert.equal(gdprProbe.blockingPopups[0].safeToDismiss, true, 'GDPR security/auth text must not self-sabotage');
  assert.deepEqual(gdprProbe.blockingPopups[0].dismissCandidates, [{ x: 480, y: 156 }], 'only foreground enabled <button> accepted');

  // 2. Mature-content gates (Twitch) and age gates (Kick) stay auto-clickable via clickGates() and are NEVER security-challenge.
  const twitchGateDom = makeStrictProbeDom([
    {
      tag: 'div',
      attrs: { 'data-a-target': 'mature-content-gate', role: 'dialog' },
      text: 'This stream contains mature content.',
      children: [{ tag: 'button', attrs: { 'data-a-target': 'content-classification-gate-overlay-start-watching-button' }, text: 'Start Watching', rect: { left: 400, top: 260, width: 140, height: 36 } }],
    },
    {
      tag: 'div',
      attrs: { 'data-a-target': 'player-content-gate' },
      text: 'Content gate',
    },
  ]);
  const twitchGateProbe = twitchGateDom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
  assert.deepEqual(twitchGateDom.selectorErrors, []);
  assert.equal(twitchGateDom.scrollIntoViewCalls, 0);
  assert.deepEqual(twitchGateProbe.blockingPopups, [], 'mature-content gates must not be classified as blockers');
  assert.deepEqual(twitchGateProbe.clicks, [{ x: 470, y: 278, reason: 'gate' }]);

  const kickAgeGateDom = makeStrictProbeDom([
    {
      tag: 'div',
      attrs: { 'data-testid': 'age-gate-modal', role: 'dialog' },
      text: 'Age verification required to watch this channel.',
      children: [{ tag: 'button', text: 'I am 18+', rect: { left: 400, top: 260, width: 120, height: 36 } }],
    },
  ], { href: 'https://kick.com/rodil' });
  const kickAgeGateProbe = kickAgeGateDom.run(buildProbeScript({ platform: 'kick', hideChat: false }));
  assert.deepEqual(kickAgeGateDom.selectorErrors, []);
  assert.deepEqual(kickAgeGateProbe.blockingPopups, [], 'Kick age gate must remain auto-clickable');
  assert.deepEqual(kickAgeGateProbe.clicks, [{ x: 460, y: 278, reason: 'gate' }]);

  // 3. Bonus chest, verified badge, chat welcome, challenge/verify IDs, generic overlays, auth iframes,
  //    and any ancestor/descendant of rewards UI (#rewards-panel, .reward-center__content, points buttons) are NEVER matched.
  const noiseAndRewardsDom = makeStrictProbeDom([
    { tag: 'button', attrs: { 'data-testid': 'bonus-chest-claim' }, text: 'Claim Bonus' },
    { tag: 'span', attrs: { 'data-a-target': 'partner-verification-badge' }, text: 'Verified' },
    { tag: 'div', id: 'community-challenge-card', text: 'Channel challenge' },
    { tag: 'div', id: 'verify-status-pill', text: 'Verified' },
    { tag: 'div', id: 'chat-welcome-banner', text: 'Welcome to the chat room!' },
    { tag: 'div', cls: 'CookieCounterBadge', text: '12' },
    { tag: 'div', cls: 'reward-overlay', text: 'Overlay' },
    { tag: 'div', cls: 'page-overlay', text: 'Layout wrapper' },
    { tag: 'iframe', attrs: { src: 'https://id.twitch.tv/oauth2/auth-frame' } },
    {
      tag: 'div',
      cls: 'cookie-banner',
      children: [{ tag: 'div', id: 'rewards-panel', children: [{ tag: 'button', text: 'Reject' }] }],
    },
    {
      tag: 'div',
      cls: 'onboarding-modal',
      children: [{ tag: 'button', attrs: { 'data-testid': 'channel-points-button' }, text: '200' }],
    },
    {
      tag: 'div',
      cls: 'cookie-consent',
      children: [{ tag: 'div', attrs: { 'data-test-selector': 'community-points-summary' }, text: '500' }],
    },
    {
      tag: 'div',
      cls: 'reward-center__content',
      children: [{ tag: 'div', cls: 'onboarding-modal', children: [{ tag: 'button', text: 'Got it' }] }],
    },
  ], { href: 'https://kick.com/rodil' });
  const noiseProbe = noiseAndRewardsDom.run(buildProbeScript({ platform: 'kick', hideChat: false }));
  assert.deepEqual(noiseAndRewardsDom.selectorErrors, []);
  assert.equal(noiseAndRewardsDom.scrollIntoViewCalls, 0);
  assert.deepEqual(noiseProbe.blockingPopups, [], 'legitimate UI, chests, badges, and rewards ancestors/descendants are excluded');

  // 4. Genuine visible security blockers (Cloudflare Turnstile iframe, visible login/2FA dialog) ARE classified as security-challenge,
  //    while hidden/zero-size CAPTCHA iframes are ignored.
  const challengeDom = makeStrictProbeDom([
    {
      tag: 'iframe',
      attrs: { src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/hidden' },
      rect: { left: 0, top: 0, width: 0, height: 0 },
    },
    {
      tag: 'iframe',
      attrs: { src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile', title: 'Cloudflare Turnstile' },
      rect: { left: 300, top: 200, width: 300, height: 65 },
    },
    {
      tag: 'div',
      attrs: { role: 'dialog', 'aria-labelledby': 'modal-root-header' },
      text: 'Enter your 2FA verification code',
      rect: { left: 260, top: 120, width: 420, height: 280 },
      children: [{ tag: 'input', attrs: { autocomplete: 'one-time-code' } }],
    },
  ]);
  const challengeProbe = challengeDom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
  assert.deepEqual(challengeDom.selectorErrors, []);
  assert.equal(challengeDom.scrollIntoViewCalls, 0);
  assert.ok(challengeProbe.blockingPopups.length >= 2);
  assert.ok(challengeProbe.blockingPopups.every((p) => p.type === 'security-challenge' && p.safeToDismiss === false && p.dismissCandidates.length === 0));
  assert.ok(challengeProbe.blockingPopups.some((p) => /Cloudflare Turnstile/i.test(p.description)));
  assert.ok(challengeProbe.blockingPopups.some((p) => /2FA verification code/i.test(p.description)));
});

test('RedemptionBroker preserves readinessTimeoutMs for dismissible popups, protects claimChest, guards finalProbe, and reports genuine blockers accurately', async () => {
  // 1. Direct dismissBlockingPopups unit checks (dedup skipPoints + separate actionRequired/dismissedDescription).
  const directClicks = [];
  const directRes = dismissBlockingPopups(
    {},
    {
      blockingPopups: [
        { type: 'security-challenge', safeToDismiss: false, description: 'Cloudflare Turnstile', dismissCandidates: [] },
        { type: 'cookie-consent', safeToDismiss: true, description: 'Cookie banner', dismissCandidates: [{ x: 10, y: 20 }] },
        { type: 'welcome', safeToDismiss: true, description: 'Welcome modal', dismissCandidates: [{ x: 30, y: 40 }] },
      ],
    },
    (_stream, pt) => directClicks.push(pt),
    [{ x: 10, y: 20 }],
  );
  assert.equal(directRes.dismissed, 1);
  assert.equal(directRes.dismissedDescription, 'Welcome modal');
  assert.equal(directRes.actionRequired?.description, 'Cloudflare Turnstile');
  assert.deepEqual(directClicks, [{ x: 30, y: 40 }]);

  // 2. Dismissible popups must NOT abort the readinessTimeoutMs loop prematurely even past MAX_POPUP_DISMISS_ROUNDS,
  //    and clickGates() runs alongside safe popup dismissal while waiting for hasPointsButton.
  let probeRound = 0;
  let redeemCalled = false;
  const readinessClicks = [];
  const readinessBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => {
      probeRound += 1;
      if (probeRound <= 3) {
        return {
          loggedIn: true,
          balance: 500,
          hasPointsButton: false,
          clicks: probeRound === 1 ? [{ x: 5, y: 6, reason: 'gate' }] : [],
          blockingPopups: [{
            type: 'cookie-consent',
            safeToDismiss: true,
            description: 'GDPR consent',
            dismissCandidates: [{ x: 10, y: 20 }],
          }],
        };
      }
      return { loggedIn: true, balance: 500, hasPointsButton: true, clicks: [], blockingPopups: [] };
    },
    runRedeemSteps: () => {
      redeemCalled = true;
      assert.equal(probeRound, 4, 'waited for hasPointsButton instead of aborting after 2 dismiss rounds');
      return { ok: true, title: 'PokeIdle XP' };
    },
    clickPoint: (_stream, pt) => readinessClicks.push(pt),
    logger: { info() {}, warn() {} },
    pollIntervalMs: 5,
    readinessTimeoutMs: 500,
    cooldownMs: 0,
    maxOpenMs: 2_000,
  });
  const readinessRes = await readinessBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 100 },
  });
  assert.equal(readinessRes.ok, true);
  assert.equal(redeemCalled, true);
  assert.ok(readinessClicks.some((pt) => pt.reason === 'gate'), 'mature-content gate clicked during readiness');
  assert.equal(readinessClicks.filter((pt) => pt.x === 10 && pt.y === 20).length, 2, 'safe popup dismissed at most MAX_POPUP_DISMISS_ROUNDS');
  assert.deepEqual(readinessBroker.getPopupStats('main'), {
    autoDismissed: 2,
    actionRequired: 0,
    lastPopupDescription: 'GDPR consent',
  });
  readinessBroker.dispose();

  // 3. Verified unrecoverable security-challenge aborts readiness early when !pointsReady,
  //    handles points-button-missing, and logs actionRequired cleanly without poisoning autoDismissed.
  let blockedProbes = 0;
  const blockedBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => {
      blockedProbes += 1;
      return {
        loggedIn: true,
        balance: null,
        hasPointsButton: false,
        clicks: [],
        blockingPopups: [{
          type: 'security-challenge',
          safeToDismiss: false,
          description: 'Cloudflare Turnstile',
          dismissCandidates: [],
        }],
      };
    },
    runRedeemSteps: () => ({ ok: false, detail: 'points-button-missing' }),
    clickPoint: () => {},
    logger: { info() {}, warn() {} },
    pollIntervalMs: 20,
    readinessTimeoutMs: 5_000,
    cooldownMs: 0,
    maxOpenMs: 5_000,
  });
  const blockedRes = await blockedBroker.redeem({
    slotId: 'main',
    platform: 'kick',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 200 },
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.detail, 'popup-action-required');
  assert.equal(blockedRes.popupType, 'security-challenge');
  assert.equal(blockedRes.popupDescription, 'Cloudflare Turnstile');
  assert.equal(blockedProbes, 2, 'aborted readiness immediately on probe 1, then confirmed on finalProbe');
  assert.deepEqual(blockedBroker.getPopupStats('main'), {
    autoDismissed: 0,
    actionRequired: 1,
    lastPopupDescription: 'Cloudflare Turnstile',
  });
  blockedBroker.dispose();

  // 4. Harmless safeToDismiss: true noise must NOT be misreported as popup-action-required on rewards-panel-missing.
  const noiseBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => ({
      loggedIn: true,
      balance: 500,
      hasPointsButton: true,
      clicks: [],
      blockingPopups: [{
        type: 'welcome',
        safeToDismiss: true,
        description: 'Passive welcome toast',
        dismissCandidates: [],
      }],
    }),
    runRedeemSteps: () => ({ ok: false, detail: 'rewards-panel-missing' }),
    clickPoint: () => {},
    logger: { info() {}, warn() {} },
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 1_000,
  });
  const noiseRes = await noiseBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 100 },
  });
  assert.equal(noiseRes.ok, false);
  assert.equal(noiseRes.detail, 'rewards-panel-missing');
  noiseBroker.dispose();

  // 5. finalProbe timeout does not crash and safely preserves outcome when no unrecoverable blocker was observed.
  let finalTimeoutCalls = 0;
  const finalTimeoutBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: async () => {
      finalTimeoutCalls += 1;
      if (finalTimeoutCalls === 1) {
        return { loggedIn: true, balance: 500, hasPointsButton: true, clicks: [], blockingPopups: [] };
      }
      await new Promise((r) => setTimeout(r, 200));
      return { loggedIn: true, balance: 500, hasPointsButton: true, clicks: [], blockingPopups: [] };
    },
    runRedeemSteps: () => ({ ok: false, detail: 'rewards-panel-missing' }),
    clickPoint: () => {},
    logger: { info() {}, warn() {} },
    pollIntervalMs: 5,
    readinessTimeoutMs: 30,
    cooldownMs: 0,
    maxOpenMs: 50,
  });
  const timeoutFinalRes = await finalTimeoutBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'rodil',
    plan: { type: 'xp', login: 'rodil', cost: 100 },
  });
  assert.equal(timeoutFinalRes.ok, false);
  assert.equal(timeoutFinalRes.detail, 'rewards-panel-missing');
  finalTimeoutBroker.dispose();

  // 6. claimChest() claims a clickable bonus chest immediately without letting popups interfere,
  //    and dismisses a covering cookie banner when the chest isn't visible yet.
  const immediateChestClicks = [];
  const immediateChestBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => ({
      loggedIn: true,
      balance: 650,
      clicks: [{ x: 77, y: 88, reason: 'chest' }],
      blockingPopups: [{
        type: 'welcome',
        safeToDismiss: true,
        description: 'Unrelated welcome banner',
        dismissCandidates: [{ x: 1, y: 2 }],
      }],
    }),
    runRedeemSteps: () => ({ ok: true }),
    clickPoint: (_stream, pt) => immediateChestClicks.push(pt),
    logger: { info() {}, warn() {} },
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 200,
  });
  const chestRes = await immediateChestBroker.claimChest({ slotId: 'main', platform: 'twitch', login: 'rodil' });
  assert.deepEqual(chestRes, { ok: true, balance: 650 });
  assert.deepEqual(immediateChestClicks, [{ x: 77, y: 88, reason: 'chest' }], 'clickable chest is claimed immediately without clicking unrelated popup');
  immediateChestBroker.dispose();

  // When a cookie banner occludes the chest on round 1, claimChest dismisses the banner and claims on round 2.
  let chestRound = 0;
  const occludedChestClicks = [];
  const occludedChestBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => {
      chestRound += 1;
      if (chestRound === 1) {
        return {
          loggedIn: true,
          balance: 600,
          clicks: [],
          blockingPopups: [{
            type: 'cookie-consent',
            safeToDismiss: true,
            description: 'Cookie banner',
            dismissCandidates: [{ x: 15, y: 25 }],
          }],
        };
      }
      return {
        loggedIn: true,
        balance: chestRound === 2 ? 600 : 650,
        clicks: chestRound === 2 ? [{ x: 77, y: 88, reason: 'chest' }] : [],
        blockingPopups: [],
      };
    },
    runRedeemSteps: () => ({ ok: true }),
    clickPoint: (_stream, pt) => occludedChestClicks.push(pt),
    logger: { info() {}, warn() {} },
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 250,
  });
  const occludedChestRes = await occludedChestBroker.claimChest({ slotId: 'main', platform: 'twitch', login: 'rodil' });
  assert.deepEqual(occludedChestRes, { ok: true, balance: 650 });
  assert.deepEqual(occludedChestClicks, [{ x: 15, y: 25 }, { x: 77, y: 88, reason: 'chest' }]);
  assert.deepEqual(occludedChestBroker.getPopupStats('main'), {
    autoDismissed: 1,
    actionRequired: 0,
    lastPopupDescription: 'Cookie banner',
  });
  occludedChestBroker.dispose();
});

test('popup-action-required triggers exponential recordFailure backoff (preventing 20s spawn loop) and clears blockingPopup on recovery/reset', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 80_000_000 });
  const notifications = [];
  let probeBlocked = true;

  const player = {
    twitch: {
      vinculado: true,
      login: 'testuser',
      pct: 15,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 100 }],
      pacotes: [],
      bonus: {},
      oficiais: [
        { slug: 'rodil', nome: 'Rodil', aoVivo: true, ativo: true, espectadores: 100 },
      ],
    },
  };

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'testuser',
      channels: {
        rodil: { live: true, watching: true, channelId: '1', balance: 500, balanceAt: Date.now(), heartbeats: 2 },
      },
      events: [],
    }),
    probe: () => (probeBlocked
      ? {
        loggedIn: true,
        balance: 500,
        hasPointsButton: false,
        clicks: [],
        blockingPopups: [{
          type: 'security-challenge',
          safeToDismiss: false,
          description: 'Cloudflare Turnstile',
          dismissCandidates: [],
        }],
      }
      : {
        loggedIn: true,
        balance: 500,
        hasPointsButton: true,
        clicks: [],
        blockingPopups: [],
      }),
    locate: (opts) => {
      if (probeBlocked) {
        if (opts.mode === 'opener') return { found: false, detail: 'points-button-missing' };
        return { found: false, detail: 'rewards-panel-missing', items: [] };
      }
      if (opts.mode === 'opener') return { found: true, point: { x: 10, y: 10 }, panelOpen: false };
      if (opts.mode === 'reward') return { found: true, point: { x: 20, y: 20 }, title: 'PokeIdle XP', items: [] };
      if (opts.mode === 'confirm') return { found: true, point: { x: 30, y: 30 } };
      return { found: true, errorText: null };
    },
  });

  let config = { accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: true, bonuses: ['xp'] } } } };
  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    onPopupActionRequired: (payload) => {
      notifications.push(payload);
    },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  // Tick 1: auto-redeem hits Cloudflare Turnstile -> fails with popup-action-required and sets 5m backoff.
  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  const windowsAfterTick1 = fake.windows.filter((w) => w.options.width === 960).length;
  assert.equal(windowsAfterTick1, 1, 'spawned 1 transient broker window on first attempt');

  let twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.pending, null);
  assert.deepEqual(twitchState.blockingPopup, {
    type: 'security-challenge',
    description: 'Cloudflare Turnstile',
    channel: 'Rodil',
  });
  assert.equal(twitchState.lastFailure?.detail, 'popup-action-required');
  assert.ok(twitchState.blockedUntil > Date.now(), 'recordFailure() sets exponential blockedUntil backoff');
  assert.equal(farm.getSummaryState().accounts.main.twitch.hasError, true, 'getSummaryState reflects blockingPopup');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].popupType, 'security-challenge');
  assert.equal(notifications[0].channel, 'Rodil');
  assert.ok(farm.getPublicState().log.some((entry) => entry.code === 'popup-action-required'));
  assert.ok(farm.getPublicState().log.some((entry) => entry.code === 'redeem-failed' && entry.params?.detail === 'popup-action-required'));

  // Tick 2 (20s later): backoff prevents spawning another transient window or spamming notifications!
  t.mock.timers.tick(20_000);
  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  const windowsAfterTick2 = fake.windows.filter((w) => w.options.width === 960).length;
  assert.equal(windowsAfterTick2, 1, 'backoff stops the 20s infinite Chromium window spawn loop');
  assert.equal(notifications.length, 1, 'notification not spammed during backoff');

  // Viewer recovery clears the warning while preserving backoff.
  farm.openViewer('main', 'twitch');
  farm.closeViewer({ reload: true });
  twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.blockingPopup, null, 'closeViewer clears blockingPopup');
  assert.ok(twitchState.blockedUntil > Date.now());
  const until = twitchState.blockedUntil;
  farm.reloadStreams('main', 'twitch');
  farm.setOptions('main', 'twitch', { autoRedeem: true });
  assert.equal(farm.getPublicState().accounts.main.twitch.blockedUntil, until);
  assert.equal((await farm.redeemNow('main', 'twitch', 'xp')).status, 'busy');
  farm.setOptions('main', 'twitch', { autoRedeem: false });
  t.mock.timers.tick(until - Date.now() + 1);
  // A fresh manual attempt after the cooldown can still encounter verification.
  const second = await settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'), 250, 120);
  assert.equal(second.detail, 'popup-action-required');
  assert.equal(farm.getPublicState().accounts.main.twitch.blockingPopup?.type, 'security-challenge');
  const rewardPages = () => fake.windows.filter(w => w.options.width === 960).length;
  const pages = rewardPages();
  farm.setOptions('main', 'twitch', { autoRedeem: true });
  assert.equal(farm.reloadStreams('main', 'twitch').status, 'sign-in-required');
  assert.ok(farm.getPublicState().accounts.main.twitch.blockingPopup);
  t.mock.timers.tick(12 * 60_000);
  await settleWithFakeTimers(t, farm.tick(), 250, 120);
  assert.equal(rewardPages(), pages);

  farm.setOptions('main', 'twitch', { autoRedeem: false });
  farm.openViewer('main', 'twitch');
  farm.closeViewer();
  probeBlocked = false;
  const recovered = await settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'), 250, 120);
  assert.equal(recovered.status, 'sent');
  assert.equal(farm.getPublicState().accounts.main.twitch.blockingPopup, null);
  farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'Rodil', ate: Date.now() + 3_600_000 }]);
  assert.equal(farm.getPublicState().accounts.main.twitch.blockingPopup, null, 'recordSuccess keeps blockingPopup cleared');

  farm.dispose();
});

test('main.js formatPopupActionDescription localizes raw popup slugs across all 4 locales without leaking slugs', () => {
  const mainSource = fs.readFileSync(path.join(REPO_ROOT, 'electron', 'main.js'), 'utf8');
  const start = mainSource.indexOf('let mainLocaleBundles = null;');
  const end = mainSource.indexOf('function checkStreamAlertNotifications()', start);
  assert.ok(start !== -1 && end > start, 'found main.js locale formatting helpers');
  const helperCode = `${mainSource.slice(start, end)}\n({ resolveMainLocaleCode, formatMainLocale, formatPopupActionDescription });`;

  const runWithLocale = (locale) => vm.runInNewContext(helperCode, {
    app: { getLocale: () => locale },
    require: (spec) => require(path.resolve(REPO_ROOT, 'electron', spec)),
    Object,
    Set,
    String,
  });

  const expectedByLocale = {
    'en-US': {
      challenge: 'platform verification challenge detected',
      fallback: 'a popup or verification challenge requires manual action',
    },
    'pt-BR': {
      challenge: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'pt-BR.json'))['streams.pauseReason.challenge'],
      fallback: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'pt-BR.json'))['streams.fail.popup-action-required'],
    },
    'es-ES': {
      challenge: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'es.json'))['streams.pauseReason.challenge'],
      fallback: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'es.json'))['streams.fail.popup-action-required'],
    },
    'it-IT': {
      challenge: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'it.json'))['streams.pauseReason.challenge'],
      fallback: require(path.join(REPO_ROOT, 'electron', 'ui', 'locales', 'it.json'))['streams.fail.popup-action-required'],
    },
  };

  for (const [osLocale, expected] of Object.entries(expectedByLocale)) {
    const api = runWithLocale(osLocale);
    assert.equal(api.formatPopupActionDescription('security-challenge', 'security-challenge'), expected.challenge);
    assert.equal(api.formatPopupActionDescription('security-challenge', ''), expected.challenge);
    assert.equal(api.formatPopupActionDescription('', 'security-challenge'), expected.challenge);
    assert.equal(api.formatPopupActionDescription('cookie-consent', 'cookie-consent'), expected.fallback);
    assert.equal(api.formatPopupActionDescription('welcome', 'popup-action-required'), expected.fallback);
    assert.equal(api.formatPopupActionDescription('unknown', ''), expected.fallback);
    assert.equal(api.formatPopupActionDescription('security-challenge', 'Cloudflare Turnstile'), 'Cloudflare Turnstile');
  }
});

// ============================================================================
// 8. Same-Channel Action Coalescing in RedemptionBroker
// ============================================================================

test('RedemptionBroker coalesces queued chest + redeem and multi-redeem on same (slotId, platform, login) into 1 window with resetChannelState', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 90_000_000 });
  const openCalls = [];
  const resetCalls = [];
  const redeemStreamIds = [];
  const confirmedTitles = [];
  let destroyCount = 0;

  const broker = createRedemptionBroker({
    pollIntervalMs: 10,
    cooldownMs: 20,
    maxOpenMs: 10_000,
    minCoalesceRemainingMs: 1_000,
    readinessTimeoutMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async (req) => {
      openCalls.push(req);
      return {
        id: openCalls.length,
        slotId: req.slotId,
        platform: req.platform,
        login: req.channel.login,
        wc: { id: openCalls.length, isDestroyed: () => false },
      };
    },
    probeChannelWindow: async () => ({
      loggedIn: true,
      balance: 2000,
      hasPointsButton: true,
      clicks: [{ x: 12, y: 34, reason: 'chest' }],
    }),
    runRedeemSteps: async (stream, plan, onConfirmClick) => {
      redeemStreamIds.push({ streamId: stream.id, type: plan.type });
      const title = `PokeIdle ${plan.type}`;
      onConfirmClick?.(title);
      return { ok: true, title };
    },
    resetChannelState: async (stream, info) => {
      resetCalls.push({ streamId: stream.id, ...info });
    },
    destroyChannelWindow: async () => {
      destroyCount += 1;
    },
  });

  // 1. Chest + two redemptions queued together on same (main, twitch, alpha) -> 1 single window open!
  const pChest = broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'Alpha' });
  const pRedeem1 = broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'xp', login: 'alpha', cost: 300 },
    onConfirmClick: (title) => confirmedTitles.push(title),
  });
  const pRedeem2 = broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'shiny', login: 'alpha', cost: 500 },
    onConfirmClick: (title) => confirmedTitles.push(title),
  });

  const [rChest, rRedeem1, rRedeem2] = await settleWithFakeTimers(
    t,
    Promise.all([pChest, pRedeem1, pRedeem2]),
    100,
    80,
  );

  assert.deepEqual(rChest, { ok: true, balance: 2000 });
  assert.deepEqual(rRedeem1, { ok: true, title: 'PokeIdle xp' });
  assert.deepEqual(rRedeem2, { ok: true, title: 'PokeIdle shiny' });
  assert.equal(openCalls.length, 1, 'all 3 same-channel actions ran in a single transient window');
  assert.equal(openCalls[0].brokerOnly, true, 'RedemptionBroker passes brokerOnly: true to openChannelWindow');
  assert.equal(destroyCount, 1);
  assert.deepEqual(redeemStreamIds, [
    { streamId: 1, type: 'xp' },
    { streamId: 1, type: 'shiny' },
  ]);
  assert.deepEqual(confirmedTitles, ['PokeIdle xp', 'PokeIdle shiny']);
  assert.equal(resetCalls.length, 2);
  assert.equal(resetCalls[0].prevKind, 'chest');
  assert.equal(resetCalls[0].nextKind, 'redeem');
  assert.equal(resetCalls[1].prevKind, 'redeem');
  assert.equal(resetCalls[1].nextKind, 'redeem');
  assert.equal(broker.isBusy(), false);
  assert.deepEqual(broker.listWebContents(), []);
  broker.dispose();
});

test('RedemptionBroker coalesces late-arriving same-channel actions into active window and never coalesces across slot/platform/login', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 91_000_000 });
  const opened = [];
  const openCountBySlot = new Map();
  const maxOpenBySlot = new Map();
  const closedAtBySlot = new Map();
  const openedAtBySlot = new Map();
  let releaseFirstProbe = null;
  let firstProbeStarted = false;

  const broker = createRedemptionBroker({
    pollIntervalMs: 10,
    cooldownMs: 50,
    maxOpenMs: 10_000,
    minCoalesceRemainingMs: 500,
    readinessTimeoutMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      const key = `${slotId}:${platform}:${channel.login}`;
      opened.push(key);
      const cur = (openCountBySlot.get(slotId) || 0) + 1;
      openCountBySlot.set(slotId, cur);
      maxOpenBySlot.set(slotId, Math.max(maxOpenBySlot.get(slotId) || 0, cur));
      const openList = openedAtBySlot.get(slotId) || [];
      openList.push(Date.now());
      openedAtBySlot.set(slotId, openList);
      return { id: opened.length, slotId, platform, login: channel.login, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: async (stream) => {
      if (stream.id === 1 && !firstProbeStarted) {
        firstProbeStarted = true;
        await new Promise((resolve) => { releaseFirstProbe = resolve; });
      }
      return {
        loggedIn: true,
        balance: 1000,
        hasPointsButton: true,
        clicks: [{ x: 1, y: 2, reason: 'chest' }],
      };
    },
    runRedeemSteps: async (stream, plan) => ({ ok: true, title: `${stream.platform}:${stream.login}:${plan.type}`, streamId: stream.id }),
    destroyChannelWindow: async (stream) => {
      openCountBySlot.set(stream.slotId, (openCountBySlot.get(stream.slotId) || 1) - 1);
      const closeList = closedAtBySlot.get(stream.slotId) || [];
      closeList.push(Date.now());
      closedAtBySlot.set(stream.slotId, closeList);
    },
  });

  // Start action 1 on main:twitch:alpha and wait until its window is actively open mid-probe.
  const p1 = broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'alpha' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(firstProbeStarted, true, 'window 1 is actively open and mid-probe');

  // While window 1 is active:
  // - Enqueue a DIFFERENT channel (main:twitch:beta)
  // - Enqueue a DIFFERENT platform (main:kick:alpha)
  // - Enqueue a DIFFERENT slot (farm-1:twitch:alpha)
  // - Enqueue a LATE-ARRIVING SAME-CHANNEL redeem (main:twitch:alpha) -> MUST coalesce into active window 1!
  const pDiffLogin = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'beta', plan: { type: 'xp', login: 'beta', cost: 200 } });
  const pDiffPlatform = broker.redeem({ slotId: 'main', platform: 'kick', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } });
  const pDiffSlot = broker.redeem({ slotId: 'farm-1', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } });
  const pLateSame = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } });

  releaseFirstProbe();

  const [r1, rDiffLogin, rDiffPlatform, rDiffSlot, rLateSame] = await settleWithFakeTimers(
    t,
    Promise.all([p1, pDiffLogin, pDiffPlatform, pDiffSlot, pLateSame]),
    50,
    120,
  );

  assert.equal(r1.ok, true);
  assert.equal(rLateSame.ok, true);
  assert.equal(rLateSame.streamId, 1, 'late-arriving same-channel action coalesced into already-open window 1');
  assert.equal(rDiffLogin.ok, true);
  assert.notEqual(rDiffLogin.streamId, 1, 'different login did not coalesce into window 1');
  assert.equal(rDiffPlatform.ok, true);
  assert.notEqual(rDiffPlatform.streamId, 1, 'different platform did not coalesce into window 1');
  assert.equal(rDiffSlot.ok, true);
  assert.notEqual(rDiffSlot.streamId, 1, 'different slot did not coalesce into window 1');

  // main opened exactly 3 distinct windows (twitch:alpha coalesced, twitch:beta, kick:alpha), max 1 at a time.
  assert.equal(opened.filter((k) => k.startsWith('main:')).length, 3);
  assert.equal(maxOpenBySlot.get('main'), 1);
  assert.equal(maxOpenBySlot.get('farm-1'), 1);

  // Per-slot cooldown enforced between distinct window opens on main.
  const mainOpens = openedAtBySlot.get('main');
  const mainCloses = closedAtBySlot.get('main');
  assert.ok(mainOpens[1] - mainCloses[0] >= 50, 'cooldown enforced between window 1 and window 2');
  assert.ok(mainOpens[2] - mainCloses[1] >= 50, 'cooldown enforced between window 2 and window 3');
  broker.dispose();
});

test('RedemptionBroker splits coalesced actions into a second window when remaining maxOpenMs budget is below minCoalesceRemainingMs', async () => {
  let logicalNow = 1_000_000;
  let openCount = 0;
  const streamIds = [];

  const broker = createRedemptionBroker({
    now: () => logicalNow,
    pollIntervalMs: 5,
    cooldownMs: 10,
    maxOpenMs: 1_000,
    minCoalesceRemainingMs: 400,
    readinessTimeoutMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      openCount += 1;
      return { id: openCount, slotId, platform, login: channel.login, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: async () => ({
      loggedIn: true,
      balance: 1000,
      hasPointsButton: true,
      clicks: [],
    }),
    runRedeemSteps: async (stream, plan) => {
      streamIds.push({ streamId: stream.id, type: plan.type });
      // Action 1 consumes 700ms of the 1_000ms budget -> only 300ms (< 400ms) remains!
      if (plan.type === 'xp') {
        logicalNow += 700;
      } else if (plan.type === 'shiny') {
        // Action 2 on fresh window #2 consumes only 200ms -> 800ms (>= 400ms) remains for Action 3!
        logicalNow += 200;
      }
      return { ok: true, title: plan.type, streamId: stream.id };
    },
    destroyChannelWindow: async () => {},
  });

  const p1 = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 100 } });
  const p2 = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 100 } });
  const p3 = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'captura', login: 'alpha', cost: 100 } });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(openCount, 2, 'budget < minCoalesceRemainingMs closed window 1 and split cleanly into window 2');
  assert.deepEqual(streamIds, [
    { streamId: 1, type: 'xp' },
    { streamId: 2, type: 'shiny' },
    { streamId: 2, type: 'captura' },
  ], 'action 3 coalesced into window 2 since 800ms >= 400ms remained');
  broker.dispose();
});

test('RedemptionBroker isolates recoverable errors across coalesced actions, recovers from crashed windows, and aborts on unrecoverable blockers', async () => {
  // Part A: Error isolation on same open window (chest-not-found, reward-not-found, thrown exception -> next action still succeeds in SAME window!)
  let opensA = 0;
  const brokerA = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 5_000,
    minCoalesceRemainingMs: 500,
    readinessTimeoutMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      opensA += 1;
      return { id: opensA, slotId, platform, login: channel.login, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: async () => ({
      loggedIn: true,
      balance: 1000,
      hasPointsButton: true,
      clicks: [],
    }),
    runRedeemSteps: async (stream, plan) => {
      if (plan.type === 'xp') return { ok: false, detail: 'reward-not-found' };
      if (plan.type === 'captura') throw new Error('transient-ui-error');
      return { ok: true, title: 'PokeIdle Shiny', streamId: stream.id };
    },
    destroyChannelWindow: async () => {},
  });

  const [resOutOfStock, resThrown, resSucceeded] = await Promise.all([
    brokerA.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } }),
    brokerA.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'captura', login: 'alpha', cost: 200 } }),
    brokerA.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 200 } }),
  ]);
  assert.deepEqual(resOutOfStock, { ok: false, detail: 'reward-not-found' });
  assert.deepEqual(resThrown, { ok: false, detail: 'transient-ui-error' });
  assert.deepEqual(resSucceeded, { ok: true, title: 'PokeIdle Shiny', streamId: 1 });
  assert.equal(opensA, 1, 'all 3 actions ran in 1 window with full error isolation');
  brokerA.dispose();

  // Part B: Crashed/closed window stops coalescing and lets action 2 open a fresh window cleanly.
  let opensB = 0;
  const brokerB = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 5_000,
    minCoalesceRemainingMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      opensB += 1;
      const stream = {
        id: opensB,
        slotId,
        platform,
        login: channel.login,
        destroyed: false,
        wc: { isDestroyed: () => stream.destroyed },
      };
      return stream;
    },
    probeChannelWindow: async () => ({ loggedIn: true, balance: 1000, hasPointsButton: true, clicks: [] }),
    runRedeemSteps: async (stream, plan) => {
      if (stream.id === 1) {
        stream.destroyed = true;
        return { ok: false, detail: 'stream-closed' };
      }
      return { ok: true, title: plan.type, streamId: stream.id };
    },
    destroyChannelWindow: async () => {},
  });
  const [resCrashed, resFreshWin] = await Promise.all([
    brokerB.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } }),
    brokerB.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 200 } }),
  ]);
  assert.deepEqual(resCrashed, { ok: false, detail: 'stream-closed' });
  assert.deepEqual(resFreshWin, { ok: true, title: 'shiny', streamId: 2 });
  assert.equal(opensB, 2, 'crashed window closed and action 2 opened a fresh window');
  brokerB.dispose();

  // Part C: Unrecoverable popup-action-required aborts queued same-channel action without running it,
  // while a different channel still opens its own window and succeeds.
  const opensC = [];
  const redeemCallsC = [];
  const brokerC = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 5_000,
    minCoalesceRemainingMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      opensC.push(`${platform}:${channel.login}`);
      return { id: opensC.length, slotId, platform, login: channel.login, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: async (stream) => {
      if (stream.login === 'alpha') {
        return {
          loggedIn: true,
          balance: null,
          hasPointsButton: false,
          clicks: [],
          blockingPopups: [{
            type: 'security-challenge',
            safeToDismiss: false,
            description: 'Cloudflare Turnstile',
            dismissCandidates: [],
          }],
        };
      }
      return { loggedIn: true, balance: 1000, hasPointsButton: true, clicks: [] };
    },
    runRedeemSteps: async (stream, plan) => {
      redeemCallsC.push(`${stream.login}:${plan.type}`);
      if (stream.login === 'alpha') return { ok: false, detail: 'points-button-missing' };
      return { ok: true, title: `PokeIdle ${plan.type}` };
    },
    destroyChannelWindow: async () => {},
  });

  const [rAlpha1, rAlpha2, rBeta] = await Promise.all([
    brokerC.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } }),
    brokerC.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 200 } }),
    brokerC.redeem({ slotId: 'main', platform: 'twitch', login: 'beta', plan: { type: 'xp', login: 'beta', cost: 200 } }),
  ]);
  assert.equal(rAlpha1.ok, false);
  assert.equal(rAlpha1.detail, 'popup-action-required');
  assert.equal(rAlpha2.ok, false);
  assert.equal(rAlpha2.detail, 'popup-action-required');
  assert.equal(rAlpha2.popupType, 'security-challenge');
  assert.equal(rAlpha2.popupDescription, 'Cloudflare Turnstile');
  assert.deepEqual(rBeta, { ok: true, title: 'PokeIdle xp' });
  assert.deepEqual(opensC, ['twitch:alpha', 'twitch:beta'], 'alpha was not re-opened after popup-action-required');
  assert.deepEqual(redeemCallsC, ['alpha:xp', 'beta:xp'], 'second alpha redeem never ran after unrecoverable blocker');
  brokerC.dispose();

  // Part D: Unrecoverable not-logged-in aborts queued same-channel action cleanly in 1 window.
  let opensD = 0;
  const redeemCallsD = [];
  const brokerD = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 5_000,
    minCoalesceRemainingMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => {
      opensD += 1;
      return { id: opensD, slotId, platform, login: channel.login, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: async () => ({ loggedIn: true, balance: 1000, hasPointsButton: true, clicks: [] }),
    runRedeemSteps: async (_stream, plan) => {
      redeemCallsD.push(plan.type);
      return { ok: false, detail: 'not-logged-in' };
    },
    destroyChannelWindow: async () => {},
  });

  const [rLogin1, rLogin2] = await Promise.all([
    brokerD.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } }),
    brokerD.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 200 } }),
  ]);
  assert.deepEqual(rLogin1, { ok: false, detail: 'not-logged-in' });
  assert.deepEqual(rLogin2, { ok: false, detail: 'not-logged-in' });
  assert.equal(opensD, 1);
  assert.deepEqual(redeemCallsD, ['xp']);
  brokerD.dispose();
});

test('RedemptionBroker cancelSlot resolves both active and queued coalesced promises without leaking', async () => {
  let releaseProbe = null;
  let destroyed = 0;
  const broker = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 0,
    maxOpenMs: 5_000,
    minCoalesceRemainingMs: 500,
    logger: { info() {}, warn() {} },
    openChannelWindow: async ({ slotId, platform, channel }) => ({
      slotId,
      platform,
      login: channel.login,
      wc: { isDestroyed: () => false },
    }),
    probeChannelWindow: async () => new Promise((resolve) => {
      releaseProbe = () => resolve({ loggedIn: true, balance: 1000, hasPointsButton: true, clicks: [] });
    }),
    runRedeemSteps: async () => ({ ok: true }),
    destroyChannelWindow: async () => { destroyed += 1; },
  });

  const p1 = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'xp', login: 'alpha', cost: 200 } });
  const p2 = broker.redeem({ slotId: 'main', platform: 'twitch', login: 'alpha', plan: { type: 'shiny', login: 'alpha', cost: 200 } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  broker.cancelSlot('main', 'hibernated');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { ok: false, detail: 'hibernated' });
  assert.deepEqual(r2, { ok: false, detail: 'hibernated' });
  assert.equal(destroyed, 1);
  assert.equal(broker.isBusy('main'), false);
  releaseProbe?.();
  broker.dispose();
});

function rewardRaceFixture(t, { autoRedeem = false, reservePoints = 500, slots = ['main'] } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 92_000_000 });
  const reads = Object.fromEntries(slots.map(id => [id, { worker: 1500, broker: 1500 }]));
  const slot = wc => wc.win.options.webPreferences.partition.split(':').at(-1);
  const fake = createHybridFakeElectron({
    liteSync: async (_, wc) => {
      const read = reads[slot(wc)];
      await read.holdWorker?.();
      return { ok: true, loggedIn: true, events: read.events || [], channels: {
        alpha: { live: true, watching: true, channelId: '111', balance: read.worker, balanceAt: read.at ?? Date.now() },
      } };
    },
    probe: async (_, wc) => {
      const read = reads[slot(wc)];
      const balance = read.broker;
      await read.holdProbe?.();
      return { loggedIn: true, balance, balanceStep: read.step, hasPointsButton: true, clicks: [] };
    },
    locate: ({ mode }, wc) => {
      const read = reads[slot(wc)];
      if (mode === 'opener') return { found: true, panelOpen: true };
      if (mode === 'reward') return { found: true, point: { x: 22, y: 33 }, title: 'PokeIdle +25% XP' };
      if (mode === 'confirm') {
        read.beforeClick?.();
        return { found: true, point: { x: 33, y: 44 } };
      }
      if (mode === 'result') read.afterClick?.();
      return { found: true, errorText: null };
    },
  });
  let config = { accounts: Object.fromEntries(slots.map(id => [id, {
    twitch: { enabled: true, autoRedeem, reservePoints, bonuses: ['xp'] },
  }])) };
  const player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);
  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow, WebContentsView: fake.WebContentsView, accountIds: slots,
    prepareSession: id => 'persist:' + id, getPlayer: () => player,
    getConfig: () => config, updateConfig: next => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: { workerBuilders: TEST_LITE_WORKER_BUILDERS, brokerOptions: { pollIntervalMs: 10, cooldownMs: 10 } },
  });
  t.after(() => farm.dispose());
  return {
    farm, reads, player,
    state: (id = 'main') => farm.getPublicState().accounts[id].twitch,
    clicks: (id = 'main') => fake.windows.filter(w => slot(w.webContents) === id)
      .flatMap(w => w.webContents.inputs).filter(e => e.type === 'mouseDown' && e.x === 33).length,
    tick: () => settleWithFakeTimers(t, farm.tick(), 250, 120),
    redeem: () => settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'), 250, 120),
  };
}

test('Lite compact balance cannot manufacture earnings or change a pending reward baseline', async t => {
  const { reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
  Object.assign(reads.main, { worker: 10360, broker: 10300, step: 100 });
  await tick();
  assert.equal((await redeem()).status, 'sent');
  assert.equal(state().pending.type, 'xp');
  assert.equal((await redeem()).status, 'busy');
  assert.equal(clicks(), 1);
  await tick();
  assert.equal(state().totals.earned, 0, 'the exact balance did not rise');
  reads.main.worker = 9370;
  t.mock.timers.tick(125_000);
  await tick();
  assert.equal(state().totals.redemptions, 1);
  assert.equal(state().totals.earned, 10);
  assert.equal(clicks(), 1);
});

test('Lite compact balance cannot increase spendable points or override the reserve', async t => {
  const { reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
  Object.assign(reads.main, { worker: 1520, broker: 1400, step: 100 });
  await tick();
  assert.deepEqual(await redeem(), { status: 'failed', detail: 'balance-uncertain' });
  assert.equal(clicks(), 0);
  assert.equal(state().knownBalances[0].balance, 1520);
  Object.assign(reads.main, { broker: 1520, step: 1 });
  await tick();
  assert.equal((await redeem()).status, 'sent');
  assert.equal(clicks(), 1);
});

test('Lite compact balance cannot round up a shortfall after the reserve changes', async t => {
  const { farm, reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
  Object.assign(reads.main, { worker: 1590, broker: 1600, step: 100 });
  reads.main.beforeClick = () => farm.setOptions('main', 'twitch', { reservePoints: 600 });
  await tick();
  assert.equal((await redeem()).status, 'not-enough');
  assert.equal(clicks(), 0);
  assert.equal(state().streams[0].balance, 1590);
  assert.equal(state().totals.earned, 0);
});

test('Lite manual redemption leaves the reserve intact and accepts its exact boundary', async t => {
  const { reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
  reads.main.worker = 1499;
  await tick();
  assert.equal(state().streams[0].affordable.xp, 0);
  assert.equal((await redeem()).status, 'not-enough');
  assert.equal(clicks(), 0);
  reads.main.worker = 1500;
  await tick();
  assert.equal((await redeem()).status, 'sent');
  assert.equal(clicks(), 1);
});

test('Lite broker balance overrides stale worker funds before auto confirmation', async t => {
  const { reads, tick, state, clicks } = rewardRaceFixture(t, { autoRedeem: true });
  reads.main.broker = 1499;
  await tick();
  assert.equal(clicks(), 0);
  assert.equal(state().pending, null);
  assert.equal(state().streams[0].balance, 1499);
  assert.equal(state().knownBalances[0].balance, 1499);
  reads.main.at = state().knownBalances[0].at - 1;
  await tick();
  assert.equal(state().streams[0].balance, 1499);
  assert.equal(clicks(), 0);
});

for (const patch of [{ reservePoints: 501 }, { autoRedeem: false }, { enabled: false }]) {
  test('Lite rechecks ' + Object.keys(patch)[0] + ' just before auto confirmation', async t => {
    const { farm, reads, tick, state, clicks } = rewardRaceFixture(t, { autoRedeem: true });
    reads.main.beforeClick = () => farm.setOptions('main', 'twitch', patch);
    await tick();
    assert.equal(clicks(), 0);
    assert.equal(state().pending, null);
    assert.equal(state().blockedUntil, null);
    assert.equal(farm.listWebContents().some(entry => entry.broker), false);
  });
}

test('Lite broker cannot overwrite a newer worker reading even when both jobs are active', async t => {
  const { farm, reads, tick, clicks, state } = rewardRaceFixture(t);
  await tick();
  const worker = Promise.withResolvers();
  const polling = Promise.withResolvers();
  const broker = Promise.withResolvers();
  const probing = Promise.withResolvers();
  reads.main.holdWorker = () => { polling.resolve(); return worker.promise; };
  reads.main.holdProbe = () => { probing.resolve(); return broker.promise; };
  const update = farm.tick();
  await polling.promise;
  const job = farm.redeemNow('main', 'twitch', 'xp');
  await probing.promise;
  t.mock.timers.tick(100);
  reads.main.worker = 1490;
  worker.resolve();
  await update;
  broker.resolve();
  assert.equal((await settleWithFakeTimers(t, job)).status, 'not-enough');
  assert.equal(state().knownBalances[0].balance, 1490);
  assert.equal(state().streams[0].balance, 1490);
  assert.equal(clicks(), 0);
});

for (const manual of [true, false]) {
  test('Lite rechecks the linked account before a ' + (manual ? 'manual' : 'planned') + ' reward', async t => {
    const { reads, player, tick, redeem, state, clicks } = rewardRaceFixture(t, { autoRedeem: !manual });
    reads.main.beforeClick = () => { player.twitch = { ...player.twitch, login: 'replacement' }; };
    await tick();
    if (manual) await redeem();
    assert.equal(clicks(), 0);
    assert.equal(state().pending, null);
    assert.equal(state().blockedUntil, null);
  });
}

test('Lite discards a late broker balance after cancellation and worker restart', async t => {
  const { farm, reads, tick, state, clicks } = rewardRaceFixture(t);
  await tick();
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  reads.main.holdProbe = () => { started.resolve(); return held.promise; };
  const job = farm.redeemNow('main', 'twitch', 'xp');
  await started.promise;
  farm.hibernateSlot('main');
  assert.equal((await job).status, 'aborted');
  reads.main.worker = 490;
  await tick();
  t.mock.timers.tick(1);
  held.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clicks(), 0);
  assert.equal(state().streams[0].balance, 490);
  assert.equal(state().knownBalances[0].balance, 490);
});

test('Lite ignores a delayed points event with no channel balance', async t => {
  const { reads, tick, state } = rewardRaceFixture(t);
  await tick();
  reads.main.worker = null;
  reads.main.events = [{ kind: 'points-earned', channel: 'alpha', balance: 1100, at: Date.now() - 10 }];
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(state().streams[0].balance, 1500);
  reads.main.events.push({ kind: 'points-earned', channel: 'alpha', balance: 1520, at: Date.now() });
  reads.main.events.reverse();
  await tick();
  assert.equal(state().streams[0].balance, 1520);
  assert.equal(state().totals.earned, 20);
});

test('Lite confirmed spend cannot reuse the same points while waiting for the balance drop', async t => {
  const { farm, reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
  await tick();
  assert.equal((await redeem()).status, 'sent');
  farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'alpha' }]);
  reads.main.worker = 1510;
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(state().streams[0].affordable.xp, 0);
  assert.equal((await redeem()).status, 'not-enough');
  assert.equal(clicks(), 1);
  reads.main.worker = 520;
  await tick();
  assert.equal(state().totals.earned, 20, 'ten points on each side of the debit');
  assert.equal(state().streams[0].earned, 20);
  reads.main.worker = reads.main.broker = 1500;
  await tick();
  assert.equal((await redeem()).status, 'sent');
  assert.equal(clicks(), 2);
});

test('Lite pending reward ignores other channels and a duplicate event during the next purchase', async t => {
  const { farm, reads, tick, redeem, state } = rewardRaceFixture(t);
  reads.main.worker = reads.main.broker = 2500;
  await tick();
  await redeem();
  const event = { k: 'twitchBonus', tipo: 'xp', canal: 'alpha', ate: Date.now() + 3_600_000 };
  farm.handleGameEvents('main', [{ ...event, canal: 'beta' }, { k: 'twitchRecusa', tipo: 'shiny' }]);
  assert.equal(state().pending?.type, 'xp');
  farm.handleGameEvents('main', [event]);
  reads.main.worker = reads.main.broker = 1500;
  await tick();
  assert.equal((await redeem()).status, 'sent');
  farm.handleGameEvents('main', [event]);
  assert.equal(state().pending?.type, 'xp');
  assert.equal(state().totals.redemptions, 1);
  farm.handleGameEvents('main', [{ ...event, ate: event.ate + 3_600_000 }]);
  assert.equal(state().pending, null);
  assert.equal(state().totals.redemptions, 2);
});

for (const both of [false, true]) {
  test('Lite pending reward accounts for ' + (both ? 'a combined debit' : 'an earlier debit alone'), async t => {
    const { farm, reads, tick, redeem, state, clicks } = rewardRaceFixture(t);
    reads.main.worker = reads.main.broker = 2500;
    await tick();
    assert.equal((await redeem()).status, 'sent');
    farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'alpha' }]);
    // Both purchases fit, but the platform has not shown the first debit yet.
    assert.equal((await redeem()).status, 'sent');
    assert.equal(clicks(), 2);
    reads.main.worker = both ? 510 : 1510;
    t.mock.timers.tick(125_000);
    await tick();
    assert.equal(state().totals.redemptions, both ? 2 : 1);
    assert.equal(state().totals.earned, 10);
    if (both) {
      reads.main.worker = 1500;
      await tick();
      assert.equal(state().streams[0].affordable.xp, 1, 'neither debit is counted twice');
    } else {
      assert.equal(state().lastFailure?.detail, 'unconfirmed');
    }
  });
}

test('Lite cancellation after submission settles one reward using the final broker balance for that account', async t => {
  const { farm, reads, state, clicks, tick, redeem } = rewardRaceFixture(t, { slots: ['main', 'farm-1'] });
  reads.main.broker = 1700;
  reads.main.afterClick = () => farm.hibernateSlot('main');
  await tick();
  assert.equal((await redeem()).status, 'sent');
  const submitted = state().pending.at;
  assert.equal((await redeem()).status, 'busy');
  assert.equal(clicks(), 1);
  reads.main.worker = 710;
  reads.main.at = submitted + 100;
  reads['farm-1'].worker = 1520;
  t.mock.timers.tick(125_000);
  await tick();
  assert.equal(state().redemptions[0]?.how, 'balance');
  farm.handleGameEvents('main', [{ k: 'twitchBonus', tipo: 'xp', canal: 'alpha' }]);
  assert.equal(state().totals.redemptions, 1);
  assert.equal(state().totals.earned, 210, '200 before submission plus 10 with the drop');
  assert.equal(state('farm-1').totals.redemptions, 0);
  assert.equal(state('farm-1').totals.earned, 20);
  assert.equal(clicks('farm-1'), 0);
});

test('createStreamFarm Lite mode coalesces same-channel integrity-gated chest + auto-redeem in the same tick into 1 broker window',
  t => checkCoalescedReward(t, false));

test('Lite rejects a delayed pre-click balance as confirmation for a later reward',
  t => checkCoalescedReward(t, true));

async function checkCoalescedReward(t, preClick) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 92_000_000 });
  let pendingClaimId = 'claim-coalesce-1';
  let workerBalance = 1500;
  let workerBalanceAt;
  const observedProbeAutoplay = [];

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'viewer_ash',
      channels: {
        alpha: {
          live: true,
          watching: true,
          channelId: '111',
          broadcastId: 'b1',
          balance: workerBalance,
          balanceAt: workerBalanceAt ?? Date.now(),
          availableClaimId: pendingClaimId,
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
        },
      },
      events: [],
    }),
    liteClaim: () => {
      pendingClaimId = null;
      return { ok: false, gated: true, detail: 'integrity-required' };
    },
    probe: (opts) => {
      observedProbeAutoplay.push(opts.autoplay);
      return {
        loggedIn: true,
        balance: 1550,
        hasPointsButton: true,
        clicks: [{ x: 10, y: 20, reason: 'chest' }],
      };
    },
    locate: (opts) => {
      if (opts.mode === 'opener') return { found: true, point: { x: 11, y: 22 }, panelOpen: false };
      if (opts.mode === 'reward') return { found: true, point: { x: 22, y: 33 }, title: 'PokeIdle +25% XP', items: [] };
      if (opts.mode === 'confirm') return { found: true, point: { x: 33, y: 44 } };
      return { found: true, errorText: null };
    },
  });

  let config = {
    accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: true, bonuses: ['xp'] } } },
  };
  const player = sampleTwitchPlayer([{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true }]);

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 50, maxOpenMs: 25_000 },
    },
  });

  await settleWithFakeTimers(t, farm.tick(), 250, 120);

  const state = farm.getPublicState();
  const tw = state.accounts.main.twitch;
  const brokerWindows = fake.windows.filter((w) => w.options.width === 960);
  assert.equal(brokerWindows.length, 1, 'chest claim and auto-redeem on alpha coalesced into a SINGLE broker window');
  assert.equal(brokerWindows[0].isDestroyed(), true, 'coalesced broker window destroyed after both actions finished');
  assert.equal(tw.streams[0].chests, 1, 'chest claim succeeded');
  assert.equal(tw.totals.chests, 1);
  assert.equal(tw.pending?.type, 'xp', 'auto-redeem succeeded in the same window');
  assert.ok(state.log.some((e) => e.code === 'broker-chest'));
  assert.ok(state.log.some((e) => e.code === 'broker-redeem'));
  assert.ok(state.log.some((e) => e.code === 'chest'));
  assert.ok(observedProbeAutoplay.length >= 2);
  assert.ok(observedProbeAutoplay.every((flag) => flag === false), 'brokerOnly probes disable autoplay');
  // Only a reading taken after submission can corroborate this reward.
  workerBalance = 570;
  if (preClick) workerBalanceAt = tw.pending.at - 1;
  t.mock.timers.tick(5 * 60_000);
  await settleWithFakeTimers(t, farm.tick());
  const settled = farm.getPublicState().accounts.main.twitch;
  farm.dispose();
  assert.equal(settled.pending, null);
  if (preClick) {
    assert.equal(settled.totals.redemptions, 0);
    assert.equal(settled.lastFailure?.detail, 'unconfirmed');
  } else {
    assert.equal(settled.redemptions[0].how, 'balance');
    assert.equal(settled.totals.redemptions, 1);
    assert.ok(settled.streams[0].ptsPerHour > 0, 'include points earned before the observed drop');
  }
}

// ============================================================================
// 9. brokerOnly Mode, Per-WebContents HLS Segment Blocking & Window Preferences
// ============================================================================

function matchesCdpWildcardPattern(url, pattern) {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') regex += '.*';
    else if (ch === '?') regex += '.';
    else regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  regex += '$';
  return new RegExp(regex).test(url);
}

test('brokerOnly mode blocks only verified HLS media segments per-webContents (including Web Workers), disables autoplay, uses hidden paintWhenInitiallyHidden non-offscreen window, and leaves non-broker windows & Kasada/GQL/Kick/manifests untouched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 93_000_000 });

  // 1. Verify exact CDP URL pattern matching against live Twitch & Kick URLs.
  const mustBlockMediaUrls = [
    'https://f3c469a86b72.j.cloudfront.hls.ttvnw.net/v1/segment/CpsF12345.ts',
    'https://video-edge-abc.sao01.abs.hls.ttvnw.net/v1/segment/chunk.m4s?sig=1',
    'https://video-edge-abc.sao01.abs.hls.ttvnw.net/v1/segment/video.cmfv',
    'https://video-edge-abc.sao01.abs.hls.ttvnw.net/v1/segment/audio.cmfa',
    'https://7a85f4.rufio.hls.live-video.net/v1/segment/seg123.ts',
    'https://fa723fc1b171.9d777d9c8578.j.cloudfront.hls.live-video.net/v1/segment/seg.ts?tok=1',
    'https://abc.hls.live-video.net/v1/segment/chunk.m4s',
    'https://abc.hls.live-video.net/v1/segment/video.cmfv',
    'https://abc.hls.live-video.net/v1/segment/audio.cmfa',
  ];
  for (const url of mustBlockMediaUrls) {
    assert.equal(
      BROKER_BLOCKED_MEDIA_URLS.some((p) => matchesCdpWildcardPattern(url, p)),
      true,
      `expected brokerOnly media pattern to block ${url}`,
    );
    assert.equal(
      STREAM_BLOCKED_URLS.some((p) => matchesCdpWildcardPattern(url, p)),
      false,
      `Browser-mode STREAM_BLOCKED_URLS must NOT block media segment ${url}`,
    );
  }

  const mustAllowUrls = [
    // Kasada / integrity
    'https://k.twitchcdn.net/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3/ips.js',
    'https://gql.twitch.tv/integrity',
    'https://kick.com/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3/fp',
    'https://kick.com/149e9513-01fa-4fb0-aad4-566afd725d1b/2d206a39-8ed7-437e-a3be-862e0f06eea3/tl',
    // Twitch GQL / Hermes / static assets
    'https://gql.twitch.tv/gql',
    'https://static.twitchcdn.net/assets/core-abc123.js',
    'https://static.twitchcdn.net/assets/styles.css',
    // Kick REST API / WS / static assets
    'https://kick.com/api/v2/channels/rodil/rewards/123/redeem',
    'https://kick.com/api/v2/channels/rodil/points',
    'https://websockets.kick.com/viewer/v1/token',
    'https://kick.com/_next/static/chunks/app.js',
    // HLS manifests (.m3u8) on both platforms
    'https://usher.ttvnw.net/api/v2/channel/hls/alpha.m3u8?sig=1',
    'https://abc.playlist.ttvnw.net/v1/playlist/160p30.m3u8',
    'https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/us-west-2.123.channel.m3u8',
    'https://abc.playlist.live-video.net/v1/playlist/160p.m3u8',
  ];
  const combinedBrokerPatterns = [...STREAM_BLOCKED_URLS, ...BROKER_BLOCKED_MEDIA_URLS];
  for (const url of mustAllowUrls) {
    assert.equal(
      combinedBrokerPatterns.some((p) => matchesCdpWildcardPattern(url, p)),
      false,
      `brokerOnly patterns must NEVER block ${url}`,
    );
  }

  // 2. End-to-end session isolation: same slot 'main' (shared partition persist:pokeidle-main)
  //    runs Lite Twitch (opens brokerOnly window), migrated Kick, and openViewer.
  const autoplayByUrl = new Map();
  let workerEventDispatched = false;
  let kickVideoTime = 0;

  const fake = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'viewer_ash',
      channels: {
        alpha: {
          live: true,
          watching: true,
          channelId: '111',
          broadcastId: 'b1',
          balance: 1500,
          balanceAt: Date.now(),
          heartbeats: 2,
          lastHeartbeatAt: Date.now(),
        },
      },
      events: [],
    }),
    probe: async (opts, wc) => {
      const url = wc.urls.at(-1) || '';
      autoplayByUrl.set(url, opts.autoplay);
      if (url.includes('twitch.tv/alpha') && !workerEventDispatched) {
        workerEventDispatched = true;
        // Simulate Twitch's dedicated HLS Web Worker attaching while broker window is open.
        wc.handlers['dom-ready']?.();
        await wc.debuggerListeners.message?.({}, 'Target.attachedToTarget', {
          sessionId: 'hls-worker-sid-1',
          targetInfo: { type: 'worker', url: 'blob:https://www.twitch.tv/hls-worker' },
          waitingForDebugger: true,
        });
      }
      if (url.includes('kick.com')) {
        kickVideoTime += 20;
        return {
          video: { width: 284, height: 160, paused: false, currentTime: kickVideoTime, readyState: 4 },
          loggedIn: true,
          balance: 500,
          clicks: [],
        };
      }
      return { loggedIn: true, balance: 1500, hasPointsButton: true, clicks: [] };
    },
    locate: (opts) => {
      if (opts.mode === 'opener') return { found: true, point: { x: 10, y: 10 }, panelOpen: false };
      if (opts.mode === 'reward') return { found: true, point: { x: 20, y: 20 }, title: 'PokeIdle XP', items: [] };
      if (opts.mode === 'confirm') return { found: true, point: { x: 30, y: 30 } };
      return { found: true, errorText: null };
    },
  });

  let config = {
    accounts: {
      main: {
        twitch: { enabled: true, mode: 'lite', autoRedeem: false },
        kick: { enabled: true, mode: 'browser', autoRedeem: false },
      },
    },
  };
  const player = {
    twitch: {
      vinculado: true,
      login: 'viewer_ash',
      pct: 25,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 1000 }],
      bonus: { xp: 0 },
      oficiais: [{ login: 'alpha', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 100 }],
    },
    kick: {
      vinculado: true,
      login: 'viewer_kick',
      pct: 15,
      minutos: 60,
      recompensas: [{ tipo: 'xp', custo: 200 }],
      bonus: { xp: 0 },
      oficiais: [{ slug: 'kick_live', nome: 'KickLive', aoVivo: true, ativo: true, espectadores: 80 }],
    },
  };

  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  await settleWithFakeTimers(t, farm.tick(), 100, 60);
  farm.openViewer('main', 'twitch');
  const redeemRes = await settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'), 250, 100);
  assert.deepEqual(redeemRes, { status: 'sent' });

  const brokerWin = fake.windows.find((w) => w.webContents.urls.includes('https://www.twitch.tv/alpha'));
  const browserKickWin = fake.windows.find((w) => w.webContents.urls.includes('https://kick.com/kick_live'));
  const originHostWin = fake.windows.find((w) => w.options.width === 64);
  const viewerObj = farm.getViewer();

  assert.ok(brokerWin, 'brokerOnly window was created for Twitch redemption');
  assert.equal(browserKickWin, undefined, 'legacy Kick preferences never create a player');
  assert.ok(originHostWin, 'OriginHost window exists in the same slot');
  assert.ok(viewerObj, 'openViewer exists in the same slot');

  // Broker window preferences & lifecycle:
  assert.equal(brokerWin.options.show, false);
  assert.equal(brokerWin.options.skipTaskbar, true);
  assert.equal(brokerWin.options.paintWhenInitiallyHidden, true);
  assert.equal(brokerWin.options.webPreferences.partition, 'persist:pokeidle-main');
  assert.equal(brokerWin.options.webPreferences.offscreen, false);
  assert.equal(brokerWin.options.webPreferences.backgroundThrottling, false);
  assert.equal(brokerWin.options.webPreferences.autoplayPolicy, 'document-user-activation-required');
  assert.equal(brokerWin.options.webPreferences.sandbox, true);
  assert.equal(brokerWin.options.webPreferences.contextIsolation, true);
  assert.equal(brokerWin.options.webPreferences.nodeIntegration, false);
  assert.equal(brokerWin.webContents.muted, true);
  assert.equal(brokerWin.webContents.setFrameRateCalls, 0, 'OSR-only setFrameRate not called when offscreen: false');
  assert.equal(brokerWin.webContents.localStorageWrites.length, 0, 'brokerOnly skips video-quality localStorage write');
  assert.equal(autoplayByUrl.get('https://www.twitch.tv/alpha'), false, 'brokerOnly probe passes autoplay: false');
  assert.equal(brokerWin.isDestroyed(), true);
  assert.equal(brokerWin.webContents.debugger.attached, false, 'debugger detached cleanly on close');

  // Broker CDP commands: auto-attach enabled, main + worker targets block HLS segments, NO Fetch.enable.
  const brokerAutoAttach = brokerWin.webContents.debuggerCommands.find((c) => c.method === 'Target.setAutoAttach');
  assert.deepEqual(brokerAutoAttach?.params, {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  const brokerMainBlock = brokerWin.webContents.debuggerCommands.find(
    (c) => c.method === 'Network.setBlockedURLs' && !c.sessionId,
  );
  assert.deepEqual(brokerMainBlock?.params?.urls, [...STREAM_BLOCKED_URLS, ...BROKER_BLOCKED_MEDIA_URLS]);
  const brokerWorkerBlock = brokerWin.webContents.debuggerCommands.find(
    (c) => c.method === 'Network.setBlockedURLs' && c.sessionId === 'hls-worker-sid-1',
  );
  assert.deepEqual(brokerWorkerBlock?.params?.urls, [...STREAM_BLOCKED_URLS, ...BROKER_BLOCKED_MEDIA_URLS]);
  assert.equal(
    brokerWin.webContents.debuggerCommands.some(
      (c) => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'hls-worker-sid-1',
    ),
    true,
    'resumes worker if waitingForDebugger was set',
  );
  assert.equal(
    brokerWin.webContents.debuggerCommands.some((c) => c.method === 'Fetch.enable'),
    false,
    'brokerOnly leaves .m3u8 manifests untouched without Fetch.enable',
  );

  for (const worker of fake.windows.filter(w => w.options.width === 64)) {
    assert.equal(worker.webContents.debuggerCommands.some(c => c.method === 'Network.setBlockedURLs'), false);
  }

  // openViewer in the SAME slot partition has no debugger/blocking attached!
  assert.equal(viewerObj.view.options.webPreferences.partition, 'persist:pokeidle-main');
  assert.equal(viewerObj.view.webContents.debugger.attached, false);
  assert.equal(viewerObj.view.webContents.debuggerCommands.length, 0);

  farm.dispose();

  // 3. Broker window preferences remain configurable via liteOptions.brokerWindowOptions.
  const fake2 = createHybridFakeElectron({
    liteSync: () => ({
      ok: true,
      loggedIn: true,
      login: 'viewer_ash',
      channels: {
        alpha: { live: true, watching: true, channelId: '111', balance: 1500, balanceAt: Date.now(), heartbeats: 2 },
      },
      events: [],
    }),
    probe: () => ({ loggedIn: true, balance: 1500, hasPointsButton: true, clicks: [] }),
    locate: (opts) => {
      if (opts.mode === 'opener') return { found: true, point: { x: 10, y: 10 }, panelOpen: false };
      if (opts.mode === 'reward') return { found: true, point: { x: 20, y: 20 }, title: 'PokeIdle XP', items: [] };
      if (opts.mode === 'confirm') return { found: true, point: { x: 30, y: 30 } };
      return { found: true, errorText: null };
    },
  });
  let config2 = { accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: false } } } };
  const farm2 = createStreamFarm({
    BrowserWindow: fake2.BrowserWindow,
    WebContentsView: fake2.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config2,
    updateConfig: (next) => { config2 = next; },
    logger: { info() {}, warn() {} },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
      brokerWindowOptions: { offscreen: true, paintWhenInitiallyHidden: false, focusable: false },
    },
  });
  await settleWithFakeTimers(t, farm2.tick(), 100, 60);
  const res2 = await settleWithFakeTimers(t, farm2.redeemNow('main', 'twitch', 'xp'), 250, 100);
  assert.deepEqual(res2, { status: 'sent' });
  const customBrokerWin = fake2.windows.find((w) => w.webContents.urls.includes('https://www.twitch.tv/alpha'));
  assert.equal(customBrokerWin.options.webPreferences.offscreen, true);
  assert.equal(customBrokerWin.options.paintWhenInitiallyHidden, false);
  assert.equal(customBrokerWin.options.focusable, false);
  assert.equal(customBrokerWin.options.webPreferences.autoplayPolicy, 'document-user-activation-required');
  assert.equal(customBrokerWin.webContents.fps, 15);
  farm2.dispose();
});

test('RedemptionBroker default readiness and chest timeouts tolerate 22s Twitch brokerOnly mount latency inside maxOpenMs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  let openedAt = 0;
  let redeemCalled = false;
  let chestClicked = false;
  const broker = createRedemptionBroker({
    openChannelWindow: () => {
      openedAt = Date.now();
      return { id: 1, win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } };
    },
    probeChannelWindow: () => {
      const elapsed = Date.now() - openedAt;
      if (elapsed < 22_000) {
        return { loggedIn: true, hasPointsButton: false, balance: null, clicks: [] };
      }
      return {
        loggedIn: true,
        hasPointsButton: true,
        balance: chestClicked ? 1450 : 1400,
        clicks: chestClicked ? [] : [{ x: 640, y: 400, reason: 'chest' }],
      };
    },
    runRedeemSteps: () => {
      redeemCalled = true;
      return { ok: true, title: 'Bônus +15% XP PokeIdle' };
    },
    clickPoint: (_stream, pt) => {
      if (pt?.reason === 'chest') chestClicked = true;
    },
    destroyChannelWindow: () => {},
    logger: { info() {}, warn() {} },
    // Keep defaults for maxOpenMs (45s), readinessTimeoutMs (26s), and CHEST_FIND_TIMEOUT_MS (28s).
  });

  const redeemPromise = broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'clovaobengala',
    plan: { type: 'xp', login: 'clovaobengala', cost: 300 },
  });
  const redeemRes = await settleWithFakeTimers(t, redeemPromise, 1_000, 40);
  assert.equal(redeemCalled, true);
  assert.equal(redeemRes.ok, true);

  const chestPromise = broker.claimChest({
    slotId: 'farm-1',
    platform: 'twitch',
    login: 'clovaobengala',
  });
  const chestRes = await settleWithFakeTimers(t, chestPromise, 1_000, 40);
  assert.equal(chestClicked, true);
  assert.deepEqual(chestRes, { ok: true, balance: 1450 });

  broker.dispose();
});
