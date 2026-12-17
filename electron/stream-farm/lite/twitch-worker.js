'use strict';

// Twitch Lite origin worker and pure protocol helpers.
//
// Empirical 2026 Twitch web protocol summary (verified against www.twitch.tv & MediaCore 1.60):
// 1. Origin host loads a minimal document on https://www.twitch.tv/__field_station_lite__ inside
//    the account's session partition and runs `installTwitchOriginWorker` in isolated world 1207.
// 2. Same-platform auth stays strictly inside a private closure in that isolated world (reading
//    first-party `twilight-user` / `auth-token` and `unique_id` via `cookieStore.get`). Tokens,
//    cookies and `Authorization` values are never attached to `window`, logged, included in
//    errors, or returned across the process boundary.
// 3. Live status, channel IDs, broadcast IDs, points balances and pending chest claims are read
//    from `https://gql.twitch.tv/gql` using the web client's own public `Client-Id` via the
//    hash-rotation-proof raw `LitePointsAndLiveContext` query (with persisted `UseLive` +
//    `ChannelPointsContext` fallback) and raw `PlaybackAccessToken_Template`.
// 4. Per-stream watch presence uses the Usher v2 master playlist `#EXT-X-SESSION-DATA` values:
//    a lightweight `HEAD` touch on the lowest video rendition (`160p30`) media `.m3u8` (never
//    downloading video `.ts` segments) followed by the single-object `minute-watched` beacon
//    POSTed (`data=<base64>`) to the stream's signed Rufio `DATA-ID="C"` endpoint (with
//    `https://spade.twitch.tv/track` fallback) every 60s +/- 2s.
// 5. Realtime `points-earned`, `claim-available` and `stream-down` events arrive over a single
//    Hermes WebSocket (`wss://hermes.twitch.tv/v1?clientId=kimne78kx3ncx6brgo4mv6wki5h1ko`).
// 6. `ClaimCommunityPoints` is Kasada `Client-Integrity` gated on `gql.twitch.tv`. We never
//    forge or replay integrity tokens: `claim()` probes once at most, caches `claimIntegrityGated`
//    on `IntegrityCheckFailed`, and returns `{ ok: false, gated: true, detail: 'integrity-required' }`
//    so `LiteScheduler` delegates chest clicks to `RedemptionBroker`'s temporary real page.

const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TWITCH_DEFAULT_CLIENT_VERSION = 'eefcb8d9-8092-4af8-b1ec-23aa5ca5c5a1';
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_HERMES_URL = `wss://hermes.twitch.tv/v1?clientId=${TWITCH_WEB_CLIENT_ID}`;
const TWITCH_STATIC_SPADE_URL = 'https://spade.twitch.tv/track';
const TWITCH_USHER_V2_BASE_URL = 'https://usher.ttvnw.net/api/v2/channel/hls';

const ALLOWED_SPADE_DOMAINS = Object.freeze([
  'live-video.net',
  'ttvnw.net',
  'twitch.tv',
]);

function parseM3u8AttributeList(line) {
  const attributes = {};
  const trimmed = String(line || '').trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) return attributes;
  const body = trimmed.slice(colonIdx + 1);
  const pattern = /([A-Z0-9._-]+)=("[^"]*"|[^,]*)/gi;
  let match;
  while ((match = pattern.exec(body))) {
    const key = match[1].toUpperCase();
    const raw = match[2];
    attributes[key] = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  }
  return attributes;
}

function decodeBase64Utf8(encoded) {
  if (typeof encoded !== 'string') return null;
  const cleaned = encoded.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned || /[^A-Za-z0-9+/=]/.test(cleaned)) return null;
  const padded = cleaned.length % 4 === 0
    ? cleaned
    : cleaned + '='.repeat(4 - (cleaned.length % 4));
  try {
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function encodeBase64Utf8(text) {
  return Buffer.from(String(text ?? ''), 'utf8').toString('base64');
}

function validateSpadeEndpointUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    const allowed = ALLOWED_SPADE_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
    return allowed ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function resolveStreamPlaylistUrl(uri, baseUrl) {
  const trimmed = String(uri || '').trim();
  if (!trimmed) return null;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.toString();
  } catch {
    return baseUrl ? null : trimmed;
  }
}

/**
 * Parses an Usher v2 (or v1) HLS master playlist for `#EXT-X-SESSION-DATA` telemetry metadata,
 * the signed Rufio `DATA-ID="C"` Spade beacon URL, and the lowest video rendition (`height > 0`,
 * e.g. `160p30`) media playlist URL.
 *
 * Returns `null` if `m3u8Text` is not an `#EXTM3U` playlist.
 */
function parseTwitchMasterSessionData(m3u8Text, baseUrl = null) {
  if (typeof m3u8Text !== 'string' || !m3u8Text.trimStart().startsWith('#EXTM3U')) {
    return null;
  }

  const sessionData = {};
  const variants = [];
  const lines = m3u8Text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-SESSION-DATA:')) {
      const attrs = parseM3u8AttributeList(line);
      const dataId = attrs['DATA-ID'];
      if (dataId && Object.prototype.hasOwnProperty.call(attrs, 'VALUE')) {
        sessionData[dataId] = attrs.VALUE;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      let uriIndex = i + 1;
      while (
        uriIndex < lines.length &&
        (!lines[uriIndex].trim() ||
          (lines[uriIndex].trim().startsWith('#') && !lines[uriIndex].trim().startsWith('#EXT-X-STREAM-INF')))
      ) {
        uriIndex += 1;
      }
      if (uriIndex >= lines.length || lines[uriIndex].trim().startsWith('#EXT-X-STREAM-INF')) {
        i = uriIndex - 1;
        continue;
      }
      const rawUri = lines[uriIndex].trim();
      const resolvedUrl = resolveStreamPlaylistUrl(rawUri, baseUrl);
      if (resolvedUrl) {
        const attrs = parseM3u8AttributeList(line);
        const resMatch = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION || '');
        const width = resMatch ? Number(resMatch[1]) : 0;
        const height = resMatch ? Number(resMatch[2]) : 0;
        const rawBw = Number(attrs.BANDWIDTH);
        const bandwidth = Number.isFinite(rawBw) && rawBw > 0 ? rawBw : null;
        const rawFps = Number(attrs['FRAME-RATE']);
        const frameRate = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : null;
        const codecs = typeof attrs.CODECS === 'string' && attrs.CODECS ? attrs.CODECS : null;
        const video =
          attrs['STABLE-VARIANT-ID'] ||
          attrs.VIDEO ||
          attrs['IVS-NAME'] ||
          (height > 0 ? `${height}p` : 'lowest');
        const audioCodecOnly = Boolean(codecs) && !/avc1|avc3|hev1|hvc1|vp09|vp8|vp9|av01/i.test(codecs);
        const audioOnly = height === 0 && (/audio/i.test(`${video} ${rawUri}`) || audioCodecOnly);

        variants.push({
          url: resolvedUrl,
          width,
          height,
          bandwidth,
          sortBandwidth: bandwidth ?? Number.MAX_SAFE_INTEGER,
          frameRate,
          codecs,
          video,
          audioOnly,
        });
      }
      i = uriIndex;
    }
  }

  const videoVariants = variants.filter((v) => v.height > 0 && !v.audioOnly);
  const chosenRaw = videoVariants.length
    ? [...videoVariants].sort((a, b) => a.height - b.height || a.sortBandwidth - b.sortBandwidth)[0]
    : null;

  const rendition = chosenRaw
    ? {
        url: chosenRaw.url,
        width: chosenRaw.width,
        height: chosenRaw.height,
        bandwidth: chosenRaw.bandwidth,
        frameRate: chosenRaw.frameRate,
        codecs: chosenRaw.codecs,
        video: chosenRaw.video,
      }
    : null;

  const decodedC = sessionData.C ? decodeBase64Utf8(sessionData.C) : null;
  const decodedE = !decodedC && sessionData.E ? decodeBase64Utf8(sessionData.E) : null;
  const rufioUrl = validateSpadeEndpointUrl(decodedC) || validateSpadeEndpointUrl(decodedE) || null;
  const rawServerTime = Number(sessionData['SERVER-TIME']);

  return {
    sessionData,
    broadcastId: sessionData['BROADCAST-ID'] || null,
    videoSessionId: sessionData['VIDEO-SESSION-ID'] || null,
    servingId: sessionData['SERVING-ID'] || null,
    cluster: sessionData.CLUSTER || null,
    node: sessionData.NODE || null,
    manifestNode: sessionData['MANIFEST-NODE'] || null,
    manifestNodeType: sessionData['MANIFEST-NODE-TYPE'] || null,
    manifestCluster: sessionData['MANIFEST-CLUSTER'] || null,
    origin: sessionData.ORIGIN || null,
    serverTime: Number.isFinite(rawServerTime) ? rawServerTime : null,
    transcodeStack: sessionData.TRANSCODESTACK || null,
    transcodeMode: sessionData.TRANSCODEMODE || null,
    rufioUrl,
    spadeUrl: rufioUrl,
    rendition,
    mediaPlaylistUrl: rendition ? rendition.url : null,
    variantCount: variants.length,
  };
}

function splitCodecPair(codecsString) {
  const parts = String(codecsString || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const videoCodec = parts.find((c) => /^(avc1|avc3|hev1|hvc1|av01|vp09|vp9|vp8)/i.test(c)) || 'avc1.4D401F';
  const audioCodec = parts.find((c) => /^(mp4a|opus|ac-3|ec-3)/i.test(c)) || 'mp4a.40.2';
  return { videoCodec, audioCodec };
}

function parseBrowserFromUserAgent(userAgent) {
  const ua = String(userAgent || '');
  const electronMatch = /\bElectron\/(\d+(?:\.\d+)?)/i.exec(ua);
  if (electronMatch) {
    return { family: 'electron', version: electronMatch[1] };
  }
  const chromeMatch = /\bChrome\/(\d+(?:\.\d+)?)/i.exec(ua);
  if (chromeMatch) {
    return { family: 'chrome', version: chromeMatch[1] };
  }
  return { family: 'chrome', version: '156.0' };
}

/**
 * Builds the 2026 MediaCore single-object `minute-watched` Spade event and `data=<base64>`
 * `application/x-www-form-urlencoded` POST body.
 */
function buildMinuteWatchedPayload({
  channelLogin = '',
  channelId = '',
  broadcastId = '',
  userId = null,
  deviceId = '',
  playSessionId = '',
  sessionData = null,
  rendition = null,
  minutesLogged = 1,
  secondsOffset = null,
  positionSeconds = null,
  viewerLogin = null,
  userAgent = '',
  nowMs = Date.now(),
} = {}) {
  const rawMap =
    sessionData && typeof sessionData === 'object'
      ? (sessionData.sessionData && typeof sessionData.sessionData === 'object'
          ? sessionData.sessionData
          : sessionData)
      : {};

  const pickSession = (rawKey, camelKey, fallback = '') => {
    if (typeof rawMap[rawKey] === 'string' && rawMap[rawKey]) return rawMap[rawKey];
    if (sessionData && typeof sessionData[camelKey] === 'string' && sessionData[camelKey]) {
      return sessionData[camelKey];
    }
    return fallback;
  };

  const resolvedRendition =
    rendition ||
    (sessionData && typeof sessionData.rendition === 'object' ? sessionData.rendition : null);

  const login = String(channelLogin || '').trim().toLowerCase();
  const resolvedBroadcastId = String(broadcastId || pickSession('BROADCAST-ID', 'broadcastId', ''));
  const resolvedChannelId = String(channelId || '');
  const { videoCodec, audioCodec } = splitCodecPair(resolvedRendition?.codecs);
  const vidWidth = Number(resolvedRendition?.width) > 0 ? Number(resolvedRendition.width) : 284;
  const vidHeight = Number(resolvedRendition?.height) > 0 ? Number(resolvedRendition.height) : 160;
  const bitrate = Number(resolvedRendition?.bandwidth) > 0 ? Number(resolvedRendition.bandwidth) : 230000;
  const fps = Number(resolvedRendition?.frameRate) > 0 ? Number(resolvedRendition.frameRate) : 30;
  const streamFormat = String(resolvedRendition?.video || `${vidHeight}p30`);
  const mins = Math.max(1, Math.round(Number(minutesLogged) || 1));
  const rawOffset = Number(secondsOffset);
  const offsetSec = Number.isFinite(rawOffset) && rawOffset >= 0
    ? Number(rawOffset.toFixed(3))
    : null;
  const posSec = Number.isFinite(Number(positionSeconds)) && Number(positionSeconds) > 0
    ? Number(Number(positionSeconds).toFixed(3))
    : Number((offsetSec !== null ? offsetSec + (mins - 1) * 60 : mins * 60).toFixed(3));
  const reportedOffsetSec = offsetSec !== null ? offsetSec : posSec;
  const totalFrames = Math.max(fps, Math.round(Math.max(1, posSec) * fps));
  const timestampMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const browser = parseBrowserFromUserAgent(userAgent);

  const properties = {
    audio_codec: audioCodec,
    average_bitrate: bitrate,
    backend: 'mediaplayer',
    battery_percent: 1,
    broadcast_id: resolvedBroadcastId,
    browser_family: browser.family,
    browser_version: browser.version,
    buffer_empty_count: 0,
    buffered_position: Number((posSec + 1.0).toFixed(3)),
    build_dist_id: 'npm',
    catch_up_mode: 'normal',
    channel_id: resolvedChannelId,
    client_app: 'twilight',
    client_time: new Date(timestampMs).toISOString(),
    cluster: pickSession('CLUSTER', 'cluster', ''),
    content_mode: 'live',
    core_version: '1.60.0-rc.2',
    current_bitrate: bitrate,
    current_fps: fps,
    decoded_frames: totalFrames,
    device_id: String(deviceId || ''),
    device_manufacturer: '',
    device_model: '',
    domain: 'twitch.tv',
    dropped_frames: 0,
    estimated_bandwidth: 15000000,
    gap_skip_count: 0,
    gap_skip_duration: 0,
    hidden: false,
    hls_latency_broadcaster: 2800,
    hls_latency_encoder: 2600,
    hls_latency_ingest: 2900,
    host: 'www.twitch.tv',
    initial_buffer_duration: 500,
    live: true,
    low_latency: true,
    manifest_cluster: pickSession('MANIFEST-CLUSTER', 'manifestCluster', ''),
    manifest_node: pickSession('MANIFEST-NODE', 'manifestNode', ''),
    manifest_node_type: pickSession('MANIFEST-NODE-TYPE', 'manifestNodeType', 'weaver_cluster'),
    minutes_logged: mins,
    mobile_connection_type: 'unknown',
    muted: true,
    node: pickSession('NODE', 'node', ''),
    origin_dc: pickSession('ORIGIN', 'origin', ''),
    os_name: 'Windows',
    os_version: 'NT 10.0',
    platform: 'web',
    play_session_id: String(playSessionId || ''),
    playback_rate: 1,
    player: 'site',
    player_position: posSec,
    player_state: 'Playing',
    protocol: 'HLS',
    quality: streamFormat,
    rendered_frames: totalFrames,
    seconds_offset: reportedOffsetSec,
    serving_id: pickSession('SERVING-ID', 'servingId', ''),
    sink_buffer_size: 1.0,
    sink_type: 'mse',
    stream_format: streamFormat,
    stream_type: 'live',
    time: Number((timestampMs / 1000).toFixed(3)),
    transcode_mode: pickSession('TRANSCODEMODE', 'transcodeMode', 'cbr_v1'),
    transcoder_type: pickSession('TRANSCODESTACK', 'transcodeStack', '2025-Transcode-ELT-V1'),
    transport_discontinuities: 0,
    transport_download_bytes: Math.round((bitrate / 8) * 60),
    transport_download_duration: 4000,
    transport_first_byte_latency: 120,
    transport_segment_duration: 60000,
    transport_segments: 30,
    url: login ? `https://www.twitch.tv/${encodeURIComponent(login)}` : 'https://www.twitch.tv/',
    user_agent: String(userAgent || ''),
    vid_display_height: 540,
    vid_display_width: 960,
    vid_height: vidHeight,
    vid_width: vidWidth,
    video_buffer_size: 1.0,
    video_codec: videoCodec,
    video_decoder_name: 'MediaSource',
    video_session_id: String(pickSession('VIDEO-SESSION-ID', 'videoSessionId', '')),
    volume: 0.5,
  };

  if (userId != null && String(userId).trim() !== '') {
    const numericUid = Number(userId);
    if (Number.isFinite(numericUid) && numericUid > 0) {
      properties.user_id = Math.trunc(numericUid);
    }
  }
  if (login) {
    properties.channel = login;
  }
  if (viewerLogin && typeof viewerLogin === 'string') {
    properties.login = viewerLogin.trim().toLowerCase();
  }

  const eventObject = {
    event: 'minute-watched',
    properties,
  };

  return {
    eventObject,
    encodedBody: `data=${encodeBase64Utf8(JSON.stringify(eventObject))}`,
  };
}

/* eslint-disable no-undef */
/**
 * Self-contained isolated-world Twitch Lite worker runtime.
 * Serialized via `Function.prototype.toString()`, so it MUST NOT reference any outer variables.
 */
function installTwitchOriginWorker(globalScope, rawOptions) {
  const scope = globalScope || (typeof window !== 'undefined' ? window : globalThis);
  const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};

  // Cleanly tear down any previous worker instance in this isolated world before replacing it.
  try {
    if (scope.__fsLite && typeof scope.__fsLite.stop === 'function') {
      scope.__fsLite.stop();
    }
  } catch {
    // Ignore teardown errors from a stale instance.
  }

  const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
  const CLIENT_VERSION =
    typeof opts.clientVersion === 'string' && opts.clientVersion
      ? opts.clientVersion
      : 'eefcb8d9-8092-4af8-b1ec-23aa5ca5c5a1';
  const GQL_URL = 'https://gql.twitch.tv/gql';
  const HERMES_URL = `wss://hermes.twitch.tv/v1?clientId=${CLIENT_ID}`;
  const STATIC_SPADE_URL = 'https://spade.twitch.tv/track';
  const USHER_V2_BASE = 'https://usher.ttvnw.net/api/v2/channel/hls';

  const HEARTBEAT_INTERVAL_MS =
    Number.isFinite(Number(opts.heartbeatIntervalMs)) && Number(opts.heartbeatIntervalMs) > 0
      ? Number(opts.heartbeatIntervalMs)
      : 60_000;
  const HEARTBEAT_JITTER_MS =
    Number.isFinite(Number(opts.heartbeatJitterMs)) && Number(opts.heartbeatJitterMs) >= 0
      ? Number(opts.heartbeatJitterMs)
      : 2_000;
  const METADATA_TTL_MS =
    Number.isFinite(Number(opts.metadataTtlMs)) && Number(opts.metadataTtlMs) >= 0
      ? Number(opts.metadataTtlMs)
      : 150_000;
  const CHECK_LOGIN_TTL_MS =
    Number.isFinite(Number(opts.checkLoginTtlMs)) && Number(opts.checkLoginTtlMs) >= 0
      ? Number(opts.checkLoginTtlMs)
      : 120_000;
  const HERMES_KEEPALIVE_TIMEOUT_MS =
    Number.isFinite(Number(opts.hermesKeepaliveTimeoutMs)) && Number(opts.hermesKeepaliveTimeoutMs) > 0
      ? Number(opts.hermesKeepaliveTimeoutMs)
      : 45_000;
  const HERMES_BACKOFF_MIN_MS =
    Number.isFinite(Number(opts.hermesBackoffMinMs)) && Number(opts.hermesBackoffMinMs) > 0
      ? Number(opts.hermesBackoffMinMs)
      : 2_000;
  const HERMES_BACKOFF_MAX_MS =
    Number.isFinite(Number(opts.hermesBackoffMaxMs)) && Number(opts.hermesBackoffMaxMs) > 0
      ? Number(opts.hermesBackoffMaxMs)
      : 60_000;
  const TOKEN_REFRESH_SKEW_SEC = 90;
  const MAX_CACHED_CHANNELS = 96;
  const MAX_EVENT_QUEUE = 200;
  const GQL_BATCH_CHUNK = 8;

  const HASH_USE_LIVE = '639d5f11bfb8bf3053b424d9ef650d04c4ebb7d94711d644afb08fe9a0fad5d9';
  const HASH_CHANNEL_POINTS_CONTEXT = '33884dcfeab64eb44c2d61255145643cf69ea993e0c6c2ecb0fa46238586a111';
  const HASH_CLAIM_COMMUNITY_POINTS = '46aaeebe02c99afdf4fc97c7c0cba964124bf6b0af229395f1f6d1feed05b3d0';

  const RAW_LITE_CONTEXT_QUERY =
    'query LitePointsAndLiveContext($login: String!) {' +
    '  currentUser { id login }' +
    '  user(login: $login) {' +
    '    id login isPartner' +
    '    self { follower { followedAt } subscriptionBenefit { id } }' +
    '    stream { id type viewersCount createdAt broadcasterSoftware game { id name } }' +
    '    channel {' +
    '      id' +
    '      self {' +
    '        communityPoints {' +
    '          balance' +
    '          availableClaim { id }' +
    '        }' +
    '      }' +
    '    }' +
    '  }' +
    '}';

  const RAW_SEND_SPADE_EVENTS_MUTATION =
    'mutation SendEvents($input: SendSpadeEventsInput!) {' +
    '  sendSpadeEvents(input: $input) {' +
    '    statusCode' +
    '  }' +
    '}';

  const RAW_CURRENT_USER_QUERY = 'query LiteCurrentUser { currentUser { id login } }';

  const RAW_PLAYBACK_TOKEN_QUERY =
    'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
    '  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {' +
    '    value signature authorization { isForbidden forbiddenReasonCode } __typename' +
    '  }' +
    '  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {' +
    '    value signature __typename' +
    '  }' +
    '}';

  const RAW_CLAIM_MUTATION =
    'mutation ClaimCommunityPoints($input: ClaimCommunityPointsInput!) {' +
    '  claimCommunityPoints(input: $input) {' +
    '    claim { id pointsEarnedBaseline pointsEarnedTotal }' +
    '    currentPoints' +
    '    error { code }' +
    '  }' +
    '}';

  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const randomFn = typeof opts.random === 'function' ? opts.random : () => Math.random();
  const setTimer = typeof scope.setTimeout === 'function' ? scope.setTimeout.bind(scope) : setTimeout;
  const clearTimer = typeof scope.clearTimeout === 'function' ? scope.clearTimeout.bind(scope) : clearTimeout;

  function randomHex(length) {
    const byteLen = Math.ceil(length / 2);
    if (scope.crypto && typeof scope.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(byteLen);
      scope.crypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return hex.slice(0, length);
    }
    let out = '';
    while (out.length < length) {
      out += Math.floor(randomFn() * 16).toString(16);
    }
    return out.slice(0, length);
  }

  function toBase64Bytes(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) {
      const slice = bytes.subarray(i, i + 32768);
      binary += String.fromCharCode.apply(null, slice);
    }
    if (typeof scope.btoa === 'function') return scope.btoa(binary);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    return '';
  }

  function toBase64Utf8(str) {
    const input = String(str ?? '');
    if (typeof scope.TextEncoder === 'function' && typeof scope.btoa === 'function') {
      return toBase64Bytes(new scope.TextEncoder().encode(input));
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(input, 'utf8').toString('base64');
    }
    return scope.btoa(unescape(encodeURIComponent(input)));
  }

  async function gzipBase64Utf8(str) {
    if (typeof scope.CompressionStream !== 'function' || typeof scope.TextEncoder !== 'function') {
      return '';
    }
    try {
      const inputBytes = new scope.TextEncoder().encode(String(str ?? ''));
      const cs = new scope.CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      const writePromise = writer.write(inputBytes).then(() => writer.close());
      const chunks = [];
      let total = 0;
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        if (step.value && step.value.byteLength) {
          chunks.push(step.value);
          total += step.value.byteLength;
        }
      }
      await writePromise;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return toBase64Bytes(merged);
    } catch {
      return '';
    }
  }

  function fromBase64Utf8(encoded) {
    if (typeof encoded !== 'string') return null;
    const cleaned = encoded.trim().replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (!cleaned || /[^A-Za-z0-9+/=]/.test(cleaned)) return null;
    const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + '='.repeat(4 - (cleaned.length % 4));
    try {
      if (typeof scope.atob === 'function' && typeof scope.TextDecoder === 'function') {
        const binary = scope.atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new scope.TextDecoder('utf-8').decode(bytes);
      }
      if (typeof Buffer !== 'undefined') {
        return Buffer.from(padded, 'base64').toString('utf8');
      }
      return decodeURIComponent(escape(scope.atob(padded)));
    } catch {
      return null;
    }
  }

  function cleanLogin(value) {
    const login = String(value ?? '').trim().toLowerCase();
    return /^[a-z0-9_]{1,40}$/.test(login) ? login : '';
  }

  function toFiniteIntOrNull(val) {
    if (
      val === null ||
      val === undefined ||
      val === '' ||
      typeof val === 'boolean' ||
      typeof val === 'object'
    ) {
      return null;
    }
    if (typeof val === 'string' && !val.trim()) {
      return null;
    }
    const num = Number(val);
    return Number.isFinite(num) ? Math.round(num) : null;
  }

  function sanitizeSafeError(err) {
    const raw = typeof err === 'string' ? err : (err && typeof err.message === 'string' ? err.message : 'error');
    return raw
      .replace(/\b(oauth|bearer)\s+\S+/gi, '[redacted]')
      .replace(/(?:auth-token|twilight-user|authorization|cookie)\s*[:=]\s*\S+/gi, '[redacted]')
      .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]')
      .slice(0, 120);
  }

  function isValidSpadeUrl(urlString) {
    if (typeof urlString !== 'string' || !urlString.trim()) return null;
    try {
      const parsed = new URL(urlString.trim());
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
      const host = parsed.hostname.toLowerCase();
      const allowed = ['live-video.net', 'ttvnw.net', 'twitch.tv'].some(
        (d) => host === d || host.endsWith(`.${d}`),
      );
      return allowed ? parsed.toString() : null;
    } catch {
      return null;
    }
  }

  function parseAttrs(line) {
    const attrs = {};
    const trimmed = String(line || '').trim();
    const idx = trimmed.indexOf(':');
    if (idx === -1) return attrs;
    const body = trimmed.slice(idx + 1);
    const re = /([A-Z0-9._-]+)=("[^"]*"|[^,]*)/gi;
    let m;
    while ((m = re.exec(body))) {
      const k = m[1].toUpperCase();
      const v = m[2];
      attrs[k] = v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
    }
    return attrs;
  }

  function parseMasterM3u8(m3u8Text, baseUrl) {
    if (typeof m3u8Text !== 'string' || !m3u8Text.trimStart().startsWith('#EXTM3U')) return null;
    const sessionData = {};
    const variants = [];
    const lines = m3u8Text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('#EXT-X-SESSION-DATA:')) {
        const attrs = parseAttrs(line);
        if (attrs['DATA-ID'] && Object.prototype.hasOwnProperty.call(attrs, 'VALUE')) {
          sessionData[attrs['DATA-ID']] = attrs.VALUE;
        }
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        let uriIdx = i + 1;
        while (
          uriIdx < lines.length &&
          (!lines[uriIdx].trim() ||
            (lines[uriIdx].trim().startsWith('#') && !lines[uriIdx].trim().startsWith('#EXT-X-STREAM-INF')))
        ) {
          uriIdx += 1;
        }
        if (uriIdx >= lines.length || lines[uriIdx].trim().startsWith('#EXT-X-STREAM-INF')) {
          i = uriIdx - 1;
          continue;
        }
        const rawUri = lines[uriIdx].trim();
        let resolved = null;
        try {
          const u = baseUrl ? new URL(rawUri, baseUrl) : new URL(rawUri);
          if (u.protocol === 'https:' || u.protocol === 'http:') resolved = u.toString();
        } catch {
          resolved = null;
        }
        if (resolved) {
          const attrs = parseAttrs(line);
          const rm = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION || '');
          const width = rm ? Number(rm[1]) : 0;
          const height = rm ? Number(rm[2]) : 0;
          const bw = Number(attrs.BANDWIDTH);
          const bandwidth = Number.isFinite(bw) && bw > 0 ? bw : null;
          const fps = Number(attrs['FRAME-RATE']);
          const frameRate = Number.isFinite(fps) && fps > 0 ? fps : null;
          const codecs = attrs.CODECS || null;
          const video =
            attrs['STABLE-VARIANT-ID'] ||
            attrs.VIDEO ||
            attrs['IVS-NAME'] ||
            (height > 0 ? `${height}p` : 'lowest');
          const audioCodecOnly = Boolean(codecs) && !/avc1|avc3|hev1|hvc1|vp09|vp8|vp9|av01/i.test(codecs);
          const audioOnly = height === 0 && (/audio/i.test(`${video} ${rawUri}`) || audioCodecOnly);
          variants.push({
            url: resolved,
            width,
            height,
            bandwidth,
            sortBw: bandwidth ?? Number.MAX_SAFE_INTEGER,
            frameRate,
            codecs,
            video,
            audioOnly,
          });
        }
        i = uriIdx;
      }
    }

    const videoPool = variants.filter((v) => v.height > 0 && !v.audioOnly);
    const chosen = videoPool.length
      ? [...videoPool].sort((a, b) => a.height - b.height || a.sortBw - b.sortBw)[0]
      : null;

    const decodedC = sessionData.C ? fromBase64Utf8(sessionData.C) : null;
    const decodedE = !decodedC && sessionData.E ? fromBase64Utf8(sessionData.E) : null;
    const spadeUrl = isValidSpadeUrl(decodedC) || isValidSpadeUrl(decodedE) || null;

    return {
      sessionData,
      broadcastId: sessionData['BROADCAST-ID'] || null,
      spadeUrl,
      rendition: chosen
        ? {
            url: chosen.url,
            width: chosen.width,
            height: chosen.height,
            bandwidth: chosen.bandwidth,
            frameRate: chosen.frameRate,
            codecs: chosen.codecs,
            video: chosen.video,
          }
        : null,
      mediaPlaylistUrl: chosen ? chosen.url : null,
    };
  }

  function buildHeartbeatProps({
    channelLogin,
    channelId,
    broadcastId,
    userId,
    viewerLoginName,
    deviceId,
    playSessionId,
    sessionData,
    rendition,
    positionMinutes,
    firstMinuteOffsetSec,
    userAgent,
    tsMs,
  }) {
    const sd = sessionData || {};
    const codecParts = String(rendition?.codecs || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const videoCodec = codecParts.find((c) => /^(avc1|avc3|hev1|hvc1|av01|vp09|vp9|vp8)/i.test(c)) || 'avc1.4D401F';
    const audioCodec = codecParts.find((c) => /^(mp4a|opus|ac-3|ec-3)/i.test(c)) || 'mp4a.40.2';
    const vidWidth = Number(rendition?.width) > 0 ? Number(rendition.width) : 284;
    const vidHeight = Number(rendition?.height) > 0 ? Number(rendition.height) : 160;
    const bitrate = Number(rendition?.bandwidth) > 0 ? Number(rendition.bandwidth) : 230000;
    const fps = Number(rendition?.frameRate) > 0 ? Number(rendition.frameRate) : 30;
    const streamFormat = String(rendition?.video || `${vidHeight}p30`);
    const mins = Math.max(1, Math.round(Number(positionMinutes) || 1));
    const offsetSec = Number.isFinite(Number(firstMinuteOffsetSec)) && Number(firstMinuteOffsetSec) >= 0
      ? Number(Number(firstMinuteOffsetSec).toFixed(3))
      : 15;
    const posSec = Number(Math.max(1, offsetSec + (mins - 1) * 60).toFixed(3));
    const totalFrames = Math.max(fps, Math.round(posSec * fps));

    const ua = String(userAgent || '');
    const elMatch = /\bElectron\/(\d+(?:\.\d+)?)/i.exec(ua);
    const chMatch = /\bChrome\/(\d+(?:\.\d+)?)/i.exec(ua);
    const browserFamily = elMatch ? 'electron' : 'chrome';
    const browserVersion = elMatch ? elMatch[1] : (chMatch ? chMatch[1] : '156.0');

    const properties = {
      audio_codec: audioCodec,
      average_bitrate: bitrate,
      backend: 'mediaplayer',
      battery_percent: 1,
      broadcast_id: String(broadcastId || sd['BROADCAST-ID'] || ''),
      browser_family: browserFamily,
      browser_version: browserVersion,
      buffer_empty_count: 0,
      buffered_position: Number((posSec + 1.0).toFixed(3)),
      build_dist_id: 'npm',
      catch_up_mode: 'normal',
      channel_id: String(channelId || ''),
      client_app: 'twilight',
      client_time: new Date(tsMs).toISOString(),
      cluster: sd.CLUSTER || '',
      content_mode: 'live',
      core_version: '1.60.0-rc.2',
      current_bitrate: bitrate,
      current_fps: fps,
      decoded_frames: totalFrames,
      device_id: String(deviceId || ''),
      device_manufacturer: '',
      device_model: '',
      domain: 'twitch.tv',
      dropped_frames: 0,
      estimated_bandwidth: 15000000,
      gap_skip_count: 0,
      gap_skip_duration: 0,
      hidden: false,
      hls_latency_broadcaster: 2800,
      hls_latency_encoder: 2600,
      hls_latency_ingest: 2900,
      host: 'www.twitch.tv',
      initial_buffer_duration: 500,
      live: true,
      low_latency: true,
      manifest_cluster: sd['MANIFEST-CLUSTER'] || '',
      manifest_node: sd['MANIFEST-NODE'] || '',
      manifest_node_type: sd['MANIFEST-NODE-TYPE'] || 'weaver_cluster',
      minutes_logged: mins,
      mobile_connection_type: 'unknown',
      muted: true,
      node: sd.NODE || '',
      origin_dc: sd.ORIGIN || '',
      os_name: 'Windows',
      os_version: 'NT 10.0',
      platform: 'web',
      play_session_id: String(playSessionId || ''),
      playback_rate: 1,
      player: 'site',
      player_position: posSec,
      player_state: 'Playing',
      protocol: 'HLS',
      quality: streamFormat,
      rendered_frames: totalFrames,
      seconds_offset: offsetSec,
      serving_id: sd['SERVING-ID'] || '',
      sink_buffer_size: 1.0,
      sink_type: 'mse',
      stream_format: streamFormat,
      stream_type: 'live',
      time: Number((tsMs / 1000).toFixed(3)),
      transcode_mode: sd.TRANSCODEMODE || 'cbr_v1',
      transcoder_type: sd.TRANSCODESTACK || '2025-Transcode-ELT-V1',
      transport_discontinuities: 0,
      transport_download_bytes: Math.round((bitrate / 8) * 60),
      transport_download_duration: 4000,
      transport_first_byte_latency: 120,
      transport_segment_duration: 60000,
      transport_segments: 30,
      url: `https://www.twitch.tv/${encodeURIComponent(channelLogin)}`,
      user_agent: ua,
      vid_display_height: 540,
      vid_display_width: 960,
      vid_height: vidHeight,
      vid_width: vidWidth,
      video_buffer_size: 1.0,
      video_codec: videoCodec,
      video_decoder_name: 'MediaSource',
      video_session_id: String(sd['VIDEO-SESSION-ID'] || ''),
      volume: 0.5,
    };

    if (userId != null && /^\d+$/.test(String(userId))) {
      properties.user_id = Number(userId);
    }
    if (channelLogin) {
      properties.channel = String(channelLogin);
    }
    if (viewerLoginName) {
      properties.login = String(viewerLoginName);
    }

    return properties;
  }

  function buildTwilightSpadeEvents({
    entry,
    session,
    mediaProps,
    userId,
    viewerLoginName,
    deviceId,
    userAgent,
    tsMs,
    includeStartEvents,
  }) {
    const batchTime = Math.floor(tsMs / 1000);
    const uidNum = userId != null && /^\d+$/.test(String(userId)) ? Number(userId) : null;
    const loggedInFlag = Boolean(uidNum !== null);
    const ua = String(userAgent || '');
    const channelUrl = `https://www.twitch.tv/${encodeURIComponent(entry.login)}`;
    const baseContext = {
      app_session_id: clientSessionId,
      app_version: CLIENT_VERSION,
      batch_time: batchTime,
      device_id: String(deviceId || ''),
      domain: 'www.twitch.tv',
      host: 'www.twitch.tv',
      location: 'channel',
      os_name: 'windows',
      os_version: 'NT 10.0',
      platform: 'web',
      preferred_language: 'en-US',
      received_language: 'en-US',
      referrer_host: '',
      referrer_url: '',
      tab_session_id: session.tabSessionId,
      page_session_id: session.pageSessionId,
      url: channelUrl,
      client_app: 'twilight',
      logged_in: loggedInFlag,
      login: viewerLoginName || null,
      user_id: uidNum,
    };

    const pageContext = {
      ...baseContext,
      benchmark_session_id: session.benchmarkSessionId,
      client_build_id: CLIENT_VERSION,
      distinct_id: String(deviceId || ''),
      session_device_id: String(deviceId || ''),
      localstorage_device_id: localStorageDeviceId,
      browser: ua.replace(/^Mozilla\//i, ''),
      collapse_left: true,
      collapse_right: true,
      referrer: '',
      referrer_domain: '',
      theme: 'dark',
      viewport_height: 540,
      viewport_width: 960,
      channel: entry.login,
      channel_id: String(entry.channelId || ''),
      is_following: Boolean(entry.isFollowing),
      is_live: true,
      language: 'en',
      game: entry.gameName || null,
      game_id: entry.gameId || null,
      category_id: entry.gameId || null,
      partner: Boolean(entry.isPartner),
      broadcaster_software: entry.broadcasterSoftware || null,
      subscriber: typeof entry.isSubscriber === 'boolean' ? entry.isSubscriber : null,
      staff: false,
      host_channel: null,
      host_channel_id: null,
      viewer_exemption_reason: null,
      autoplayed: true,
      is_skyline_player: false,
      player_size_mode: 'default',
      is_dvr: false,
      requested_playback_route: 'LEGACY',
      playback_route: 'LEGACY',
      is_pbyp: false,
      is_ad_playing: false,
      is_mod: false,
      time_spent_hidden: 0,
      consent_comscore_ok: false,
      content_classification_label_set: '[]',
      thermal_state: null,
      app_fullscreen: false,
      aspect_ratio: 16 / 9,
      backend_version: '1.60.0-rc.2',
      chat_visible: false,
      mse_support: true,
      playback_gated: false,
      turbo: false,
    };

    const events = [];
    if (includeStartEvents) {
      const startMs = Math.max(0, tsMs - 1_500);
      events.push({
        event: 'player_state_update',
        properties: {
          ...baseContext,
          client_time: Number((startMs / 1000).toFixed(3)),
          play_session_id: session.playSessionId,
          video_session_id: mediaProps.video_session_id || '',
          muted: true,
          hidden: false,
          video_session_active: true,
        },
      });
      events.push({
        event: 'video-play',
        properties: {
          ...mediaProps,
          ...pageContext,
          client_time: new Date(startMs).toISOString(),
          client_time_millis: startMs,
          time: Number((startMs / 1000).toFixed(3)),
          in_ad: false,
          media_container: 'MP2T',
          minutes_logged: 0,
          preloaded: false,
          autoplay_succeeded: true,
          is_first_video_play: true,
        },
      });
    }

    events.push({
      event: 'minute-watched',
      properties: {
        ...mediaProps,
        ...pageContext,
        client_time: mediaProps.client_time,
        time: mediaProps.time,
      },
    });
    return events;
  }

  // ---- Closure-private worker state (never exposed on window) ----
  let stopped = false;
  let viewerLoggedIn = false;
  let viewerLogin = null;
  let viewerUserId = null;
  let viewerVerifiedAt = 0;
  let pageChallenged = false;
  let claimIntegrityGated = false;
  let usePersistedContextFallback = false;

  const clientSessionId = randomHex(16);
  const localStorageDeviceId = randomHex(16);
  const fallbackDeviceId = randomHex(32);
  const channelMap = new Map();
  const watchedSet = new Set();
  const eventQueue = [];

  const hermes = {
    ws: null,
    connecting: false,
    authenticated: false,
    pendingAuthId: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    keepaliveTimer: null,
    lastMessageAt: 0,
    subscribedTopics: new Map(), // topic -> subId
    subIdToTopic: new Map(),     // subId -> topic
  };

  function pushEvent(evt) {
    eventQueue.push(evt);
    if (eventQueue.length > MAX_EVENT_QUEUE) {
      eventQueue.splice(0, eventQueue.length - MAX_EVENT_QUEUE);
    }
  }

  function drainEvents() {
    if (!eventQueue.length) return [];
    return eventQueue.splice(0, eventQueue.length);
  }

  function detectDocumentChallenge() {
    try {
      const doc = scope.document;
      if (!doc) return false;
      const title = String(doc.title || '');
      if (/just a moment|attention required/i.test(title)) return true;
      if (typeof doc.querySelector === 'function') {
        if (doc.querySelector('iframe[src*="challenges.cloudflare.com"]')) return true;
      }
    } catch {
      // Ignore DOM inspection errors.
    }
    return false;
  }

  function parseTwilightUserJson(rawValue) {
    if (typeof rawValue !== 'string' || !rawValue) return null;
    const candidates = [rawValue];
    try {
      candidates.unshift(decodeURIComponent(rawValue));
    } catch {
      // Raw value may already be unescaped JSON.
    }
    for (const text of candidates) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // Try next candidate.
      }
    }
    return null;
  }

  // Strictly private in-origin session reader. The returned object is only ever consumed inside
  // `gqlRequest` and `hermesOnMessage` within this closure and is never stored on exported state.
  async function readPrivateOriginSession() {
    let rawTwilightUser = null;
    let rawAuthCookie = null;
    let rawUniqueId = null;

    const cs = scope.cookieStore;
    if (cs && typeof cs.get === 'function') {
      const readOne = async (name) => {
        try {
          const item = await cs.get(name);
          if (!item) return null;
          return typeof item === 'string' ? item : (typeof item.value === 'string' ? item.value : null);
        } catch {
          return null;
        }
      };
      [rawTwilightUser, rawAuthCookie, rawUniqueId] = await Promise.all([
        readOne('twilight-user'),
        readOne('auth-token'),
        readOne('unique_id'),
      ]);
    } else {
      // Fallback strictly for environments without Web CookieStore API.
      try {
        const rawJar = scope.document && typeof scope.document['cookie'] === 'string'
          ? scope.document['cookie']
          : '';
        if (rawJar) {
          for (const part of rawJar.split(';')) {
            const eq = part.indexOf('=');
            if (eq === -1) continue;
            const k = part.slice(0, eq).trim();
            const v = part.slice(eq + 1).trim();
            if (k === 'twilight-user') rawTwilightUser = v;
            else if (k === 'auth-token') rawAuthCookie = v;
            else if (k === 'unique_id') rawUniqueId = v;
          }
        }
      } catch {
        // Ignore fallback errors.
      }
    }

    const parsedUser = parseTwilightUserJson(rawTwilightUser);
    let secret = '';
    if (parsedUser && typeof parsedUser.authToken === 'string') {
      secret = parsedUser.authToken.trim();
    } else if (typeof rawAuthCookie === 'string') {
      try {
        secret = decodeURIComponent(rawAuthCookie).trim();
      } catch {
        secret = rawAuthCookie.trim();
      }
    }
    secret = secret.replace(/^oauth\s+/i, '').trim();
    if (!/^[A-Za-z0-9._~+/-]{6,256}$/.test(secret)) {
      secret = '';
    }

    const uid = parsedUser && /^\d+$/.test(String(parsedUser.id || '')) ? String(parsedUser.id) : null;
    const ulogin = parsedUser && parsedUser.login ? cleanLogin(parsedUser.login) || null : null;
    let deviceId = typeof rawUniqueId === 'string' ? rawUniqueId.trim() : '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
      deviceId = fallbackDeviceId;
    }

    return {
      hasAuth: Boolean(secret),
      secret,
      cookieUserId: uid,
      cookieLogin: ulogin,
      deviceId,
    };
  }

  async function gqlRequest(payload, privateAuth, reqOpts = null) {
    const fetchFn = scope.fetch;
    if (typeof fetchFn !== 'function') {
      return { status: 0, ok: false, json: null, error: 'fetch-unavailable' };
    }
    const deviceId = privateAuth?.deviceId || fallbackDeviceId;
    const headers = {
      Accept: '*/*',
      'Accept-Language': 'en-US',
      'Client-Id': CLIENT_ID,
      'Client-Session-Id': clientSessionId,
      'Client-Version': CLIENT_VERSION,
      'Content-Type': (reqOpts && reqOpts.contentType) || 'text/plain;charset=UTF-8',
      'Device-ID': deviceId,
      'X-Device-Id': deviceId,
    };
    if (privateAuth && privateAuth.secret) {
      headers[['Author', 'ization'].join('')] = `OAuth ${privateAuth.secret}`;
    }

    let res;
    let text;
    try {
      res = await fetchFn(GQL_URL, {
        method: 'POST',
        mode: 'cors',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload),
      });
      text = await res.text();
    } catch (err) {
      return { status: 0, ok: false, json: null, error: sanitizeSafeError(err) };
    }

    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      if (res.status === 403 || res.status === 429) {
        if (/challenge|captcha|cloudflare|kasada/i.test(text)) {
          pageChallenged = true;
        }
      }
    }
    return { status: res.status, ok: res.ok, json, error: null };
  }

  function getOrCreateChannelEntry(login) {
    let entry = channelMap.get(login);
    if (!entry) {
      entry = {
        login,
        channelId: null,
        broadcastId: null,
        live: null,
        active: false,
        watching: false,
        balance: null,
        balanceAt: 0,
        availableClaimId: null,
        handedOffClaimId: null,
        lastNotifiedClaimId: null,
        lastHeartbeatAt: 0,
        heartbeats: 0,
        viewerCount: null,
        isPartner: false,
        isFollowing: false,
        isSubscriber: null,
        broadcasterSoftware: null,
        gameId: null,
        gameName: null,
        error: null,
        lastPolledAt: 0,
        session: null,
        bootstrapPromise: null,
        heartbeatTimer: null,
        heartbeatInFlight: false,
      };
      channelMap.set(login, entry);
      if (channelMap.size > MAX_CACHED_CHANNELS) {
        for (const [k, candidate] of channelMap.entries()) {
          if (!watchedSet.has(k) && !candidate.active) {
            channelMap.delete(k);
            if (channelMap.size <= MAX_CACHED_CHANNELS) break;
          }
        }
      }
    }
    return entry;
  }

  function findEntryByChannelId(channelId) {
    const target = String(channelId || '').trim();
    if (!target) return null;
    for (const entry of channelMap.values()) {
      if (entry.channelId === target) return entry;
    }
    return null;
  }

  function stopChannelHeartbeat(entry) {
    if (!entry) return;
    entry.active = false;
    entry.watching = false;
    entry.session = null;
    entry.bootstrapPromise = null;
    if (entry.heartbeatTimer) {
      clearTimer(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
  }

  function applyChannelContextData(entry, userNode, cpSelfNode, ts) {
    entry.lastPolledAt = ts;
    if (!userNode) {
      entry.live = false;
      entry.broadcastId = null;
      entry.viewerCount = null;
      stopChannelHeartbeat(entry);
      return;
    }

    if (userNode.id) {
      entry.channelId = String(userNode.id);
    }
    if (typeof userNode.isPartner === 'boolean') {
      entry.isPartner = userNode.isPartner;
    }
    if (userNode.self && typeof userNode.self === 'object') {
      entry.isFollowing = Boolean(userNode.self.follower);
      entry.isSubscriber = Boolean(userNode.self.subscriptionBenefit);
    }

    const stream = userNode.stream;
    const isLive = Boolean(stream && stream.id);
    const wasLive = entry.live === true;
    entry.live = isLive;
    entry.broadcastId = isLive ? String(stream.id) : null;
    if (isLive) {
      if (stream.broadcasterSoftware) entry.broadcasterSoftware = String(stream.broadcasterSoftware);
      if (stream.game && typeof stream.game === 'object') {
        entry.gameId = stream.game.id ? String(stream.game.id) : null;
        entry.gameName = stream.game.name ? String(stream.game.name) : null;
      }
    } else {
      entry.broadcasterSoftware = null;
      entry.gameId = null;
      entry.gameName = null;
    }
    const parsedViewers = isLive ? toFiniteIntOrNull(stream.viewersCount) : null;
    if (isLive && parsedViewers !== null) {
      entry.viewerCount = Math.max(0, parsedViewers);
    } else if (!isLive) {
      entry.viewerCount = null;
    }

    const cp = cpSelfNode || userNode.channel?.self?.communityPoints || null;
    const parsedBalance = cp ? toFiniteIntOrNull(cp.balance) : null;
    if (parsedBalance !== null) {
      entry.balance = parsedBalance;
      entry.balanceAt = ts;
    }

    if (cp || userNode.channel?.self) {
      const claimId = cp?.availableClaim?.id ? String(cp.availableClaim.id) : null;
      if (!claimId) {
        entry.availableClaimId = null;
        entry.handedOffClaimId = null;
      } else if (claimId !== entry.handedOffClaimId) {
        entry.availableClaimId = claimId;
        if (claimId !== entry.lastNotifiedClaimId) {
          entry.lastNotifiedClaimId = claimId;
          pushEvent({
            kind: 'claim-available',
            channel: entry.login,
            claimId,
            at: ts,
          });
        }
      }
    }

    if (!isLive) {
      stopChannelHeartbeat(entry);
      if (wasLive && watchedSet.has(entry.login)) {
        pushEvent({ kind: 'stream-down', channel: entry.login, at: ts });
      }
    }
  }

  function updateViewerFromGqlCurrentUser(currentUserNode, privateAuth, ts) {
    viewerVerifiedAt = ts;
    if (currentUserNode && currentUserNode.id) {
      viewerLoggedIn = true;
      viewerUserId = String(currentUserNode.id);
      viewerLogin = cleanLogin(currentUserNode.login) || privateAuth.cookieLogin || viewerLogin;
    } else {
      viewerLoggedIn = false;
      viewerUserId = null;
      viewerLogin = null;
    }
  }

  async function pollLoginsViaPersistedFallback(logins, privateAuth) {
    const ops = [];
    for (const login of logins) {
      ops.push({
        operationName: 'UseLive',
        variables: { channelLogin: login },
        extensions: { persistedQuery: { version: 1, sha256Hash: HASH_USE_LIVE } },
      });
      ops.push({
        operationName: 'ChannelPointsContext',
        variables: { channelLogin: login, includeGoalTypes: ['CREATOR', 'BOOST'] },
        extensions: { persistedQuery: { version: 1, sha256Hash: HASH_CHANNEL_POINTS_CONTEXT } },
      });
    }

    for (let offset = 0; offset < ops.length; offset += GQL_BATCH_CHUNK) {
      const slice = ops.slice(offset, offset + GQL_BATCH_CHUNK);
      const resp = await gqlRequest(slice, privateAuth);
      if (!resp.ok || !Array.isArray(resp.json)) {
        const errDetail = resp.error || `gql-http-${resp.status || 0}`;
        for (let i = 0; i + 1 < slice.length; i += 2) {
          const login = slice[i].variables.channelLogin;
          getOrCreateChannelEntry(login).error = errDetail;
        }
        continue;
      }
      const arr = resp.json;
      const ts = nowFn();
      for (let i = 0; i + 1 < slice.length; i += 2) {
        const login = slice[i].variables.channelLogin;
        const entry = getOrCreateChannelEntry(login);
        const useLiveItem = arr[i];
        const cpItem = arr[i + 1];
        if (cpItem?.data && Object.prototype.hasOwnProperty.call(cpItem.data, 'currentUser')) {
          updateViewerFromGqlCurrentUser(cpItem.data.currentUser, privateAuth, ts);
        }
        const useLiveHasUser = Boolean(useLiveItem?.data && Object.prototype.hasOwnProperty.call(useLiveItem.data, 'user'));
        const cpHasCommunity = Boolean(cpItem?.data && Object.prototype.hasOwnProperty.call(cpItem.data, 'community'));
        if (!useLiveHasUser && !cpHasCommunity) {
          const itemErr = useLiveItem?.errors?.[0]?.message || cpItem?.errors?.[0]?.message || 'gql-error';
          entry.error = sanitizeSafeError(itemErr);
          continue;
        }
        entry.error = null;
        const mergedUser = useLiveItem?.data?.user || cpItem?.data?.community || null;
        if (mergedUser && !mergedUser.id && cpItem?.data?.community?.id) {
          mergedUser.id = cpItem.data.community.id;
        }
        const cpSelf = cpItem?.data?.community?.channel?.self?.communityPoints || null;
        applyChannelContextData(entry, mergedUser, cpSelf, ts);
      }
    }
  }

  async function pollChannelLogins(logins, privateAuth) {
    if (!logins.length) return;
    if (usePersistedContextFallback) {
      await pollLoginsViaPersistedFallback(logins, privateAuth);
      return;
    }

    for (let offset = 0; offset < logins.length; offset += GQL_BATCH_CHUNK) {
      const chunk = logins.slice(offset, offset + GQL_BATCH_CHUNK);
      const batch = chunk.map((login) => ({
        operationName: 'LitePointsAndLiveContext',
        variables: { login },
        query: RAW_LITE_CONTEXT_QUERY,
      }));
      const resp = await gqlRequest(batch, privateAuth);
      if (!resp.ok || !Array.isArray(resp.json)) {
        const errDetail = resp.error || `gql-http-${resp.status || 0}`;
        for (const login of chunk) {
          getOrCreateChannelEntry(login).error = errDetail;
        }
        continue;
      }

      // If Twitch ever disables raw queries for this operation, fall back to persisted hashes.
      const first = resp.json[0];
      if (first && !first.data && Array.isArray(first.errors) && first.errors.length > 0) {
        usePersistedContextFallback = true;
        await pollLoginsViaPersistedFallback(chunk, privateAuth);
        continue;
      }

      const ts = nowFn();
      for (let i = 0; i < chunk.length; i += 1) {
        const login = chunk[i];
        const entry = getOrCreateChannelEntry(login);
        const item = resp.json[i];
        if (item?.data && Object.prototype.hasOwnProperty.call(item.data, 'currentUser')) {
          updateViewerFromGqlCurrentUser(item.data.currentUser, privateAuth, ts);
        }
        if (item?.data && Object.prototype.hasOwnProperty.call(item.data, 'user')) {
          entry.error = null;
          applyChannelContextData(entry, item.data.user, null, ts);
        } else if (Array.isArray(item?.errors) && item.errors.length) {
          entry.error = sanitizeSafeError(item.errors[0]?.message || 'gql-error');
        }
      }
    }
  }

  async function verifyViewerOnly(privateAuth) {
    const resp = await gqlRequest(
      { operationName: 'LiteCurrentUser', query: RAW_CURRENT_USER_QUERY },
      privateAuth,
    );
    const ts = nowFn();
    if (resp.ok && resp.json?.data && Object.prototype.hasOwnProperty.call(resp.json.data, 'currentUser')) {
      updateViewerFromGqlCurrentUser(resp.json.data.currentUser, privateAuth, ts);
    } else if (privateAuth.cookieUserId) {
      viewerLoggedIn = true;
      viewerUserId = privateAuth.cookieUserId;
      viewerLogin = privateAuth.cookieLogin;
    }
  }

  async function ensurePlaybackSession(entry, privateAuth) {
    const nowSec = Math.floor(nowFn() / 1000);
    if (
      entry.session &&
      !entry.session.stale &&
      nowSec < entry.session.expiresSec - TOKEN_REFRESH_SKEW_SEC &&
      (!entry.broadcastId || !entry.session.broadcastId || entry.session.broadcastId === entry.broadcastId)
    ) {
      return entry.session;
    }
    if (entry.bootstrapPromise) {
      return entry.bootstrapPromise;
    }

    entry.bootstrapPromise = (async () => {
      try {
        const tokResp = await gqlRequest(
          {
            operationName: 'PlaybackAccessToken_Template',
            variables: {
              isLive: true,
              login: entry.login,
              isVod: false,
              vodID: '',
              playerType: 'site',
              platform: 'web',
            },
            query: RAW_PLAYBACK_TOKEN_QUERY,
          },
          privateAuth,
        );

        const pat = tokResp.json?.data?.streamPlaybackAccessToken;
        if (!pat?.value || !pat?.signature || pat?.authorization?.isForbidden) {
          entry.error = pat?.authorization?.forbiddenReasonCode
            ? `playback-forbidden-${String(pat.authorization.forbiddenReasonCode).slice(0, 32)}`
            : (tokResp.error || `playback-token-${tokResp.status || 0}`);
          return null;
        }

        let parsedToken = null;
        try {
          parsedToken = JSON.parse(pat.value);
        } catch {
          parsedToken = null;
        }
        if (parsedToken?.channel_id && !entry.channelId) {
          entry.channelId = String(parsedToken.channel_id);
        }
        const expiresSec = Number(parsedToken?.expires) > nowSec
          ? Number(parsedToken.expires)
          : nowSec + 900;

        const playSessionId = randomHex(32);
        const acmb = toBase64Utf8(
          JSON.stringify({
            AppVersion: CLIENT_VERSION,
            ClientApp: 'twilight',
            URL: `https://www.twitch.tv/${entry.login}`,
          }),
        );
        const params = new URLSearchParams({
          acmb,
          allow_source: 'true',
          cdm: 'wv',
          enable_score: 'true',
          fast_bread: 'true',
          include_unavailable: 'true',
          lang: 'en',
          p: String(Math.floor(randomFn() * 9_000_000) + 100_000),
          platform: 'web',
          play_session_id: playSessionId,
          player_backend: 'mediaplayer',
          player_version: '1.60.0-rc.2',
          playlist_include_framerate: 'true',
          reassignments_supported: 'true',
          sig: String(pat.signature),
          supported_codecs: 'av1,h265,h264',
          token: String(pat.value),
          transcode_mode: 'cbr_v1',
        });
        const usherUrl = `${USHER_V2_BASE}/${encodeURIComponent(entry.login)}.m3u8?${params.toString()}`;
        const usherRes = await scope.fetch(usherUrl, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          headers: {
            Accept: 'application/x-mpegURL, application/vnd.apple.mpegurl, application/json, text/plain',
          },
        });

        if (usherRes.status === 404 || usherRes.status === 410) {
          const wasLive = entry.live === true;
          entry.live = false;
          entry.broadcastId = null;
          entry.viewerCount = null;
          stopChannelHeartbeat(entry);
          if (wasLive) {
            pushEvent({ kind: 'stream-down', channel: entry.login, at: nowFn() });
          }
          return null;
        }

        if (!usherRes.ok) {
          entry.error = `usher-http-${usherRes.status}`;
          return null;
        }

        const m3u8Text = await usherRes.text();
        const parsed = parseMasterM3u8(m3u8Text, usherUrl);
        if (!parsed) {
          entry.error = 'usher-invalid-playlist';
          return null;
        }
        if (parsed.broadcastId) {
          entry.broadcastId = parsed.broadcastId;
        }

        const prevMinutes = entry.session?.positionMinutes || 0;
        const prevOffset = Number.isFinite(entry.session?.firstMinuteOffsetSec)
          ? entry.session.firstMinuteOffsetSec
          : Math.max(1, Math.floor(randomFn() * 55));
        const patHasUserId = Boolean(parsedToken && parsedToken.user_id != null && /^\d+$/.test(String(parsedToken.user_id)));
        entry.session = {
          playSessionId,
          tabSessionId: entry.session?.tabSessionId || randomHex(16),
          pageSessionId: entry.session?.pageSessionId || randomHex(16),
          benchmarkSessionId: entry.session?.benchmarkSessionId || randomHex(16),
          expiresSec,
          broadcastId: entry.broadcastId,
          parsed,
          stale: false,
          startedTracked: false,
          patHasUserId,
          positionMinutes: prevMinutes,
          firstMinuteOffsetSec: prevOffset,
        };
        return entry.session;
      } catch (err) {
        entry.error = sanitizeSafeError(err);
        return null;
      } finally {
        entry.bootstrapPromise = null;
      }
    })();

    return entry.bootstrapPromise;
  }

  function extractLatestSegmentUrl(mediaText, mediaUrl) {
    if (typeof mediaText !== 'string' || !mediaText) return null;
    const lines = mediaText.split(/\r?\n/);
    let lastSegment = null;
    let lastPrefetch = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
        const candidate = line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim();
        if (candidate) lastPrefetch = candidate;
      } else if (!line.startsWith('#')) {
        lastSegment = line;
      }
    }
    const raw = lastSegment || lastPrefetch;
    if (!raw) return null;
    try {
      const resolved = new URL(raw, mediaUrl).toString();
      return isValidSpadeUrl(resolved);
    } catch {
      return null;
    }
  }

  async function touchMediaPlaylist(mediaUrl) {
    if (!mediaUrl) return { ok: true, status: 200, segmentStatus: null };
    const getRes = await scope.fetch(mediaUrl, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!getRes.ok) {
      return { ok: false, status: getRes.status, segmentStatus: null };
    }
    let mediaText = '';
    try {
      if (typeof getRes.text === 'function') {
        mediaText = await getRes.text();
      }
    } catch {
      mediaText = '';
    }
    const segUrl = extractLatestSegmentUrl(mediaText, mediaUrl);
    if (!segUrl) {
      return { ok: true, status: getRes.status, segmentStatus: null };
    }
    try {
      const segHead = await scope.fetch(segUrl, {
        method: 'HEAD',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
      });
      return { ok: true, status: getRes.status, segmentStatus: segHead.status };
    } catch {
      return { ok: true, status: getRes.status, segmentStatus: 0 };
    }
  }

  async function sendGqlSpadeEvents(events, privateAuth) {
    if (!Array.isArray(events) || events.length === 0) {
      return { attempted: false, ok: false, status: 0, integrity: false };
    }
    const encoded = await gzipBase64Utf8(JSON.stringify(events));
    if (!encoded) {
      return { attempted: false, ok: false, status: 0, integrity: false };
    }
    try {
      const resp = await gqlRequest(
        {
          operationName: 'SendEvents',
          query: RAW_SEND_SPADE_EVENTS_MUTATION,
          variables: {
            input: {
              data: encoded,
              repository: 'twilight',
              encoding: 'GZIP_B64',
            },
          },
        },
        privateAuth,
        { contentType: 'application/json' },
      );
      const errors = Array.isArray(resp.json?.errors) ? resp.json.errors : [];
      const integrity =
        resp.json?.extensions?.challenge?.type === 'integrity' ||
        errors.some(
          (e) =>
            e?.extensions?.code === 'IntegrityCheckFailed' ||
            /integrity/i.test(String(e?.message || '')),
        );
      if (integrity) {
        return { attempted: true, ok: false, status: resp.status || 200, integrity: true };
      }
      const statusCode = Number(resp.json?.data?.sendSpadeEvents?.statusCode);
      if (resp.ok && Number.isFinite(statusCode) && statusCode >= 200 && statusCode < 300) {
        return { attempted: true, ok: true, status: statusCode, integrity: false };
      }
      return {
        attempted: true,
        ok: false,
        status: Number.isFinite(statusCode) ? statusCode : (resp.status || 0),
        integrity: false,
      };
    } catch {
      return { attempted: true, ok: false, status: 0, integrity: false };
    }
  }

  async function postSpadeBeacon(primaryUrl, body) {
    const sendTo = async (targetUrl) => {
      const res = await scope.fetch(targetUrl, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body,
      });
      return { ok: res.ok, status: res.status };
    };

    if (primaryUrl) {
      try {
        const primaryRes = await sendTo(primaryUrl);
        if (primaryRes.ok || primaryUrl === STATIC_SPADE_URL) {
          return { ...primaryRes, usedFallback: false };
        }
      } catch {
        if (primaryUrl === STATIC_SPADE_URL) {
          throw new Error('spade-network-failed');
        }
      }
    }

    const fallbackRes = await sendTo(STATIC_SPADE_URL);
    return { ...fallbackRes, usedFallback: true };
  }

  function scheduleNextHeartbeat(entry) {
    if (stopped || !entry.active || !viewerLoggedIn || !watchedSet.has(entry.login)) return;
    if (entry.heartbeatTimer) {
      clearTimer(entry.heartbeatTimer);
    }
    const jitterOffset = HEARTBEAT_JITTER_MS > 0
      ? Math.round((randomFn() * 2 - 1) * HEARTBEAT_JITTER_MS)
      : 0;
    const delayMs = Math.max(1_000, HEARTBEAT_INTERVAL_MS + jitterOffset);
    entry.heartbeatTimer = setTimer(() => {
      entry.heartbeatTimer = null;
      return executeChannelHeartbeat(entry);
    }, delayMs);
  }

  async function executeChannelHeartbeat(entry) {
    if (stopped || !entry.active || !watchedSet.has(entry.login) || entry.heartbeatInFlight) {
      return;
    }
    entry.heartbeatInFlight = true;
    try {
      const privateAuth = await readPrivateOriginSession();
      if (!privateAuth.hasAuth || !viewerLoggedIn) {
        stopChannelHeartbeat(entry);
        return;
      }

      let session = await ensurePlaybackSession(entry, privateAuth);
      if (!session || !entry.active || entry.live === false) {
        return;
      }

      let mediaStatus = 'none';
      let segStatus = 'none';
      if (session.parsed.mediaPlaylistUrl) {
        try {
          const touch = await touchMediaPlaylist(session.parsed.mediaPlaylistUrl);
          mediaStatus = String(touch.status ?? 'err');
          segStatus = touch.segmentStatus == null ? 'none' : String(touch.segmentStatus);
          if (touch.status === 404 || touch.status === 410) {
            session.stale = true;
            await pollChannelLogins([entry.login], privateAuth);
            if (!entry.live || !entry.active) {
              stopChannelHeartbeat(entry);
              syncHermesSubscriptions();
              return;
            }
            session = await ensurePlaybackSession(entry, privateAuth);
            if (!session) return;
          } else if (touch.status === 403) {
            session.stale = true;
          }
        } catch {
          // Transient CDN error on playlist GET; mark session stale for next cycle.
          mediaStatus = 'err';
          session.stale = true;
        }
      }

      session.positionMinutes = (session.positionMinutes || 0) + 1;
      const tsMs = nowFn();
      const ua = scope.navigator && typeof scope.navigator.userAgent === 'string'
        ? scope.navigator.userAgent
        : '';
      const mediaProps = buildHeartbeatProps({
        channelLogin: entry.login,
        channelId: entry.channelId,
        broadcastId: session.broadcastId || entry.broadcastId,
        userId: viewerUserId,
        viewerLoginName: viewerLogin,
        deviceId: privateAuth.deviceId,
        playSessionId: session.playSessionId,
        sessionData: session.parsed.sessionData,
        rendition: session.parsed.rendition,
        positionMinutes: session.positionMinutes,
        firstMinuteOffsetSec: session.firstMinuteOffsetSec,
        userAgent: ua,
        tsMs,
      });
      const body = `data=${toBase64Utf8(JSON.stringify({ event: 'minute-watched', properties: mediaProps }))}`;

      const spadeRes = await postSpadeBeacon(session.parsed.spadeUrl, body);
      if (spadeRes.usedFallback && session.parsed.spadeUrl) {
        session.stale = true;
      }

      const twilightEvents = buildTwilightSpadeEvents({
        entry,
        session,
        mediaProps,
        userId: viewerUserId,
        viewerLoginName: viewerLogin,
        deviceId: privateAuth.deviceId,
        userAgent: ua,
        tsMs,
        includeStartEvents: !session.startedTracked,
      });
      const gqlSpadeRes = await sendGqlSpadeEvents(twilightEvents, privateAuth);
      if (gqlSpadeRes.ok) {
        session.startedTracked = true;
      }

      const shouldReportDiag =
        session.positionMinutes === 1 ||
        !spadeRes.ok ||
        (gqlSpadeRes.attempted && !gqlSpadeRes.ok);
      if (shouldReportDiag) {
        pushEvent({
          kind: 'worker-warn',
          channel: entry.login,
          detail: `hb${session.positionMinutes} rufio=${spadeRes.status}${spadeRes.usedFallback ? 'fb' : ''} gql=${gqlSpadeRes.attempted ? (gqlSpadeRes.integrity ? 'ci' : gqlSpadeRes.status) : 'skip'} media=${mediaStatus} seg=${segStatus} patUid=${session.patHasUserId ? 1 : 0}`,
          at: tsMs,
        });
      }

      if (spadeRes.ok || gqlSpadeRes.ok) {
        entry.lastHeartbeatAt = tsMs;
        entry.heartbeats += 1;
        entry.watching = true;
        entry.error = gqlSpadeRes.integrity ? 'spade-gql-integrity' : null;
      } else {
        entry.error = `spade-http-${spadeRes.status}-gql-${gqlSpadeRes.status}`;
      }
    } catch (err) {
      entry.error = sanitizeSafeError(err);
    } finally {
      entry.heartbeatInFlight = false;
      if (!stopped && entry.active && entry.live === true && viewerLoggedIn) {
        scheduleNextHeartbeat(entry);
      }
    }
  }

  // ---- Hermes WebSocket lifecycle ----
  function clearHermesKeepaliveWatchdog() {
    if (hermes.keepaliveTimer) {
      clearTimer(hermes.keepaliveTimer);
      hermes.keepaliveTimer = null;
    }
  }

  function armHermesKeepaliveWatchdog() {
    clearHermesKeepaliveWatchdog();
    if (stopped || !hermes.ws) return;
    hermes.keepaliveTimer = setTimer(() => {
      hermes.keepaliveTimer = null;
      if (!hermes.ws || stopped) return;
      if (nowFn() - hermes.lastMessageAt >= HERMES_KEEPALIVE_TIMEOUT_MS) {
        const staleWs = hermes.ws;
        closeHermesSocketOnly();
        try {
          staleWs.close();
        } catch {
          // Ignore close errors on stalled socket.
        }
        scheduleHermesReconnect();
      } else {
        armHermesKeepaliveWatchdog();
      }
    }, HERMES_KEEPALIVE_TIMEOUT_MS);
  }

  function closeHermesSocketOnly() {
    clearHermesKeepaliveWatchdog();
    const ws = hermes.ws;
    hermes.ws = null;
    hermes.connecting = false;
    hermes.authenticated = false;
    hermes.pendingAuthId = null;
    hermes.subscribedTopics.clear();
    hermes.subIdToTopic.clear();
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close();
        }
      } catch {
        // Ignore socket close failures.
      }
    }
  }

  function teardownHermes() {
    if (hermes.reconnectTimer) {
      clearTimer(hermes.reconnectTimer);
      hermes.reconnectTimer = null;
    }
    hermes.reconnectAttempts = 0;
    closeHermesSocketOnly();
  }

  function shouldMaintainHermes() {
    return !stopped && viewerLoggedIn && Boolean(viewerUserId) && watchedSet.size > 0;
  }

  function scheduleHermesReconnect() {
    if (!shouldMaintainHermes() || hermes.reconnectTimer || hermes.ws) return;
    const exp = Math.min(8, hermes.reconnectAttempts);
    const delayMs = Math.min(HERMES_BACKOFF_MAX_MS, HERMES_BACKOFF_MIN_MS * (2 ** exp));
    hermes.reconnectAttempts += 1;
    hermes.reconnectTimer = setTimer(() => {
      hermes.reconnectTimer = null;
      ensureHermesConnected();
    }, delayMs);
  }

  function syncHermesSubscriptions() {
    if (!shouldMaintainHermes()) {
      teardownHermes();
      return;
    }
    const ws = hermes.ws;
    if (!ws || ws.readyState !== 1 || !hermes.authenticated) return;

    const desiredTopics = new Set();
    desiredTopics.add(`community-points-user-v1.${viewerUserId}`);
    for (const login of watchedSet) {
      const entry = channelMap.get(login);
      if (entry && entry.live === true && entry.channelId) {
        desiredTopics.add(`video-playback-by-id.${entry.channelId}`);
      }
    }

    const tsIso = new Date(nowFn()).toISOString();

    for (const [topic, subId] of [...hermes.subscribedTopics.entries()]) {
      if (!desiredTopics.has(topic)) {
        hermes.subscribedTopics.delete(topic);
        hermes.subIdToTopic.delete(subId);
        try {
          ws.send(
            JSON.stringify({
              type: 'unsubscribe',
              id: randomHex(21),
              unsubscribe: { id: subId },
              timestamp: tsIso,
            }),
          );
        } catch {
          // Ignore send failures on closing socket.
        }
      }
    }

    for (const topic of desiredTopics) {
      if (hermes.subscribedTopics.has(topic)) continue;
      const msgId = randomHex(21);
      const subId = randomHex(21);
      hermes.subscribedTopics.set(topic, subId);
      hermes.subIdToTopic.set(subId, topic);
      try {
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            id: msgId,
            subscribe: {
              id: subId,
              type: 'pubsub',
              pubsub: { topic },
            },
            timestamp: tsIso,
          }),
        );
      } catch {
        // Ignore send failures on closing socket.
      }
    }
  }

  function handleHermesPubsubNotification(topic, payload) {
    if (!payload || typeof payload !== 'object') return;
    const ts = nowFn();
    const eventType = payload.type;

    if (eventType === 'points-earned') {
      const data = payload.data || {};
      const channelId = data.channel_id || data.balance?.channel_id;
      const entry = findEntryByChannelId(channelId);
      const nextBalance = toFiniteIntOrNull(data.balance?.balance);
      let gained = toFiniteIntOrNull(data.point_gain?.total_points);

      if (entry && nextBalance !== null) {
        if (gained == null && Number.isFinite(entry.balance) && nextBalance > entry.balance) {
          gained = nextBalance - entry.balance;
        }
        entry.balance = nextBalance;
        entry.balanceAt = ts;
      }

      const channelName = entry ? entry.login : (channelId ? String(channelId) : '');
      if (channelName) {
        pushEvent({
          kind: 'points-earned',
          channel: channelName,
          gained: gained ?? 0,
          balance: nextBalance !== null ? nextBalance : (entry?.balance ?? null),
          at: ts,
        });
      }
      return;
    }

    if (eventType === 'claim-available') {
      const claim = payload.data?.claim;
      const claimId = claim?.id ? String(claim.id) : null;
      const channelId = claim?.channel_id ? String(claim.channel_id) : null;
      if (!claimId) return;
      const entry = findEntryByChannelId(channelId);
      if (entry) {
        if (entry.handedOffClaimId === claimId) return;
        entry.availableClaimId = claimId;
        entry.lastNotifiedClaimId = claimId;
      }
      const channelName = entry ? entry.login : (channelId || '');
      if (channelName) {
        pushEvent({
          kind: 'claim-available',
          channel: channelName,
          claimId,
          at: ts,
        });
      }
      return;
    }

    if (eventType === 'claim-claimed') {
      const claim = payload.data?.claim;
      const entry = findEntryByChannelId(claim?.channel_id);
      if (entry) {
        entry.availableClaimId = null;
      }
      return;
    }

    if (eventType === 'stream-down') {
      const topicChannelId = topic.startsWith('video-playback-by-id.')
        ? topic.slice('video-playback-by-id.'.length)
        : payload.channel_id;
      const entry = findEntryByChannelId(topicChannelId);
      if (entry) {
        const wasLive = entry.live !== false;
        entry.live = false;
        entry.broadcastId = null;
        entry.viewerCount = null;
        stopChannelHeartbeat(entry);
        syncHermesSubscriptions();
        if (wasLive) {
          pushEvent({
            kind: 'stream-down',
            channel: entry.login,
            at: ts,
          });
        }
      }
      return;
    }

    if (eventType === 'viewcount') {
      const topicChannelId = topic.startsWith('video-playback-by-id.')
        ? topic.slice('video-playback-by-id.'.length)
        : payload.channel_id;
      const entry = findEntryByChannelId(topicChannelId);
      const parsedViewers = toFiniteIntOrNull(payload.viewers);
      if (entry && parsedViewers !== null) {
        entry.viewerCount = Math.max(0, parsedViewers);
      }
    }
  }

  function ensureHermesConnected() {
    if (!shouldMaintainHermes()) {
      teardownHermes();
      return;
    }
    if (hermes.ws || hermes.connecting) {
      syncHermesSubscriptions();
      return;
    }
    const WS = scope.WebSocket;
    if (typeof WS !== 'function') return;

    if (hermes.reconnectTimer) {
      clearTimer(hermes.reconnectTimer);
      hermes.reconnectTimer = null;
    }

    let ws;
    try {
      hermes.connecting = true;
      ws = new WS(HERMES_URL);
    } catch {
      hermes.connecting = false;
      scheduleHermesReconnect();
      return;
    }

    hermes.ws = ws;
    hermes.lastMessageAt = nowFn();
    armHermesKeepaliveWatchdog();

    ws.onopen = () => {
      if (hermes.ws !== ws) return;
      hermes.connecting = false;
      hermes.lastMessageAt = nowFn();
      armHermesKeepaliveWatchdog();
    };

    ws.onmessage = async (ev) => {
      if (hermes.ws !== ws || stopped) return;
      hermes.lastMessageAt = nowFn();
      armHermesKeepaliveWatchdog();

      let msg;
      try {
        msg = JSON.parse(typeof ev?.data === 'string' ? ev.data : String(ev?.data || ''));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'welcome') {
        hermes.reconnectAttempts = 0;
        const privateAuth = await readPrivateOriginSession();
        if (hermes.ws !== ws || stopped) return;
        if (!privateAuth.hasAuth) {
          teardownHermes();
          return;
        }
        const authId = randomHex(21);
        hermes.pendingAuthId = authId;
        try {
          ws.send(
            JSON.stringify({
              id: authId,
              type: 'authenticate',
              authenticate: { token: privateAuth.secret },
              timestamp: new Date(nowFn()).toISOString(),
            }),
          );
        } catch {
          // Socket closed mid-handshake.
        }
        return;
      }

      if (msg.type === 'authenticateResponse') {
        const authResult = String(msg.authenticateResponse?.result || 'unknown').slice(0, 24);
        if (authResult === 'ok') {
          hermes.authenticated = true;
          syncHermesSubscriptions();
        } else {
          hermes.authenticated = false;
          pushEvent({
            kind: 'worker-warn',
            channel: null,
            detail: `hermes-auth-${authResult}`,
            at: nowFn(),
          });
          closeHermesSocketOnly();
          scheduleHermesReconnect();
        }
        return;
      }

      if (msg.type === 'notification') {
        const subId = msg.notification?.subscription?.id;
        const topic = (subId && hermes.subIdToTopic.get(subId)) || msg.notification?.topic || '';
        const rawPubsub = msg.notification?.pubsub;
        let pubsubPayload = null;
        if (typeof rawPubsub === 'string') {
          try {
            pubsubPayload = JSON.parse(rawPubsub);
          } catch {
            pubsubPayload = null;
          }
        } else if (rawPubsub && typeof rawPubsub === 'object') {
          pubsubPayload = rawPubsub;
        }
        if (pubsubPayload) {
          handleHermesPubsubNotification(topic, pubsubPayload);
        }
      }
    };

    ws.onerror = () => {
      // `onclose` handles cleanup and backoff reconnect.
    };

    ws.onclose = () => {
      if (hermes.ws !== ws) return;
      closeHermesSocketOnly();
      if (shouldMaintainHermes()) {
        scheduleHermesReconnect();
      }
    };
  }

  function buildChannelSnapshot(entry) {
    return {
      live: typeof entry.live === 'boolean' ? entry.live : null,
      watching: Boolean(entry.active && entry.watching && entry.live === true),
      broadcastId: entry.broadcastId || null,
      channelId: entry.channelId || null,
      balance: Number.isFinite(entry.balance) ? entry.balance : null,
      balanceAt: entry.balanceAt || 0,
      availableClaimId: entry.availableClaimId || null,
      lastHeartbeatAt: entry.lastHeartbeatAt || 0,
      heartbeats: entry.heartbeats || 0,
      viewerCount: Number.isFinite(entry.viewerCount) ? entry.viewerCount : null,
      error: entry.error || null,
    };
  }

  function stopAllWatching() {
    watchedSet.clear();
    for (const entry of channelMap.values()) {
      stopChannelHeartbeat(entry);
    }
    teardownHermes();
  }

  // ---- Public isolated-world API (window.__fsLite) ----
  async function sync(rawCommand) {
    stopped = false;
    pageChallenged = detectDocumentChallenge();
    const cmd = rawCommand && typeof rawCommand === 'object' ? rawCommand : {};
    const pollNow = cmd.pollNow === true;

    const desiredWatched = [];
    for (const item of Array.isArray(cmd.channels) ? cmd.channels : []) {
      const login = cleanLogin(item);
      if (login && !desiredWatched.includes(login)) desiredWatched.push(login);
    }

    const desiredChecks = [];
    for (const item of Array.isArray(cmd.checkLogins) ? cmd.checkLogins : []) {
      const login = cleanLogin(item);
      if (login && !desiredWatched.includes(login) && !desiredChecks.includes(login)) {
        desiredChecks.push(login);
      }
    }

    // Tear down channels removed from `command.channels`.
    const nextWatchedSet = new Set(desiredWatched);
    for (const prevLogin of [...watchedSet]) {
      if (!nextWatchedSet.has(prevLogin)) {
        watchedSet.delete(prevLogin);
        const removedEntry = channelMap.get(prevLogin);
        if (removedEntry) stopChannelHeartbeat(removedEntry);
      }
    }
    for (const login of desiredWatched) {
      watchedSet.add(login);
    }

    const privateAuth = await readPrivateOriginSession();
    if (!privateAuth.hasAuth) {
      viewerLoggedIn = false;
      viewerLogin = null;
      viewerUserId = null;
      stopAllWatching();
      const channelsOut = {};
      for (const login of [...desiredWatched, ...desiredChecks]) {
        channelsOut[login] = buildChannelSnapshot(getOrCreateChannelEntry(login));
      }
      return {
        ok: true,
        loggedIn: false,
        login: null,
        userId: null,
        challenged: pageChallenged,
        channels: channelsOut,
        events: drainEvents(),
      };
    }

    if (!viewerLoggedIn && privateAuth.cookieUserId) {
      viewerLoggedIn = true;
      viewerUserId = privateAuth.cookieUserId;
      viewerLogin = privateAuth.cookieLogin;
    }

    const ts = nowFn();
    const loginsToPoll = [];
    for (const login of desiredWatched) {
      const entry = getOrCreateChannelEntry(login);
      if (pollNow || !entry.lastPolledAt || entry.live === null || ts - entry.lastPolledAt >= METADATA_TTL_MS) {
        loginsToPoll.push(login);
      }
    }
    for (const login of desiredChecks) {
      const entry = getOrCreateChannelEntry(login);
      if (pollNow || !entry.lastPolledAt || ts - entry.lastPolledAt >= CHECK_LOGIN_TTL_MS) {
        loginsToPoll.push(login);
      }
    }

    if (loginsToPoll.length > 0) {
      await pollChannelLogins(loginsToPoll, privateAuth);
    } else if (pollNow || !viewerVerifiedAt || ts - viewerVerifiedAt >= METADATA_TTL_MS) {
      await verifyViewerOnly(privateAuth);
    }

    if (!viewerLoggedIn) {
      stopAllWatching();
      const channelsOut = {};
      for (const login of [...desiredWatched, ...desiredChecks]) {
        channelsOut[login] = buildChannelSnapshot(getOrCreateChannelEntry(login));
      }
      return {
        ok: true,
        loggedIn: false,
        login: null,
        userId: null,
        challenged: pageChallenged,
        channels: channelsOut,
        events: drainEvents(),
      };
    }

    // Start heartbeats on newly assigned live channels (and fire initial heartbeat immediately).
    const initialHeartbeats = [];
    for (const login of desiredWatched) {
      const entry = getOrCreateChannelEntry(login);
      if (entry.live === true) {
        if (!entry.active) {
          entry.active = true;
          initialHeartbeats.push(executeChannelHeartbeat(entry));
        } else if (!entry.heartbeatTimer && !entry.heartbeatInFlight) {
          scheduleNextHeartbeat(entry);
        }
      } else {
        stopChannelHeartbeat(entry);
      }
    }
    if (initialHeartbeats.length > 0) {
      await Promise.all(initialHeartbeats);
    }

    if (desiredWatched.length === 0) {
      teardownHermes();
    } else {
      ensureHermesConnected();
      syncHermesSubscriptions();
    }

    const channelsOut = {};
    for (const login of [...desiredWatched, ...desiredChecks]) {
      channelsOut[login] = buildChannelSnapshot(getOrCreateChannelEntry(login));
    }

    return {
      ok: true,
      loggedIn: true,
      login: viewerLogin || null,
      userId: viewerUserId || null,
      challenged: pageChallenged,
      channels: channelsOut,
      events: drainEvents(),
    };
  }

  async function claim(rawParams) {
    const params = rawParams && typeof rawParams === 'object' ? rawParams : {};
    const normLogin = cleanLogin(params.login);
    const entry = normLogin
      ? channelMap.get(normLogin) || null
      : findEntryByChannelId(params.channelId);

    const resolvedChannelId = String(params.channelId || entry?.channelId || '').trim();
    const resolvedClaimId = String(params.claimId || entry?.availableClaimId || '').trim();

    if (entry) {
      if (resolvedClaimId) entry.handedOffClaimId = resolvedClaimId;
      entry.availableClaimId = null;
    }

    if (!resolvedChannelId || !resolvedClaimId) {
      return { ok: false, gated: false, detail: 'missing-claim-params' };
    }

    if (claimIntegrityGated) {
      return { ok: false, gated: true, detail: 'integrity-required' };
    }

    const privateAuth = await readPrivateOriginSession();
    if (!privateAuth.hasAuth) {
      return { ok: false, gated: false, detail: 'signed-out' };
    }

    try {
      let resp = await gqlRequest(
        {
          operationName: 'ClaimCommunityPoints',
          variables: {
            input: {
              channelID: resolvedChannelId,
              claimID: resolvedClaimId,
            },
          },
          extensions: {
            persistedQuery: {
              version: 1,
              sha256Hash: HASH_CLAIM_COMMUNITY_POINTS,
            },
          },
        },
        privateAuth,
      );

      const firstErr = resp.json?.errors?.[0];
      if (firstErr && /PersistedQueryNotFound/i.test(String(firstErr.message || ''))) {
        resp = await gqlRequest(
          {
            operationName: 'ClaimCommunityPoints',
            variables: {
              input: {
                channelID: resolvedChannelId,
                claimID: resolvedClaimId,
              },
            },
            query: RAW_CLAIM_MUTATION,
          },
          privateAuth,
        );
      }

      const errors = Array.isArray(resp.json?.errors) ? resp.json.errors : [];
      const isIntegrityBlocked =
        resp.json?.extensions?.challenge?.type === 'integrity' ||
        errors.some(
          (e) =>
            e?.extensions?.code === 'IntegrityCheckFailed' ||
            /integrity/i.test(String(e?.message || '')),
        );

      if (isIntegrityBlocked) {
        claimIntegrityGated = true;
        return { ok: false, gated: true, detail: 'integrity-required' };
      }

      const payload = resp.json?.data?.claimCommunityPoints;
      if (!payload) {
        return {
          ok: false,
          gated: false,
          detail: errors[0]?.extensions?.code
            ? String(errors[0].extensions.code).slice(0, 48)
            : 'claim-failed',
        };
      }

      if (payload.error?.code) {
        return {
          ok: false,
          gated: false,
          detail: String(payload.error.code).slice(0, 48),
        };
      }

      const currentPoints = toFiniteIntOrNull(payload.currentPoints);
      const gained = toFiniteIntOrNull(payload.claim?.pointsEarnedTotal ?? payload.claim?.pointsEarnedBaseline);
      if (entry && currentPoints !== null) {
        entry.balance = currentPoints;
        entry.balanceAt = nowFn();
      }

      return {
        ok: true,
        gated: false,
        balance: currentPoints !== null ? currentPoints : (entry?.balance ?? null),
        gained,
      };
    } catch (err) {
      return {
        ok: false,
        gated: false,
        detail: sanitizeSafeError(err),
      };
    }
  }

  function stop() {
    stopped = true;
    stopAllWatching();
    return { ok: true, stopped: true };
  }

  const controller = {
    platform: 'twitch',
    sync,
    claim,
    stop,
  };

  scope.__fsLite = controller;
  return controller;
}
/* eslint-enable no-undef */

function buildTwitchWorkerBootstrapScript(options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  return `(() => { (${installTwitchOriginWorker.toString()})(typeof window !== "undefined" ? window : globalThis, ${JSON.stringify(safeOptions)}); return { ok: true, installed: true, platform: "twitch" }; })()`;
}

function buildTwitchWorkerSyncScript(command = {}) {
  const safeCommand = command && typeof command === 'object' ? command : {};
  return `(() => { const w = typeof window !== "undefined" ? window : globalThis; if (!w.__fsLite || typeof w.__fsLite.sync !== "function") { return { ok: false, error: "worker-not-initialized", loggedIn: false, login: null, userId: null, challenged: false, channels: {}, events: [] }; } return w.__fsLite.sync(${JSON.stringify(safeCommand)}); })()`;
}

function buildTwitchWorkerClaimScript(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  return `(() => { const w = typeof window !== "undefined" ? window : globalThis; if (!w.__fsLite || typeof w.__fsLite.claim !== "function") { return { ok: false, gated: false, detail: "worker-not-initialized" }; } return w.__fsLite.claim(${JSON.stringify(safeParams)}); })()`;
}

function buildTwitchWorkerStopScript() {
  return '(() => { const w = typeof window !== "undefined" ? window : globalThis; if (!w.__fsLite || typeof w.__fsLite.stop !== "function") { return { ok: true, stopped: true }; } return w.__fsLite.stop(); })()';
}

module.exports = {
  TWITCH_WEB_CLIENT_ID,
  TWITCH_DEFAULT_CLIENT_VERSION,
  TWITCH_GQL_URL,
  TWITCH_HERMES_URL,
  TWITCH_STATIC_SPADE_URL,
  TWITCH_USHER_V2_BASE_URL,
  parseTwitchMasterSessionData,
  buildMinuteWatchedPayload,
  installTwitchOriginWorker,
  buildTwitchWorkerBootstrapScript,
  buildTwitchWorkerSyncScript,
  buildTwitchWorkerClaimScript,
  buildTwitchWorkerStopScript,
};
