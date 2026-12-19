'use strict';

// Kick lite-mode origin worker. Runs inside the isolated world (1207) of the synthetic
// https://kick.com/__field_station_lite__ document managed by origin-host.js. Polls live
// status (/api/v2/channels/<slug>/info) and channel-points balance (/api/v2/channels/<slug>/points)
// using the partition's ambient session credentials, and maintains one viewer WebSocket per
// watched live channel on wss://websockets.kick.com/viewer/v1/connect (15 s channel_handshake,
// 120 s tracking.user.watch.livestream user_event, 30 s ping). Returns only derived telemetry.

const KICK_PUBLIC_WS_CLIENT_TOKEN = 'e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823';

function parseKickChannelInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      slug: null,
      channelId: null,
      live: false,
      livestreamId: null,
      vodId: null,
      viewerCount: 0,
    };
  }
  const root = (
    raw.data &&
    typeof raw.data === 'object' &&
    !Array.isArray(raw.data) &&
    ('id' in raw.data || 'livestream' in raw.data || 'slug' in raw.data)
  )
    ? raw.data
    : raw;

  const slug = root?.slug ? String(root.slug).trim().toLowerCase() || null : null;
  const rawId = Number(root?.id);
  const channelId = Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : null;

  // Kick populates playback_url even when offline; only livestream.is_live === true counts.
  const ls = root?.livestream && typeof root.livestream === 'object' ? root.livestream : null;
  const live = Boolean(ls && ls.is_live === true);

  const rawLsId = live ? Number(ls.id) : NaN;
  const livestreamId = live && Number.isFinite(rawLsId) && rawLsId > 0 ? Math.trunc(rawLsId) : null;

  const rawVodId = live && ls.vod_id != null ? String(ls.vod_id).trim() : '';
  const vodId = rawVodId || null;

  const rawViewers = live && ls.viewer_count != null && ls.viewer_count !== ''
    ? Number(ls.viewer_count)
    : NaN;
  const viewerCount = live && Number.isFinite(rawViewers) ? Math.max(0, Math.round(rawViewers)) : 0;

  return {
    slug,
    channelId,
    live,
    livestreamId,
    vodId,
    viewerCount,
  };
}

function parseKickPointsBalance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dataObj = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : null;
  const candidate = dataObj?.points ?? dataObj?.balance ?? raw.points ?? raw.balance;
  if (
    candidate === null ||
    candidate === undefined ||
    candidate === '' ||
    typeof candidate === 'boolean' ||
    typeof candidate === 'object'
  ) {
    return null;
  }
  const num = Number(candidate);
  return Number.isFinite(num) ? Math.round(num) : null;
}

function parseKickChannelRewards(raw) {
  const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : null);
  if (!list) return null;
  const items = [];
  for (const entry of list) {
    if (items.length >= 30) break;
    if (!entry || typeof entry !== 'object') continue;
    if (entry.is_enabled === false || entry.is_paused === true || entry.is_user_input_required === true) continue;
    const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const cost = Math.round(Number(entry.cost));
    if (!title || !Number.isFinite(cost) || !(cost > 0)) continue;
    items.push({ title, cost });
  }
  return items;
}

function buildKickViewerFrames({ channelId, livestreamId, vodId } = {}) {
  const numChannelId = Number(channelId);
  const hasChannelId = Number.isFinite(numChannelId) && numChannelId > 0;
  const strChannelId = hasChannelId
    ? String(Math.trunc(numChannelId))
    : (channelId != null && String(channelId).trim() !== '' ? String(channelId).trim() : null);

  const numLivestreamId = Number(livestreamId);
  const hasLivestreamId = Number.isFinite(numLivestreamId) && numLivestreamId > 0;
  const strVodId = vodId != null ? String(vodId).trim() : '';

  const ping = { type: 'ping' };

  const handshake = strChannelId
    ? {
        type: 'channel_handshake',
        data: {
          message: {
            channelId: strChannelId,
          },
        },
      }
    : null;

  const disconnect = strChannelId
    ? {
        type: 'channel_disconnect',
        data: {
          message: {
            channelId: strChannelId,
          },
        },
      }
    : null;

  const watchEvent = hasChannelId && hasLivestreamId && strVodId
    ? {
        type: 'user_event',
        data: {
          message: {
            name: 'tracking.user.watch.livestream',
            channel_id: Math.trunc(numChannelId),
            livestream_id: Math.trunc(numLivestreamId),
            vod_id: strVodId,
          },
        },
      }
    : null;

  return {
    ping,
    handshake,
    disconnect,
    watchEvent,
  };
}

/* eslint-disable no-undef */
function installKickOriginWorker(globalScope, options = {}) {
  const win = globalScope || (typeof window !== 'undefined' ? window : globalThis);
  if (win.__fsLite && typeof win.__fsLite.stop === 'function') {
    try {
      win.__fsLite.stop();
    } catch {}
  }

  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);
  const cookieStoreImpl = options.cookieStore !== undefined
    ? options.cookieStore
    : (win.cookieStore && typeof win.cookieStore.get === 'function' ? win.cookieStore : null);
  const WebSocketImpl = typeof options.WebSocket === 'function'
    ? options.WebSocket
    : (typeof win.WebSocket === 'function' ? win.WebSocket : null);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const setIntervalFn = typeof options.setInterval === 'function'
    ? options.setInterval
    : win.setInterval.bind(win);
  const clearIntervalFn = typeof options.clearInterval === 'function'
    ? options.clearInterval
    : win.clearInterval.bind(win);
  const setTimeoutFn = typeof options.setTimeout === 'function'
    ? options.setTimeout
    : win.setTimeout.bind(win);
  const clearTimeoutFn = typeof options.clearTimeout === 'function'
    ? options.clearTimeout
    : win.clearTimeout.bind(win);

  const INFO_POLL_MS = Number(options.infoPollIntervalMs) > 0 ? Number(options.infoPollIntervalMs) : 90_000;
  const CHECK_POLL_MS = Number(options.checkInfoTtlMs) > 0 ? Number(options.checkInfoTtlMs) : 120_000;
  const POINTS_POLL_MS = Number(options.pointsPollIntervalMs) > 0 ? Number(options.pointsPollIntervalMs) : 90_000;
  const REWARDS_POLL_MS = Number(options.rewardsPollIntervalMs) > 0 ? Number(options.rewardsPollIntervalMs) : 10 * 60_000;
  const HANDSHAKE_MS = Number(options.handshakeIntervalMs) > 0 ? Number(options.handshakeIntervalMs) : 15_000;
  const PING_MS = Number(options.pingIntervalMs) > 0 ? Number(options.pingIntervalMs) : 30_000;
  const RECONNECT_BASE_MS = Number(options.reconnectBaseMs) > 0 ? Number(options.reconnectBaseMs) : 3_000;
  const RECONNECT_MAX_MS = Number(options.reconnectMaxMs) > 0 ? Number(options.reconnectMaxMs) : 60_000;
  const DEFAULT_WATCH_SEC = 120;
  const MIN_WATCH_SEC = 30;
  const MAX_WATCH_SEC = 300;
  const MAX_EARNED_DELTA = 600;
  const MAX_CACHED_CHANNELS = 64;
  const MAX_EVENTS = 50;
  const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  let wsClientKey = typeof options.publicWsClientToken === 'string' && options.publicWsClientToken.trim()
    ? options.publicWsClientToken.trim()
    : 'e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823';
  let clientKeyDiscoveryTried = false;

  let loggedIn = null;
  let challenged = false;
  let stopped = false;
  let globalSettingsLoaded = false;
  let watchIntervalMs = DEFAULT_WATCH_SEC * 1000;
  let syncQueue = Promise.resolve();

  const channelStates = new Map();
  const watchedSet = new Set();
  const pendingEvents = [];

  function cleanSlug(value) {
    return String(value ?? '').trim().toLowerCase().slice(0, 60);
  }

  function pushEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (pendingEvents.length >= MAX_EVENTS) pendingEvents.shift();
    pendingEvents.push({
      kind: ev.kind,
      channel: ev.channel || null,
      gained: Number.isFinite(ev.gained) ? Math.round(ev.gained) : null,
      balance: Number.isFinite(ev.balance) ? Math.round(ev.balance) : null,
      claimId: null,
      detail: ev.detail ? String(ev.detail).slice(0, 160) : null,
      at: Number(ev.at) || nowFn(),
    });
  }

  function drainEvents() {
    return pendingEvents.splice(0, MAX_EVENTS);
  }

  function getHeader(res, lowerName) {
    const headers = res && res.headers;
    if (!headers) return '';
    if (typeof headers.get === 'function') {
      const val = headers.get(lowerName) ?? headers.get(lowerName.toUpperCase());
      return val != null ? String(val) : '';
    }
    if (typeof headers === 'object') {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === lowerName) {
          return headers[key] != null ? String(headers[key]) : '';
        }
      }
    }
    return '';
  }

  function isCloudflareChallengeResponse(res, expectJson = true) {
    if (!res) return false;
    const cfMitigated = getHeader(res, 'cf-mitigated').trim();
    if (cfMitigated) return true;
    if (res.status === 403) return true;
    if (expectJson) {
      const ct = getHeader(res, 'content-type').toLowerCase();
      if (ct.includes('text/html')) return true;
    }
    return false;
  }

  function parseChannelInfoLocal(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { slug: null, channelId: null, live: false, livestreamId: null, vodId: null, viewerCount: 0 };
    }
    const root = (
      raw.data &&
      typeof raw.data === 'object' &&
      !Array.isArray(raw.data) &&
      ('id' in raw.data || 'livestream' in raw.data || 'slug' in raw.data)
    )
      ? raw.data
      : raw;
    const slug = root?.slug ? String(root.slug).trim().toLowerCase() || null : null;
    const rawId = Number(root?.id);
    const channelId = Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : null;
    const ls = root?.livestream && typeof root.livestream === 'object' ? root.livestream : null;
    const live = Boolean(ls && ls.is_live === true);
    const rawLsId = live ? Number(ls.id) : NaN;
    const livestreamId = live && Number.isFinite(rawLsId) && rawLsId > 0 ? Math.trunc(rawLsId) : null;
    const rawVodId = live && ls.vod_id != null ? String(ls.vod_id).trim() : '';
    const vodId = rawVodId || null;
    const rawViewers = live && ls.viewer_count != null && ls.viewer_count !== ''
      ? Number(ls.viewer_count)
      : NaN;
    const viewerCount = live && Number.isFinite(rawViewers) ? Math.max(0, Math.round(rawViewers)) : 0;
    return { slug, channelId, live, livestreamId, vodId, viewerCount };
  }

  function parsePointsBalanceLocal(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const dataObj = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : null;
    const candidate = dataObj?.points ?? dataObj?.balance ?? raw.points ?? raw.balance;
    if (
      candidate === null ||
      candidate === undefined ||
      candidate === '' ||
      typeof candidate === 'boolean' ||
      typeof candidate === 'object'
    ) {
      return null;
    }
    const num = Number(candidate);
    return Number.isFinite(num) ? Math.round(num) : null;
  }

  function parseChannelRewardsLocal(raw) {
    const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : null);
    if (!list) return null;
    const items = [];
    for (const entry of list) {
      if (items.length >= 30) break;
      if (!entry || typeof entry !== 'object') continue;
      if (entry.is_enabled === false || entry.is_paused === true || entry.is_user_input_required === true) continue;
      const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const cost = Math.round(Number(entry.cost));
      if (!title || !Number.isFinite(cost) || !(cost > 0)) continue;
      items.push({ title, cost });
    }
    return items;
  }

  function buildFramesLocal(params) {
    const numChannelId = Number(params?.channelId);
    const hasChannelId = Number.isFinite(numChannelId) && numChannelId > 0;
    const strChannelId = hasChannelId
      ? String(Math.trunc(numChannelId))
      : (params?.channelId != null && String(params.channelId).trim() !== '' ? String(params.channelId).trim() : null);
    const numLivestreamId = Number(params?.livestreamId);
    const hasLivestreamId = Number.isFinite(numLivestreamId) && numLivestreamId > 0;
    const strVodId = params?.vodId != null ? String(params.vodId).trim() : '';

    return {
      ping: { type: 'ping' },
      handshake: strChannelId
        ? { type: 'channel_handshake', data: { message: { channelId: strChannelId } } }
        : null,
      disconnect: strChannelId
        ? { type: 'channel_disconnect', data: { message: { channelId: strChannelId } } }
        : null,
      watchEvent: hasChannelId && hasLivestreamId && strVodId
        ? {
            type: 'user_event',
            data: {
              message: {
                name: 'tracking.user.watch.livestream',
                channel_id: Math.trunc(numChannelId),
                livestream_id: Math.trunc(numLivestreamId),
                vod_id: strVodId,
              },
            },
          }
        : null,
    };
  }

  function clearSocketTimers(entry) {
    if (!entry) return;
    if (entry.handshakeTimer != null) {
      clearIntervalFn(entry.handshakeTimer);
      entry.handshakeTimer = null;
    }
    if (entry.pingTimer != null) {
      clearIntervalFn(entry.pingTimer);
      entry.pingTimer = null;
    }
    if (entry.watchTimer != null) {
      clearIntervalFn(entry.watchTimer);
      entry.watchTimer = null;
    }
    if (entry.reconnectTimer != null) {
      clearTimeoutFn(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  function teardownChannelSocket(state, sendDisconnect = true) {
    const entry = state && state.socketEntry;
    if (!entry) return;
    entry.closedByWorker = true;
    clearSocketTimers(entry);
    const ws = entry.ws;
    entry.ws = null;
    if (ws) {
      if (sendDisconnect && entry.status === 'open') {
        const frames = buildFramesLocal({ channelId: entry.channelId || state.channelId });
        if (frames.disconnect) {
          try {
            ws.send(JSON.stringify(frames.disconnect));
          } catch {}
        }
      }
      try {
        ws.close(1000);
      } catch {}
    }
    entry.status = 'closed';
    state.socketEntry = null;
  }

  function teardownAllSockets(sendDisconnect = true) {
    for (const state of channelStates.values()) {
      teardownChannelSocket(state, sendDisconnect);
    }
  }

  function enterChallengedState(channelLogin) {
    if (!challenged) {
      challenged = true;
      pushEvent({
        kind: 'challenge',
        channel: channelLogin || null,
        detail: 'cloudflare-challenge',
        at: nowFn(),
      });
    }
    teardownAllSockets(false);
  }

  function ensureChannelState(login) {
    let state = channelStates.get(login);
    if (!state) {
      if (channelStates.size >= MAX_CACHED_CHANNELS) {
        for (const [oldLogin, oldState] of channelStates.entries()) {
          if (!watchedSet.has(oldLogin) && !oldState.socketEntry) {
            channelStates.delete(oldLogin);
            break;
          }
        }
      }
      state = {
        login,
        apiSlug: login,
        live: null,
        channelId: null,
        livestreamId: null,
        vodId: null,
        vodFallbackTriedForLsId: null,
        viewerCount: null,
        lastInfoAt: 0,
        balance: null,
        balanceAt: 0,
        lastPointsAt: 0,
        rewards: null,
        lastRewardsAt: 0,
        lastHeartbeatAt: 0,
        heartbeats: 0,
        error: null,
        socketEntry: null,
      };
      channelStates.set(login, state);
    }
    return state;
  }

  function safeDecodeCookieValue(rawValue) {
    if (typeof rawValue !== 'string') return '';
    const trimmed = rawValue.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) return '';
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }

  // Kick's web app (module 945473) authenticates `/api/v2/channels/<slug>/points` and
  // `websockets.kick.com/viewer/v1/token` by reading its first-party `session_token` cookie on
  // `kick.com` and sending `Authorization: Bearer <decoded>` + `x-app-platform: web`. Kept
  // strictly inside this isolated-world closure and never exposed or returned to main.
  async function buildInOriginAuthHeaders(extraHeaders = {}) {
    let bearer = '';
    if (cookieStoreImpl && typeof cookieStoreImpl.get === 'function') {
      try {
        const entry = await cookieStoreImpl.get('session_token');
        const val = typeof entry === 'string' ? entry : entry?.value;
        if (val) bearer = safeDecodeCookieValue(val);
      } catch {}
    }
    if (!bearer) {
      try {
        const rawCookie = typeof win.document?.cookie === 'string' ? win.document.cookie : '';
        if (rawCookie) {
          for (const part of rawCookie.split(';')) {
            const eq = part.indexOf('=');
            if (eq === -1) continue;
            if (part.slice(0, eq).trim() === 'session_token') {
              bearer = safeDecodeCookieValue(part.slice(eq + 1));
              if (bearer) break;
            }
          }
        }
      } catch {}
    }
    const headers = {
      Accept: 'application/json',
      'x-app-platform': 'web',
      ...extraHeaders,
    };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    }
    return headers;
  }

  async function readJsonSafe(res) {
    if (!res) return { ok: false, data: null };
    if (typeof res.text === 'function') {
      const txt = await res.text();
      if (/just a moment|cf-browser-verification|challenge-platform/i.test(txt) && txt.trim().startsWith('<')) {
        return { ok: false, htmlChallenge: true, data: null };
      }
      try {
        return { ok: true, data: JSON.parse(txt) };
      } catch {
        return { ok: false, data: null };
      }
    }
    if (typeof res.json === 'function') {
      try {
        return { ok: true, data: await res.json() };
      } catch {
        return { ok: false, data: null };
      }
    }
    return { ok: false, data: null };
  }

  async function ensureGlobalWatchSettings() {
    if (globalSettingsLoaded || challenged || !fetchImpl) return;
    globalSettingsLoaded = true;
    try {
      const res = await fetchImpl('https://kick.com/api/internal/settings/global', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (isCloudflareChallengeResponse(res, true)) {
        enterChallengedState(null);
        return;
      }
      if (!res || !res.ok) return;
      const parsed = await readJsonSafe(res);
      if (parsed.htmlChallenge) {
        enterChallengedState(null);
        return;
      }
      const rawSec = Number(parsed.data?.events?.['tracking.user.watch.livestream']?.interval);
      if (Number.isFinite(rawSec) && rawSec > 0) {
        const clampedSec = Math.min(MAX_WATCH_SEC, Math.max(MIN_WATCH_SEC, Math.round(rawSec)));
        watchIntervalMs = clampedSec * 1000;
      }
    } catch {
      // Non-fatal; default 120s interval stays active.
    }
  }

  async function discoverPublicWsClientKey() {
    if (clientKeyDiscoveryTried || challenged || !fetchImpl) return null;
    clientKeyDiscoveryTried = true;
    const tokenPattern = /NEXT_PUBLIC_WEBSOCKET_CLIENT_TOKEN[^"'`]{0,140}["'`]([a-f0-9]{64})["'`]/i;
    try {
      const homeRes = await fetchImpl('https://kick.com/', {
        method: 'GET',
        credentials: 'include',
      });
      if (!homeRes || homeRes.status === 403 || getHeader(homeRes, 'cf-mitigated').trim()) {
        enterChallengedState(null);
        return null;
      }
      if (!homeRes.ok || typeof homeRes.text !== 'function') return null;
      const html = await homeRes.text();
      if (/just a moment/i.test(html) && /challenge-platform/i.test(html)) {
        enterChallengedState(null);
        return null;
      }
      const directMatch = tokenPattern.exec(html);
      if (directMatch) return directMatch[1];

      const chunkUrls = [];
      const scriptRe = /src=["']((?:https:\/\/[^"']*)?(?:\/main)?\/_next\/static\/chunks\/[^"']+\.js[^"']*)["']/gi;
      let match;
      while ((match = scriptRe.exec(html)) && chunkUrls.length < 40) {
        const rawSrc = match[1];
        const fullUrl = rawSrc.startsWith('http') ? rawSrc : `https://kick.com${rawSrc}`;
        if (!chunkUrls.includes(fullUrl)) chunkUrls.push(fullUrl);
      }

      for (const chunkUrl of chunkUrls) {
        try {
          const chunkRes = await fetchImpl(chunkUrl, { method: 'GET' });
          if (chunkRes && chunkRes.ok && typeof chunkRes.text === 'function') {
            const jsText = await chunkRes.text();
            const chunkMatch = tokenPattern.exec(jsText);
            if (chunkMatch) return chunkMatch[1];
          }
        } catch {}
      }
    } catch {}
    return null;
  }

  async function acquireViewerSocketTicket(channelLogin) {
    if (challenged || !fetchImpl) return null;

    const authHeaders = await buildInOriginAuthHeaders();
    const requestTicket = async (clientKey) => fetchImpl('https://websockets.kick.com/viewer/v1/token', {
      method: 'GET',
      credentials: 'include',
      headers: {
        ...authHeaders,
        'X-CLIENT-TOKEN': clientKey,
      },
    });

    let res;
    try {
      res = await requestTicket(wsClientKey);
    } catch {
      return { error: 'viewer-ticket-network-error', ticket: null };
    }

    if (!res) return { error: 'viewer-ticket-empty-response', ticket: null };
    const cfHeader = getHeader(res, 'cf-mitigated').trim();
    const ct = getHeader(res, 'content-type').toLowerCase();
    if (cfHeader || ct.includes('text/html')) {
      enterChallengedState(channelLogin);
      return { error: 'cloudflare-challenge', ticket: null };
    }

    // If Kick rotated NEXT_PUBLIC_WEBSOCKET_CLIENT_TOKEN (401/403 JSON without cf-mitigated),
    // try dynamic discovery once from kick.com's active Next.js chunks before giving up.
    if ((res.status === 401 || res.status === 403) && !clientKeyDiscoveryTried) {
      const discovered = await discoverPublicWsClientKey();
      if (challenged) return { error: 'cloudflare-challenge', ticket: null };
      if (discovered && discovered !== wsClientKey) {
        wsClientKey = discovered;
        try {
          res = await requestTicket(wsClientKey);
        } catch {
          return { error: 'viewer-ticket-network-error', ticket: null };
        }
        if (!res) return { error: 'viewer-ticket-empty-response', ticket: null };
        if (getHeader(res, 'cf-mitigated').trim() || getHeader(res, 'content-type').toLowerCase().includes('text/html')) {
          enterChallengedState(channelLogin);
          return { error: 'cloudflare-challenge', ticket: null };
        }
      }
    }

    if (res.status === 403) {
      enterChallengedState(channelLogin);
      return { error: 'cloudflare-challenge', ticket: null };
    }
    if (res.status === 401) {
      return { error: 'viewer-ticket-unauthorized', ticket: null };
    }
    if (!res.ok) {
      return { error: `viewer-ticket-http-${res.status}`, ticket: null };
    }

    const parsed = await readJsonSafe(res);
    if (parsed.htmlChallenge) {
      enterChallengedState(channelLogin);
      return { error: 'cloudflare-challenge', ticket: null };
    }
    const ticket = parsed.data?.data?.token ?? parsed.data?.token ?? null;
    if (typeof ticket !== 'string' || !ticket.trim()) {
      return { error: 'viewer-ticket-missing', ticket: null };
    }
    return { error: null, ticket: ticket.trim() };
  }

  async function pollChannelInfo(state, ttlMs, force) {
    if (challenged || !fetchImpl) return;
    const t = nowFn();
    if (!force && state.lastInfoAt > 0 && t - state.lastInfoAt < ttlMs) return;

    const fetchInfoForSlug = async (slugToTry) => fetchImpl(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slugToTry)}/info`,
      {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      },
    );

    let res;
    try {
      res = await fetchInfoForSlug(state.apiSlug);
      if (res && res.status === 404 && state.apiSlug.includes('_')) {
        const hyphenSlug = state.apiSlug.replace(/_/g, '-');
        const retryRes = await fetchInfoForSlug(hyphenSlug);
        if (retryRes && retryRes.ok) {
          state.apiSlug = hyphenSlug;
          res = retryRes;
        } else if (retryRes && (isCloudflareChallengeResponse(retryRes, true) || (!retryRes.ok && retryRes.status !== 404))) {
          res = retryRes;
        }
      }
    } catch {
      state.error = 'info-network-error';
      return;
    }

    if (isCloudflareChallengeResponse(res, true)) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }

    state.lastInfoAt = nowFn();

    if (res.status === 404) {
      const wasLive = state.live === true;
      state.live = false;
      state.livestreamId = null;
      state.vodId = null;
      state.viewerCount = 0;
      state.error = 'channel-not-found';
      if (wasLive) {
        pushEvent({ kind: 'stream-down', channel: state.login, at: nowFn() });
      }
      teardownChannelSocket(state, true);
      return;
    }

    if (!res.ok) {
      state.error = `info-http-${res.status}`;
      return;
    }

    const parsed = await readJsonSafe(res);
    if (parsed.htmlChallenge) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }
    if (!parsed.ok || !parsed.data) {
      state.error = 'info-invalid-json';
      return;
    }

    const info = parseChannelInfoLocal(parsed.data);
    const prevLive = state.live;
    const prevLivestreamId = state.livestreamId;

    if (info.channelId) state.channelId = info.channelId;
    state.live = info.live;
    state.viewerCount = info.viewerCount;

    if (info.live) {
      state.livestreamId = info.livestreamId;
      if (info.vodId) {
        state.vodId = info.vodId;
      } else if (prevLivestreamId !== info.livestreamId) {
        state.vodId = null;
      }

      // Fallback once per livestreamId to /api/v1/channels/<slug>/livestream when vod_id is absent.
      if (!state.vodId && state.vodFallbackTriedForLsId !== state.livestreamId) {
        state.vodFallbackTriedForLsId = state.livestreamId;
        try {
          const lvRes = await fetchImpl(
            `https://web.kick.com/api/v1/channels/${encodeURIComponent(state.apiSlug)}/livestream`,
            {
              method: 'GET',
              credentials: 'include',
              headers: { Accept: 'application/json' },
            },
          );
          if (isCloudflareChallengeResponse(lvRes, true)) {
            state.error = 'cloudflare-challenge';
            enterChallengedState(state.login);
            return;
          }
          if (lvRes && lvRes.ok) {
            const lvParsed = await readJsonSafe(lvRes);
            if (lvParsed.htmlChallenge) {
              state.error = 'cloudflare-challenge';
              enterChallengedState(state.login);
              return;
            }
            const fallbackVodId = lvParsed.data?.data?.livestream?.id ?? lvParsed.data?.livestream?.id ?? null;
            if (fallbackVodId != null && String(fallbackVodId).trim()) {
              state.vodId = String(fallbackVodId).trim();
            }
          }
        } catch {}
      }

      state.error = null;
      if (prevLive === false) {
        pushEvent({ kind: 'stream-up', channel: state.login, at: nowFn() });
      }
    } else {
      state.livestreamId = null;
      state.vodId = null;
      state.error = null;
      if (prevLive === true) {
        pushEvent({ kind: 'stream-down', channel: state.login, at: nowFn() });
      }
      teardownChannelSocket(state, true);
    }
  }

  async function pollChannelPoints(state, force) {
    if (challenged || !fetchImpl) return;
    const t = nowFn();
    if (!force && state.lastPointsAt > 0 && t - state.lastPointsAt < POINTS_POLL_MS) return;

    let res;
    try {
      const authHeaders = await buildInOriginAuthHeaders();
      res = await fetchImpl(
        `https://kick.com/api/v2/channels/${encodeURIComponent(state.apiSlug)}/points`,
        {
          method: 'GET',
          credentials: 'include',
          headers: authHeaders,
        },
      );
    } catch {
      state.error = state.error || 'points-network-error';
      return;
    }

    if (isCloudflareChallengeResponse(res, true)) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }

    const at = nowFn();
    state.lastPointsAt = at;

    if (res.status === 401) {
      loggedIn = false;
      state.error = 'unauthenticated';
      pushEvent({ kind: 'auth-error', channel: state.login, at });
      teardownAllSockets(true);
      return;
    }

    if (!res.ok) {
      state.error = state.error || `points-http-${res.status}`;
      return;
    }

    const parsed = await readJsonSafe(res);
    if (parsed.htmlChallenge) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }
    if (!parsed.ok) {
      state.error = state.error || 'points-invalid-json';
      return;
    }

    loggedIn = true;
    if (state.error === 'unauthenticated') state.error = null;

    const balance = parsePointsBalanceLocal(parsed.data);
    if (balance !== null) {
      const prevBalance = state.balance;
      state.balance = balance;
      state.balanceAt = at;
      if (prevBalance !== null && balance > prevBalance && (balance - prevBalance) <= MAX_EARNED_DELTA) {
        pushEvent({
          kind: 'points-earned',
          channel: state.login,
          gained: balance - prevBalance,
          balance,
          at,
        });
      }
    }
  }

  async function pollChannelRewards(state, force) {
    if (challenged || !fetchImpl || state.live !== true) return;
    const t = nowFn();
    if (!force && state.lastRewardsAt > 0 && t - state.lastRewardsAt < REWARDS_POLL_MS) return;

    let res;
    try {
      res = await fetchImpl(
        `https://kick.com/api/v2/channels/${encodeURIComponent(state.apiSlug)}/rewards?is_enabled=true`,
        {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        },
      );
    } catch {
      return;
    }

    if (isCloudflareChallengeResponse(res, true)) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }

    state.lastRewardsAt = nowFn();
    if (!res || !res.ok) return;

    const parsed = await readJsonSafe(res);
    if (parsed.htmlChallenge) {
      state.error = 'cloudflare-challenge';
      enterChallengedState(state.login);
      return;
    }
    if (!parsed.ok) return;

    const rewards = parseChannelRewardsLocal(parsed.data);
    if (Array.isArray(rewards)) {
      state.rewards = rewards;
    }
  }

  function attachWsListener(ws, eventName, handler) {
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener(eventName, handler);
    } else {
      ws[`on${eventName}`] = handler;
    }
  }

  function sendWatchEventOnEntry(state, entry) {
    if (!entry || entry.closedByWorker || entry.status !== 'open' || !entry.ws) return false;
    const frames = buildFramesLocal({
      channelId: state.channelId,
      livestreamId: state.livestreamId,
      vodId: state.vodId,
    });
    if (!frames.watchEvent) return false;
    try {
      entry.ws.send(JSON.stringify(frames.watchEvent));
      state.lastHeartbeatAt = nowFn();
      state.heartbeats += 1;
      entry.initialWatchSent = true;
      return true;
    } catch {
      return false;
    }
  }

  function sendHandshakeOnEntry(state, entry) {
    if (!entry || entry.closedByWorker || entry.status !== 'open' || !entry.ws) return false;
    const frames = buildFramesLocal({ channelId: state.channelId });
    if (!frames.handshake) return false;
    try {
      entry.ws.send(JSON.stringify(frames.handshake));
      return true;
    } catch {
      return false;
    }
  }

  function scheduleSocketReconnect(state, entry) {
    if (
      stopped ||
      challenged ||
      entry.closedByWorker ||
      state.socketEntry !== entry ||
      loggedIn !== true ||
      state.live !== true ||
      !watchedSet.has(state.login)
    ) {
      return;
    }
    const attempt = entry.reconnectAttempts;
    entry.reconnectAttempts += 1;
    const delayMs = Math.min(RECONNECT_MAX_MS, Math.round(RECONNECT_BASE_MS * Math.pow(2, attempt)));
    entry.reconnectTimer = setTimeoutFn(() => {
      entry.reconnectTimer = null;
      if (
        stopped ||
        challenged ||
        entry.closedByWorker ||
        state.socketEntry !== entry ||
        loggedIn !== true ||
        state.live !== true ||
        !watchedSet.has(state.login)
      ) {
        return;
      }
      void openViewerSocketForChannel(state, entry);
    }, delayMs);
  }

  async function openViewerSocketForChannel(state, existingEntry = null) {
    if (
      stopped ||
      challenged ||
      !WebSocketImpl ||
      loggedIn !== true ||
      state.live !== true ||
      !state.channelId ||
      !state.livestreamId ||
      !watchedSet.has(state.login)
    ) {
      return;
    }

    const entry = existingEntry || {
      ws: null,
      status: 'connecting',
      channelId: state.channelId,
      livestreamId: state.livestreamId,
      vodId: state.vodId,
      initialWatchSent: false,
      closedByWorker: false,
      reconnectAttempts: 0,
      handshakeTimer: null,
      pingTimer: null,
      watchTimer: null,
      reconnectTimer: null,
    };
    entry.status = 'connecting';
    entry.channelId = state.channelId;
    entry.livestreamId = state.livestreamId;
    entry.vodId = state.vodId;
    entry.initialWatchSent = false;
    state.socketEntry = entry;

    const ticketRes = await acquireViewerSocketTicket(state.login);
    if (
      stopped ||
      challenged ||
      entry.closedByWorker ||
      state.socketEntry !== entry ||
      loggedIn !== true ||
      state.live !== true ||
      !watchedSet.has(state.login)
    ) {
      return;
    }

    if (!ticketRes || !ticketRes.ticket) {
      state.error = ticketRes?.error || 'viewer-ticket-failed';
      entry.status = 'closed';
      scheduleSocketReconnect(state, entry);
      return;
    }

    let ws;
    try {
      ws = new WebSocketImpl(
        `wss://websockets.kick.com/viewer/v1/connect?token=${encodeURIComponent(ticketRes.ticket)}`,
      );
    } catch {
      state.error = 'viewer-ws-construct-failed';
      entry.status = 'closed';
      scheduleSocketReconnect(state, entry);
      return;
    }

    entry.ws = ws;

    const onOpen = () => {
      if (entry.closedByWorker || state.socketEntry !== entry || stopped || challenged) {
        try {
          ws.close(1000);
        } catch {}
        return;
      }
      entry.status = 'open';
      entry.reconnectAttempts = 0;
      state.error = null;

      sendHandshakeOnEntry(state, entry);
      const sentWatch = sendWatchEventOnEntry(state, entry);
      pushEvent({
        kind: 'worker-warn',
        channel: state.login,
        detail: `ws-open vod=${state.vodId ? 1 : 0} watchSent=${sentWatch ? 1 : 0} interval=${Math.round(watchIntervalMs / 1000)}s`,
        at: nowFn(),
      });

      clearSocketTimers(entry);
      entry.handshakeTimer = setIntervalFn(() => {
        sendHandshakeOnEntry(state, entry);
      }, HANDSHAKE_MS);

      entry.watchTimer = setIntervalFn(() => {
        sendWatchEventOnEntry(state, entry);
      }, watchIntervalMs);

      entry.pingTimer = setIntervalFn(() => {
        if (entry.closedByWorker || entry.status !== 'open' || !entry.ws) return;
        try {
          entry.ws.send(JSON.stringify({ type: 'ping' }));
        } catch {}
      }, PING_MS);
    };

    const onClose = () => {
      if (entry.ws && entry.ws !== ws) return;
      entry.ws = null;
      const wasClosedByWorker = entry.closedByWorker;
      clearSocketTimers(entry);
      entry.status = 'closed';
      if (!wasClosedByWorker && state.socketEntry === entry) {
        scheduleSocketReconnect(state, entry);
      }
    };

    attachWsListener(ws, 'open', onOpen);
    attachWsListener(ws, 'close', onClose);
    attachWsListener(ws, 'error', () => {
      state.error = state.error || 'viewer-ws-error';
    });

    // Support synchronous-open fake WebSockets in unit tests.
    if (ws.readyState === 1 && entry.status === 'connecting') {
      onOpen();
    }
  }

  async function ensureChannelViewerSocket(state) {
    if (
      stopped ||
      challenged ||
      loggedIn !== true ||
      state.live !== true ||
      !state.channelId ||
      !state.livestreamId ||
      !watchedSet.has(state.login)
    ) {
      teardownChannelSocket(state, true);
      return;
    }

    const existing = state.socketEntry;
    if (existing && !existing.closedByWorker) {
      if (existing.channelId && state.channelId && existing.channelId !== state.channelId) {
        teardownChannelSocket(state, true);
      } else {
        existing.livestreamId = state.livestreamId;
        existing.vodId = state.vodId;
        if (existing.status === 'open' && !existing.initialWatchSent && state.vodId) {
          sendWatchEventOnEntry(state, existing);
        }
        return;
      }
    }

    await openViewerSocketForChannel(state, null);
  }

  function buildChannelTelemetry(state, isWatched) {
    const entry = state.socketEntry;
    const watching = Boolean(
      !challenged &&
      isWatched &&
      loggedIn === true &&
      state.live === true &&
      entry &&
      entry.status === 'open',
    );
    return {
      live: typeof state.live === 'boolean' ? state.live : null,
      watching,
      broadcastId: state.live && state.livestreamId ? String(state.livestreamId) : null,
      channelId: state.channelId ? String(state.channelId) : null,
      balance: Number.isFinite(state.balance) ? Math.round(state.balance) : null,
      balanceAt: Number(state.balanceAt) || 0,
      availableClaimId: null,
      lastHeartbeatAt: Number(state.lastHeartbeatAt) || 0,
      heartbeats: Math.max(0, Math.round(Number(state.heartbeats) || 0)),
      viewerCount: typeof state.live === 'boolean' && Number.isFinite(state.viewerCount)
        ? Math.max(0, Math.round(state.viewerCount))
        : null,
      error: state.error ? String(state.error).slice(0, 160) : null,
      ...(Array.isArray(state.rewards) ? { rewards: state.rewards } : {}),
    };
  }

  function buildEnvelope(requestedLogins) {
    const channelsOut = {};
    for (const login of requestedLogins) {
      const state = channelStates.get(login);
      if (state) {
        channelsOut[login] = buildChannelTelemetry(state, watchedSet.has(login));
      }
    }
    return {
      ok: !challenged,
      loggedIn,
      login: null,
      userId: null,
      challenged,
      detail: challenged ? 'cloudflare-challenge' : null,
      channels: channelsOut,
      events: drainEvents(),
    };
  }

  async function runSync(command = {}) {
    stopped = false;
    const cmd = command && typeof command === 'object' ? command : {};
    const pollNow = Boolean(cmd.pollNow);

    const rawChannels = Array.isArray(cmd.channels) ? cmd.channels : [];
    const rawChecks = Array.isArray(cmd.checkLogins) ? cmd.checkLogins : [];

    const nextWatched = [];
    const nextWatchedSet = new Set();
    for (const item of rawChannels) {
      const slug = cleanSlug(item);
      if (!slug || UNSAFE_KEYS.has(slug) || nextWatchedSet.has(slug)) continue;
      nextWatchedSet.add(slug);
      nextWatched.push(slug);
    }

    const extraChecks = [];
    const requestedOrder = [...nextWatched];
    const requestedSet = new Set(nextWatched);
    for (const item of rawChecks) {
      const slug = cleanSlug(item);
      if (!slug || UNSAFE_KEYS.has(slug) || requestedSet.has(slug)) continue;
      requestedSet.add(slug);
      requestedOrder.push(slug);
      extraChecks.push(slug);
    }

    // Disconnect any previously watched channels that were removed from command.channels.
    for (const prevLogin of Array.from(watchedSet)) {
      if (!nextWatchedSet.has(prevLogin)) {
        watchedSet.delete(prevLogin);
        const prevState = channelStates.get(prevLogin);
        if (prevState) teardownChannelSocket(prevState, true);
      }
    }
    for (const slug of nextWatched) {
      watchedSet.add(slug);
      ensureChannelState(slug);
    }
    for (const slug of extraChecks) {
      ensureChannelState(slug);
    }

    if (challenged) {
      return buildEnvelope(requestedOrder);
    }

    if (nextWatched.length > 0 || extraChecks.length > 0) {
      await ensureGlobalWatchSettings();
    }
    if (challenged) {
      return buildEnvelope(requestedOrder);
    }

    // 1. Poll live status & metadata for watched channels (90s) and candidate checkLogins (120s).
    for (const slug of nextWatched) {
      if (challenged) break;
      await pollChannelInfo(ensureChannelState(slug), INFO_POLL_MS, pollNow);
    }
    for (const slug of extraChecks) {
      if (challenged) break;
      await pollChannelInfo(ensureChannelState(slug), CHECK_POLL_MS, pollNow);
    }

    if (challenged) {
      return buildEnvelope(requestedOrder);
    }

    // 2. Poll channel points balance (90s) & maintain viewer sockets for watched channels.
    let sawUnauthThisPass = false;
    for (const slug of nextWatched) {
      if (challenged) break;
      const state = ensureChannelState(slug);
      if (!sawUnauthThisPass) {
        const prevPointsAt = state.lastPointsAt;
        await pollChannelPoints(state, pollNow);
        if (challenged) break;
        if (loggedIn === false && state.lastPointsAt !== prevPointsAt) {
          sawUnauthThisPass = true;
        }
      }
      if (!challenged && loggedIn === true && state.live === true && state.channelId && state.livestreamId) {
        await pollChannelRewards(state, false);
        if (challenged) break;
        await ensureChannelViewerSocket(state);
      } else {
        teardownChannelSocket(state, true);
      }
    }

    return buildEnvelope(requestedOrder);
  }

  function sync(command = {}) {
    const next = syncQueue.then(
      () => runSync(command),
      () => runSync(command),
    );
    syncQueue = next.catch(() => {});
    return next;
  }

  async function claim() {
    return {
      ok: false,
      gated: false,
      detail: 'unsupported',
    };
  }

  function stop() {
    stopped = true;
    watchedSet.clear();
    teardownAllSockets(true);
    return { ok: true };
  }

  const api = {
    sync,
    claim,
    stop,
  };
  win.__fsLite = api;
  return api;
}
/* eslint-enable no-undef */

function buildKickWorkerBootstrapScript(options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const payload = {
    publicWsClientToken: KICK_PUBLIC_WS_CLIENT_TOKEN,
    ...safeOptions,
  };
  return `((${installKickOriginWorker.toString()})(window, ${JSON.stringify(payload)}), true)`;
}

function buildKickWorkerSyncScript(command = {}) {
  const safeCommand = command && typeof command === 'object' ? command : {};
  return `(window.__fsLite && typeof window.__fsLite.sync === 'function' ? window.__fsLite.sync(${JSON.stringify(safeCommand)}) : { ok: false, loggedIn: null, login: null, userId: null, challenged: false, detail: 'worker-not-bootstrapped', channels: {}, events: [] })`;
}

function buildKickWorkerClaimScript(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  return `(window.__fsLite && typeof window.__fsLite.claim === 'function' ? window.__fsLite.claim(${JSON.stringify(safeParams)}) : { ok: false, gated: false, detail: 'unsupported' })`;
}

module.exports = {
  KICK_PUBLIC_WS_CLIENT_TOKEN,
  parseKickChannelInfo,
  parseKickPointsBalance,
  parseKickChannelRewards,
  buildKickViewerFrames,
  installKickOriginWorker,
  buildKickWorkerBootstrapScript,
  buildKickWorkerSyncScript,
  buildKickWorkerClaimScript,
};
