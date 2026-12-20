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
const { createRedemptionBroker } = require('../electron/stream-farm/lite/redemption-broker');
const {
  HISTORY_FILE,
  SAMPLE_INTERVAL_MS,
  RETENTION_MS,
  MAX_CHANNELS_PER_PLATFORM,
  COUNTED_WARMUP_MS,
  RATE_DROP_FALLBACK_MS,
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
const { createStreamFarm, KICK_BROKER_VIEWPORT } = require('../electron/stream-farm/manager');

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

test('RedemptionBroker clicks gate/consent targets, aborts on signed-out, enforces maxOpenMs deadline, and always destroys windows', async () => {
  const clickedReasons = [];
  let destroyedCount = 0;
  let mode = 'gates-then-signed-out';
  let probeCalls = 0;

  const broker = createRedemptionBroker({
    pollIntervalMs: 5,
    cooldownMs: 2,
    maxOpenMs: 1_500,
    readinessTimeoutMs: 1_000,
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
        await new Promise((r) => setTimeout(r, 2_000));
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
  const signedOutRes = await broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'xp', login: 'alpha', cost: 500 },
  });
  assert.deepEqual(signedOutRes, { ok: false, detail: 'signed-out' });
  assert.deepEqual(clickedReasons, ['gate', 'consent']);
  assert.equal(destroyedCount, 1);

  // 2. Enforces maxOpenMs hard deadline when probe/redeem hangs and still destroys the window.
  mode = 'hang';
  const timeoutRes = await broker.claimChest({ slotId: 'main', platform: 'twitch', login: 'alpha' });
  assert.equal(timeoutRes.ok, false);
  assert.equal(destroyedCount, 2);

  // 3. Destroys window even when runRedeemSteps throws.
  mode = 'throw';
  const errRes = await broker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'alpha',
    plan: { type: 'xp', login: 'alpha', cost: 500 },
  });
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
    history.shouldTriggerRateDropFallback(
      'main',
      'twitch',
      [{ login: 'stagnant_a', live: true, watchingSince: flatStart }],
      { now: flatStart + 20 * 60_000 },
    ),
    false,
  );
  assert.equal(
    history.shouldTriggerRateDropFallback(
      'main',
      'twitch',
      [
        { login: 'stagnant_a', live: true, watchingSince: flatStart },
        { login: 'stagnant_b', live: true, watchingSince: flatStart },
      ],
      { now: flatStart + RATE_DROP_FALLBACK_MS },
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
  assert.equal(effectiveChannelBudget({ mode: 'browser', maxStreams: 0, concurrencyCap: 2 }, 'twitch'), Infinity);
  assert.equal(effectiveChannelBudget({ mode: 'browser', maxStreams: 3, concurrencyCap: 2 }, 'twitch'), 3);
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
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        detach: () => { this.debugger.attached = false; },
        on: (event, handler) => { this.debuggerListeners[event] = handler; },
        removeAllListeners: () => { this.debuggerListeners = {}; },
        sendCommand: async () => ({}),
      };
    }
    isDestroyed() { return this.destroyed; }
    setFrameRate(fps) { this.fps = fps; }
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
      if (trimmed.startsWith('try{localStorage')) return null;
      const options = JSON.parse(trimmed.slice(trimmed.lastIndexOf(')(') + 2, -1));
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

test('Browser mode retargetStream resets per-channel stream.earned and stream.chests while preserving lifetime totals', async () => {
  let now = 1_000_000;
  let videoTime = 0;
  const channelBalances = { alpha: 100, beta: 300 };
  let giveChest = true;

  const fake = createHybridFakeElectron({
    probe: (_opts, wc) => {
      videoTime += 20;
      const url = wc.urls.at(-1) || '';
      const login = url.endsWith('/beta') ? 'beta' : 'alpha';
      return {
        video: { width: 284, height: 160, paused: false, currentTime: videoTime, readyState: 4 },
        loggedIn: true,
        balance: channelBalances[login],
        clicks: giveChest ? [{ x: 12, y: 18, reason: 'chest' }] : [],
      };
    },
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

  // Alpha goes offline, Beta comes online -> single player window retargets to Beta.
  player = sampleTwitchPlayer([
    { login: 'alpha', nome: 'Alpha', aoVivo: false, ativo: true },
    { login: 'beta', nome: 'Beta', aoVivo: true, ativo: true },
  ]);
  now += 20_000;
  await farm.tick();

  assert.equal(fake.windows.length, 1, 'reused same BrowserWindow via retargetStream');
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

test('createStreamFarm defaults to Lite mode, switches cleanly to Browser mode and back to Lite mode (concurrencyCap: 2, limited, ptsPerHour, counted)', async () => {
  let now = 10_000_000;
  let videoTime = 0;
  const liteBalances = { a1: 400, a2: 300, a3: 200, a4: 100 };

  const fake = createHybridFakeElectron({
    probe: () => {
      videoTime += 20;
      return {
        video: { width: 284, height: 160, paused: false, currentTime: videoTime, readyState: 4 },
        loggedIn: true,
        balance: 100,
        clicks: [],
      };
    },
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

  // Switch to Browser mode: tears down Lite worker and opens 4 full-page 960x540 offscreen windows (3 + 1 staggered).
  farm.setOptions('main', 'twitch', { enabled: true, mode: 'browser' });
  await farm.tick();
  await farm.tick();
  assert.equal(liteHostWindowsInitial.every((w) => w.isDestroyed()), true, 'Lite origin-host window destroyed');
  state = farm.getPublicState();
  assert.equal(state.accounts.main.twitch.mode, 'browser');
  assert.equal(state.accounts.main.twitch.streams.length, 4);
  const fullWindowsBefore = fake.windows.filter((w) => w.options.width === 960 && !w.isDestroyed());
  assert.equal(fullWindowsBefore.length, 4);

  // Switch back to Lite mode: destroys all 4 full-page windows, logs lite-enabled, enforces concurrencyCap: 2.
  farm.setOptions('main', 'twitch', { enabled: true, mode: 'lite' });
  await farm.tick();

  assert.equal(fullWindowsBefore.every((w) => w.isDestroyed()), true, 'all full-page browser windows destroyed');
  const liteHostWindows = fake.windows.filter((w) => w.options.width === 64 && !w.isDestroyed());
  assert.equal(liteHostWindows.length, 1, 'only 1 tiny 64x64 origin-host window open');

  state = farm.getPublicState();
  tw = state.accounts.main.twitch;
  assert.equal(tw.mode, 'lite');
  assert.equal(tw.prefs.concurrencyCap, 2);
  assert.equal(tw.streams.length, 2, 'watching 2 of 4 live partner channels');
  assert.equal(tw.liveChannels.length, 4);
  assert.equal(tw.liveChannels.filter((c) => c.watched).length, 2);
  assert.ok(state.log.some((entry) => entry.code === 'lite-enabled'));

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

test('Lite mode auto-falls back to Browser mode on challenge, 25m rate-drop, and 4th worker crash, and reloadStreams clears fallbackReason', async () => {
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

  // 1. Challenge fallback -> Browser mode -> reloadStreams clears fallbackReason.
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');

  simulateChallenge = true;
  now += 20_000;
  await farm.tick();
  let tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.fallbackReason, 'challenge');
  assert.equal(tw.mode, 'browser');
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'lite-fallback' && e.params.reason === 'challenge'));

  // Next tick opens Browser-mode 960x540 window.
  await farm.tick();
  assert.equal(fake.windows.some((w) => w.options.width === 960 && !w.isDestroyed()), true);

  // reloadStreams clears fallbackReason and restores Lite mode.
  simulateChallenge = false;
  farm.reloadStreams('main', 'twitch');
  assert.equal(farm.getPublicState().accounts.main.twitch.fallbackReason, null);
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');
  await farm.tick();
  assert.equal(fake.windows.some((w) => w.options.width === 960 && !w.isDestroyed()), false);

  // 2. Rate-drop fallback after 25+ minutes of 0 points on all live watched channels.
  const rateWatchStart = now;
  for (let min = 5; min <= 20; min += 5) {
    now = rateWatchStart + min * 60_000;
    await farm.tick();
  }
  assert.equal(farm.getPublicState().accounts.main.twitch.fallbackReason, null, 'no fallback at 20m');

  now = rateWatchStart + RATE_DROP_FALLBACK_MS; // 25m with 0 points earned
  await farm.tick();
  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.fallbackReason, 'rate-drop');
  assert.equal(tw.mode, 'browser');
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'lite-fallback' && e.params.reason === 'rate-drop'));

  // Clear fallbackReason via reloadStreams and resume Lite mode.
  balanceAlpha = 520;
  now += 60_000;
  farm.reloadStreams('main', 'twitch');
  await farm.tick();
  assert.equal(farm.getPublicState().accounts.main.twitch.mode, 'lite');
  assert.equal(farm.getPublicState().accounts.main.twitch.fallbackReason, null);

  // 3. 4th worker crash within 10 minutes triggers worker-crashed fallback to Browser mode.
  const backoffs = [5_000, 15_000, 45_000];
  for (let i = 0; i < 3; i += 1) {
    const hostWin = fake.windows.find((w) => w.options.width === 64 && !w.isDestroyed());
    assert.ok(hostWin);
    hostWin.webContents.handlers['render-process-gone']({}, { reason: 'crashed' });
    assert.equal(farm.getPublicState().accounts.main.twitch.fallbackReason, null);
    now += backoffs[i] + 100;
    await farm.tick();
  }
  const fourthHostWin = fake.windows.find((w) => w.options.width === 64 && !w.isDestroyed());
  assert.ok(fourthHostWin);
  fourthHostWin.webContents.handlers['render-process-gone']({}, { reason: 'crashed-4th' });

  tw = farm.getPublicState().accounts.main.twitch;
  assert.equal(tw.fallbackReason, 'worker-crashed');
  assert.equal(tw.mode, 'browser');
  assert.ok(farm.getPublicState().log.some((e) => e.code === 'lite-fallback' && e.params.reason === 'worker-crashed'));

  await farm.tick();
  assert.equal(fake.windows.some((w) => w.options.width === 960 && !w.isDestroyed()), true);

  farm.reloadStreams('main', 'twitch');
  assert.equal(farm.getPublicState().accounts.main.twitch.fallbackReason, null);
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

test('classifyPopups detects known consent, FTUE and security blockers without generic overlays', () => {
  const { buildProbeScript } = require('../electron/stream-farm/page-scripts');
  // The probe script serializes classifyPopups into a string; verify it contains the key selectors.
  const script = buildProbeScript({ platform: 'twitch', hideChat: true, autoplay: true });
  assert.ok(script.includes('blockingPopups'), 'probe script includes blockingPopups field');
  assert.ok(script.includes('classifyPopups'), 'probe script includes classifyPopups function');
  // Verify cookie-consent selectors
  assert.ok(script.includes('onetrust') || script.includes('cookie-consent'), 'includes cookie consent selectors');
  // Verify security selectors
  assert.ok(script.includes('security-check') || script.includes('challenge'), 'includes security selectors');
  // Verify FTUE/welcome selectors
  assert.ok(script.includes('ftue') || script.includes('welcome'), 'includes FTUE/welcome selectors');
  // Verify safeToDismiss is set to false for security
  assert.ok(script.includes('safeToDismiss = false'), 'security popups are marked unsafe');
  assert.ok(!script.includes('bonus-claim-overlay'), 'Twitch bonus claims are not treated as dismissible popups');
  assert.ok(!script.includes('channel-points-receipt-display'), 'Twitch chest receipts are not treated as dismissible popups');
  assert.ok(!script.includes('unknown-overlay'), 'generic page overlays are ignored');
});

test('redeem only reports a popup when it prevents opening the rewards panel', async () => {
  const { createRedemptionBroker } = require('../electron/stream-farm/lite/redemption-broker');

  // --- safe popup path: probe returns a cookie-consent with dismiss candidates,
  //     then a clean probe on the next round. redeem() should succeed.
  let probeRound = 0;
  const safeClicks = [];
  const safeBroker = createRedemptionBroker({
    openChannelWindow: () => ({
      win: { isDestroyed: () => false },
      wc: { isDestroyed: () => false },
    }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => {
      probeRound += 1;
      if (probeRound === 1) {
        return {
          loggedIn: true,
          balance: 500,
          hasPointsButton: true,
          clicks: [],
          blockingPopups: [
            {
              type: 'cookie-consent',
              safeToDismiss: true,
              description: 'Cookie consent',
              dismissCandidates: [{ x: 10, y: 20 }],
            },
          ],
        };
      }
      return { loggedIn: true, balance: 500, hasPointsButton: true, clicks: [], blockingPopups: [] };
    },
    runRedeemSteps: () => ({ ok: true, title: 'Test Reward' }),
    clickPoint: (stream, pt) => { safeClicks.push(pt); },
    logger: { warn() {} },
    pollIntervalMs: 10,
    cooldownMs: 5,
    maxOpenMs: 25_000,
  });

  const safeOutcome = await safeBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'user',
    name: 'User',
    plan: { type: 'xp', login: 'user', cost: 100 },
  });
  assert.equal(safeOutcome.ok, true, 'redeem succeeds after safe popup dismissed');
  assert.ok(safeClicks.some((pt) => pt.x === 10 && pt.y === 20), 'clicked the cookie-consent close button');

  // --- unsafe popup path: every probe returns a security challenge with no dismiss candidates.
  const unsafeClicks = [];
  const unsafeBroker = createRedemptionBroker({
    openChannelWindow: () => ({
      win: { isDestroyed: () => false },
      wc: { isDestroyed: () => false },
    }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => ({
      loggedIn: true,
      balance: 500,
      hasPointsButton: true,
      clicks: [{ x: 2, y: 3, reason: 'gate' }],
      blockingPopups: [
        {
          type: 'security',
          safeToDismiss: false,
          description: 'Verify your identity',
          dismissCandidates: [],
        },
      ],
    }),
    runRedeemSteps: () => ({ ok: true, title: 'Test Reward' }),
    clickPoint: (_stream, point) => { unsafeClicks.push(point); },
    logger: { warn() {} },
    pollIntervalMs: 10,
    cooldownMs: 5,
    maxOpenMs: 25_000,
  });

  const unsafeOutcome = await unsafeBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'user',
    name: 'User',
    plan: { type: 'xp', login: 'user', cost: 100 },
  });
  assert.equal(unsafeOutcome.ok, true, 'popup is ignored when the rewards panel is available');
  assert.deepEqual(unsafeClicks, [], 'unsafe popups are handled before gate clicks');

  const blockedBroker = createRedemptionBroker({
    openChannelWindow: () => ({
      win: { isDestroyed: () => false },
      wc: { isDestroyed: () => false },
    }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => ({
      loggedIn: true,
      balance: 500,
      hasPointsButton: true,
      blockingPopups: [{
        type: 'security-challenge',
        safeToDismiss: false,
        description: 'Verify your identity',
        dismissCandidates: [],
      }],
    }),
    runRedeemSteps: () => ({ ok: false, detail: 'rewards-panel-missing' }),
    logger: { warn() {} },
    pollIntervalMs: 10,
    cooldownMs: 0,
    maxOpenMs: 25_000,
  });
  const blockedOutcome = await blockedBroker.redeem({
    slotId: 'main',
    platform: 'kick',
    login: 'user',
    name: 'User',
    plan: { type: 'xp', login: 'user', cost: 100 },
  });
  assert.equal(blockedOutcome.detail, 'popup-action-required');
  assert.equal(blockedOutcome.popupType, 'security-challenge');
});

test('blockingPopup state flows through manager public state when broker returns popup-action-required', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 80_000_000 });
  let notifyFired = null;

  // Build a broker that returns popup-action-required so we can verify the manager surfaces it.
  const { createRedemptionBroker } = require('../electron/stream-farm/lite/redemption-broker');
  const popupBroker = createRedemptionBroker({
    openChannelWindow: () => ({ win: { isDestroyed: () => false }, wc: { isDestroyed: () => false } }),
    destroyChannelWindow: () => {},
    probeChannelWindow: () => ({
      loggedIn: true,
      balance: 500,
      hasPointsButton: true,
      clicks: [],
      blockingPopups: [{ type: 'security-challenge', safeToDismiss: false, description: 'Account verification', dismissCandidates: [] }],
    }),
    runRedeemSteps: () => ({ ok: false, detail: 'rewards-panel-missing' }),
    clickPoint: () => {},
    logger: { warn() {} },
    pollIntervalMs: 10,
    cooldownMs: 5,
    maxOpenMs: 25_000,
  });

  // Verify the broker itself returns the popup-action-required detail.
  const brokerOutcome = await popupBroker.redeem({
    slotId: 'main',
    platform: 'twitch',
    login: 'testuser',
    name: 'TestUser',
    plan: { type: 'xp', login: 'testuser', cost: 100 },
  });
  assert.equal(brokerOutcome.ok, false);
  assert.equal(brokerOutcome.detail, 'popup-action-required');
  assert.equal(brokerOutcome.popupType, 'security-challenge');

  // Now verify the manager's executeRedemption path stores blockingPopup on the watcher
  // by checking the manager's internal watcherFor state after calling redeemNow.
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
    probe: () => ({
      loggedIn: true,
      balance: 500,
      hasPointsButton: true,
      clicks: [],
      blockingPopups: [{ type: 'security-challenge', safeToDismiss: false, description: 'Account verification', dismissCandidates: [] }],
    }),
    locate: (opts) => {
      if (opts.mode === 'opener') return { found: false, detail: 'points-button-occluded' };
      if (opts.mode === 'reward') {
        if (opts.cost === 100) return { found: false, detail: 'rewards-panel-missing', items: [] };
        return { found: false, detail: 'insufficient-points', items: [] };
      }
      if (opts.mode === 'confirm') return { found: true, point: { x: 30, y: 30 } };
      return { found: true, errorText: null };
    },
  });

  let config = { accounts: { main: { twitch: { enabled: true, mode: 'lite', autoRedeem: true, bonuses: [] } } } };
  const farm = createStreamFarm({
    BrowserWindow: fake.BrowserWindow,
    WebContentsView: fake.WebContentsView,
    accountIds: ['main'],
    prepareSession: (s) => `persist:pokeidle-${s}`,
    getPlayer: () => player,
    getConfig: () => config,
    updateConfig: (next) => { config = next; },
    logger: { info() {}, warn() {} },
    onPopupActionRequired: ({ slotId, platform, popupType, description }) => {
      notifyFired = { slotId, platform, popupType, description };
    },
    liteOptions: {
      workerBuilders: TEST_LITE_WORKER_BUILDERS,
      brokerOptions: { pollIntervalMs: 10, cooldownMs: 5, maxOpenMs: 25_000 },
    },
  });

  await settleWithFakeTimers(t, farm.tick());
  const res = await settleWithFakeTimers(t, farm.redeemNow('main', 'twitch', 'xp'));
  assert.equal(res.status, 'failed', 'redeem fails with unsafe popup');
  const twitchState = farm.getPublicState().accounts.main.twitch;
  assert.equal(twitchState.pending, null, 'no pending redemption with unsafe popup');
  assert.equal(twitchState.blockingPopup, 'security-challenge', 'blockingPopup surfaced in public state');
  assert.equal(notifyFired?.popupType, 'security-challenge', 'onPopupActionRequired callback fires');
  assert.ok(notifyFired?.description?.length > 0, 'description is non-empty');

  farm.dispose();
});
