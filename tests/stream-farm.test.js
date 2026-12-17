'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { rewriteMasterPlaylist, isMasterPlaylist } = require('../electron/stream-farm/hls');
const { buildProbeScript } = require('../electron/stream-farm/page-scripts');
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
  assert.equal(normalizePlatformPreferences({ mode: 'browser' }).mode, 'browser');
  assert.equal(normalizePlatformPreferences({}).maxStreams, 0, 'all live channels by default');

  const config = normalizeStreamFarmConfig({ accounts: { main: { kick: { enabled: true } } } }, ['main', 'farm-1']);
  assert.equal(config.accounts.main.kick.enabled, true);
  assert.equal(config.accounts.main.twitch.enabled, false);
  assert.equal(config.accounts['farm-1'].twitch.autoRedeem, true);
  assert.equal(config.hideChat, true);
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
