'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { rewriteMasterPlaylist, isMasterPlaylist } = require('../electron/stream-farm/hls');
const { buildProbeScript, buildLocateScript } = require('../electron/stream-farm/page-scripts');
const {
  readPlatformInfo,
  normalizePlatformPreferences,
  normalizeStreamFarmConfig,
  pickChannels,
  planRedemption,
  parseCompactNumber,
  matchRewardItem,
  affordableRedemptions,
  channelUrl,
} = require('../electron/stream-farm/planner');

const TWITCH_MASTER = [
  '#EXTM3U',
  '#EXT-X-TWITCH-INFO:NODE="video-edge-1",MANIFEST-NODE-TYPE="weaver_cluster"',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000',
  'https://edge.example/v1/playlist/chunked.m3u8',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p30",NAME="720p",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=2300000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="720p30",FRAME-RATE=30.000',
  'https://edge.example/v1/playlist/720p30.m3u8',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="160p30",NAME="160p",AUTOSELECT=YES,DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2",VIDEO="160p30",FRAME-RATE=30.000',
  'https://edge.example/v1/playlist/160p30.m3u8',
  '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only",AUTOSELECT=NO,DEFAULT=NO',
  '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
  'https://edge.example/v1/playlist/audio_only.m3u8',
  '',
].join('\n');

test('master playlist rewrite keeps only the lowest video rendition', () => {
  const result = rewriteMasterPlaylist(TWITCH_MASTER);
  assert.ok(result);
  assert.equal(result.variantCount, 4);
  assert.deepEqual(result.chosen, { width: 284, height: 160, bandwidth: 230000, name: '160p30' });
  const streamLines = result.text.split('\n').filter((line) => line.startsWith('#EXT-X-STREAM-INF'));
  assert.equal(streamLines.length, 1);
  assert.match(result.text, /160p30\.m3u8/);
  assert.doesNotMatch(result.text, /audio_only|chunked\.m3u8|720p30\.m3u8/);
  assert.match(result.text, /GROUP-ID="160p30"/);
  assert.match(result.text, /#EXT-X-TWITCH-INFO/);
  assert.ok(result.text.startsWith('#EXTM3U'));
});

test('media playlists and garbage pass through untouched', () => {
  const media = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg1.ts\n';
  assert.equal(isMasterPlaylist(media), false);
  assert.equal(rewriteMasterPlaylist(media), null);
  assert.equal(rewriteMasterPlaylist(''), null);
  assert.equal(rewriteMasterPlaylist(null), null);
});

test('IVS-style playlists without VIDEO groups pick the smallest resolution', () => {
  const ivs = [
    '#EXTM3U',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2"',
    '480p30/playlist.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2"',
    '160p30/playlist.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=630000,RESOLUTION=640x360,CODECS="avc1.4D401F,mp4a.40.2"',
    '360p30/playlist.m3u8',
  ].join('\r\n');
  const result = rewriteMasterPlaylist(ivs);
  assert.equal(result.chosen.height, 160);
  assert.match(result.text, /#EXT-X-INDEPENDENT-SEGMENTS/);
  assert.match(result.text, /^160p30\/playlist\.m3u8$/m);
  assert.doesNotMatch(result.text, /480p30|360p30/);
});

function samplePlayer(overrides = {}) {
  return {
    twitch: {
      vinculado: true,
      login: 'TrainerTV',
      pct: 25,
      minutos: 60,
      recompensas: [
        { tipo: 'xp', custo: 1000 },
        { tipo: 'captura', custo: 1500 },
        { tipo: 'shiny', custo: 3000 },
        { tipo: 'bogus', custo: 1 },
      ],
      pacotes: [1, 3, 6],
      bonus: { xp: 0, captura: 0, shiny: 0 },
      oficiais: [
        { login: 'AlphaTV', nome: 'Alpha', aoVivo: true, ativo: true, espectadores: 50 },
        { login: 'betatv', nome: 'Beta', aoVivo: true, ativo: true, espectadores: 500 },
        { login: 'gammatv', nome: 'Gamma', aoVivo: false, ativo: true, espectadores: 0 },
        { login: 'deltatv', nome: 'Delta', aoVivo: true, ativo: false, espectadores: 900 },
        { login: 'mychannel', nome: 'Me', aoVivo: true, ativo: true, espectadores: 3 },
      ],
      streamer: { login: 'mychannel', ativo: true },
      ...overrides,
    },
  };
}

test('readPlatformInfo normalizes the game stream-bonus state', () => {
  const info = readPlatformInfo(samplePlayer(), 'twitch');
  assert.equal(info.available, true);
  assert.equal(info.linked, true);
  assert.equal(info.pct, 25);
  assert.deepEqual(info.rewards.map((r) => r.type), ['xp', 'captura', 'shiny']);
  assert.deepEqual(info.packs, [3, 6]);
  assert.equal(info.channels[0].login, 'alphatv');
  assert.equal(info.ownChannel, 'mychannel');

  const missing = readPlatformInfo({}, 'kick');
  assert.equal(missing.available, false);
  assert.equal(missing.linked, false);
});

test('pickChannels prefers current, then preferred, then balance, then viewers', () => {
  const info = readPlatformInfo(samplePlayer(), 'twitch');
  assert.deepEqual(pickChannels(info, { count: 1 }), ['betatv']);
  assert.deepEqual(pickChannels(info, { count: 1, balances: { alphatv: 400 } }), ['alphatv']);
  assert.deepEqual(pickChannels(info, { count: 1, current: ['alphatv'] }), ['alphatv']);
  assert.deepEqual(pickChannels(info, { count: 1, preferred: ['AlphaTV'] }), ['alphatv']);
  assert.deepEqual(pickChannels(info, { count: 2 }), ['betatv', 'alphatv']);
  // Offline, inactive and own channels never qualify; a temporarily offline channel is skipped.
  assert.deepEqual(pickChannels(info, { count: 2, current: ['gammatv', 'deltatv', 'mychannel'] }), ['betatv', 'alphatv']);
  const now = 1_000;
  assert.deepEqual(pickChannels(info, { count: 1, offlineUntil: { betatv: now + 1 }, now }), ['alphatv']);
  assert.deepEqual(pickChannels(info, { count: 0 }), []);
  // Infinity watches every eligible channel (never the own, offline or reward-less ones).
  assert.deepEqual(pickChannels(info, { count: Infinity }), ['betatv', 'alphatv']);
  assert.deepEqual(pickChannels(info, { count: Infinity, current: ['alphatv'] }), ['alphatv', 'betatv']);
});

test('planRedemption keeps bonuses topped up in priority order', () => {
  const now = 10_000_000;
  const info = readPlatformInfo(samplePlayer({ bonus: { xp: now + 30 * 60_000, captura: 0, shiny: 0 } }), 'twitch');
  const prefs = normalizePlatformPreferences({ bonuses: ['xp', 'captura', 'shiny'] });

  // XP still has 30 min (> 10 min top-up threshold), so Capture is next.
  assert.deepEqual(
    planRedemption(info, prefs, [{ login: 'betatv', balance: 1600 }], { now }),
    { type: 'captura', login: 'betatv', cost: 1500, reason: 'start' },
  );
  // Capture is needed but unaffordable: the balance is saved for it rather than spent on Shiny.
  assert.equal(planRedemption(info, { ...prefs, bonuses: ['captura', 'xp'] }, [{ login: 'betatv', balance: 1200 }], { now }), null);
  // Without saving for the priority, the next affordable bonus is used.
  const relaxed = { ...prefs, saveForPriority: false, bonuses: ['shiny', 'captura'] };
  assert.equal(planRedemption(info, relaxed, [{ login: 'betatv', balance: 1600 }], { now }).type, 'captura');
  // The reserve is never spent.
  assert.equal(planRedemption(info, { ...prefs, reservePoints: 500 }, [{ login: 'betatv', balance: 1600 }], { now }), null);
  // Pending redemptions, cool-downs and disabled auto-redeem block planning.
  assert.equal(planRedemption(info, prefs, [{ login: 'betatv', balance: 9999 }], { now, pending: {} }), null);
  assert.equal(planRedemption(info, prefs, [{ login: 'betatv', balance: 9999 }], { now, blockedUntil: now + 1 }), null);
  assert.equal(planRedemption(info, { ...prefs, autoRedeem: false }, [{ login: 'betatv', balance: 9999 }], { now }), null);
  // The richest watched channel pays.
  assert.equal(
    planRedemption(info, prefs, [{ login: 'alphatv', balance: 1500 }, { login: 'betatv', balance: 5000 }], { now }).login,
    'betatv',
  );
});

test('planRedemption stack mode buys hours up to the cap', () => {
  const now = 50_000_000;
  const prefs = normalizePlatformPreferences({ redeemMode: 'stack', maxStackHours: 3, bonuses: ['xp'] });
  const stream = [{ login: 'betatv', balance: 10_000 }];
  const twoHours = readPlatformInfo(samplePlayer({ bonus: { xp: now + 2 * 3_600_000 } }), 'twitch');
  assert.equal(planRedemption(twoHours, prefs, stream, { now }).type, 'xp');
  const twoHoursOneMinute = readPlatformInfo(samplePlayer({ bonus: { xp: now + 2 * 3_600_000 + 60_000 } }), 'twitch');
  assert.equal(planRedemption(twoHoursOneMinute, prefs, stream, { now }), null);
});

test('preferences and config are normalized defensively', () => {
  const prefs = normalizePlatformPreferences({
    enabled: 'yes',
    bonuses: ['shiny', 'shiny', 'nope', 'xp'],
    redeemMode: 'weird',
    topUpMinutes: 9999,
    reservePoints: -5,
    preferredChannels: ['Good_One', 'bad channel!', 'good_one'],
    maxStreams: 99,
  });
  assert.equal(prefs.enabled, false);
  assert.deepEqual(prefs.bonuses, ['shiny', 'xp']);
  assert.equal(prefs.redeemMode, 'keep-active');
  assert.equal(prefs.topUpMinutes, 240);
  assert.equal(prefs.reservePoints, 0);
  assert.deepEqual(prefs.preferredChannels, ['good_one']);
  assert.equal(prefs.maxStreams, 24);
  assert.equal(normalizePlatformPreferences({}).mode, 'lite');
  assert.equal(normalizePlatformPreferences({ mode: 'browser' }).mode, 'lite');
  assert.equal(normalizePlatformPreferences({}).maxStreams, 0, 'all live channels by default');

  const config = normalizeStreamFarmConfig({ accounts: { main: { kick: { enabled: true } } } }, ['main', 'farm-1']);
  assert.equal(config.accounts.main.kick.enabled, true);
  assert.equal(config.accounts.main.twitch.enabled, false);
  assert.equal(config.accounts['farm-1'].twitch.autoRedeem, true);
  assert.equal('hideChat' in config, false);
  assert.equal(config.maxTotalStreams, 12);
  assert.equal(normalizeStreamFarmConfig({ maxTotalStreams: 0 }, ['main']).maxTotalStreams, 0);
  assert.equal(normalizeStreamFarmConfig({ maxTotalStreams: 500 }, ['main']).maxTotalStreams, 48);
});

test('parseCompactNumber reads Twitch and Kick balance formats', () => {
  assert.equal(parseCompactNumber('1,234'), 1234);
  assert.equal(parseCompactNumber('1.234'), 1234);
  assert.equal(parseCompactNumber('12 345'), 12345);
  assert.equal(parseCompactNumber('12\u202f345'), 12345);
  assert.equal(parseCompactNumber('1.2K'), 1200);
  assert.equal(parseCompactNumber('12,5 mil'), 12500);
  assert.equal(parseCompactNumber('3.4M'), 3_400_000);
  assert.equal(parseCompactNumber('980'), 980);
  assert.equal(parseCompactNumber('1,5'), 2);
  assert.equal(parseCompactNumber('Points: 1,234,567'), 1_234_567);
  assert.equal(parseCompactNumber('no digits'), null);
  assert.equal(parseCompactNumber(null), null);
});

test('matchRewardItem finds the PokeIdle reward by price and keyword', () => {
  const items = [
    { title: 'Hydrate', cost: 1000 },
    { title: 'PokeIdle +25% XP (1h)', cost: 1000 },
    { title: 'PokeIdle +25% Captura (1h)', cost: 1500 },
    { title: 'PokeIdle +25% XP (3h)', cost: 3000 },
    { title: 'PokeIdle +25% Shiny (1h)', cost: 3000 },
  ];
  assert.equal(matchRewardItem(items, { type: 'xp', cost: 1000 }), 1);
  assert.equal(matchRewardItem(items, { type: 'captura', cost: 1500 }), 2);
  assert.equal(matchRewardItem(items, { type: 'shiny', cost: 3000 }), 4);
  assert.equal(matchRewardItem(items, { type: 'xp', cost: 999 }), -1);
  // A single unlabeled reward at the exact price is accepted; ambiguity is refused.
  assert.equal(matchRewardItem([{ title: 'Bonus do jogo', cost: 700 }], { type: 'xp', cost: 700 }), 0);
  assert.equal(matchRewardItem([{ title: 'A', cost: 700 }, { title: 'B', cost: 700 }], { type: 'xp', cost: 700 }), -1);
});

test('small helpers', () => {
  assert.equal(affordableRedemptions(3500, 1000, 400), 3);
  assert.equal(affordableRedemptions(null, 1000), 0);
  assert.equal(channelUrl('twitch', 'AlphaTV'), 'https://www.twitch.tv/alphatv');
  assert.equal(channelUrl('kick', 'Some_One'), 'https://kick.com/some_one');
});

test('hls master rewrite ignores i-frame/audio-only variants and resolves relative URIs against baseUrl', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,URI="iframe.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=120000,CODECS="mp4a.40.2"',
    'audio.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=260000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2"',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2"',
    'high/index.m3u8',
  ].join('\r\n');
  const result = rewriteMasterPlaylist(master, 'https://cdn.example/live/master.m3u8');
  assert.ok(result);
  assert.equal(result.chosen.height, 160);
  assert.match(result.text, /https:\/\/cdn\.example\/live\/low\/index\.m3u8/);
  assert.doesNotMatch(result.text, /I-FRAME-STREAM-INF|audio\.m3u8|high\/index\.m3u8/);
});

test('planner normalizes @handles, URLs, compact number formats, and Kick underscore/hyphen own-channel exclusions', () => {
  const prefs = normalizePlatformPreferences({
    preferredChannels: ['@AlphaTV', 'https://kick.com/Beta-Live?tab=home', 'alpha_tv'],
  });
  assert.deepEqual(prefs.preferredChannels, ['alphatv', 'beta-live', 'alpha_tv']);

  assert.equal(parseCompactNumber('1,2 mill.'), 1_200_000);
  assert.equal(parseCompactNumber('1.250K'), 1250);
  assert.equal(parseCompactNumber('1.250M'), 1_250_000);

  const info = readPlatformInfo({
    kick: {
      vinculado: true,
      login: 'My_Streamer',
      oficiais: [
        { login: 'my-streamer', aoVivo: true, ativo: true, espectadores: 500 },
        { login: 'official_two', aoVivo: true, ativo: true, espectadores: 20 },
      ],
    },
  }, 'kick');
  const picked = pickChannels(info, { count: Infinity });
  assert.deepEqual(picked, ['official_two']);
});

test('page-scripts probe cleans up hideChat style element when toggled off', () => {
  let removed = false;
  const fakeStyle = {
    id: 'field-station-stream-farm-style',
    textContent: '',
    remove: () => { removed = true; },
  };
  global.document = {
    head: { appendChild: () => {} },
    documentElement: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: (id) => (id === 'field-station-stream-farm-style' ? fakeStyle : null),
    createElement: () => fakeStyle,
  };
  global.location = { href: 'https://www.twitch.tv/alpha', hostname: 'www.twitch.tv' };
  global.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
  try {
    const code = buildProbeScript({ platform: 'twitch', hideChat: false });
    const result = eval(code); // eslint-disable-line no-eval
    assert.equal(removed, true);
    assert.equal(result.href, 'https://www.twitch.tv/alpha');
  } finally {
    delete global.document;
    delete global.location;
    delete global.getComputedStyle;
  }
});

test('the quality guard intercepts live master playlists (Twitch usher v1/v2, Kick IVS) but not VODs', () => {
  const { MASTER_PLAYLIST_URL_PATTERNS } = require('../electron/stream-farm/hls');
  // CDP Fetch URL patterns: '*' matches any run of characters.
  const matchers = MASTER_PLAYLIST_URL_PATTERNS.map((pattern) => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
  const intercepted = (url) => matchers.some((matcher) => matcher.test(url));
  assert.equal(intercepted('https://usher.ttvnw.net/api/channel/hls/alpha.m3u8?sig=1'), true);
  assert.equal(intercepted('https://usher.ttvnw.net/api/v2/channel/hls/faturetosl.m3u8?acmb=1&sig=2'), true);
  assert.equal(intercepted('https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/us-west-2.196233775518.channel.q1Y9C8vZj4A1.m3u8?token=x'), true);
  assert.equal(intercepted('https://usher.ttvnw.net/vod/v2/2906071983.m3u8?sig=3'), false);
  assert.equal(intercepted('https://euc12.playlist.ttvnw.net/v1/playlist/abc.m3u8'), false);
});

function makeMiniDom(tree, {
  href = 'https://www.twitch.tv/rodil',
  width = 960,
  height = 540,
  elementFromPoint = null,
  getComputedStyle = null,
  scrollOnScrollIntoView = 0,
} = {}) {
  const matchesSimple = (node, simple) => {
    if (!node || !simple) return false;
    let rest = simple.trim();
    const tagMatch = /^[a-z0-9-]+/i.exec(rest);
    if (tagMatch) {
      if (node.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = /^#([a-z0-9_-]+)/i.exec(rest);
        if (!m || node.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest);
        const classes = String(node.className || '').split(/\s+/).filter(Boolean);
        if (!m || !classes.includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = /^\[([a-z0-9_-]+)(?:(\*?=)"([^"]*)"(\s*i)?)?\]/i.exec(rest);
        if (!m) return false;
        const [, attr, op, val, ci] = m;
        if (!node.hasAttribute(attr)) return false;
        if (op) {
          const actual = String(node.getAttribute(attr) ?? '');
          const a = ci ? actual.toLowerCase() : actual;
          const b = ci ? val.toLowerCase() : val;
          if (op === '=' ? a !== b : !a.includes(b)) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  };
  const matchesCompound = (node, selector, scope = null) => {
    const trimmed = selector.trim();
    if (trimmed.startsWith(':scope >')) {
      const target = trimmed.slice(':scope >'.length).trim();
      return node.parentElement === scope && matchesSimple(node, target);
    }
    const parts = trimmed.match(/(?:\[[^\]]*\]|[^\s])+/g) || [];
    if (!matchesSimple(node, parts[parts.length - 1])) return false;
    let cur = node.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  };
  const matchesSelectorList = (node, selectorList, scope = null) => (
    selectorList.split(',').some((sel) => matchesCompound(node, sel, scope))
  );
  const build = (spec, parent = null) => {
    const attrs = { ...(spec.attrs || {}) };
    if (spec.id != null) attrs.id = spec.id;
    if (spec.cls != null) attrs.class = spec.cls;
    const node = {
      tagName: (spec.tag || 'div').toUpperCase(),
      id: attrs.id || '',
      className: attrs.class || '',
      type: attrs.type || '',
      disabled: Boolean(spec.disabled),
      parentElement: parent,
      children: [],
      _text: spec.text || '',
      _shown: spec.shown !== false,
      _rect: spec.rect || { left: 100, top: 100, width: 80, height: 32 },
      get childElementCount() { return this.children.length; },
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
      getClientRects() { return this._shown ? [this._rect] : []; },
      getBoundingClientRect() { return this._shown ? this._rect : { left: 0, top: 0, width: 0, height: 0 }; },
      scrollIntoView() {
        if (scrollOnScrollIntoView && winObj) winObj.scrollY += scrollOnScrollIntoView;
      },
      matches(sel) { return matchesSelectorList(this, sel, null); },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesSelectorList(cur, sel, null)) return cur;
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
        const out = [];
        const walk = (n) => {
          for (const child of n.children) {
            if (matchesSelectorList(child, sel, this)) out.push(child);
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
  const winObj = {
    innerWidth: width,
    innerHeight: height,
    scrollY: 0,
    ...(getComputedStyle ? { getComputedStyle } : {}),
  };
  const root = build({ tag: 'body', children: tree });
  const styleNode = { id: 'field-station-stream-farm-style', textContent: '', remove() {} };
  const doc = {
    title: 'Test',
    head: { appendChild() {} },
    documentElement: root,
    getElementById: (id) => (id === 'field-station-stream-farm-style' ? styleNode : null),
    createElement: () => styleNode,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    ...(elementFromPoint ? { elementFromPoint: (x, y) => elementFromPoint(x, y, root) } : {}),
  };
  return {
    root,
    run(script) {
      const prevDoc = global.document;
      const prevLoc = global.location;
      const prevWin = global.window;
      global.document = doc;
      global.location = { href };
      global.window = winObj;
      try {
        return eval(script); // eslint-disable-line no-eval
      } finally {
        if (prevDoc === undefined) delete global.document; else global.document = prevDoc;
        if (prevLoc === undefined) delete global.location; else global.location = prevLoc;
        if (prevWin === undefined) delete global.window; else global.window = prevWin;
      }
    },
  };
}

test('page probes distinguish compact point balances from exact counts', () => {
  for (const [text, balance, step] of [
    ['10.3K', 10300, 100], ['2,5 mil', 2500, 100], ['1.25M', 1250000, 10000],
    ['10,360', 10360, 1], ['4.790', 4790, 1], ['500', 500, 1],
  ]) {
    const dom = makeMiniDom([{
      tag: 'div', attrs: { 'data-test-selector': 'community-points-summary' },
      children: [{ tag: 'button', attrs: { 'data-test-selector': 'copo-balance-string' }, text }],
    }]);
    const probe = dom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
    assert.equal(probe.balance, balance, text);
    assert.equal(probe.balanceStep, step, text);
    assert.equal(probe.hasPointsButton, true);
  }
  const kick = makeMiniDom([{ tag: 'span', attrs: { 'data-testid': 'channel-points-value' }, text: '12K' }]);
  assert.equal(kick.run(buildProbeScript({ platform: 'kick', hideChat: false })).balanceStep, 1000);
});

test('page-scripts Twitch probe and locate handle merged Bits/Points, FTUE, filter tab, rewardListItem, and Redeem300', () => {
  const dom = makeMiniDom([
    { tag: 'button', attrs: { 'data-a-target': 'user-menu-toggle' } },
    {
      tag: 'div',
      attrs: { 'data-test-selector': 'community-points-summary' },
      children: [{
        tag: 'button',
        attrs: { 'aria-label': 'Bits and Points Balances' },
        rect: { left: 630, top: 447, width: 100, height: 32 },
        children: [
          { tag: 'div', attrs: { 'data-test-selector': 'bits-balance-string' }, text: '100' },
          { tag: 'div', attrs: { 'data-test-selector': 'copo-balance-string' }, text: '4,790' },
        ],
      }],
    },
  ]);
  const probe = dom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
  assert.equal(probe.loggedIn, true);
  assert.equal(probe.balance, 4790);
  assert.equal(probe.hasPointsButton, true);
  const opener = dom.run(buildLocateScript({ platform: 'twitch', mode: 'opener' }));
  assert.equal(opener.found, true);
  assert.deepEqual(opener.point, { x: 680, y: 463 });

  // Navbar mounted before community-points-summary -> hasPointsButton is false.
  const loadingDom = makeMiniDom([{ tag: 'button', attrs: { 'data-a-target': 'user-menu-toggle' } }]);
  const loadingProbe = loadingDom.run(buildProbeScript({ platform: 'twitch', hideChat: false }));
  assert.equal(loadingProbe.loggedIn, true);
  assert.equal(loadingProbe.hasPointsButton, false);

  // FTUE "Get Started!" screen is detected as rewards-onboarding.
  const ftueDom = makeMiniDom([{
    tag: 'div',
    cls: 'reward-center__content reward-center__content__with-bits-rewards',
    children: [
      { tag: 'img', attrs: { src: 'https://d3aqoihi2n8ty8.cloudfront.net/power-ups-and-rewards_ftue/powerups-and-rewards-ftue.jpg' } },
      { tag: 'button', text: 'Get Started!', rect: { left: 700, top: 400, width: 120, height: 36 } },
    ],
  }]);
  const ftueRes = ftueDom.run(buildLocateScript({ platform: 'twitch', mode: 'reward', type: 'xp', cost: 300, keyword: '\\bxp\\b' }));
  assert.equal(ftueRes.found, false);
  assert.equal(ftueRes.detail, 'rewards-onboarding');
  assert.deepEqual(ftueRes.point, { x: 760, y: 418 });

  // Merged panel switches to Rewards tab when unchecked, excludes Bits cards and footer balance buttons, and matches rewardListItem.
  const makePanel = (checked) => makeMiniDom([{
    tag: 'div',
    cls: 'reward-center__content reward-center__content__with-bits-rewards',
    children: [
      {
        tag: 'div',
        attrs: { role: 'radiogroup' },
        children: [
          { tag: 'button', attrs: { 'data-a-target': 'reward-filter-all', role: 'radio', 'aria-checked': checked ? 'false' : 'true' }, text: 'All' },
          { tag: 'button', attrs: { 'data-a-target': 'reward-filter-rewards', role: 'radio', 'aria-checked': checked ? 'true' : 'false' }, text: 'Rewards', rect: { left: 780, top: 80, width: 70, height: 28 } },
        ],
      },
      {
        tag: 'div',
        cls: 'rewards-list',
        children: [
          { tag: 'div', cls: 'bitsRewardListItem--c2xvb', children: [{ tag: 'button', text: 'XP Power-Up300' }] },
          { tag: 'div', cls: 'bitsCustomRewardListItem--TnppR', children: [{ tag: 'button', text: 'Bits XP300' }] },
          {
            tag: 'div',
            cls: 'Layout-sc rewardListItem--RDA1N',
            children: [
              {
                tag: 'button',
                rect: { left: 640, top: 160, width: 92, height: 92 },
                children: [
                  { tag: 'img', attrs: { alt: 'Bônus +15% XP PokeIdle' } },
                  { tag: 'div', attrs: { 'data-test-selector': 'cost' }, children: [{ tag: 'p', text: '300' }] },
                ],
              },
              { tag: 'div', children: [{ tag: 'p', attrs: { title: 'Bônus +15% XP PokeIdle' }, text: 'Bônus +15% XP PokeIdle' }] },
            ],
          },
        ],
      },
      { tag: 'button', attrs: { 'aria-label': 'You have 300 Rodoletas' }, text: '300' },
    ],
  }]);
  const tabRes = makePanel(false).run(buildLocateScript({ platform: 'twitch', mode: 'reward', type: 'xp', cost: 300, keyword: '\\bxp\\b' }));
  assert.equal(tabRes.detail, 'rewards-filter-tab');
  const rewardRes = makePanel(true).run(buildLocateScript({ platform: 'twitch', mode: 'reward', type: 'xp', cost: 300, keyword: '\\bxp\\b' }));
  assert.equal(rewardRes.found, true);
  assert.equal(rewardRes.title, 'Bônus +15% XP PokeIdle');
  assert.deepEqual(rewardRes.point, { x: 686, y: 206 });
  assert.equal(rewardRes.items.length, 1);

  // Also works when preferRewardsTab is false (Bits cards still excluded).
  const noTabRes = makePanel(false).run(buildLocateScript({ platform: 'twitch', mode: 'reward', type: 'xp', cost: 300, keyword: '\\bxp\\b', preferRewardsTab: false }));
  assert.equal(noTabRes.found, true);
  assert.equal(noTabRes.title, 'Bônus +15% XP PokeIdle');

  // Confirm button matches "Redeem300" (no whitespace) and rejects Bits checkout buttons; prefers entering transition pane.
  const confirmDom = makeMiniDom([
    { tag: 'div', cls: 'tw-transition', attrs: { 'aria-hidden': 'true' }, children: [{ tag: 'div', cls: 'reward-center__content', children: [{ tag: 'button', text: 'Stale' }] }] },
    {
      tag: 'div',
      cls: 'reward-center__content',
      children: [
        { tag: 'button', text: 'Redeem 300 Bits' },
        { tag: 'button', text: 'Redeem300', rect: { left: 700, top: 420, width: 140, height: 36 } },
      ],
    },
  ]);
  const confirmRes = confirmDom.run(buildLocateScript({ platform: 'twitch', mode: 'confirm' }));
  assert.equal(confirmRes.found, true);
  assert.deepEqual(confirmRes.point, { x: 770, y: 438 });
});

test('page-scripts Kick probe and locate target channel-points-button and #rewards-panel instead of drops/rewards-hub', () => {
  // Loading button does not report hasPointsButton and yields points-button-loading.
  const loadingDom = makeMiniDom([
    { tag: 'header', children: [{ tag: 'button', attrs: { 'aria-label': 'Rewards' }, text: 'Rewards' }] },
    {
      tag: 'div',
      id: 'chatroom-footer',
      children: [
        { tag: 'button', attrs: { 'data-testid': 'drops-panel-button', 'aria-label': 'Rewards' }, text: '1' },
        { tag: 'button', attrs: { 'data-testid': 'channel-points-loading-button', 'aria-label': 'Channel Points' }, disabled: true },
      ],
    },
  ], { href: 'https://kick.com/axt' });
  const lp = loadingDom.run(buildProbeScript({ platform: 'kick', hideChat: false }));
  assert.equal(lp.loggedIn, true);
  assert.equal(lp.hasPointsButton, false);
  assert.equal(loadingDom.run(buildLocateScript({ platform: 'kick', mode: 'opener' })).detail, 'points-button-loading');

  // Ready channel-points-button is picked over drops-panel-button and header Rewards button; closed desktop card is ignored.
  const readyDom = makeMiniDom([
    { tag: 'header', children: [{ tag: 'button', attrs: { 'aria-label': 'Rewards' }, text: 'Rewards' }] },
    {
      tag: 'div',
      id: 'chatroom-footer',
      children: [
        { tag: 'button', attrs: { 'data-testid': 'drops-panel-button', 'aria-label': 'Rewards' }, rect: { left: 10, top: 480, width: 32, height: 32 } },
        {
          tag: 'button',
          // Kick wraps channel-points-button in Radix Tooltip.Trigger asChild, which sets data-state="closed" when unhovered.
          attrs: { 'data-testid': 'channel-points-button', 'data-state': 'closed' },
          rect: { left: 60, top: 480, width: 64, height: 32 },
          children: [{ tag: 'span', attrs: { 'data-testid': 'channel-points-value' }, text: '260' }],
        },
        {
          tag: 'div',
          id: 'rewards-panel',
          attrs: { 'data-card': '' },
          rect: { left: 600, top: 200, width: 300, height: 0 },
          children: [{ tag: 'div', attrs: { inert: '' }, rect: { left: 600, top: 200, width: 300, height: 0 } }],
        },
      ],
    },
    {
      tag: 'div',
      id: 'drops-panel',
      attrs: { role: 'dialog', 'data-testid': 'drops-panel' },
      children: [{ tag: 'button', text: 'Christmas102 mins to unlock' }],
    },
    {
      tag: 'div',
      id: 'radix-_r_6u_',
      attrs: { role: 'dialog', 'data-state': 'open' },
      children: [{ tag: 'button', text: 'Not now' }],
    },
    {
      tag: 'div',
      attrs: { 'data-radix-popper-content-wrapper': '' },
      children: [{ tag: 'span', attrs: { role: 'tooltip' }, text: '260 channel points' }],
    },
  ], { href: 'https://kick.com/axt' });
  const rp = readyDom.run(buildProbeScript({ platform: 'kick', hideChat: false }));
  assert.equal(rp.hasPointsButton, true);
  assert.equal(rp.balance, 260);
  const opener = readyDom.run(buildLocateScript({ platform: 'kick', mode: 'opener' }));
  assert.equal(opener.found, true);
  assert.equal(opener.panelOpen, false);
  assert.deepEqual(opener.point, { x: 92, y: 496 });

  // Unrelated promo/tooltip dialogs must also stay ignored when #rewards-panel is absent (mobile < 1024px).
  const mobileClosedDom = makeMiniDom([
    {
      tag: 'div',
      id: 'chatroom-footer',
      children: [{
        tag: 'button',
        attrs: { 'data-testid': 'channel-points-button', 'data-state': 'closed' },
        rect: { left: 60, top: 480, width: 64, height: 32 },
        children: [{ tag: 'span', attrs: { 'data-testid': 'channel-points-value' }, text: '260' }],
      }],
    },
    {
      tag: 'div',
      id: 'radix-_r_6u_',
      attrs: { role: 'dialog', 'data-state': 'open' },
      children: [{ tag: 'button', text: 'Try 1080p' }, { tag: 'button', text: 'Not now' }],
    },
    {
      tag: 'div',
      attrs: { 'data-radix-popper-content-wrapper': '' },
      children: [{ tag: 'span', attrs: { role: 'tooltip' }, text: '260 channel points' }],
    },
  ], { href: 'https://kick.com/axt' });
  const mobileOpener = mobileClosedDom.run(buildLocateScript({ platform: 'kick', mode: 'opener' }));
  assert.equal(mobileOpener.found, true);
  assert.equal(mobileOpener.panelOpen, false);
  assert.equal(
    mobileClosedDom.run(buildLocateScript({ platform: 'kick', mode: 'reward', type: 'xp', cost: 200, keyword: '\\bxp\\b' })).detail,
    'rewards-panel-missing',
  );

  // Open mobile Vaul drawer #rewards-panel matches reward when Kick renders the cost as
  // <span dir="auto" title="200">200</span> before <p title="...">, disambiguating shared 1000 cost.
  const drawerDom = makeMiniDom([{
    tag: 'div',
    id: 'rewards-panel',
    attrs: { role: 'dialog', 'data-state': 'open' },
    rect: { left: 0, top: 200, width: 960, height: 320 },
    children: [
      {
        tag: 'button',
        attrs: { type: 'button' },
        rect: { left: 40, top: 260, width: 100, height: 100 },
        children: [
          { tag: 'div', children: [{ tag: 'div', children: [{ tag: 'span', attrs: { dir: 'auto', title: '200' }, text: '200' }] }] },
          { tag: 'p', attrs: { title: 'Bônus +15% XP PokeIdle' }, text: 'Bônus +15% XP PokeIdle' },
        ],
      },
      {
        tag: 'button',
        attrs: { type: 'button' },
        rect: { left: 160, top: 260, width: 100, height: 100 },
        children: [
          { tag: 'div', children: [{ tag: 'div', children: [{ tag: 'span', attrs: { dir: 'auto', title: '1000' }, text: '1,000' }] }] },
          { tag: 'p', attrs: { title: 'Bônus +15% XP PokeIdle (5h)' }, text: 'Bônus +15% XP PokeIdle (5h)' },
        ],
      },
      {
        tag: 'button',
        attrs: { type: 'button' },
        rect: { left: 280, top: 260, width: 100, height: 100 },
        children: [
          { tag: 'div', children: [{ tag: 'div', children: [{ tag: 'span', attrs: { dir: 'auto', title: '1000' }, text: '1,000' }] }] },
          { tag: 'p', attrs: { title: 'Bônus de +15% Shiny Boost' }, text: 'Bônus de +15% Shiny Boost' },
        ],
      },
    ],
  }], { href: 'https://kick.com/axt' });
  const xpRes = drawerDom.run(buildLocateScript({ platform: 'kick', mode: 'reward', type: 'xp', cost: 200, keyword: '\\bxp\\b' }));
  assert.equal(xpRes.found, true);
  assert.equal(xpRes.title, 'Bônus +15% XP PokeIdle');
  const shinyRes = drawerDom.run(buildLocateScript({ platform: 'kick', mode: 'reward', type: 'shiny', cost: 1000, keyword: 'shiny' }));
  assert.equal(shinyRes.found, true);
  assert.equal(shinyRes.title, 'Bônus de +15% Shiny Boost');

  // Expanded desktop #rewards-panel[data-card] > [data-expanded] works, mobile enabled "Need 50 more" returns redeem-disabled, and Sonner error toast is captured.
  const confirmDom = makeMiniDom([
    {
      tag: 'div',
      id: 'rewards-panel',
      attrs: { 'data-card': '' },
      rect: { left: 600, top: 200, width: 300, height: 300 },
      children: [{
        tag: 'div',
        attrs: { 'data-expanded': '' },
        rect: { left: 600, top: 200, width: 300, height: 300 },
        children: [{ tag: 'button', attrs: { type: 'submit' }, text: 'Need 50 more points' }],
      }],
    },
    { tag: 'li', attrs: { 'data-sonner-toast': '', 'data-type': 'error' }, text: 'Cannot redeem reward' },
  ], { href: 'https://kick.com/axt' });
  assert.equal(confirmDom.run(buildLocateScript({ platform: 'kick', mode: 'confirm' })).detail, 'redeem-disabled');
  assert.equal(confirmDom.run(buildLocateScript({ platform: 'kick', mode: 'result' })).errorText, 'Cannot redeem reward');

  // Kick primary submit button inside #rewards-panel form also matches in non-English locales.
  const localizedConfirmDom = makeMiniDom([{
    tag: 'div',
    id: 'rewards-panel',
    attrs: { role: 'dialog', 'data-state': 'open' },
    rect: { left: 0, top: 200, width: 960, height: 320 },
    children: [{
      tag: 'form',
      children: [{ tag: 'button', attrs: { type: 'submit', 'data-variant': 'primary', 'data-state': 'closed' }, text: '引き換える' }],
    }],
  }], { href: 'https://kick.com/axt' });
  assert.equal(localizedConfirmDom.run(buildLocateScript({ platform: 'kick', mode: 'confirm' })).found, true);
});

test('planRedemption skips channels missing the base reward and falls back to enabled packs when needed', () => {
  const now = 50_000_000;
  const info = readPlatformInfo({
    kick: {
      vinculado: true,
      login: 'viewer',
      pct: 15,
      minutos: 60,
      recompensas: [
        { tipo: 'xp', custo: 200 },
        { tipo: 'captura', custo: 500 },
        { tipo: 'shiny', custo: 1000 },
      ],
      pacotes: [3, 5, 10],
      bonus: { xp: 0, captura: 0, shiny: 0 },
      oficiais: [],
    },
  }, 'kick');
  const prefs = normalizePlatformPreferences({ bonuses: ['xp'], redeemMode: 'keep-active' }, 'kick');
  const denisRewards = [
    { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
    { title: 'Bônus +15% XP PokeIdle (5h)', cost: 1000 },
    { title: '100 Pika Coins (Pokapika)', cost: 1000 },
    { title: 'Bônus +15% XP PokeIdle (10h)', cost: 2000 },
  ];
  const yetzRewards = [
    { title: 'Bônus +15% XP PokeIdle', cost: 200 },
    { title: 'Bônus +15% XP PokeIdle (3h)', cost: 600 },
  ];

  // DenisSnider has more points (1250) but disabled the 1h (200) reward; yetz (500) has 1h enabled -> pick yetz.
  assert.deepEqual(
    planRedemption(info, prefs, [
      { login: 'denissnider', balance: 1250, rewards: denisRewards },
      { login: 'yetz', balance: 500, rewards: yetzRewards },
    ], { now }),
    { type: 'xp', login: 'yetz', cost: 200, reason: 'start' },
  );

  // When yetz cannot afford 1h (100 pts) and DenisSnider only has 3h/5h/10h enabled -> fall back to smallest enabled pack (3h = 600).
  assert.deepEqual(
    planRedemption(info, prefs, [
      { login: 'denissnider', balance: 1250, rewards: denisRewards },
      { login: 'yetz', balance: 100, rewards: yetzRewards },
    ], { now }),
    { type: 'xp', login: 'denissnider', cost: 600, hours: 3, minutes: 180, reason: 'start' },
  );

  // Stack mode respects maxStackHours for pack fallback (maxStackHours: 2 rejects 3h pack; maxStackHours: 6 accepts it).
  assert.equal(
    planRedemption(info, { ...prefs, redeemMode: 'stack', maxStackHours: 2 }, [
      { login: 'denissnider', balance: 1250, rewards: denisRewards },
    ], { now }),
    null,
  );
  assert.deepEqual(
    planRedemption(info, { ...prefs, redeemMode: 'stack', maxStackHours: 6 }, [
      { login: 'denissnider', balance: 1250, rewards: denisRewards },
    ], { now }),
    { type: 'xp', login: 'denissnider', cost: 600, hours: 3, minutes: 180, reason: 'start' },
  );

  // Channel with all rewards paused (rewards: []) or marked unavailable is skipped in favor of another channel.
  assert.deepEqual(
    planRedemption(info, prefs, [
      { login: 'yoda', balance: 2000, rewards: [] },
      { login: 'denissnider', balance: 1250, unavailable: ['xp:200'] },
      { login: 'yetz', balance: 300 },
    ], { now }),
    { type: 'xp', login: 'yetz', cost: 200, reason: 'start' },
  );

  // Never blindly guesses a pack when stream.rewards is unknown (null).
  assert.equal(
    planRedemption(info, prefs, [
      { login: 'denissnider', balance: 1250, unavailable: ['xp:200'] },
    ], { now }),
    null,
  );
});

test('page-scripts detects occluded opener/consent buttons, prefers foreground Reject All, and ignores login modals', () => {
  // Background OneTrust banner Reject All (x=860) is occluded by dark backdrop; foreground modal Reject All (x=400) is hit-testable.
  const otDom = makeMiniDom([
    {
      tag: 'div',
      id: 'onetrust-banner-sdk',
      children: [{ tag: 'button', id: 'onetrust-reject-all-handler', text: 'Reject All', rect: { left: 800, top: 360, width: 120, height: 40 } }],
    },
    {
      tag: 'div',
      id: 'onetrust-backdrop',
      cls: 'onetrust-pc-dark-filter',
      rect: { left: 0, top: 0, width: 960, height: 540 },
    },
    {
      tag: 'div',
      id: 'onetrust-pc-sdk',
      attrs: { role: 'dialog' },
      children: [{ tag: 'button', cls: 'ot-pc-refuse-all-handler', text: 'Reject All', rect: { left: 340, top: 440, width: 120, height: 40 } }],
    },
    {
      tag: 'div',
      id: 'chatroom-footer',
      children: [{
        tag: 'button',
        attrs: { 'data-testid': 'channel-points-button', 'data-state': 'closed' },
        rect: { left: 60, top: 480, width: 64, height: 32 },
        children: [{ tag: 'span', attrs: { 'data-testid': 'channel-points-value' }, text: '500' }],
      }],
    },
  ], {
    href: 'https://kick.com/dersin2k',
    elementFromPoint: (x, _y, root) => (x < 700 && x > 300
      ? root.querySelector('.ot-pc-refuse-all-handler')
      : root.querySelector('#onetrust-backdrop')),
  });

  const probe = otDom.run(buildProbeScript({ platform: 'kick', hideChat: false }));
  assert.deepEqual(probe.clicks, [{ x: 400, y: 460, reason: 'consent' }]);

  // Opener covered by the backdrop reports points-button-occluded instead of blindly returning a blocked click point.
  const occludedOpener = otDom.run(buildLocateScript({ platform: 'kick', mode: 'opener' }));
  assert.equal(occludedOpener.found, false);
  assert.equal(occludedOpener.detail, 'points-button-occluded');
  assert.equal(occludedOpener.occluder, 'div#onetrust-backdrop');

  // Unrelated promo dialog ("Not now") emits a gate click, while a login dialog with a password input is never dismissed.
  const promoDom = makeMiniDom([
    {
      tag: 'div',
      id: 'radix-promo',
      attrs: { role: 'dialog', 'data-state': 'open' },
      children: [{ tag: 'button', text: 'Not now', rect: { left: 400, top: 300, width: 100, height: 36 } }],
    },
  ], { href: 'https://kick.com/dersin2k' });
  assert.deepEqual(promoDom.run(buildProbeScript({ platform: 'kick', hideChat: false })).clicks, [{ x: 450, y: 318, reason: 'gate' }]);

  const loginDom = makeMiniDom([
    {
      tag: 'div',
      id: 'login-dialog',
      attrs: { role: 'dialog', 'data-state': 'open' },
      children: [
        { tag: 'input', attrs: { type: 'password' } },
        { tag: 'button', text: 'Not now', rect: { left: 400, top: 300, width: 100, height: 36 } },
      ],
    },
  ], { href: 'https://kick.com/dersin2k' });
  assert.deepEqual(loginDom.run(buildProbeScript({ platform: 'kick', hideChat: false })).clicks, []);

  // Scrolling during opener pointOf reports scrolled: true so manager.js can settle post-scroll coordinates.
  const scrollDom = makeMiniDom([
    {
      tag: 'div',
      id: 'chatroom-footer',
      children: [{
        tag: 'button',
        attrs: { 'data-testid': 'channel-points-button', 'data-state': 'closed' },
        rect: { left: 60, top: 480, width: 64, height: 32 },
      }],
    },
  ], { href: 'https://kick.com/dersin2k', scrollOnScrollIntoView: 194 });
  const scrolledOpener = scrollDom.run(buildLocateScript({ platform: 'kick', mode: 'opener' }));
  assert.equal(scrolledOpener.found, true);
  assert.equal(scrolledOpener.scrolled, true);
});

test('page-scripts Twitch locate ignores Error #2000 player gates and extension dialogs when checking rewards panel', () => {
  // In brokerOnly mode Twitch blocks HLS media segments, so the video player mounts an inline
  // Error #2000 [role="dialog"] alongside extension popover dialogs before the rewards panel opens.
  const closedDom = makeMiniDom([
    { tag: 'button', attrs: { 'data-a-target': 'user-menu-toggle' } },
    {
      tag: 'div',
      cls: 'video-player',
      attrs: { 'data-a-target': 'video-player' },
      children: [
        {
          tag: 'div',
          cls: 'Attached-sc-go6eno-0 eDIDnV',
          attrs: { role: 'dialog', 'aria-labelledby': 'popover-extensions-header' },
          rect: { left: 10, top: 10, width: 220, height: 120 },
          text: 'Deadlock Match Overlay',
        },
        {
          tag: 'div',
          cls: 'content-overlay-gate__content content-overlay-gate__content--full',
          attrs: {
            role: 'dialog',
            'aria-labelledby': 'content-overlay-gate-text',
            'data-a-target': 'player-overlay-content-gate',
          },
          rect: { left: 50, top: 200, width: 556, height: 152 },
          children: [
            { tag: 'div', attrs: { role: 'alert' }, text: 'There was a network error. Please try again. (Error #2000)' },
            { tag: 'button', text: 'Reload Player', rect: { left: 260, top: 290, width: 120, height: 32 } },
          ],
        },
      ],
    },
    {
      tag: 'div',
      cls: 'generic-promo',
      attrs: { role: 'dialog' },
      rect: { left: 100, top: 100, width: 300, height: 160 },
      children: [{ tag: 'button', text: 'Dismiss' }],
    },
    {
      tag: 'div',
      attrs: { 'data-test-selector': 'community-points-summary' },
      children: [{
        tag: 'button',
        attrs: { 'aria-label': 'Bits and Points Balances' },
        rect: { left: 630, top: 447, width: 100, height: 32 },
        children: [{ tag: 'div', attrs: { 'data-test-selector': 'copo-balance-string' }, text: '1,390' }],
      }],
    },
  ], { href: 'https://www.twitch.tv/clovaobengala' });

  const opener = closedDom.run(buildLocateScript({ platform: 'twitch', mode: 'opener' }));
  assert.equal(opener.found, true);
  assert.equal(opener.panelOpen, false, 'Error #2000 and unrelated dialogs must never report panelOpen: true');
  assert.deepEqual(opener.point, { x: 680, y: 463 });

  const rewardBeforeOpen = closedDom.run(buildLocateScript({
    platform: 'twitch',
    mode: 'reward',
    type: 'xp',
    cost: 300,
    keyword: '\\bxp\\b',
  }));
  assert.equal(rewardBeforeOpen.found, false);
  assert.equal(rewardBeforeOpen.detail, 'rewards-panel-missing');

  const resultAfterClose = closedDom.run(buildLocateScript({ platform: 'twitch', mode: 'result' }));
  assert.equal(resultAfterClose.found, true);
  assert.equal(resultAfterClose.panelOpen, false);
  assert.equal(resultAfterClose.errorText, null, 'player overlay alert must not be treated as a redemption error');

  // Once the actual Twitch rewards dialog opens alongside Error #2000, opener reports panelOpen: true
  // and mode: reward finds the PokeIdle item (even via a generic [role="dialog"] fallback carrying rewards markers).
  const openFallbackDom = makeMiniDom([
    {
      tag: 'div',
      cls: 'video-player',
      children: [{
        tag: 'div',
        attrs: {
          role: 'dialog',
          'aria-labelledby': 'content-overlay-gate-text',
          'data-a-target': 'player-overlay-content-gate',
        },
        rect: { left: 50, top: 200, width: 556, height: 152 },
        text: 'There was a network error. Please try again. (Error #2000)',
      }],
    },
    {
      tag: 'div',
      attrs: { 'data-test-selector': 'community-points-summary' },
      children: [{
        tag: 'button',
        attrs: { 'aria-label': 'Bits and Points Balances' },
        rect: { left: 630, top: 447, width: 100, height: 32 },
        children: [{ tag: 'div', attrs: { 'data-test-selector': 'copo-balance-string' }, text: '1,390' }],
      }],
    },
    {
      tag: 'div',
      attrs: { role: 'dialog' },
      rect: { left: 620, top: 100, width: 324, height: 378 },
      children: [{
        tag: 'div',
        cls: 'rewards-list',
        children: [{
          tag: 'div',
          cls: 'rewardListItem--abc',
          children: [
            {
              tag: 'button',
              rect: { left: 640, top: 160, width: 92, height: 92 },
              children: [
                { tag: 'img', attrs: { alt: 'Bônus +15% XP PokeIdle' } },
                { tag: 'div', attrs: { 'data-test-selector': 'cost' }, children: [{ tag: 'p', text: '300' }] },
              ],
            },
            { tag: 'p', attrs: { title: 'Bônus +15% XP PokeIdle' }, text: 'Bônus +15% XP PokeIdle' },
          ],
        }],
      }],
    },
  ], { href: 'https://www.twitch.tv/clovaobengala' });

  assert.equal(openFallbackDom.run(buildLocateScript({ platform: 'twitch', mode: 'opener' })).panelOpen, true);
  const foundReward = openFallbackDom.run(buildLocateScript({
    platform: 'twitch',
    mode: 'reward',
    type: 'xp',
    cost: 300,
    keyword: '\\bxp\\b',
  }));
  assert.equal(foundReward.found, true);
  assert.equal(foundReward.title, 'Bônus +15% XP PokeIdle');
});
