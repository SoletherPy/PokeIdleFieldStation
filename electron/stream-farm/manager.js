'use strict';

// One Lite worker per active account and platform. Reward jobs open temporary
// channel windows. The user can open a separate sign-in view in that partition.

const fs = require('node:fs');
const path = require('node:path');
const {
  PLATFORMS,
  BONUS_TYPES,
  BONUS_KEYWORDS,
  channelUrl,
  cleanLogin,
  normalizeChannelInput,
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
const { createBalanceHistory, matchesRedemptionDrop, MAX_STEP_GAIN } = require('./lite/balance-history');
const { createRedemptionBroker, dismissBlockingPopups } = require('./lite/redemption-broker');
const { createLiteScheduler } = require('./lite/scheduler');

const TICK_MS = 20_000;
const SYNC_DEBOUNCE_MS = 2_000;
const SAVE_DEBOUNCE_MS = 15_000;
const ISOLATED_WORLD_ID = 1207;
const STREAM_VIEWPORT = Object.freeze({ width: 960, height: 540 });
// Kick switches from its stacked mobile layout (chat below the fold + Vaul drawer) to its
// pinned right-sidebar desktop layout at >= 1024px, avoiding vertical chat-load layout shifts.
const KICK_BROKER_VIEWPORT = Object.freeze({ width: 1080, height: 640 });
const BROKER_FRAME_RATE = 15;
const CHANNEL_REWARD_COOLDOWN_MS = 30 * 60_000;
const CHANNEL_REWARDS_TTL_MS = 30 * 60_000;
const CHANNEL_UNAVAILABLE_DETAILS = new Set(['reward-not-found', 'reward-ambiguous', 'redeem-disabled']);
// The game's live list can lag behind the platform for a long time after a stream ends.
const NOT_LIVE_COOLDOWN_MS = 15 * 60_000;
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

// Apply only to transient reward windows. Workers and the interactive viewer
// share the partition and must not inherit these network rules.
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
  onViewerChange = () => {},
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
    return normalizePlatformPreferences(getConfig()?.accounts?.[slotId]?.[platform], platform);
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
        pauseReason: null,
      };
      watchers.set(key, watcher);
    }
    return watcher;
  }

  // ---- Stream windows ---------------------------------------------------------------------------
  function isAlive(stream) {
    return Boolean(stream?.win && !stream.win.isDestroyed() && !stream.wc.isDestroyed());
  }

  function trustedClick(stream, point) {
    const webContents = stream?.wc || stream;
    if (!webContents || webContents.isDestroyed() || !point) return;
    const { x, y } = point;
    webContents.sendInputEvent({ type: 'mouseMove', x, y });
    webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  function pressEscape(stream) {
    const webContents = stream?.wc || stream;
    if (!webContents || webContents.isDestroyed()) return;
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

  function restrictBrokerMedia(stream) {
    const dbg = stream.wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (error) {
      addLog(stream.slotId, stream.platform, 'warn', 'quality-guard-unavailable', { error: error.message });
      return;
    }
    const blockedUrls = [...STREAM_BLOCKED_URLS, ...BROKER_BLOCKED_MEDIA_URLS];
    const send = async (method, params, sid) => {
      try {
        if (!stream.wc.isDestroyed() && dbg.isAttached()) {
          return await dbg.sendCommand(method, params, sid);
        }
      } catch {}
      return null;
    };
    dbg.on('message', async (_event, method, params) => {
      if (method === 'Target.attachedToTarget' && params?.sessionId) {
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
    });
    void send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    void send('Network.enable').then(() => send('Network.setBlockedURLs', { urls: blockedUrls }));
  }

  function openBrokerWindow({ slotId, platform, channel }) {
    const viewport = platform === 'kick' ? KICK_BROKER_VIEWPORT : STREAM_VIEWPORT;
    const { offscreen = false, paintWhenInitiallyHidden = true, focusable } = brokerWindowOptions;
    const win = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden,
      ...(typeof focusable === 'boolean' ? { focusable } : {}),
      ...viewport,
      title: `Stream farm · ${platform}`,
      webPreferences: {
        partition: prepareSession(slotId),
        offscreen,
        backgroundThrottling: false,
        autoplayPolicy: 'document-user-activation-required',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const wc = win.webContents;
    const stream = { slotId, platform, login: channel.login, name: channel.name || channel.login, win, wc };
    try {
      if (offscreen) wc.setFrameRate?.(BROKER_FRAME_RATE);
      wc.setAudioMuted(true);
      wc.setImageAnimationPolicy?.('noAnimation');
      guardNavigation(wc, platform);
      restrictBrokerMedia(stream);
      wc.on('render-process-gone', () => { stream.status = 'crashed'; });
      win.on('closed', () => { stream.win = null; });
      wc.loadURL(channelUrl(platform, channel.login)).catch(() => {});
      markDirty();
      return stream;
    } catch (error) {
      destroyBrokerWindow(stream);
      throw error;
    }
  }

  function destroyBrokerWindow(stream) {
    if (stream.win && !stream.win.isDestroyed()) {
      try {
        if (stream.wc.debugger.isAttached()) stream.wc.debugger.detach();
      } catch {}
      stream.win.destroy();
    }
    stream.win = null;
    markDirty();
  }

  function currentInfo(watcher) {
    const player = getPlayer(watcher.slotId);
    if (player) {
      watcher.info = readPlatformInfo(player, watcher.platform);
      watcher.infoAt = now();
    }
    if (watcher.info && now() - watcher.infoAt < INFO_MAX_AGE_MS) return watcher.info;
    return null;
  }

  function activeStreamsFor(watcher) {
    return liteScheduler.getStreams(watcher.slotId, watcher.platform);
  }

  function prepareWatcher(watcher, prefs) {
    const { slotId, platform } = watcher;
    const inactive = (status) => {
      liteScheduler.stopWatcher(slotId, platform);
      watcher.status = status;
      watcher.wanted = 0;
      watcher.limited = false;
      return { watcher, prefs, active: false };
    };
    if (!prefs.enabled) return inactive('disabled');
    if (paused) return inactive('paused');
    if (!isAllowed()) return inactive('wrong-game');
    if (isSlotHibernated(slotId)) {
      broker.cancelSlot(slotId, 'hibernated');
      return inactive('waiting-game');
    }
    if (watcher.pauseReason) return inactive('paused');
    let info = currentInfo(watcher);
    const t = now();
    if (!info) {
      // Stale game data can keep an existing channel, never start another.
      // Route those channels through the same account and global limits.
      const current = new Set(activeStreamsFor(watcher)
        .filter(stream => stream.live !== false && stream.status !== 'offline')
        .map(stream => stream.login));
      if (!current.size || !watcher.info) return inactive('waiting-game');
      info = { ...watcher.info, channels: watcher.info.channels.filter(channel => current.has(channel.login)) };
    }
    if (!info.available || !info.linked) return inactive(info.available ? 'not-linked' : 'unavailable');
    for (const [login, until] of Object.entries(watcher.offlineUntil)) {
      if (until <= t) delete watcher.offlineUntil[login];
    }
    const eligible = eligibleChannels(info, { offlineUntil: watcher.offlineUntil, now: t, platform });
    const cap = effectiveChannelBudget(prefs, platform);
    return { watcher, prefs, info, eligible, active: true, wanted: Math.min(cap, eligible.length) };
  }

  // Shares the farm-wide stream limit fairly: one channel per watcher per round, so every
  // account and platform gets channels before any single one takes them all.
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

  function applyWatcher(plan, count) {
    const { watcher, info, prefs } = plan;
    if (watcher.busy) return;
    const t = now();
    watcher.wanted = plan.wanted;
    watcher.limited = count < plan.wanted;
    const current = activeStreamsFor(watcher);
    plan.desired = pickChannels(info, {
      count,
      current: current.map(stream => stream.login),
      preferred: prefs.preferredChannels,
      balances: filterFreshBalances(balancesFor(watcher.slotId, watcher.platform), { now: t }),
      offlineUntil: watcher.offlineUntil,
      now: t,
      platform: watcher.platform,
    });
    plan.eligibleLogins = plan.eligible.map(channel => channel.login);
    if (!plan.desired.length) {
      const hadStreams = current.length > 0;
      liteScheduler.stopWatcher(watcher.slotId, watcher.platform, {
        logStops: true,
        stopReason: stream => plan.eligibleLogins.includes(stream.login) ? 'limit' : 'offline',
      });
      if (hadStreams && !plan.wanted) addLog(watcher.slotId, watcher.platform, 'info', 'no-live');
      watcher.status = plan.wanted ? 'limited' : 'no-live';
    } else if (!current.some(stream => stream.status === 'watching')) {
      watcher.status = 'loading';
    }
  }

  function reconcileAll(config) {
    const plans = [];
    for (const slotId of accountIds) {
      for (const platform of PLATFORMS) plans.push(prepareWatcher(watcherFor(slotId, platform), config.accounts[slotId][platform]));
    }
    const limit = config.maxTotalStreams > 0 ? config.maxTotalStreams : Infinity;
    const active = plans.filter((plan) => plan.active);
    const allocation = allocateStreams(active, limit);
    for (const plan of active) applyWatcher(plan, allocation.get(plan));
    return plans;
  }

  function deriveStatus(watcher) {
    const streams = activeStreamsFor(watcher);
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
    if (!isAlive(stream)) return { ok: false, detail: 'stream-closed' };
    if (onConfirmClick?.(reward.title) === false) {
      pressEscape(stream);
      return { ok: false, detail: 'cancelled' };
    }
    trustedClick(stream, confirm.point);
    await delay(2_000);
    const result = await locate(stream, { mode: 'result' });
    pressEscape(stream);
    if (result.errorText) return { ok: false, detail: 'page-error', errorText: result.errorText, title: reward.title };
    return { ok: true, title: reward.title };
  }

  // The scheduler already counts positive balance changes. A debit can hide
  // a smaller credit in the same reading. Count it only after confirmation.
  function creditDuringDebit(watcher, login, streamId, delta, cost) {
    const earned = delta + cost;
    if (!(delta < 0 && earned > 0 && earned <= MAX_STEP_GAIN)) return;
    totalsFor(watcher.slotId, watcher.platform).earned += earned;
    const stream = activeStreamsFor(watcher).find(s => s.login === login && s.id === streamId);
    if (stream) stream.earned += earned;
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
    history.recordSpend(watcher.slotId, watcher.platform, pending.login || cleanLogin(pending.channel), pending.cost, entry.at, {
      submittedAt: pending.at, balanceBefore: pending.balanceBefore, priorSpend: pending.priorSpend,
    });
    creditDuringDebit(watcher, pending.login, pending.streamId, pending.dropDelta, pending.cost);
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
    openChannelWindow: openBrokerWindow,
    probeChannelWindow: async (stream) => {
      if (!isAlive(stream)) return { loggedIn: null, balance: null, clicks: [] };
      try {
        const watcher = watcherFor(stream.slotId, stream.platform);
        const target = activeStreamsFor(watcher).find(s => s.login === stream.login);
        const observedAt = now();
        const res = await stream.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{
          code: buildProbeScript({ platform: stream.platform, hideChat: true, autoplay: false }),
        }]);
        if (!isAlive(stream) || disposed || !target || !activeStreamsFor(watcher).includes(target)) {
          return { loggedIn: null, balance: null, clicks: [] };
        }
        if (res && typeof res === 'object') {
          if (Number.isFinite(res.balance) && res.loggedIn !== false) {
            // A rounded page label can veto a spend. Writing it to the ledger
            // would count the next exact worker reading as a gain or a debit.
            if (res.balanceStep > 1) {
              target.compactBalance = { at: observedAt, value: res.balance, step: res.balanceStep };
            } else {
              if (observedAt >= target.compactBalance?.at) target.compactBalance = null;
              liteScheduler.applyBalanceUpdate(target, res.balance, observedAt);
            }
          }
          if (res.loggedIn !== false) {
            const hasUnsafePopup = Array.isArray(res.blockingPopups)
              && res.blockingPopups.some((popup) => popup && popup.safeToDismiss === false);
            if (!hasUnsafePopup) {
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
    destroyChannelWindow: destroyBrokerWindow,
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
    getStoredBalanceAt: (slotId, platform, login) => balancesFor(slotId, platform)[login]?.at || 0,
    onBalance: (slotId, platform, login, balance, at, gained) => {
      const prev = balancesFor(slotId, platform)[login]?.balance;
      if (gained > 0) {
        totalsFor(slotId, platform).earned += gained;
      }
      recordStoredBalance(slotId, platform, login, balance, at);
      const watcher = watcherFor(slotId, platform);
      const pending = watcher.pending;
      // Keep a possible confirmation even inside the normal one-minute sample interval.
      const force = pending?.login === login && pending.dropDelta === undefined && at >= pending.at &&
        matchesRedemptionDrop(pending.balanceBefore, balance, pending.cost);
      const queued = history.getPendingSpend(slotId, platform, login, at);
      history.recordBalance(slotId, platform, login, balance, at, { force });
      const settled = queued ? queued - history.getPendingSpend(slotId, platform, login, at) : 0;
      if (force) pending.dropDelta = balance - prev + settled;
      if (settled > 0) {
        const stream = activeStreamsFor(watcher).find(s => s.login === login);
        creditDuringDebit(watcher, login, stream?.id, balance - prev, settled);
      }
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
    onPause: (slotId, platform, reason) => {
      const watcher = watcherFor(slotId, platform);
      if (watcher.pauseReason) return;
      watcher.pauseReason = reason;
      watcher.status = 'paused';
      watcher.limited = false;
      watcher.wanted = 0;
      addLog(slotId, platform, 'warn', 'watch-paused', { reason });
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

  function availableBalance(stream, t = now()) {
    if (!Number.isFinite(stream.balance)) return null;
    const spent = history.getPendingSpend(stream.slotId, stream.platform, stream.login, t);
    return Math.max(0, stream.balance - spent);
  }

  function canAfford(balance, cost, reserve) {
    // With no reserve, a manual request can still open the page for a first reading.
    return Number.isFinite(balance) ? balance >= cost + reserve : reserve === 0;
  }

  function buildPlannerStreams(watcher, t) {
    return activeStreamsFor(watcher).map((stream) => ({
      login: stream.login,
      balance: availableBalance(stream, t),
      rewards: channelRewardsFor(watcher, stream, t),
      unavailable: pruneUnavailableKeys(watcher, stream.login, t),
      redeemable: stream.loggedIn !== false && stream.status !== 'loading' && stream.status !== 'error' &&
        stream.live !== false,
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
    const alt = planRedemption(buildPlannerInfo(watcher, t), prefs, buildPlannerStreams(watcher, t), {
      now: t,
      blockedUntil: 0,
    });
    return Boolean(alt);
  }

  async function executeRedemption(watcher, plan, { manual = false } = {}) {
    const prefs = preferencesFor(watcher.slotId, watcher.platform);

    const vStream = liteScheduler.getStreams(watcher.slotId, watcher.platform).find((entry) => entry.login === plan.login);
    if (!vStream || watcher.pauseReason) return { status: 'no-stream' };
    watcher.busy = true;
    const info = watcher.info;
    let cancelledResult;
    const channelName = vStream.name || vStream.login;
    let pendingSet = false;
    function armPending(title) {
      const at = now();
      const balance = availableBalance(vStream, at);
      // A broker can report a chest gain inside the sampling interval.
      // Use that balance as the baseline for this specific submission.
      history.recordBalance(watcher.slotId, watcher.platform, vStream.login, vStream.balance, at, { force: true });
      pendingSet = true;
      watcher.pending = {
        type: plan.type,
        channel: channelName,
        login: vStream.login,
        streamId: vStream.id,
        cost: plan.cost,
        minutes: plan.minutes || null,
        title,
        manual,
        at,
        bonusBefore: Math.max(Number(watcher.info?.bonusUntil?.[plan.type]) || 0,
          watcher.localBonusUntil[plan.type]?.until || 0),
        balanceBefore: balance,
        priorSpend: vStream.balance - balance,
      };
      markDirty();
    }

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
          // The page can spend seconds loading while settings, balances and
          // the selected account's game state change. Check at the last click.
          const current = preferencesFor(watcher.slotId, watcher.platform);
          if (disposed || paused || !isAllowed() || isSlotHibernated(watcher.slotId) ||
              !current.enabled || watcher.pauseReason || !activeStreamsFor(watcher).includes(vStream) ||
              vStream.loggedIn === false || vStream.live === false) return false;
          const latest = currentInfo(watcher);
          if (!latest?.linked || cleanLogin(latest.login) !== cleanLogin(info?.login)) {
            cancelledResult = { status: 'no-stream' };
            return false;
          }
          const reward = latest.rewards.find(entry => entry.type === plan.type);
          if (!reward || reward.cost * (plan.hours || 1) !== plan.cost) {
            cancelledResult = { status: 'no-reward' };
            return false;
          }
          const balance = availableBalance(vStream);
          if (!canAfford(balance, plan.cost, current.reservePoints)) {
            cancelledResult = { status: 'not-enough', balance, cost: plan.cost + current.reservePoints };
            return false;
          }
          const compact = vStream.compactBalance;
          if (compact && compact.at >= vStream.balanceAt) {
            const spent = history.getPendingSpend(watcher.slotId, watcher.platform, vStream.login, now());
            if (!Number.isFinite(balance) || Math.abs(vStream.balance - compact.value) >= compact.step ||
                !canAfford(compact.value - spent, plan.cost, current.reservePoints)) {
              cancelledResult = { status: 'failed', detail: 'balance-uncertain' };
              return false;
            }
          }
          if (!manual) {
            if (!getPlayer(watcher.slotId)) return false;
            const t = now();
            const next = planRedemption(buildPlannerInfo(watcher, t), current, buildPlannerStreams(watcher, t), {
              now: t, pending: watcher.pending, blockedUntil: watcher.blockedUntil,
            });
            if (next?.type !== plan.type || next.login !== plan.login || next.cost !== plan.cost) return false;
          }
          armPending(title);
        },
      });
      if (!outcome.ok) {
        if (REDEEM_CANCEL_DETAILS.has(outcome.detail)) {
          if (!pendingSet) {
            watcher.pending = null;
            return cancelledResult ?? { status: 'aborted', detail: outcome.detail };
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
        // Once confirmation has been sent, a broker timeout is ambiguous. Wait for
        // game confirmation or the balance check before allowing another spend.
        if (pendingSet && outcome.detail === 'timeout') return { status: 'sent' };
        if (!pendingSet || watcher.pending) {
          const retryAlternate = recordRedeemChannelMetadata(watcher, prefs, plan, outcome, manual);
          recordFailure(watcher, outcome.detail, { ...outcome, type: plan.type, channel: channelName, manual, retryAlternate });
          return { status: 'failed', detail: outcome.detail };
        }
        return { status: 'sent' };
      }
      if (!pendingSet) armPending(outcome.title);
      emitChange();
      return { status: 'sent' };
    } finally {
      watcher.busy = false;
      markDirty();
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
    if (stream && stream.balanceAt >= pending.at &&
        matchesRedemptionDrop(pending.balanceBefore, stream.balance, pending.cost)) {
      recordSuccess(watcher, 'balance');
      return;
    }
    recordFailure(watcher, 'unconfirmed');
  }

  async function maybeRedeem(watcher) {
    const prefs = preferencesFor(watcher.slotId, watcher.platform);
    if (watcher.busy || isSlotHibernated(watcher.slotId) || !prefs.enabled) return;
    checkPending(watcher);
    if (watcher.pending || watcher.blockingPopup || !watcher.info || !getPlayer(watcher.slotId)) return;
    const t = now();
    const plan = planRedemption(buildPlannerInfo(watcher, t), prefs, buildPlannerStreams(watcher, t), {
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
        const { watcher } = plan;
        if (watcher.busy) return;
        if (plan.desired?.length) {
          await liteScheduler.syncWatcher({
            slotId: watcher.slotId,
            platform: watcher.platform,
            info: plan.info ?? watcher.info,
            desiredLogins: plan.desired,
            eligibleLogins: plan.eligibleLogins ?? plan.desired,
          });
        }
        if (paused || disposed) return;
        if (watcher.pauseReason) {
          // A worker pause must not strand a previously submitted reward forever.
          checkPending(watcher);
          return;
        }
        deriveStatus(watcher);
        await maybeRedeem(watcher);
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
      const pending = watcher.pending;
      const channel = normalizeChannelInput(event.canal);
      const matches = pending && (!event.tipo || event.tipo === pending.type) &&
        (!channel || sameChannelSlug(channel, pending.login, platform) || channel === cleanLogin(pending.channel));
      if (kind.endsWith('Bonus')) {
        if (matches && (!Number(event.ate) || Number(event.ate) > pending.bonusBefore)) {
          recordSuccess(watcher, 'event', { until: Number(event.ate) || null });
        } else {
          addLog(slotId, platform, 'info', 'bonus-credited', { type: event.tipo, channel: event.canal || '' });
          emitChange();
        }
      } else if (matches) {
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

  // Cancellation cannot wait behind a tick that is awaiting this very broker job.
  function hibernateSlot(slotId) {
    if (disposed || !accountIds.includes(slotId)) return;
    if (viewer?.slotId === slotId) closeViewer({ reload: false });
    broker.cancelSlot(slotId, 'hibernated');
    for (const platform of PLATFORMS) {
      liteScheduler.stopWatcher(slotId, platform);
      const watcher = watcherFor(slotId, platform);
      watcher.status = preferencesFor(slotId, platform).enabled ? 'waiting-game' : 'disabled';
      watcher.wanted = 0;
      watcher.limited = false;
    }
    markDirty();
    scheduleSync(50);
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
    // Editing preferences never clears a recovery pause, pending claim or backoff.
    if (!next.enabled) {
      liteScheduler.stopWatcher(slotId, platform);
      watcher.status = 'disabled';
    }
    markDirty();
    scheduleSync(150);
    return { status: 'ok', options: next };
  }

  function setGlobalOptions(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const config = normalizeStreamFarmConfig(getConfig(), accountIds);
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
    if (watcher.busy || watcher.pending || watcher.blockedUntil > now()) return { status: 'busy' };
    if (watcher.blockingPopup) return { status: 'signed-out' };
    const prefs = preferencesFor(slotId, platform);
    if (watcher.pauseReason || paused || isSlotHibernated(slotId) || !isAllowed() || !prefs.enabled) {
      return { status: 'no-stream' };
    }
    const info = currentInfo(watcher);
    const reward = info?.rewards.find((entry) => entry.type === type);
    if (!reward) return { status: 'no-reward' };
    const t = now();
    const candidates = activeStreamsFor(watcher)
      .filter((stream) => (
        stream.live !== false &&
        stream.status !== 'crashed' &&
        stream.status !== 'error'
      ))
      .sort((left, right) => (
        Number(right.loggedIn !== false) - Number(left.loggedIn !== false) ||
        (availableBalance(right, t) ?? -1) - (availableBalance(left, t) ?? -1)
      ));
    if (!candidates.length) return { status: 'no-stream' };
    const signedIn = candidates.filter((stream) => stream.loggedIn !== false);
    if (!signedIn.length) return { status: 'signed-out' };

    const reserve = prefs.reservePoints;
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
      canAfford(availableBalance(stream, t), reward.cost, reserve) && streamSupportsReward(ctx, { type, cost: reward.cost })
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
          canAfford(availableBalance(stream, t), packCost, reserve) && streamSupportsReward(ctx, { type, cost: packCost }, { requireExplicit: true })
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
      const fallback = signedIn.find((stream) => canAfford(availableBalance(stream, t), reward.cost, reserve));
      if (!fallback) return { status: 'not-enough', balance: availableBalance(signedIn[0], t), cost: reward.cost + reserve };
      chosenPlan = { type, login: fallback.login, cost: reward.cost };
    }
    const result = await executeRedemption(watcher, chosenPlan, { manual: true });
    emitChange();
    return result;
  }

  function reloadStreams(slotId, platform) {
    assertTarget(slotId, platform);
    const watcher = watcherFor(slotId, platform);
    if (watcher.pauseReason === 'challenge' || watcher.blockingPopup) return { status: 'sign-in-required' };
    if (watcher.busy || (watcher.pending && !watcher.pauseReason)) return { status: 'busy' };
    if (watcher.pauseReason) watcher.status = 'loading';
    watcher.pauseReason = null;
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
    const stream = liteScheduler.getStreams(slotId, platform)[0];
    const url = stream ? channelUrl(platform, stream.login) : LOGIN_URLS[platform];
    const current = { slotId, platform, view, status: 'loading' };
    viewer = current;
    markDirty();
    const setStatus = status => {
      if (viewer !== current || current.status === status) return;
      current.status = status;
      markDirty();
      onViewerChange();
    };
    view.webContents.on('render-process-gone', () => setStatus('failed'));
    view.webContents.loadURL(url).then(
      () => { if (current.status === 'loading') setStatus('ready'); },
      error => {
        // A provider can redirect to a new document before the first load resolves.
        if (error?.code === 'ERR_ABORTED') {
          if (current.status === 'loading') setStatus('ready');
        } else setStatus('failed');
      },
    );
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
    if (reload) {
      watcher.blockingPopup = null;
      if (watcher.pauseReason) watcher.status = 'loading';
      watcher.pauseReason = null;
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
    const balance = availableBalance(stream, currentNow);
    const watchingSince = stream.playing ? stream.watchStartedAt : null;
    const metrics = history.getChannelMetrics(stream.slotId, stream.platform, stream.login, {
      now: currentNow,
      watchingSince,
    });
    return {
      id: stream.id,
      mode: 'lite',
      login: stream.login,
      name: stream.name,
      url: channelUrl(stream.platform, stream.login),
      status: stream.status,
      playing: stream.playing,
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
        affordableRedemptions(balance, reward(type)?.cost ?? 0, reservePoints),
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
        const activeStreams = activeStreamsFor(watcher);
        if (prefs.enabled) enabledCount += 1;
        const info = player ? readPlatformInfo(player, platform) : watcher.info;
        const eligible = info ? eligibleChannels(info, { offlineUntil: watcher.offlineUntil, now: currentNow, platform }) : [];
        openStreams += activeStreams.length;
        watching += activeStreams.filter((stream) => stream.playing).length;
        const blockedUntil = watcher.blockedUntil > currentNow ? watcher.blockedUntil : null;
        if (blockedUntil && (!nextExpiryAt || blockedUntil < nextExpiryAt)) nextExpiryAt = blockedUntil;
        accounts[slotId][platform] = {
          prefs,
          mode: 'lite',
          pauseReason: watcher.pauseReason,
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
      maxTotalStreams: config.maxTotalStreams,
      openStreams,
      watching,
      enabledCount,
      viewer: activeViewer ? { slotId: activeViewer.slotId, platform: activeViewer.platform, status: activeViewer.status } : null,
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
        const status = enabled ? watcher.status : 'disabled';
        const activeStreams = activeStreamsFor(watcher);
        if (enabled) enabledCount += 1;
        openStreams += activeStreams.length;
        watching += activeStreams.filter((stream) => stream.playing).length;
        const platformHasError = Boolean(
          enabled && (
            watcher.status === 'error' ||
            watcher.status === 'failed' ||
            watcher.status === 'signed-out' ||
            Boolean(watcher.pauseReason) ||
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
          mode: 'lite',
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
      viewer: activeViewer ? { slotId: activeViewer.slotId, platform: activeViewer.platform, status: activeViewer.status } : null,
      accounts,
    };
  }

  function listWebContents() {
    const entries = [...liteScheduler.listWebContents(), ...broker.listWebContents()];
    if (viewer && !viewer.view.webContents.isDestroyed()) {
      entries.push({ slotId: viewer.slotId, platform: viewer.platform, webContents: viewer.view.webContents, viewer: true });
    }
    return entries;
  }

  function stopAll() {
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
    hibernateSlot,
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
