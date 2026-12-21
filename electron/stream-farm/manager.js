'use strict';

// Twitch / Kick stream farm. For every account with a linked Twitch or Kick account it watches
// the official PokeIdle channels in hidden, muted, offscreen browser windows at the lowest
// quality the stream offers, collects the Twitch bonus chest, and redeems channel points for
// the PokeIdle bonuses the player picked. Account sessions are reused, so a Twitch/Kick login
// made while linking the account in-game carries over.

const fs = require('node:fs');
const path = require('node:path');
const { MASTER_PLAYLIST_URL_PATTERNS, rewriteMasterPlaylist } = require('./hls');
const {
  PLATFORMS,
  BONUS_TYPES,
  BONUS_KEYWORDS,
  channelUrl,
  cleanLogin,
  sameChannelSlug,
  readPlatformInfo,
  normalizePlatformPreferences,
  normalizeStreamFarmConfig,
  effectiveChannelBudget,
  filterFreshBalances,
  eligibleChannels,
  pickChannels,
  streamSupportsReward,
  planRedemption,
  affordableRedemptions,
} = require('./planner');
const { buildProbeScript, buildLocateScript } = require('./page-scripts');
const { createBalanceHistory } = require('./lite/balance-history');
const { createRedemptionBroker, dismissBlockingPopups } = require('./lite/redemption-broker');
const { createLiteScheduler } = require('./lite/scheduler');

const TICK_MS = 20_000;
const MAX_NEW_STREAMS_PER_TICK = 3;
const STAGGER_DELAY_MS = 6_000;
const SYNC_DEBOUNCE_MS = 2_000;
const SAVE_DEBOUNCE_MS = 15_000;
const ISOLATED_WORLD_ID = 1207;
const STREAM_VIEWPORT = Object.freeze({ width: 960, height: 540 });
// Kick switches from its stacked mobile layout (chat below the fold + Vaul drawer) to its
// pinned right-sidebar desktop layout at >= 1024px, avoiding vertical chat-load layout shifts.
const KICK_BROKER_VIEWPORT = Object.freeze({ width: 1080, height: 640 });
const BROKER_FRAME_RATE = 15;
const OFFLINE_COOLDOWN_MS = 10 * 60_000;
const CHANNEL_REWARD_COOLDOWN_MS = 30 * 60_000;
const CHANNEL_REWARDS_TTL_MS = 30 * 60_000;
const CHANNEL_UNAVAILABLE_DETAILS = new Set(['reward-not-found', 'reward-ambiguous', 'redeem-disabled']);
// The game's live list can lag behind the platform for a long time after a stream ends.
const NOT_LIVE_COOLDOWN_MS = 15 * 60_000;
const STALL_GRACE_MS = 75_000;
// A player only counts as watching a live stream once the live HLS master playlist went
// through the quality guard (or the page shows its LIVE badge). Offline channel pages play
// VODs, clips or previews (often at 1080p) that earn no points.
const LIVE_CONFIRM_GRACE_MS = 60_000;
const RELOAD_MIN_INTERVAL_MS = 4 * 60_000;
const PENDING_TIMEOUT_MS = 2 * 60_000;
const INFO_MAX_AGE_MS = 30 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const LOG_LIMIT = 80;
const MAX_STORED_BALANCES = 100;
const STATE_FILE = 'stream-farm-state.json';
const STREAM_BLOCKED_URLS = Object.freeze([
  '*://*.ext-twitch.tv/*',
  '*://*.imasdk.googleapis.com/*',
  '*://*.googlesyndication.com/*',
  '*://*.doubleclick.net/*',
  '*://*.adtrafficquality.google/*',
  '*://*.tiktok.com/*',
  '*://static-cdn.jtvnw.net/emoticons/*',
  '*://static-cdn.jtvnw.net/badges/*',
  '*://static-cdn.jtvnw.net/previews-ttv/*',
]);

// Empirically verified on Windows Electron 45.6.1 (agents/spikes/STREAM_FARM_LITE_SPIKES.md §5):
// Block raw HLS media segments ONLY on brokerOnly transient windows (never on Browser-mode
// streams or OriginHost, since *.rufio.hls.live-video.net carries Twitch watch-time heartbeats).
// Keeps all anti-bot scripts, Twitch GQL, Kick REST/WS, scripts, styles, and .m3u8 manifests untouched.
const BROKER_BLOCKED_MEDIA_URLS = Object.freeze([
  '*://*.ttvnw.net/*.ts*',
  '*://*.ttvnw.net/*.m4s*',
  '*://*.ttvnw.net/*.cmfv*',
  '*://*.ttvnw.net/*.cmfa*',
  '*://*.live-video.net/*.ts*',
  '*://*.live-video.net/*.m4s*',
  '*://*.live-video.net/*.cmfv*',
  '*://*.live-video.net/*.cmfa*',
]);

const PLATFORM_HOSTS = Object.freeze({
  twitch: ['twitch.tv', 'ttvnw.net', 'twitchcdn.net', 'twitchsvc.net', 'jtvnw.net'],
  kick: ['kick.com'],
});
// Sign-in providers the platforms hand off to.
const AUTH_HOSTS = Object.freeze([
  'accounts.google.com',
  'google.com',
  'gstatic.com',
  'googleusercontent.com',
  'appleid.apple.com',
  'apple.com',
  'challenges.cloudflare.com',
]);
const LOGIN_URLS = Object.freeze({
  twitch: 'https://www.twitch.tv/login',
  kick: 'https://kick.com/',
});

function hostMatches(host, domains) {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isAllowedStreamUrl(urlString, platform) {
  try {
    const url = new URL(urlString);
    if (url.protocol === 'about:') return true;
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return hostMatches(host, PLATFORM_HOSTS[platform] || []) || hostMatches(host, AUTH_HOSTS);
  } catch {
    return false;
  }
}

function createStreamFarm({
  BrowserWindow,
  WebContentsView,
  accountIds,
  prepareSession,
  getPlayer,
  getConfig,
  updateConfig,
  isAllowed = () => true,
  isSlotHibernated = () => false,
  onChange = () => {},
  onPopupActionRequired = null,
  openExternal = () => {},
  dataDir,
  logger = console,
  now = () => Date.now(),
  liteOptions = {},
}) {
  const watchers = new Map();
  const log = [];
  let tickTimer = null;
  let syncTimer = null;
  let syncDueAt = 0;
  let saveTimer = null;
  let asyncSaveInFlight = false;
  let asyncSaveQueued = false;
  let disposed = false;
  let paused = false;
  let publicStateRevision = 1;
  let cachedPublicStateRevision = -1;
  let cachedPublicState = null;
  let cachedNextExpiryAt = 0;
  const cachedPlayerRefs = new Map();
  const gameSignatures = new Map();
  let nextStreamId = 1;
  let viewer = null;
  const statePath = dataDir ? path.join(dataDir, STATE_FILE) : null;
  const store = loadStore();
  const history = createBalanceHistory({ dataDir, logger, now });

  function markDirty() {
    publicStateRevision += 1;
  }

  // ---- Persistence ---------------------------------------------------------------------------
  function loadStore() {
    const empty = { balances: {}, totals: {} };
    if (!statePath) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        balances: parsed && typeof parsed.balances === 'object' && parsed.balances ? parsed.balances : {},
        totals: parsed && typeof parsed.totals === 'object' && parsed.totals ? parsed.totals : {},
      };
    } catch {
      return empty;
    }
  }

  async function flushStoreAsync() {
    if (!statePath || disposed) return;
    if (asyncSaveInFlight) {
      asyncSaveQueued = true;
      return;
    }
    asyncSaveInFlight = true;
    try {
      const payload = `${JSON.stringify(store)}\n`;
      await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp`;
      await fs.promises.writeFile(tmp, payload, 'utf8');
      if (!disposed) await fs.promises.rename(tmp, statePath);
    } catch (error) {
      logger.warn?.('[Stream Farm] Could not save the farm state:', error);
    } finally {
      asyncSaveInFlight = false;
      if (asyncSaveQueued && !disposed) {
        asyncSaveQueued = false;
        void flushStoreAsync();
      }
    }
  }

  function scheduleSave() {
    if (!statePath || saveTimer || disposed) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushStoreAsync();
    }, SAVE_DEBOUNCE_MS);
    saveTimer.unref?.();
  }

  function flushStore() {
    if (!statePath) return;
    asyncSaveQueued = false;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(store)}\n`, 'utf8');
      fs.renameSync(tmp, statePath);
    } catch (error) {
      logger.warn?.('[Stream Farm] Could not save the farm state:', error);
    }
  }

  function balancesFor(slotId, platform) {
    store.balances[slotId] ??= {};
    store.balances[slotId][platform] ??= {};
    return store.balances[slotId][platform];
  }

  function recordStoredBalance(slotId, platform, login, balance, at) {
    const map = balancesFor(slotId, platform);
    map[login] = { balance, at };
    const entries = Object.entries(map);
    if (entries.length > MAX_STORED_BALANCES) {
      entries.sort((left, right) => (left[1]?.at || 0) - (right[1]?.at || 0));
      for (let i = 0; i < entries.length - MAX_STORED_BALANCES; i += 1) {
        delete map[entries[i][0]];
      }
    }
  }

  function totalsFor(slotId, platform) {
    store.totals[slotId] ??= {};
    store.totals[slotId][platform] ??= { earned: 0, chests: 0, redemptions: 0, watchMs: 0 };
    return store.totals[slotId][platform];
  }

  // ---- Activity log ----------------------------------------------------------------------------
  function addLog(slotId, platform, level, code, params = {}) {
    log.unshift({ at: now(), slotId, platform, level, code, params });
    if (log.length > LOG_LIMIT) log.length = LOG_LIMIT;
    markDirty();
    if (level === 'warn') logger.warn?.(`[Stream Farm] ${slotId}/${platform}: ${code}`, params);
    else logger.info?.(`[Stream Farm] ${slotId}/${platform}: ${code}`, params);
  }

  function emitChange() {
    markDirty();
    if (!disposed) onChange();
  }

  // ---- Watchers & preferences -------------------------------------------------------------------
  function preferencesFor(slotId, platform) {
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    return config.accounts[slotId][platform];
  }

  function watcherFor(slotId, platform) {
    const key = `${slotId}:${platform}`;
    let watcher = watchers.get(key);
    if (!watcher) {
      watcher = {
        key,
        slotId,
        platform,
        status: 'disabled',
        info: null,
        infoAt: 0,
        streams: [],
        pending: null,
        busy: false,
        blockedUntil: 0,
        failures: 0,
        lastFailure: null,
        blockingPopup: null,
        offlineUntil: {},
        channelRewards: {},
        rewardUnavailableUntil: {},
        localBonusUntil: {},
        redemptions: [],
        fallbackReason: null,
      };
      watchers.set(key, watcher);
    }
    return watcher;
  }

  // ---- Stream windows ---------------------------------------------------------------------------
  function isAlive(stream) {
    return Boolean(stream?.win && !stream.win.isDestroyed() && !stream.wc.isDestroyed());
  }

  function ensureStreamPainting(stream) {
    if (!stream?.offscreen || !isAlive(stream) || !stream.paintingStopped) return;
    stream.paintingStopped = false;
    try {
      stream.wc.startPainting?.();
      stream.wc.invalidate?.();
    } catch {}
  }

  function pauseStreamPainting(stream) {
    if (!stream?.offscreen || !isAlive(stream) || stream.keepPainting || stream.paintingStopped) return;
    stream.paintingStopped = true;
    try {
      stream.wc.stopPainting?.();
    } catch {}
  }

  function trustedClick(stream, point) {
    const webContents = stream?.wc || stream;
    if (!webContents || webContents.isDestroyed() || !point) return;
    if (stream?.wc) ensureStreamPainting(stream);
    const { x, y } = point;
    webContents.sendInputEvent({ type: 'mouseMove', x, y });
    webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  function pressEscape(stream) {
    const webContents = stream?.wc || stream;
    if (!webContents || webContents.isDestroyed()) return;
    if (stream?.wc) ensureStreamPainting(stream);
    webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  }

  function guardNavigation(webContents, platform, { interactive = false, partition = null } = {}) {
    webContents.setWindowOpenHandler(({ url }) => {
      if (interactive && (!url || url === 'about:blank' || isAllowedStreamUrl(url, platform))) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            autoHideMenuBar: true,
            webPreferences: {
              partition,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      if (interactive && /^https?:\/\//i.test(url) && !isAllowedStreamUrl(url, platform)) openExternal(url);
      return { action: 'deny' };
    });
    const checkNav = (event, url) => {
      const targetUrl = typeof url === 'string' ? url : event?.url;
      if (!targetUrl || isAllowedStreamUrl(targetUrl, platform)) return;
      event.preventDefault();
      if (interactive && /^https?:\/\//i.test(targetUrl)) openExternal(targetUrl);
    };
    webContents.on('will-navigate', checkNav);
    webContents.on('will-redirect', checkNav);
  }

  // Forces the lowest rendition on Browser-mode players (rewriting the master playlist before
  // the page sees it) and applies strictly per-webContents CDP URL blocking. On brokerOnly
  // transient windows, also auto-attaches dedicated Web Worker targets so raw HLS media
  // segments are blocked at 100% without touching shared session webRequest listeners or manifests.
  function attachQualityGuard(stream) {
    const dbg = stream.wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (error) {
      stream.qualityGuard = false;
      addLog(stream.slotId, stream.platform, 'warn', 'quality-guard-unavailable', { error: error.message });
      return;
    }
    const blockedUrls = stream.brokerOnly
      ? [...STREAM_BLOCKED_URLS, ...BROKER_BLOCKED_MEDIA_URLS]
      : [...STREAM_BLOCKED_URLS];
    const send = async (method, params, sid) => {
      try {
        if (!stream.wc.isDestroyed() && dbg.isAttached()) {
          return await dbg.sendCommand(method, params, sid);
        }
      } catch {}
      return null;
    };
    dbg.on('detach', () => {
      stream.qualityGuard = false;
    });
    dbg.on('message', async (_event, method, params, sessionId) => {
      if (stream.brokerOnly && method === 'Target.attachedToTarget' && params?.sessionId) {
        // Twitch and Kick HLS players fetch raw media segments from dedicated Web Workers.
        // Forwarding Network.setBlockedURLs to each child target session isolates blocking
        // strictly to this broker webContents with zero shared-session side effects.
        await send('Network.enable', {}, params.sessionId);
        await send('Network.setBlockedURLs', { urls: blockedUrls }, params.sessionId);
        if (params.waitingForDebugger) {
          await send('Runtime.runIfWaitingForDebugger', {}, params.sessionId);
        }
        return;
      }
      if (method !== 'Fetch.requestPaused') return;
      const { requestId, responseStatusCode, responseHeaders } = params;
      if (sessionId) {
        await send('Fetch.continueRequest', { requestId }, sessionId);
        return;
      }
      const reqUrl = params.request?.url || '';
      const headerValue = (name) => {
        const found = (responseHeaders || []).find((h) => String(h?.name || '').toLowerCase() === name);
        return found ? String(found.value || '') : '';
      };
      const contentType = headerValue('content-type').toLowerCase();
      const contentLength = Number(headerValue('content-length')) || 0;
      const looksLikePlaylist = /\.m3u8(\?|$)/i.test(reqUrl) || /mpegurl|text\/plain/i.test(contentType);
      const isBinarySegment = /\.(ts|m4s|mp4|aac|cmfv|cmfa)(\?|$)/i.test(reqUrl) || /^video\/|^audio\/|octet-stream/i.test(contentType);
      try {
        if (responseStatusCode && responseStatusCode < 300 && looksLikePlaylist && !isBinarySegment && contentLength <= 262_144) {
          const body = await send('Fetch.getResponseBody', { requestId });
          if (body && typeof body.body === 'string') {
            const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
            const rewritten = rewriteMasterPlaylist(text, reqUrl);
            if (rewritten) {
              stream.rendition = rewritten.chosen;
              stream.rewrites += 1;
              stream.liveMasterAt = now();
              await send('Fetch.fulfillRequest', {
                requestId,
                responseCode: responseStatusCode,
                responseHeaders: (responseHeaders || []).filter((header) => !/^content-(length|encoding)$/i.test(header.name)),
                body: Buffer.from(rewritten.text, 'utf8').toString('base64'),
              });
              return;
            }
          }
        }
      } catch {
        // Fall through and let the original response reach the player.
      }
      await send('Fetch.continueRequest', { requestId });
    });
    if (stream.brokerOnly) {
      Promise.resolve(send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      })).catch(() => {});
    }
    Promise.resolve(send('Network.enable')).then(() => (
      send('Network.setBlockedURLs', { urls: blockedUrls })
    )).catch(() => {});
    if (stream.brokerOnly) {
      stream.qualityGuard = false;
      return;
    }
    Promise.resolve(dbg.sendCommand('Fetch.enable', {
      patterns: MASTER_PLAYLIST_URL_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: 'Response' })),
    })).then(() => {
      stream.qualityGuard = true;
    }).catch((error) => {
      stream.qualityGuard = false;
      addLog(stream.slotId, stream.platform, 'warn', 'quality-guard-unavailable', { error: error.message });
    });
  }

  function createStream(
    watcher,
    index,
    channel,
    {
      silent = false,
      viewport = STREAM_VIEWPORT,
      frameRate = 1,
      brokerOnly = false,
      autoplay = !brokerOnly,
      offscreen = !brokerOnly,
      paintWhenInitiallyHidden,
      focusable,
    } = {},
  ) {
    const partition = prepareSession(watcher.slotId);
    const isBrokerOnly = Boolean(brokerOnly);
    const allowAutoplay = isBrokerOnly ? false : (autoplay !== false);
    const useOffscreen = Boolean(offscreen);
    const usePaintWhenHidden = typeof paintWhenInitiallyHidden === 'boolean'
      ? paintWhenInitiallyHidden
      : isBrokerOnly;
    const win = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      ...(isBrokerOnly || typeof paintWhenInitiallyHidden === 'boolean'
        ? { paintWhenInitiallyHidden: usePaintWhenHidden }
        : {}),
      ...(typeof focusable === 'boolean' ? { focusable } : {}),
      width: viewport.width,
      height: viewport.height,
      title: `Stream farm · ${watcher.platform}`,
      webPreferences: {
        partition,
        offscreen: useOffscreen,
        backgroundThrottling: false,
        autoplayPolicy: allowAutoplay ? 'no-user-gesture-required' : 'document-user-activation-required',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const stream = {
      id: nextStreamId++,
      slotId: watcher.slotId,
      platform: watcher.platform,
      index,
      login: channel.login,
      name: channel.name || channel.login,
      win,
      wc: win.webContents,
      brokerOnly: isBrokerOnly,
      autoplay: allowAutoplay,
      offscreen: useOffscreen,
      frameRate,
      status: 'loading',
      loadedAt: now(),
      watchStartedAt: now(),
      lastReloadAt: now(),
      lastTime: null,
      lastProgressAt: 0,
      playing: false,
      rendition: null,
      quality: null,
      loggedIn: null,
      balance: null,
      balanceAt: 0,
      earned: 0,
      chests: 0,
      stallStrikes: 0,
      offlineStrikes: 0,
      raidStrikes: 0,
      lastChestClickAt: 0,
      lastProbeAt: 0,
      paintingStopped: false,
      keepPainting: false,
      qualityGuard: false,
      rewrites: 0,
      liveMasterAt: 0,
      live: null,
      probing: false,
      lastError: null,
    };
    const { wc } = stream;
    // Offscreen Browser-mode windows throttle painting to 1 FPS while loading and pause
    // offscreen painting once playback is confirmed. Non-offscreen brokerOnly windows skip
    // OSR-only frame-rate/painting APIs and rely on paintWhenInitiallyHidden.
    if (stream.offscreen) wc.setFrameRate?.(frameRate);
    wc.setAudioMuted(true);
    wc.setImageAnimationPolicy?.('noAnimation');
    guardNavigation(wc, watcher.platform, { interactive: false });
    attachQualityGuard(stream);
    wc.on('dom-ready', () => {
      if (stream.brokerOnly || watcher.platform !== 'twitch' || wc.isDestroyed()) return;
      // Backup for the playlist rewrite (e.g. while DevTools hold the debugger): Twitch's
      // own saved quality preference.
      wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
        code: 'try{localStorage.setItem("video-quality",JSON.stringify({default:"160p30"}))}catch(e){}',
      }]).catch(() => {});
    });
    wc.on('render-process-gone', (_event, details) => {
      stream.status = 'crashed';
      stream.lastError = details?.reason || 'crashed';
      addLog(stream.slotId, stream.platform, 'warn', 'stream-crashed', { channel: stream.name, reason: stream.lastError });
      scheduleSync(5_000);
    });
    wc.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      stream.status = 'error';
      stream.lastError = errorDescription || String(errorCode);
    });
    win.on('closed', () => {
      stream.win = null;
    });
    wc.loadURL(channelUrl(watcher.platform, channel.login)).catch(() => {});
    if (!silent) {
      addLog(watcher.slotId, watcher.platform, 'info', 'watch-start', { channel: stream.name });
    }
    return stream;
  }

  function retargetStream(stream, channel) {
    accrueWatchTime(stream);
    stream.keepPainting = false;
    ensureStreamPainting(stream);
    stream.login = channel.login;
    stream.name = channel.name || channel.login;
    stream.status = 'loading';
    stream.loadedAt = now();
    stream.watchStartedAt = now();
    stream.lastReloadAt = now();
    stream.lastTime = null;
    stream.lastProgressAt = 0;
    stream.playing = false;
    stream.accruedAt = null;
    stream.balance = null;
    stream.balanceAt = 0;
    stream.earned = 0;
    stream.chests = 0;
    stream.stallStrikes = 0;
    stream.offlineStrikes = 0;
    stream.raidStrikes = 0;
    stream.lastChestClickAt = 0;
    stream.lastError = null;
    stream.live = null;
    stream.liveMasterAt = 0;
    stream.rendition = null;
    stream.quality = null;
    if (isAlive(stream)) stream.wc.loadURL(channelUrl(stream.platform, channel.login)).catch(() => {});
    addLog(stream.slotId, stream.platform, 'info', 'watch-switch', { channel: stream.name });
  }

  // Watch time is added while the player is seen progressing (and up to the moment it stops).
  function accrueWatchTime(stream) {
    if (!stream.playing || !stream.accruedAt) {
      stream.accruedAt = null;
      return;
    }
    const t = now();
    totalsFor(stream.slotId, stream.platform).watchMs += Math.max(0, Math.min(t - stream.accruedAt, TICK_MS * 3));
    stream.accruedAt = t;
    scheduleSave();
  }

  function destroyStream(stream) {
    accrueWatchTime(stream);
    if (stream.win && !stream.win.isDestroyed()) {
      try {
        stream.wc.debugger.removeAllListeners?.();
        if (stream.wc.debugger.isAttached()) stream.wc.debugger.detach();
      } catch {}
      try {
        stream.wc.removeAllListeners?.();
      } catch {}
      stream.win.destroy();
    }
    stream.win = null;
  }

  function destroyStreams(watcher) {
    if (!watcher.streams.length) return;
    for (const stream of watcher.streams) destroyStream(stream);
    watcher.streams = [];
  }

  function reloadStream(stream, reason) {
    if (!isAlive(stream)) return;
    ensureStreamPainting(stream);
    stream.lastReloadAt = now();
    stream.loadedAt = now();
    stream.lastTime = null;
    stream.lastProgressAt = 0;
    stream.playing = false;
    stream.raidStrikes = 0;
    stream.live = null;
    stream.liveMasterAt = 0;
    stream.status = 'loading';
    stream.wc.loadURL(channelUrl(stream.platform, stream.login)).catch(() => {});
    addLog(stream.slotId, stream.platform, 'info', 'stream-reload', { channel: stream.name, reason });
  }

  // ---- Reconciling desired channels --------------------------------------------------------------
  function currentInfo(watcher) {
    const player = getPlayer(watcher.slotId);
    if (player) {
      watcher.info = readPlatformInfo(player, watcher.platform);
      watcher.infoAt = now();
    }
    if (watcher.info && now() - watcher.infoAt < INFO_MAX_AGE_MS) return watcher.info;
    return null;
  }

  function effectiveModeFor(watcher, prefs = preferencesFor(watcher.slotId, watcher.platform)) {
    return prefs?.mode === 'lite' && !watcher.fallbackReason ? 'lite' : 'browser';
  }

  function activeStreamsFor(watcher, prefs = preferencesFor(watcher.slotId, watcher.platform)) {
    return effectiveModeFor(watcher, prefs) === 'lite'
      ? liteScheduler.getStreams(watcher.slotId, watcher.platform)
      : watcher.streams;
  }

  function teardownWatcherAllModes(watcher) {
    destroyStreams(watcher);
    liteScheduler.stopWatcher(watcher.slotId, watcher.platform);
  }

  // Works out what a watcher wants this tick. Watchers that cannot farm close their players;
  // the others report how many live partner channels they could watch.
  function prepareWatcher(watcher) {
    const prefs = preferencesFor(watcher.slotId, watcher.platform);
    const mode = effectiveModeFor(watcher, prefs);
    if (paused) {
      teardownWatcherAllModes(watcher);
      watcher.status = prefs.enabled ? 'paused' : 'disabled';
      return { watcher, prefs: { ...prefs, enabled: false }, mode, active: false, keep: 0 };
    }
    if (!prefs.enabled || !isAllowed()) {
      teardownWatcherAllModes(watcher);
      watcher.status = prefs.enabled ? 'wrong-game' : 'disabled';
      return { watcher, prefs, mode, active: false, keep: 0 };
    }
    if (isSlotHibernated(watcher.slotId)) {
      teardownWatcherAllModes(watcher);
      broker.cancelSlot(watcher.slotId, 'hibernated');
      watcher.status = 'waiting-game';
      return { watcher, prefs, mode, active: false, keep: 0 };
    }
    const info = currentInfo(watcher);
    if (!info) {
      const t0 = now();
      if (mode === 'lite') {
        if (!watcher.busy) destroyStreams(watcher);
        const currentLite = liteScheduler.getStreams(watcher.slotId, watcher.platform)
          .filter((stream) => stream.live !== false && stream.status !== 'offline' && (watcher.offlineUntil[stream.login] || 0) <= t0);
        watcher.status = currentLite.length ? watcher.status : 'waiting-game';
        return { watcher, prefs, mode, active: false, keep: currentLite.length };
      }
      liteScheduler.stopWatcher(watcher.slotId, watcher.platform);
      // Without fresh game data the current players keep farming; closed/crashed players or
      // channels the page itself reported offline are removed.
      for (const stream of [...watcher.streams]) {
        if (!isAlive(stream) || stream.status === 'crashed' || (watcher.offlineUntil[stream.login] || 0) > t0) {
          if ((watcher.offlineUntil[stream.login] || 0) > t0) {
            addLog(watcher.slotId, watcher.platform, 'info', 'watch-stop', { channel: stream.name, reason: 'offline' });
          }
          destroyStream(stream);
          watcher.streams.splice(watcher.streams.indexOf(stream), 1);
        }
      }
      watcher.status = watcher.streams.length ? watcher.status : 'waiting-game';
      return { watcher, prefs, mode, active: false, keep: watcher.streams.length };
    }
    if (!info.available || !info.linked) {
      teardownWatcherAllModes(watcher);
      watcher.status = info.available ? 'not-linked' : 'unavailable';
      return { watcher, prefs, mode, active: false, keep: 0 };
    }
    if (mode === 'lite') {
      if (!watcher.busy) destroyStreams(watcher);
    } else {
      liteScheduler.stopWatcher(watcher.slotId, watcher.platform);
    }

    const t = now();
    for (const [login, until] of Object.entries(watcher.offlineUntil)) {
      if (until <= t) delete watcher.offlineUntil[login];
    }
    const eligible = eligibleChannels(info, { offlineUntil: watcher.offlineUntil, now: t, platform: watcher.platform });
    const cap = effectiveChannelBudget({ ...prefs, mode }, watcher.platform);
    return { watcher, prefs, info, mode, active: true, keep: 0, wanted: Math.min(cap, eligible.length) };
  }

  // Shares the farm-wide stream limit fairly: one channel per watcher per round, so every
  // account and platform gets players before any single one takes them all.
  function allocateStreams(plans, budget) {
    const allocation = new Map(plans.map((plan) => [plan, 0]));
    let remaining = budget;
    let progress = true;
    while (remaining > 0 && progress) {
      progress = false;
      for (const plan of plans) {
        if (remaining <= 0) break;
        if (allocation.get(plan) < plan.wanted) {
          allocation.set(plan, allocation.get(plan) + 1);
          remaining -= 1;
          progress = true;
        }
      }
    }
    return allocation;
  }

  function applyWatcher(plan, count, ctx) {
    const { watcher, info, mode } = plan;
    if (watcher.busy) return;
    const t = now();
    watcher.wanted = plan.wanted;
    watcher.limited = count < plan.wanted;
    const balances = filterFreshBalances(balancesFor(watcher.slotId, watcher.platform), { now: t });
    const eligibleList = eligibleChannels(info, { offlineUntil: watcher.offlineUntil, now: t, platform: watcher.platform });
    const liveLogins = new Set(eligibleList.map((channel) => channel.login));
    const stopReason = (stream) => (liveLogins.has(stream.login) ? 'limit' : 'offline');

    if (mode === 'lite') {
      const currentLite = liteScheduler.getStreams(watcher.slotId, watcher.platform);
      const desired = pickChannels(info, {
        count,
        current: currentLite.map((stream) => stream.login),
        preferred: plan.prefs.preferredChannels,
        balances,
        offlineUntil: watcher.offlineUntil,
        now: t,
        platform: watcher.platform,
      });
      plan.liteDesired = desired;
      plan.liteEligible = [...liveLogins];
      if (!desired.length) {
        const hadStreams = currentLite.length > 0;
        liteScheduler.stopWatcher(watcher.slotId, watcher.platform, { logStops: true, stopReason });
        if (hadStreams && !plan.wanted) addLog(watcher.slotId, watcher.platform, 'info', 'no-live');
        watcher.status = plan.wanted ? 'limited' : 'no-live';
        return;
      }
      if (!currentLite.some((stream) => stream.status === 'watching')) watcher.status = 'loading';
      return;
    }

    const desired = pickChannels(info, {
      count,
      current: watcher.streams.map((stream) => stream.login),
      preferred: plan.prefs.preferredChannels,
      balances,
      offlineUntil: watcher.offlineUntil,
      now: t,
      platform: watcher.platform,
    });
    if (!desired.length) {
      for (const stream of watcher.streams) {
        addLog(watcher.slotId, watcher.platform, 'info', 'watch-stop', { channel: stream.name, reason: stopReason(stream) });
      }
      if (watcher.streams.length && !plan.wanted) addLog(watcher.slotId, watcher.platform, 'info', 'no-live');
      destroyStreams(watcher);
      watcher.status = plan.wanted ? 'limited' : 'no-live';
      return;
    }

    const byLogin = new Map(info.channels.map((channel) => [channel.login, channel]));
    const kept = [];
    const free = [];
    for (const stream of watcher.streams) {
      if (
        desired.includes(stream.login) &&
        !kept.some((other) => other.login === stream.login) &&
        isAlive(stream) &&
        stream.status !== 'crashed'
      ) {
        kept.push(stream);
      } else {
        free.push(stream);
      }
    }
    for (const login of desired) {
      if (kept.some((stream) => stream.login === login)) continue;
      const channel = byLogin.get(login) || { login, name: login };
      const reusable = free.find((stream) => isAlive(stream) && stream.status !== 'crashed');
      if (reusable) {
        free.splice(free.indexOf(reusable), 1);
        addLog(watcher.slotId, watcher.platform, 'info', 'watch-stop', { channel: reusable.name, reason: stopReason(reusable) });
        retargetStream(reusable, channel);
        kept.push(reusable);
      } else if (ctx.newStreamsLeft > 0) {
        // Opening many players at once spikes CPU and memory; the rest follow in a moment.
        ctx.newStreamsLeft -= 1;
        kept.push(createStream(watcher, kept.length, channel));
      } else {
        ctx.deferred = true;
      }
    }
    for (const stream of free) {
      addLog(watcher.slotId, watcher.platform, 'info', 'watch-stop', { channel: stream.name, reason: stopReason(stream) });
      destroyStream(stream);
    }
    watcher.streams = kept.map((stream, index) => Object.assign(stream, { index }));
    for (const stream of watcher.streams) {
      const channel = byLogin.get(stream.login);
      if (channel) stream.name = channel.name || stream.login;
    }
    if (!watcher.streams.some((stream) => stream.status === 'watching')) watcher.status = 'loading';
  }

  // Reconciles every watcher with the live partner channels the game lists.
  function reconcileAll(config) {
    const plans = [];
    for (const slotId of accountIds) {
      for (const platform of PLATFORMS) plans.push(prepareWatcher(watcherFor(slotId, platform)));
    }
    const limit = config.maxTotalStreams > 0 ? config.maxTotalStreams : Infinity;
    const budget = limit - plans.reduce((sum, plan) => sum + plan.keep, 0);
    const active = plans.filter((plan) => plan.active);
    const allocation = allocateStreams(active, Math.max(0, budget));
    const ctx = { newStreamsLeft: MAX_NEW_STREAMS_PER_TICK, deferred: false };
    for (const plan of active) applyWatcher(plan, allocation.get(plan), ctx);
    if (ctx.deferred) scheduleSync(STAGGER_DELAY_MS);
    return plans;
  }

  function matchesExpectedChannel(href, stream) {
    if (!href) return true;
    try {
      const url = new URL(href);
      const host = url.hostname.toLowerCase();
      if (!hostMatches(host, PLATFORM_HOSTS[stream.platform] || [])) return true;
      const segment = cleanLogin(url.pathname.split('/').filter(Boolean)[0] || '');
      if (!segment || segment === 'login' || segment === 'directory') return true;
      return sameChannelSlug(segment, stream.login, stream.platform);
    } catch {
      return true;
    }
  }

  // ---- Probing --------------------------------------------------------------------------------
  async function probeStream(stream, prefs, hideChat) {
    if (!isAlive(stream) || stream.probing) return;
    if (stream.status === 'error') {
      const t = now();
      if (t - stream.lastReloadAt >= RELOAD_MIN_INTERVAL_MS) {
        reloadStream(stream, 'load-error');
      }
      return;
    }
    stream.probing = true;
    try {
      const result = await stream.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
        code: buildProbeScript({ platform: stream.platform, hideChat, autoplay: stream.autoplay !== false }),
      }]);
      if (!isAlive(stream) || !result || typeof result !== 'object') return;
      applyProbe(stream, result);
    } catch (error) {
      stream.lastError = error?.message || String(error);
    } finally {
      stream.probing = false;
    }
  }

  function applyProbe(stream, result) {
    const t = now();
    if (!matchesExpectedChannel(result.href, stream)) {
      stream.playing = false;
      stream.accruedAt = null;
      stream.raidStrikes = (stream.raidStrikes || 0) + 1;
      if (stream.raidStrikes >= 2) {
        const watcher = watcherFor(stream.slotId, stream.platform);
        watcher.offlineUntil[stream.login] = t + OFFLINE_COOLDOWN_MS;
        addLog(stream.slotId, stream.platform, 'warn', 'channel-rested', { channel: stream.name });
        stream.raidStrikes = 0;
        scheduleSync(500);
      } else {
        reloadStream(stream, 'channel-changed');
      }
      return;
    }
    stream.raidStrikes = 0;

    // Live check: the live master playlist went through the quality guard since the page
    // loaded, or the page shows its LIVE badge. Without the guard (e.g. DevTools hold the
    // debugger) only the page signals are left.
    const liveMasterSeen = stream.liveMasterAt > 0 && stream.liveMasterAt >= stream.loadedAt;
    const liveConfirmed = liveMasterSeen || result.liveSignal === true;
    const countsAsLive = liveConfirmed || (!stream.qualityGuard && !result.offlineSignal);
    stream.live = liveConfirmed ? true : (countsAsLive ? null : false);
    if (stream.qualityGuard && !liveConfirmed && t - stream.loadedAt >= LIVE_CONFIRM_GRACE_MS) {
      stream.playing = false;
      stream.accruedAt = null;
      stream.status = 'offline';
      const watcher = watcherFor(stream.slotId, stream.platform);
      watcher.offlineUntil[stream.login] = t + NOT_LIVE_COOLDOWN_MS;
      addLog(stream.slotId, stream.platform, 'warn', 'channel-not-live', { channel: stream.name });
      stream.offlineStrikes = 0;
      stream.stallStrikes = 0;
      scheduleSync(500);
      return;
    }

    const video = result.video;
    if (video) {
      if (video.height > 0) stream.quality = { width: video.width, height: video.height };
      if (countsAsLive && stream.lastTime != null && video.currentTime > stream.lastTime + 0.5 && !video.paused) {
        if (!stream.playing) {
          stream.watchStartedAt = t;
          stream.accruedAt = t;
        }
        stream.playing = true;
        accrueWatchTime(stream);
        stream.lastProgressAt = t;
        stream.stallStrikes = 0;
        stream.offlineStrikes = 0;
      } else if (stream.playing && (!countsAsLive || t - stream.lastProgressAt > 30_000)) {
        stream.playing = false;
        stream.accruedAt = null;
        if (stream.paintingStopped) {
          stream.keepPainting = true;
          ensureStreamPainting(stream);
        }
      }
      stream.lastTime = video.currentTime;
    }
    if (typeof result.loggedIn === 'boolean') stream.loggedIn = result.loggedIn;

    if (result.loggedIn !== false) {
      const hasUnsafePopup = Array.isArray(result.blockingPopups)
        && result.blockingPopups.some((popup) => popup && popup.safeToDismiss === false);
      if (!hasUnsafePopup) {
        const watcher = watcherFor(stream.slotId, stream.platform);
        if (watcher.blockingPopup) {
          watcher.blockingPopup = null;
          markDirty();
        }
      }
    }

    if (Number.isFinite(result.balance) && stream.loggedIn !== false) {
      const prevBalance = stream.balance;
      if (Number.isFinite(prevBalance) && result.balance > prevBalance) {
        const gained = result.balance - prevBalance;
        // A jump far above what watching pays is a page re-render or refund, not income.
        if (gained <= 600) {
          stream.earned += gained;
          totalsFor(stream.slotId, stream.platform).earned += gained;
        }
      }
      stream.balance = result.balance;
      stream.balanceAt = t;
      recordStoredBalance(stream.slotId, stream.platform, stream.login, result.balance, t);
      history.recordBalance(stream.slotId, stream.platform, stream.login, result.balance, t);
      if (result.balance !== prevBalance) scheduleSave();
    }

    for (const click of result.clicks || []) {
      if (click.reason === 'chest' && t - (stream.lastChestClickAt || 0) < 15_000) continue;
      trustedClick(stream, click);
      if (click.reason === 'chest') {
        stream.lastChestClickAt = t;
        stream.chests += 1;
        totalsFor(stream.slotId, stream.platform).chests += 1;
        addLog(stream.slotId, stream.platform, 'info', 'chest', { channel: stream.name });
        scheduleSave();
      }
    }

    if (stream.loggedIn === false) {
      stream.status = 'signed-out';
    } else if (stream.playing) {
      stream.status = 'watching';
      if (!(result.clicks && result.clicks.length)) pauseStreamPainting(stream);
    } else if (t - stream.loadedAt < STALL_GRACE_MS) {
      stream.status = 'loading';
    } else {
      stream.status = 'stalled';
    }

    // Offline or stuck players: reload once, then rest the channel and let the planner pick
    // another one.
    const looksOffline = result.offlineSignal && !stream.playing;
    if (looksOffline) stream.offlineStrikes += 1;
    if (stream.status === 'stalled' && t - stream.lastReloadAt > RELOAD_MIN_INTERVAL_MS) {
      stream.stallStrikes += 1;
      if (stream.stallStrikes <= 1) reloadStream(stream, 'stalled');
    }
    if (stream.offlineStrikes >= 3 || stream.stallStrikes >= 2) {
      const watcher = watcherFor(stream.slotId, stream.platform);
      watcher.offlineUntil[stream.login] = t + OFFLINE_COOLDOWN_MS;
      addLog(stream.slotId, stream.platform, 'warn', 'channel-rested', { channel: stream.name });
      stream.offlineStrikes = 0;
      stream.stallStrikes = 0;
      scheduleSync(500);
    }
  }

  function deriveStatus(watcher, prefs = preferencesFor(watcher.slotId, watcher.platform)) {
    const streams = activeStreamsFor(watcher, prefs);
    if (!streams.length) return;
    if (streams.some((stream) => stream.status === 'watching')) watcher.status = 'watching';
    else if (streams.some((stream) => stream.status === 'signed-out')) watcher.status = 'signed-out';
    else if (streams.some((stream) => stream.status === 'loading')) watcher.status = 'loading';
    else watcher.status = 'stalled';
  }

  // ---- Redemption ------------------------------------------------------------------------------
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function locate(stream, options) {
    if (!isAlive(stream)) return { found: false, detail: 'stream-closed' };
    try {
      return await stream.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
        code: buildLocateScript({ platform: stream.platform, ...options }),
      }]) || { found: false, detail: 'no-result' };
    } catch (error) {
      return { found: false, detail: error?.message || 'script-error' };
    }
  }

  async function retryLocate(stream, options, attempts, waitMs, retryWhile = () => true) {
    let found = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      found = await locate(stream, options);
      if (found.found || !retryWhile(found)) return found;
      await delay(waitMs);
    }
    return found;
  }

  async function dismissBlockingOverlays(stream) {
    if (!isAlive(stream)) return 0;
    try {
      const probe = await stream.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
        code: buildProbeScript({ platform: stream.platform, hideChat: true, autoplay: false }),
      }]);
      const clicks = Array.isArray(probe?.clicks) ? probe.clicks : [];
      const clickedPoints = [];
      for (const click of clicks) {
        if (click && (click.reason === 'gate' || click.reason === 'consent')) {
          trustedClick(stream, click);
          clickedPoints.push(click);
        }
      }
      const { dismissed } = dismissBlockingPopups(stream, probe, trustedClick, clickedPoints);
      return clickedPoints.length + dismissed;
    } catch {
      return 0;
    }
  }

  async function locateOpenerWithRecovery(stream, maxAttempts, allowMissingRetries) {
    let found = null;
    let lastOccluder = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      found = await locate(stream, { mode: 'opener' });
      if (found.occluder) lastOccluder = found.occluder;
      if (found.found) {
        if (found.scrolled && !found.panelOpen) {
          await delay(150);
          const settled = await locate(stream, { mode: 'opener' });
          if (settled.occluder) lastOccluder = settled.occluder;
          if (settled.found) return settled;
          found = settled;
        } else {
          return found;
        }
      }
      if (found.detail === 'points-button-occluded') {
        if (attempt + 1 < maxAttempts) {
          const clicked = await dismissBlockingOverlays(stream);
          if (clicked === 0) pressEscape(stream);
          await delay(700);
          continue;
        }
        break;
      }
      const canRetry = found.detail === 'points-button-loading' ||
        (allowMissingRetries && (found.detail === 'points-button-missing' || found.detail === 'points-button-hidden'));
      if (!canRetry || attempt + 1 >= maxAttempts) break;
      await delay(700);
    }
    return lastOccluder && found && !found.occluder ? { ...found, occluder: lastOccluder } : found;
  }

  async function runRedeemSteps(stream, plan, onConfirmClick = null, { openerAttempts = 1 } = {}) {
    const wasStopped = stream.paintingStopped;
    const prevFps = stream.offscreen && typeof stream.wc?.getFrameRate === 'function'
      ? stream.wc.getFrameRate()
      : (stream.frameRate || 1);
    ensureStreamPainting(stream);
    if (stream.offscreen) {
      try { stream.wc?.setFrameRate?.(BROKER_FRAME_RATE); } catch {}
    }
    if (wasStopped) await delay(80);
    try {
      const maxOpenerAttempts = Math.max(openerAttempts > 1 ? openerAttempts : 4, 1);
      const opener = await locateOpenerWithRecovery(stream, maxOpenerAttempts, openerAttempts > 1);
      if (!opener || !opener.found) {
        const rawDetail = opener?.detail || 'points-button-missing';
        const detail = rawDetail === 'points-button-loading'
          ? 'points-button-missing'
          : (rawDetail === 'points-button-occluded' ? 'rewards-panel-missing' : rawDetail);
        return { ok: false, detail, ...(opener?.occluder ? { occluder: opener.occluder } : {}) };
      }
      let openerClicks = 0;
      const maxOpenerClicks = 3;
      let lastOccluder = opener.occluder || null;
      if (!opener.panelOpen) {
        openerClicks = 1;
        trustedClick(stream, opener.point);
        await delay(1_200);
      }
      let prepClicks = 0;
      let missingAfterLastClick = 0;
      let reward = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        reward = await locate(stream, {
          mode: 'reward',
          type: plan.type,
          cost: plan.cost,
          keyword: BONUS_KEYWORDS[plan.type].source,
          preferRewardsTab: prepClicks < 2,
        });
        if (reward.found) break;
        if ((reward.detail === 'rewards-onboarding' || reward.detail === 'rewards-filter-tab') && reward.point && prepClicks < 2) {
          prepClicks += 1;
          trustedClick(stream, reward.point);
          await delay(1_000);
          continue;
        }
        if (reward.detail === 'rewards-panel-missing') {
          if (openerClicks < maxOpenerClicks) {
            await delay(350);
            const retryOpener = await locateOpenerWithRecovery(stream, 2, false);
            if (retryOpener?.occluder) lastOccluder = retryOpener.occluder;
            if (retryOpener?.panelOpen) {
              missingAfterLastClick = 0;
              continue;
            }
            if (retryOpener?.found && !retryOpener.panelOpen) {
              openerClicks += 1;
              missingAfterLastClick = 0;
              trustedClick(stream, retryOpener.point);
              await delay(1_200);
              continue;
            }
          }
          missingAfterLastClick += 1;
          if (openerClicks >= maxOpenerClicks && missingAfterLastClick >= 3) break;
        }
        if (reward.detail !== 'rewards-loading' && reward.detail !== 'rewards-panel-missing' && reward.detail !== 'reward-hidden') {
          break;
        }
        await delay(800);
      }
      if (!reward || !reward.found) {
        pressEscape(stream);
        const detail = !reward || reward.detail === 'rewards-onboarding' || reward.detail === 'rewards-filter-tab'
          ? 'rewards-loading'
          : reward.detail;
        return { ok: false, detail, items: reward?.items, ...(lastOccluder ? { occluder: lastOccluder } : {}) };
      }
      trustedClick(stream, reward.point);
      await delay(900);
      const confirm = await retryLocate(
        stream,
        { mode: 'confirm' },
        4,
        600,
        (found) => found.detail !== 'redeem-disabled' && found.detail !== 'signed-out',
      );
      if (!confirm.found) {
        pressEscape(stream);
        return { ok: false, detail: confirm.detail, title: reward.title };
      }
      onConfirmClick?.(reward.title);
      trustedClick(stream, confirm.point);
      await delay(2_000);
      const result = await locate(stream, { mode: 'result' });
      pressEscape(stream);
      if (result.errorText) return { ok: false, detail: 'page-error', errorText: result.errorText, title: reward.title };
      return { ok: true, title: reward.title };
    } finally {
      if (stream.offscreen) {
        try { if (isAlive(stream)) stream.wc?.setFrameRate?.(prevFps || 1); } catch {}
      }
      if (stream.playing) pauseStreamPainting(stream);
    }
  }

  function recordSuccess(watcher, how, extra = {}) {
    const pending = watcher.pending;
    if (!pending) return;
    const entry = { type: pending.type, channel: pending.channel, cost: pending.cost, at: now(), how, manual: pending.manual };
    watcher.redemptions.unshift(entry);
    watcher.redemptions.length = Math.min(watcher.redemptions.length, 10);
    watcher.pending = null;
    watcher.failures = 0;
    watcher.lastFailure = null;
    watcher.blockedUntil = 0;
    watcher.blockingPopup = null;
    // Until the game sends fresh state, assume the bonus got its time so it is not bought twice.
    if (watcher.info?.bonusUntil) {
      const minutes = Number(pending.minutes) > 0 ? Number(pending.minutes) : (watcher.info.minutes || 60);
      const known = Number(watcher.info.bonusUntil[pending.type]) || 0;
      const until = Number(extra.until) || (how === 'state' ? known : Math.max(now(), known) + minutes * 60_000);
      watcher.localBonusUntil[pending.type] = { until, at: now() };
    }
    totalsFor(watcher.slotId, watcher.platform).redemptions += 1;
    history.recordSpend(watcher.slotId, watcher.platform, pending.login || cleanLogin(pending.channel), pending.cost, now());
    scheduleSave();
    addLog(watcher.slotId, watcher.platform, 'info', 'redeemed', { type: pending.type, channel: pending.channel, cost: pending.cost, ...extra });
    emitChange();
  }

  function recordFailure(watcher, detail, extra = {}) {
    const pending = watcher.pending;
    watcher.pending = null;
    if (!extra.manual && !extra.retryAlternate) {
      watcher.failures += 1;
      const backoff = Math.min(MAX_BACKOFF_MS, 5 * 60_000 * 2 ** Math.max(0, watcher.failures - 1));
      watcher.blockedUntil = now() + backoff;
      watcher.lastFailure = { detail, at: now(), ...extra };
      addLog(watcher.slotId, watcher.platform, 'warn', 'redeem-failed', {
        detail,
        type: pending?.type ?? extra.type,
        channel: pending?.channel ?? extra.channel,
        retryMinutes: Math.round(backoff / 60_000),
        ...(extra.items ? { items: extra.items.slice(0, 6).map((item) => `${item.title} (${item.cost})`).join(' | ') } : {}),
        ...(extra.errorText ? { errorText: extra.errorText } : {}),
        ...(extra.occluder ? { occluder: extra.occluder } : {}),
      });
    } else {
      watcher.lastFailure = { detail, at: now(), ...extra };
      addLog(watcher.slotId, watcher.platform, 'warn', 'redeem-failed', {
        detail,
        type: pending?.type ?? extra.type,
        channel: pending?.channel ?? extra.channel,
        retryMinutes: 0,
        ...(extra.items ? { items: extra.items.slice(0, 6).map((item) => `${item.title} (${item.cost})`).join(' | ') } : {}),
        ...(extra.errorText ? { errorText: extra.errorText } : {}),
        ...(extra.occluder ? { occluder: extra.occluder } : {}),
      });
      if (extra.retryAlternate) scheduleSync(3_000);
    }
    emitChange();
  }

  // ---- Lite mode RedemptionBroker & LiteScheduler ---------------------------------------------
  const brokerWindowOptions = liteOptions.brokerWindowOptions && typeof liteOptions.brokerWindowOptions === 'object'
    ? liteOptions.brokerWindowOptions
    : {};
  const broker = createRedemptionBroker({
    openChannelWindow: ({ slotId, platform, channel, brokerOnly = true }) => {
      const watcher = watcherFor(slotId, platform);
      const viewport = platform === 'kick' ? KICK_BROKER_VIEWPORT : STREAM_VIEWPORT;
      const isBrokerOnly = brokerOnly !== false;
      const stream = createStream(watcher, 0, channel, {
        silent: true,
        viewport,
        frameRate: BROKER_FRAME_RATE,
        brokerOnly: isBrokerOnly,
        ...(isBrokerOnly ? {
          autoplay: false,
          offscreen: typeof brokerWindowOptions.offscreen === 'boolean' ? brokerWindowOptions.offscreen : false,
          paintWhenInitiallyHidden: typeof brokerWindowOptions.paintWhenInitiallyHidden === 'boolean'
            ? brokerWindowOptions.paintWhenInitiallyHidden
            : true,
          ...(typeof brokerWindowOptions.focusable === 'boolean' ? { focusable: brokerWindowOptions.focusable } : {}),
        } : {}),
      });
      markDirty();
      return stream;
    },
    probeChannelWindow: async (stream) => {
      if (!isAlive(stream)) return { loggedIn: null, balance: null, clicks: [] };
      try {
        const res = await stream.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
          code: buildProbeScript({ platform: stream.platform, hideChat: true, autoplay: stream.autoplay !== false }),
        }]);
        if (res && typeof res === 'object') {
          if (Number.isFinite(res.balance) && res.loggedIn !== false) {
            const t = now();
            stream.balance = res.balance;
            recordStoredBalance(stream.slotId, stream.platform, stream.login, res.balance, t);
            history.recordBalance(stream.slotId, stream.platform, stream.login, res.balance, t);
            scheduleSave();
          }
          if (res.loggedIn !== false) {
            const hasUnsafePopup = Array.isArray(res.blockingPopups)
              && res.blockingPopups.some((popup) => popup && popup.safeToDismiss === false);
            if (!hasUnsafePopup) {
              const watcher = watcherFor(stream.slotId, stream.platform);
              if (watcher.blockingPopup) {
                watcher.blockingPopup = null;
                markDirty();
              }
            }
          }
        }
        return res || { loggedIn: null, balance: null, clicks: [] };
      } catch {
        return { loggedIn: null, balance: null, clicks: [] };
      }
    },
    runRedeemSteps: (stream, plan, onConfirmClick) => runRedeemSteps(stream, plan, onConfirmClick, { openerAttempts: 4 }),
    resetChannelState: async (stream, { prevKind, nextKind, prevOutcome } = {}) => {
      if (!isAlive(stream)) return;
      if (prevKind !== 'redeem') return;
      // Ensure any reward confirmation sub-view or open rewards popover/drawer settles cleanly
      // before running a second coalesced action on the same channel window.
      pressEscape(stream);
      await delay(300);
      if (!isAlive(stream)) return;
      const opener = await locate(stream, { mode: 'opener' });
      if (opener?.panelOpen && (nextKind === 'chest' || !prevOutcome?.ok)) {
        pressEscape(stream);
        await delay(250);
      }
    },
    destroyChannelWindow: (stream) => {
      destroyStream(stream);
      markDirty();
    },
    clickPoint: (stream, click) => trustedClick(stream, click),
    logger,
    now,
    ...(liteOptions.brokerOptions || {}),
  });

  const liteScheduler = createLiteScheduler({
    BrowserWindow,
    prepareSession,
    broker,
    history,
    workerBuilders: liteOptions.workerBuilders,
    createHost: liteOptions.createHost,
    nextStreamId: () => nextStreamId++,
    notLiveCooldownMs: NOT_LIVE_COOLDOWN_MS,
    tickCapMs: TICK_MS * 3,
    logger,
    now,
    onBalance: (slotId, platform, login, balance, at, gained) => {
      const prev = balancesFor(slotId, platform)[login]?.balance;
      if (gained > 0) {
        totalsFor(slotId, platform).earned += gained;
      }
      recordStoredBalance(slotId, platform, login, balance, at);
      history.recordBalance(slotId, platform, login, balance, at);
      if (balance !== prev || gained > 0) scheduleSave();
      markDirty();
    },
    onWatchTime: (slotId, platform, deltaMs) => {
      totalsFor(slotId, platform).watchMs += deltaMs;
      scheduleSave();
    },
    onChest: (slotId, platform, channelName) => {
      totalsFor(slotId, platform).chests += 1;
      addLog(slotId, platform, 'info', 'chest', { channel: channelName });
      scheduleSave();
    },
    onNotLive: (slotId, platform, login, channelName, until, { quiet = false } = {}) => {
      const watcher = watcherFor(slotId, platform);
      watcher.offlineUntil[login] = until;
      if (!quiet) {
        addLog(slotId, platform, 'warn', 'channel-not-live', { channel: channelName });
      }
      scheduleSync(500);
    },
    onFallback: (slotId, platform, reason) => {
      const watcher = watcherFor(slotId, platform);
      if (watcher.fallbackReason) return;
      watcher.fallbackReason = reason;
      addLog(slotId, platform, 'warn', 'lite-fallback', { reason });
      emitChange();
      scheduleSync(250);
    },
    onLog: (slotId, platform, level, code, params) => addLog(slotId, platform, level, code, params),
    onChange: () => emitChange(),
  });

  const REDEEM_CANCEL_DETAILS = new Set(['stopped', 'hibernated', 'disposed', 'cancelled']);

  function pruneUnavailableKeys(watcher, login, t) {
    const map = watcher.rewardUnavailableUntil[login];
    if (!map) return null;
    const active = [];
    for (const [key, until] of Object.entries(map)) {
      if (until <= t) delete map[key];
      else active.push(key);
    }
    if (!active.length) {
      delete watcher.rewardUnavailableUntil[login];
      return null;
    }
    return active;
  }

  function channelRewardsFor(watcher, stream, t) {
    if (Array.isArray(stream.rewards)) return stream.rewards;
    const cached = watcher.channelRewards[stream.login];
    if (cached && t - cached.at < CHANNEL_REWARDS_TTL_MS && Array.isArray(cached.items)) {
      return cached.items;
    }
    return null;
  }

  function buildPlannerInfo(watcher, t) {
    if (!watcher.info) return null;
    // Bonus timers the farm just bought count until the game state catches up or expires.
    const bonusUntil = { ...watcher.info.bonusUntil };
    for (const [type, local] of Object.entries(watcher.localBonusUntil)) {
      if (local.until <= t || watcher.infoAt > local.at + 60_000) delete watcher.localBonusUntil[type];
      else bonusUntil[type] = Math.max(Number(bonusUntil[type]) || 0, local.until);
    }
    return { ...watcher.info, bonusUntil };
  }

  function buildPlannerStreams(watcher, prefs, t) {
    const mode = effectiveModeFor(watcher, prefs);
    return activeStreamsFor(watcher, prefs).map((stream) => ({
      login: stream.login,
      balance: stream.balance,
      rewards: channelRewardsFor(watcher, stream, t),
      unavailable: pruneUnavailableKeys(watcher, stream.login, t),
      redeemable: stream.loggedIn !== false && stream.status !== 'loading' && stream.status !== 'error' &&
        (mode === 'lite' ? stream.live !== false : isAlive(stream)),
    }));
  }

  function recordRedeemChannelMetadata(watcher, prefs, plan, outcome, manual) {
    const t = now();
    if (Array.isArray(outcome.items) && outcome.items.length > 0 && plan.login) {
      watcher.channelRewards[plan.login] = { items: outcome.items, at: t };
    }
    if (!CHANNEL_UNAVAILABLE_DETAILS.has(outcome.detail) || !plan.login) {
      return false;
    }
    watcher.rewardUnavailableUntil[plan.login] ??= {};
    watcher.rewardUnavailableUntil[plan.login][`${plan.type}:${Math.round(plan.cost)}`] = t + CHANNEL_REWARD_COOLDOWN_MS;
    if (manual || !watcher.info || !getPlayer(watcher.slotId)) return false;
    const alt = planRedemption(buildPlannerInfo(watcher, t), prefs, buildPlannerStreams(watcher, prefs, t), {
      now: t,
      blockedUntil: 0,
    });
    return Boolean(alt);
  }

  async function executeRedemption(watcher, plan, { manual = false } = {}) {
    const prefs = preferencesFor(watcher.slotId, watcher.platform);
    const mode = effectiveModeFor(watcher, prefs);

    if (mode === 'lite') {
      const vStream = liteScheduler.getStreams(watcher.slotId, watcher.platform).find((entry) => entry.login === plan.login);
      if (!vStream) return { status: 'no-stream' };
      watcher.busy = true;
      const info = watcher.info;
      const balanceBefore = vStream.balance;
      const channelName = vStream.name || vStream.login;
      let pendingSet = false;
      addLog(watcher.slotId, watcher.platform, 'info', 'redeem-start', { type: plan.type, channel: channelName, cost: plan.cost, manual });
      addLog(watcher.slotId, watcher.platform, 'info', 'broker-redeem', { type: plan.type, channel: channelName, cost: plan.cost });
      emitChange();
      try {
        const outcome = await broker.redeem({
          slotId: watcher.slotId,
          platform: watcher.platform,
          login: vStream.login,
          name: channelName,
          plan,
          onConfirmClick: (title) => {
            pendingSet = true;
            watcher.pending = {
              type: plan.type,
              channel: channelName,
              login: vStream.login,
              cost: plan.cost,
              minutes: plan.minutes || null,
              title,
              manual,
              at: now(),
              bonusBefore: Number(info?.bonusUntil?.[plan.type]) || 0,
              balanceBefore,
            };
          },
        });
        if (!outcome.ok) {
          if (REDEEM_CANCEL_DETAILS.has(outcome.detail)) {
            if (!pendingSet) {
              watcher.pending = null;
              return { status: 'aborted', detail: outcome.detail };
            }
            return { status: 'sent' };
          }
          // Unrecoverable popup blocking automation — surface to user and back off retries.
          if (outcome.detail === 'popup-action-required') {
            const popupType = outcome.popupType || 'security-challenge';
            const desc = outcome.popupDescription || '';
            watcher.blockingPopup = {
              type: popupType,
              description: desc,
              channel: channelName,
            };
            addLog(watcher.slotId, watcher.platform, 'warn', 'popup-action-required', {
              channel: channelName,
              popupType,
              description: desc,
            });
            recordFailure(watcher, 'popup-action-required', {
              ...outcome,
              type: plan.type,
              channel: channelName,
              manual,
            });
            if (onPopupActionRequired) {
              onPopupActionRequired({
                slotId: watcher.slotId,
                platform: watcher.platform,
                channel: channelName,
                popupType,
                description: desc,
              });
            }
            return { status: 'failed', detail: outcome.detail };
          }
          if (!pendingSet || watcher.pending) {
            const retryAlternate = recordRedeemChannelMetadata(watcher, prefs, plan, outcome, manual);
            recordFailure(watcher, outcome.detail, { ...outcome, type: plan.type, channel: channelName, manual, retryAlternate });
            return { status: 'failed', detail: outcome.detail };
          }
          return { status: 'sent' };
        }
        if (!pendingSet) {
          watcher.pending = {
            type: plan.type,
            channel: channelName,
            login: vStream.login,
            cost: plan.cost,
            minutes: plan.minutes || null,
            title: outcome.title,
            manual,
            at: now(),
            bonusBefore: Number(info?.bonusUntil?.[plan.type]) || 0,
            balanceBefore,
          };
        }
        emitChange();
        return { status: 'sent' };
      } finally {
        watcher.busy = false;
        markDirty();
      }
    }

    const stream = watcher.streams.find((entry) => entry.login === plan.login && isAlive(entry));
    if (!stream) return { status: 'no-stream' };
    if (stream.wc.getURL && !matchesExpectedChannel(stream.wc.getURL(), stream)) {
      reloadStream(stream, 'channel-changed');
      return { status: 'failed', detail: 'channel-changed' };
    }
    watcher.busy = true;
    const info = watcher.info;
    const balanceBefore = stream.balance;
    let pendingSet = false;
    addLog(watcher.slotId, watcher.platform, 'info', 'redeem-start', { type: plan.type, channel: stream.name, cost: plan.cost, manual });
    try {
      const outcome = await runRedeemSteps(stream, plan, (title) => {
        pendingSet = true;
        watcher.pending = {
          type: plan.type,
          channel: stream.name,
          login: stream.login,
          cost: plan.cost,
          minutes: plan.minutes || null,
          title,
          manual,
          at: now(),
          bonusBefore: Number(info?.bonusUntil?.[plan.type]) || 0,
          balanceBefore,
        };
      });
      if (!outcome.ok) {
        if (REDEEM_CANCEL_DETAILS.has(outcome.detail)) {
          if (!pendingSet) {
            watcher.pending = null;
            return { status: 'aborted', detail: outcome.detail };
          }
          return { status: 'sent' };
        }
        if (!pendingSet || watcher.pending) {
          const retryAlternate = recordRedeemChannelMetadata(watcher, prefs, plan, outcome, manual);
          recordFailure(watcher, outcome.detail, { ...outcome, type: plan.type, channel: stream.name, manual, retryAlternate });
          return { status: 'failed', detail: outcome.detail };
        }
        // Game event already settled watcher.pending during the post-click delay.
        return { status: 'sent' };
      }
      if (!pendingSet) {
        watcher.pending = {
          type: plan.type,
          channel: stream.name,
          login: stream.login,
          cost: plan.cost,
          minutes: plan.minutes || null,
          title: outcome.title,
          manual,
          at: now(),
          bonusBefore: Number(info?.bonusUntil?.[plan.type]) || 0,
          balanceBefore,
        };
      }
      emitChange();
      return { status: 'sent' };
    } finally {
      watcher.busy = false;
    }
  }

  function checkPending(watcher) {
    const pending = watcher.pending;
    if (!pending) return;
    const info = watcher.info;
    if (info && (Number(info.bonusUntil?.[pending.type]) || 0) > pending.bonusBefore + 60_000) {
      recordSuccess(watcher, 'state');
      return;
    }
    if (now() - pending.at < PENDING_TIMEOUT_MS) return;
    const stream = activeStreamsFor(watcher).find((entry) => entry.login === pending.login);
    if (stream && Number.isFinite(pending.balanceBefore) && Number.isFinite(stream.balance) &&
        stream.balance <= pending.balanceBefore - pending.cost * 0.9) {
      recordSuccess(watcher, 'balance');
      return;
    }
    recordFailure(watcher, 'unconfirmed');
  }

  async function maybeRedeem(watcher, prefs) {
    if (watcher.busy) return;
    checkPending(watcher);
    if (watcher.pending || !watcher.info || !getPlayer(watcher.slotId)) return;
    const t = now();
    const plan = planRedemption(buildPlannerInfo(watcher, t), prefs, buildPlannerStreams(watcher, prefs, t), {
      now: t,
      blockedUntil: watcher.blockedUntil,
    });
    if (plan) await executeRedemption(watcher, plan);
  }

  // ---- Main loop --------------------------------------------------------------------------------
  let tickRunning = false;
  let tickQueued = false;
  async function tick() {
    if (disposed) return;
    if (tickRunning) {
      tickQueued = true;
      return;
    }
    tickRunning = true;
    try {
      const config = normalizeStreamFarmConfig(getConfig(), accountIds);
      const plans = reconcileAll(config);
      await Promise.all(plans.filter((plan) => plan.prefs.enabled).map(async (plan) => {
        const { watcher, prefs } = plan;
        if (watcher.busy) return;
        if (plan.mode === 'lite') {
          if (plan.active && plan.liteDesired?.length) {
            await liteScheduler.syncWatcher({
              slotId: watcher.slotId,
              platform: watcher.platform,
              info: plan.info,
              desiredLogins: plan.liteDesired,
              eligibleLogins: plan.liteEligible,
            });
          } else if (!plan.active && !paused && !isSlotHibernated(watcher.slotId) && isAllowed()) {
            const t = now();
            const currentLite = liteScheduler.getStreams(watcher.slotId, watcher.platform);
            const desiredLogins = currentLite
              .filter((stream) => (watcher.offlineUntil[stream.login] || 0) <= t && stream.live !== false && stream.status !== 'offline')
              .map((stream) => stream.login);
            if (desiredLogins.length) {
              await liteScheduler.syncWatcher({
                slotId: watcher.slotId,
                platform: watcher.platform,
                info: watcher.info,
                desiredLogins,
                eligibleLogins: desiredLogins,
              });
            } else if (currentLite.length) {
              liteScheduler.stopWatcher(watcher.slotId, watcher.platform, {
                logStops: true,
                stopReason: () => 'offline',
              });
            }
          }
          deriveStatus(watcher, prefs);
          await maybeRedeem(watcher, prefs);
          return;
        }
        await Promise.all(watcher.streams.map((stream) => probeStream(stream, prefs, config.hideChat)));
        deriveStatus(watcher, prefs);
        await maybeRedeem(watcher, prefs);
      }));
    } catch (error) {
      logger.warn?.('[Stream Farm] Tick failed:', error);
    } finally {
      tickRunning = false;
      emitChange();
      if (tickQueued && !disposed) {
        tickQueued = false;
        scheduleSync(500);
      }
    }
  }

  function scheduleSync(delayMs = SYNC_DEBOUNCE_MS) {
    if (disposed) return;
    const dueAt = now() + delayMs;
    // Never push an already scheduled sync further away (game packets arrive constantly).
    if (syncTimer && syncDueAt <= dueAt) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncDueAt = dueAt;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void tick();
    }, delayMs);
    syncTimer.unref?.();
  }

  function anyEnabled() {
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    return accountIds.some((slotId) => PLATFORMS.some((platform) => config.accounts[slotId][platform].enabled));
  }

  function start() {
    if (tickTimer || disposed) return;
    tickTimer = setInterval(() => {
      if (paused) return;
      if (
        anyEnabled() ||
        [...watchers.values()].some((watcher) => watcher.streams.length) ||
        liteScheduler.listWebContents().length > 0
      ) {
        void tick();
      }
    }, TICK_MS);
    tickTimer.unref?.();
    scheduleSync(3_000);
  }

  // ---- Game hooks ---------------------------------------------------------------------------------
  function handleGameEvents(slotId, events) {
    if (!Array.isArray(events)) return;
    for (const event of events) {
      const kind = event?.k;
      if (kind !== 'twitchBonus' && kind !== 'kickBonus' && kind !== 'twitchRecusa' && kind !== 'kickRecusa') continue;
      const platform = kind.startsWith('kick') ? 'kick' : 'twitch';
      const watcher = watcherFor(slotId, platform);
      if (kind.endsWith('Bonus')) {
        if (watcher.pending && (!event.tipo || event.tipo === watcher.pending.type)) {
          recordSuccess(watcher, 'event', { until: Number(event.ate) || null });
        } else {
          addLog(slotId, platform, 'info', 'bonus-credited', { type: event.tipo, channel: event.canal || '' });
          emitChange();
        }
      } else if (watcher.pending) {
        if (event.motivo === 'proprioCanal' && watcher.pending.login) {
          watcher.offlineUntil[watcher.pending.login] = now() + 24 * 3_600_000;
        }
        recordFailure(watcher, event.motivo || 'refused', { manual: watcher.pending.manual });
      }
    }
  }

  function platformStateSignature(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const oficiais = Array.isArray(raw.oficiais)
      ? raw.oficiais.map((ch) => [ch?.login ?? ch?.slug ?? '', Boolean(ch?.aoVivo ?? ch?.live), Boolean(ch?.ativo ?? ch?.active)])
      : null;
    return [
      Boolean(raw.vinculado),
      raw.login ?? null,
      raw.pct ?? 0,
      raw.minutos ?? 0,
      raw.recompensas ?? null,
      raw.bonus ?? null,
      raw.streamer ?? null,
      oficiais,
    ];
  }

  function handleGameState(slotId) {
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    if (!PLATFORMS.some((platform) => config.accounts[slotId]?.[platform]?.enabled)) return;
    const player = getPlayer(slotId);
    // Only the stream-bonus part of the state matters (excluding volatile viewer counts).
    let signature = '';
    try {
      signature = JSON.stringify([
        platformStateSignature(player?.twitch),
        platformStateSignature(player?.kick),
      ]);
    } catch {
      signature = String(now());
    }
    if (gameSignatures.get(slotId) === signature) return;
    gameSignatures.set(slotId, signature);
    markDirty();
    scheduleSync();
  }

  // ---- Commands ----------------------------------------------------------------------------------
  function assertTarget(slotId, platform) {
    if (!accountIds.includes(slotId)) throw new Error(`Unknown account slot: ${slotId}`);
    if (!PLATFORMS.includes(platform)) throw new Error(`Unknown stream platform: ${platform}`);
  }

  function setOptions(slotId, platform, options = {}) {
    assertTarget(slotId, platform);
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.enabled === true && !isAllowed()) return { status: 'wrong-game' };
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    const current = config.accounts[slotId][platform];
    const next = normalizePlatformPreferences({ ...current, ...opts }, platform);
    config.accounts[slotId][platform] = next;
    updateConfig(config);
    const watcher = watcherFor(slotId, platform);
    if (next.enabled && !current.enabled) addLog(slotId, platform, 'info', 'farm-enabled');
    if (!next.enabled && current.enabled) addLog(slotId, platform, 'info', 'farm-disabled');
    if (next.mode !== current.mode) {
      watcher.fallbackReason = null;
      addLog(slotId, platform, 'info', next.mode === 'lite' ? 'lite-enabled' : 'lite-disabled');
    }
    if (opts.autoRedeem === true || opts.enabled === true || opts.mode !== undefined) {
      watcher.blockedUntil = 0;
      watcher.failures = 0;
      watcher.rewardUnavailableUntil = {};
      watcher.blockingPopup = null;
      if (opts.enabled === true) watcher.fallbackReason = null;
    }
    if (opts.enabled === false) {
      watcher.blockingPopup = null;
    }
    markDirty();
    scheduleSync(150);
    return { status: 'ok', options: next };
  }

  function setGlobalOptions(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    if (typeof opts.hideChat === 'boolean') config.hideChat = opts.hideChat;
    if (opts.maxTotalStreams !== undefined) {
      config.maxTotalStreams = normalizeStreamFarmConfig({ maxTotalStreams: opts.maxTotalStreams }, accountIds).maxTotalStreams;
    }
    updateConfig(config);
    markDirty();
    scheduleSync(150);
    return { status: 'ok' };
  }

  async function redeemNow(slotId, platform, type) {
    assertTarget(slotId, platform);
    if (!BONUS_TYPES.includes(type)) throw new Error(`Unknown bonus: ${type}`);
    const watcher = watcherFor(slotId, platform);
    if (watcher.busy || watcher.pending) return { status: 'busy' };
    const info = currentInfo(watcher);
    const reward = info?.rewards.find((entry) => entry.type === type);
    if (!reward) return { status: 'no-reward' };
    const prefs = preferencesFor(slotId, platform);
    const mode = effectiveModeFor(watcher, prefs);
    const t = now();
    const candidates = activeStreamsFor(watcher, prefs)
      .filter((stream) => (
        (mode === 'lite' ? stream.live !== false : isAlive(stream)) &&
        stream.status !== 'crashed' &&
        stream.status !== 'error'
      ))
      .sort((left, right) => (
        Number(right.loggedIn !== false) - Number(left.loggedIn !== false) ||
        (right.balance ?? -1) - (left.balance ?? -1)
      ));
    if (!candidates.length) return { status: 'no-stream' };
    const signedIn = candidates.filter((stream) => stream.loggedIn !== false);
    if (!signedIn.length) return { status: 'signed-out' };

    const canAfford = (stream, cost) => !Number.isFinite(stream.balance) || stream.balance >= cost;
    const withCtx = signedIn.map((stream) => ({
      stream,
      ctx: {
        login: stream.login,
        rewards: channelRewardsFor(watcher, stream, t),
        unavailable: pruneUnavailableKeys(watcher, stream.login, t),
      },
    }));

    let chosenPlan = null;
    const baseMatch = withCtx.find(({ stream, ctx }) => (
      canAfford(stream, reward.cost) && streamSupportsReward(ctx, { type, cost: reward.cost })
    ));
    if (baseMatch) {
      chosenPlan = { type, login: baseMatch.stream.login, cost: reward.cost };
    } else if (Array.isArray(info.packs) && info.packs.length) {
      const minutesPerRedeem = info.minutes || 60;
      const packHoursList = [...new Set(info.packs.map((hours) => Math.round(Number(hours) || 0)).filter((hours) => hours > 1))]
        .sort((a, b) => a - b);
      for (const packHours of packHoursList) {
        const packCost = Math.round(reward.cost * packHours);
        const packMatch = withCtx.find(({ stream, ctx }) => (
          canAfford(stream, packCost) && streamSupportsReward(ctx, { type, cost: packCost }, { requireExplicit: true })
        ));
        if (packMatch) {
          chosenPlan = {
            type,
            login: packMatch.stream.login,
            cost: packCost,
            hours: packHours,
            minutes: minutesPerRedeem * packHours,
          };
          break;
        }
      }
    }
    if (!chosenPlan) {
      const fallback = signedIn.find((stream) => canAfford(stream, reward.cost));
      if (!fallback) return { status: 'not-enough', balance: signedIn[0].balance, cost: reward.cost };
      chosenPlan = { type, login: fallback.login, cost: reward.cost };
    }
    const result = await executeRedemption(watcher, chosenPlan, { manual: true });
    emitChange();
    return result;
  }

  function reloadStreams(slotId, platform) {
    assertTarget(slotId, platform);
    const watcher = watcherFor(slotId, platform);
    watcher.offlineUntil = {};
    watcher.channelRewards = {};
    watcher.rewardUnavailableUntil = {};
    watcher.fallbackReason = null;
    watcher.blockingPopup = null;
    for (const stream of watcher.streams) reloadStream(stream, 'manual');
    liteScheduler.reloadWatcher(slotId, platform);
    markDirty();
    scheduleSync(1_000);
    return { status: 'ok' };
  }

  // ---- Interactive viewer (sign-in / manual check) -----------------------------------------------
  function openViewer(slotId, platform) {
    assertTarget(slotId, platform);
    closeViewer({ reload: false });
    const partition = prepareSession(slotId);
    const view = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    view.webContents.setAudioMuted(true);
    guardNavigation(view.webContents, platform, { interactive: true, partition });
    const watcher = watcherFor(slotId, platform);
    const stream = watcher.streams.find((entry) => isAlive(entry))
      || liteScheduler.getStreams(slotId, platform)[0]
      || null;
    const url = stream ? channelUrl(platform, stream.login) : LOGIN_URLS[platform];
    view.webContents.loadURL(url).catch(() => {});
    viewer = { slotId, platform, view };
    markDirty();
    return { status: 'ok', url };
  }

  function closeViewer({ reload = true } = {}) {
    if (!viewer) return;
    const { slotId, platform, view } = viewer;
    viewer = null;
    markDirty();
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close();
    } catch {}
    const watcher = watcherFor(slotId, platform);
    watcher.blockingPopup = null;
    // A sign-in or popup resolution made in the viewer reaches the hidden players after a reload.
    if (reload) {
      if (watcher.lastFailure?.detail === 'popup-action-required') {
        watcher.blockedUntil = 0;
        watcher.failures = 0;
        watcher.lastFailure = null;
      }
      for (const stream of watcher.streams) {
        if (stream.loggedIn !== true) reloadStream(stream, 'viewer-closed');
      }
      liteScheduler.reloadWatcher(slotId, platform);
      scheduleSync(4_000);
    }
  }

  function getViewer() {
    if (!viewer || viewer.view.webContents.isDestroyed()) return null;
    return viewer;
  }

  // ---- Public state ------------------------------------------------------------------------------
  function streamSnapshot(stream, info, reservePoints = 0, currentNow = now()) {
    const reward = (type) => info?.rewards.find((entry) => entry.type === type);
    const watchingSince = stream.playing ? stream.watchStartedAt : null;
    const metrics = history.getChannelMetrics(stream.slotId, stream.platform, stream.login, {
      now: currentNow,
      watchingSince,
    });
    return {
      id: stream.id,
      mode: stream.mode || 'browser',
      login: stream.login,
      name: stream.name,
      url: channelUrl(stream.platform, stream.login),
      status: stream.status,
      playing: stream.playing,
      quality: stream.quality,
      rendition: stream.rendition,
      qualityGuard: stream.qualityGuard,
      live: stream.live,
      loggedIn: stream.loggedIn,
      balance: Number.isFinite(stream.balance) ? stream.balance : null,
      balanceAt: stream.balanceAt || null,
      earned: stream.earned,
      chests: stream.chests,
      heartbeats: stream.heartbeats || 0,
      ptsPerHour: metrics.ptsPerHour,
      counted: metrics.counted,
      watchingSince,
      affordable: Object.fromEntries(BONUS_TYPES.map((type) => [
        type,
        affordableRedemptions(stream.balance, reward(type)?.cost ?? 0, reservePoints),
      ])),
      lastError: stream.lastError,
    };
  }

  function getPublicState() {
    const currentNow = now();
    const playersMatch = accountIds.every((slotId) => {
      const cached = cachedPlayerRefs.get(slotId);
      const player = getPlayer(slotId);
      return Boolean(cached) &&
        cached.connected === Boolean(player) &&
        cached.twitch === (player?.twitch ?? null) &&
        cached.kick === (player?.kick ?? null);
    });
    if (
      cachedPublicState &&
      cachedPublicStateRevision === publicStateRevision &&
      playersMatch &&
      !viewer &&
      (!cachedNextExpiryAt || currentNow < cachedNextExpiryAt)
    ) {
      return cachedPublicState;
    }
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    const accounts = {};
    let watching = 0;
    let openStreams = 0;
    let enabledCount = 0;
    let nextExpiryAt = 0;
    for (const slotId of accountIds) {
      accounts[slotId] = {};
      const player = getPlayer(slotId);
      cachedPlayerRefs.set(slotId, {
        connected: Boolean(player),
        twitch: player?.twitch ?? null,
        kick: player?.kick ?? null,
      });
      const slotBrokerBusy = broker.isBusy(slotId);
      for (const platform of PLATFORMS) {
        const watcher = watcherFor(slotId, platform);
        const prefs = config.accounts[slotId][platform];
        const mode = effectiveModeFor(watcher, prefs);
        const activeStreams = activeStreamsFor(watcher, prefs);
        if (prefs.enabled) enabledCount += 1;
        const info = player ? readPlatformInfo(player, platform) : watcher.info;
        const eligible = info ? eligibleChannels(info, { offlineUntil: watcher.offlineUntil, now: currentNow, platform }) : [];
        openStreams += activeStreams.length;
        watching += activeStreams.filter((stream) => stream.playing).length;
        const blockedUntil = watcher.blockedUntil > currentNow ? watcher.blockedUntil : null;
        if (blockedUntil && (!nextExpiryAt || blockedUntil < nextExpiryAt)) nextExpiryAt = blockedUntil;
        accounts[slotId][platform] = {
          prefs,
          mode,
          fallbackReason: watcher.fallbackReason,
          brokerBusy: slotBrokerBusy,
          status: prefs.enabled ? watcher.status : 'disabled',
          gameConnected: Boolean(player),
          available: Boolean(info?.available),
          linked: Boolean(info?.linked),
          login: info?.login ?? null,
          pct: info?.pct ?? 0,
          minutes: info?.minutes ?? 60,
          rewards: info?.rewards ?? [],
          bonusUntil: info?.bonusUntil ?? {},
          liveChannels: eligible.slice(0, 40).map((channel) => ({
            login: channel.login,
            name: channel.name,
            viewers: channel.viewers,
            watched: activeStreams.some((stream) => stream.login === channel.login),
          })),
          limited: Boolean(prefs.enabled && watcher.limited),
          wanted: watcher.wanted ?? 0,
          channelCount: info?.channels?.length ?? 0,
          streams: activeStreams.map((stream) => streamSnapshot(stream, info, prefs.reservePoints, currentNow)),
          pending: watcher.pending ? { type: watcher.pending.type, channel: watcher.pending.channel, at: watcher.pending.at } : null,
          busy: watcher.busy,
          blockedUntil,
          lastFailure: watcher.lastFailure,
          blockingPopup: watcher.blockingPopup ? { ...watcher.blockingPopup } : null,
          redemptions: watcher.redemptions.slice(0, 5),
          totals: { ...totalsFor(slotId, platform) },
          knownBalances: Object.entries(balancesFor(slotId, platform))
            .sort((left, right) => (right[1]?.balance || 0) - (left[1]?.balance || 0))
            .slice(0, 6)
            .map(([login, entry]) => ({ login, balance: entry?.balance ?? 0, at: entry?.at ?? null })),
        };
      }
    }
    const activeViewer = getViewer();
    cachedPublicState = {
      hideChat: config.hideChat,
      maxTotalStreams: config.maxTotalStreams,
      openStreams,
      watching,
      enabledCount,
      viewer: activeViewer ? { slotId: activeViewer.slotId, platform: activeViewer.platform } : null,
      log: log.slice(0, 40),
      accounts,
    };
    cachedPublicStateRevision = publicStateRevision;
    cachedNextExpiryAt = nextExpiryAt;
    return cachedPublicState;
  }

  function getSummaryState() {
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    const accounts = {};
    let openStreams = 0;
    let watching = 0;
    let enabledCount = 0;
    let hasError = false;
    for (const slotId of accountIds) {
      accounts[slotId] = {};
      for (const platform of PLATFORMS) {
        const watcher = watcherFor(slotId, platform);
        const prefs = config.accounts[slotId][platform];
        const enabled = Boolean(prefs.enabled);
        const mode = effectiveModeFor(watcher, prefs);
        const status = enabled ? watcher.status : 'disabled';
        const activeStreams = activeStreamsFor(watcher, prefs);
        if (enabled) enabledCount += 1;
        openStreams += activeStreams.length;
        watching += activeStreams.filter((stream) => stream.playing).length;
        const platformHasError = Boolean(
          enabled && (
            watcher.status === 'error' ||
            watcher.status === 'failed' ||
            watcher.status === 'signed-out' ||
            watcher.status === 'challenged' ||
            Boolean(watcher.lastFailure) ||
            Boolean(watcher.blockingPopup) ||
            activeStreams.some((stream) => (
              stream.status === 'error' ||
              stream.status === 'crashed' ||
              stream.status === 'failed' ||
              stream.loggedIn === false
            ))
          ),
        );
        if (platformHasError) hasError = true;
        accounts[slotId][platform] = {
          enabled,
          mode,
          status,
          hasError: platformHasError,
        };
      }
    }
    const activeViewer = getViewer();
    return {
      openStreams,
      watching,
      enabledCount,
      hasError,
      viewer: activeViewer ? { slotId: activeViewer.slotId, platform: activeViewer.platform } : null,
      accounts,
    };
  }

  function listWebContents() {
    const entries = [];
    for (const watcher of watchers.values()) {
      for (const stream of watcher.streams) {
        if (isAlive(stream)) entries.push({ slotId: stream.slotId, platform: stream.platform, webContents: stream.wc });
      }
    }
    for (const entry of liteScheduler.listWebContents()) {
      entries.push(entry);
    }
    for (const entry of broker.listWebContents()) {
      entries.push(entry);
    }
    if (viewer && !viewer.view.webContents.isDestroyed()) {
      entries.push({ slotId: viewer.slotId, platform: viewer.platform, webContents: viewer.view.webContents, viewer: true });
    }
    return entries;
  }

  function stopAll() {
    for (const watcher of watchers.values()) {
      destroyStreams(watcher);
      watcher.blockingPopup = null;
    }
    liteScheduler.stopAll();
    for (const slotId of accountIds) broker.cancelSlot(slotId, 'stopped');
    closeViewer({ reload: false });
    markDirty();
  }

  // Closing the dashboard hibernates every account; the farm pauses with them.
  function pause() {
    paused = true;
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
    for (const watcher of watchers.values()) {
      const prefs = config.accounts[watcher.slotId]?.[watcher.platform];
      watcher.status = prefs?.enabled ? 'paused' : 'disabled';
      watcher.blockingPopup = null;
    }
    stopAll();
    clearTimeout(saveTimer);
    saveTimer = null;
    flushStore();
    history.flush();
  }

  function resume() {
    if (!paused) return;
    paused = false;
    markDirty();
    scheduleSync(3_000);
  }

  function dispose() {
    if (disposed) return;
    stopAll();
    disposed = true;
    clearInterval(tickTimer);
    clearTimeout(syncTimer);
    clearTimeout(saveTimer);
    tickTimer = null;
    syncTimer = null;
    saveTimer = null;
    liteScheduler.dispose();
    broker.dispose();
    flushStore();
    history.dispose();
  }

  return {
    start,
    tick,
    scheduleSync,
    handleGameEvents,
    handleGameState,
    setOptions,
    setGlobalOptions,
    redeemNow,
    reloadStreams,
    openViewer,
    closeViewer,
    getViewer,
    getPublicState,
    getSummaryState,
    listWebContents,
    stopAll,
    pause,
    resume,
    dispose,
  };
}

module.exports = {
  STREAM_VIEWPORT,
  KICK_BROKER_VIEWPORT,
  STREAM_BLOCKED_URLS,
  BROKER_BLOCKED_MEDIA_URLS,
  isAllowedStreamUrl,
  createStreamFarm,
  cleanLogin,
};
