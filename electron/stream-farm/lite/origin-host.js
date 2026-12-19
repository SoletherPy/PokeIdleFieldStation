'use strict';

// Lightweight per-(account x platform) origin worker host. Opens a tiny hidden BrowserWindow
// locked to a synthetic empty HTML document on the platform origin so isolated-world worker
// scripts can make same-origin requests and realtime socket connections inside the account's
// session partition without loading the full web application or exposing credentials to main.

const { cleanLogin } = require('../planner');

const ORIGIN_WORKER_URLS = Object.freeze({
  twitch: 'https://www.twitch.tv/__field_station_lite__',
  kick: 'https://kick.com/__field_station_lite__',
});

const ORIGIN_WORKER_HTML = '<!doctype html><meta charset="utf-8"><title>lite</title>';
const ORIGIN_WORKER_HTML_B64 = Buffer.from(ORIGIN_WORKER_HTML, 'utf8').toString('base64');
const ISOLATED_WORLD_ID = 1207;

const ALLOWED_WORKER_EVENT_KINDS = Object.freeze([
  'points-earned',
  'claim-available',
  'chest-claimed',
  'claim-gated',
  'stream-up',
  'stream-down',
  'auth-error',
  'challenge',
  'worker-warn',
]);
const ALLOWED_EVENT_KIND_SET = new Set(ALLOWED_WORKER_EVENT_KINDS);

const CRASH_WINDOW_MS = 10 * 60_000;
const CRASH_BACKOFF_MS = Object.freeze([5_000, 15_000, 45_000]);
const MAX_AUTO_RESTARTS = 3;
const MAX_INSPECT_DEPTH = 16;

const FORBIDDEN_KEY_RE = /^(cookie|cookies|set-cookie|authorization|auth[_-]?token|oauth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?integrity|x-csrf-token|xsrf[_-]?token)$/i;
const FORBIDDEN_BEARER_RE = /\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/-]{12,}/i;
const FORBIDDEN_AUTH_TOKEN_RE = /(?:^|[;\s])auth-token=[A-Za-z0-9]{10,}/i;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenTokenPattern(text) {
  return FORBIDDEN_BEARER_RE.test(text) || FORBIDDEN_AUTH_TOKEN_RE.test(text);
}

function assertNoCredentialLeak(value) {
  const seen = new WeakSet();

  function visit(node, depth) {
    if (depth > MAX_INSPECT_DEPTH) {
      throw new Error('Credential boundary violation');
    }
    if (node == null) return;
    if (typeof node === 'string') {
      if (hasForbiddenTokenPattern(node)) {
        throw new Error('Credential boundary violation');
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], depth + 1);
      }
      return;
    }

    if (node instanceof Map) {
      for (const [k, v] of node.entries()) {
        const keyStr = String(k);
        if (FORBIDDEN_KEY_RE.test(keyStr) || hasForbiddenTokenPattern(keyStr)) {
          throw new Error('Credential boundary violation');
        }
        visit(v, depth + 1);
      }
      return;
    }

    if (node instanceof Set) {
      for (const item of node.values()) {
        visit(item, depth + 1);
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (FORBIDDEN_KEY_RE.test(key) || hasForbiddenTokenPattern(key)) {
        throw new Error('Credential boundary violation');
      }
      visit(node[key], depth + 1);
    }
  }

  visit(value, 0);
}

function sanitizeString(value, maxLen, { allowNumber = false } = {}) {
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return cleaned ? cleaned.slice(0, maxLen) : null;
  }
  if (allowNumber && typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value)).slice(0, maxLen);
  }
  return null;
}

function normalizeChannelTelemetry(ch) {
  let rewards = null;
  if (Array.isArray(ch.rewards)) {
    rewards = [];
    for (const item of ch.rewards) {
      if (rewards.length >= 30) break;
      if (!item || typeof item !== 'object') continue;
      const title = sanitizeString(item.title, 80);
      const cost = Math.round(Number(item.cost));
      if (!title || !Number.isFinite(cost) || !(cost > 0)) continue;
      rewards.push({ title, cost });
    }
  }
  return {
    live: typeof ch.live === 'boolean' ? ch.live : null,
    watching: Boolean(ch.watching),
    broadcastId: ch.broadcastId ? String(ch.broadcastId).slice(0, 64) : null,
    channelId: ch.channelId ? String(ch.channelId).slice(0, 64) : null,
    balance: Number.isFinite(ch.balance) ? Math.round(ch.balance) : null,
    balanceAt: Number(ch.balanceAt) || 0,
    availableClaimId: ch.availableClaimId ? String(ch.availableClaimId).slice(0, 128) : null,
    lastHeartbeatAt: Number(ch.lastHeartbeatAt) || 0,
    heartbeats: Math.max(0, Math.round(Number(ch.heartbeats) || 0)),
    viewerCount: Number.isFinite(ch.viewerCount) ? Math.max(0, Math.round(ch.viewerCount)) : null,
    error: ch.error ? String(ch.error).slice(0, 160) : null,
    ...(rewards ? { rewards } : {}),
  };
}

function normalizeWorkerEvent(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  if (!ALLOWED_EVENT_KIND_SET.has(ev.kind)) return null;
  const rawChannel = ev.channel != null ? cleanLogin(ev.channel).slice(0, 60) : '';
  return {
    kind: ev.kind,
    channel: rawChannel || null,
    gained: Number.isFinite(ev.gained) ? Math.round(ev.gained) : null,
    balance: Number.isFinite(ev.balance) ? Math.round(ev.balance) : null,
    claimId: ev.claimId ? String(ev.claimId).slice(0, 128) : null,
    detail: ev.detail ? String(ev.detail).slice(0, 160) : null,
    at: Number(ev.at) || 0,
  };
}

function validateWorkerEnvelope(raw) {
  assertNoCredentialLeak(raw);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      loggedIn: null,
      login: null,
      userId: null,
      challenged: false,
      detail: 'invalid-envelope',
      channels: {},
      events: [],
    };
  }

  const channels = {};
  if (raw.channels && typeof raw.channels === 'object' && !Array.isArray(raw.channels)) {
    for (const [rawKey, ch] of Object.entries(raw.channels)) {
      const slug = cleanLogin(rawKey).slice(0, 60);
      if (!slug || UNSAFE_OBJECT_KEYS.has(slug)) continue;
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) continue;
      channels[slug] = normalizeChannelTelemetry(ch);
    }
  }

  const events = [];
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      if (events.length >= 50) break;
      const normalized = normalizeWorkerEvent(item);
      if (normalized) events.push(normalized);
    }
  }

  return {
    ok: Boolean(raw.ok),
    loggedIn: typeof raw.loggedIn === 'boolean' ? raw.loggedIn : null,
    login: sanitizeString(raw.login, 60),
    userId: sanitizeString(raw.userId, 60, { allowNumber: true }),
    challenged: Boolean(raw.challenged),
    detail: sanitizeString(raw.detail, 160),
    channels,
    events,
  };
}

function extractNavUrl(event, urlArg) {
  if (typeof urlArg === 'string') return urlArg;
  if (event && typeof event.url === 'string') return event.url;
  return '';
}

function createOriginHost({
  BrowserWindow,
  slotId,
  platform,
  prepareSession,
  buildWorkerBootstrapScript,
  buildWorkerSyncScript,
  buildWorkerClaimScript,
  onCrash = () => {},
  logger = console,
  now = () => Date.now(),
}) {
  if (typeof BrowserWindow !== 'function') {
    throw new Error('Origin host requires a BrowserWindow constructor');
  }
  if (!slotId || typeof slotId !== 'string') {
    throw new Error('Origin host requires a slotId');
  }
  const targetUrl = ORIGIN_WORKER_URLS[platform];
  if (!targetUrl) {
    throw new Error(`Unsupported origin host platform: ${platform}`);
  }
  if (typeof prepareSession !== 'function') {
    throw new Error('Origin host requires prepareSession');
  }

  let win = null;
  let wc = null;
  let status = 'idle';
  let bootstrapped = false;
  let disposed = false;
  let startPromise = null;
  let recoveryTimer = null;
  let nextRestartAt = 0;
  let crashTimes = [];
  let restarts = 0;
  let startedAt = 0;
  let lastError = null;

  function isAlive() {
    return Boolean(win && !win.isDestroyed() && wc && !wc.isDestroyed());
  }

  function getWebContents() {
    return isAlive() ? wc : null;
  }

  function isAllowedWorkerUrl(candidateUrl) {
    return (
      typeof candidateUrl === 'string' &&
      (candidateUrl === 'about:blank' || candidateUrl.startsWith(targetUrl))
    );
  }

  function cleanupWindow(targetWin = win, targetWc = wc) {
    if (targetWc) {
      try {
        targetWc.debugger?.removeAllListeners?.();
        if (targetWc.debugger?.isAttached?.()) targetWc.debugger.detach?.();
      } catch {}
      try {
        targetWc.removeAllListeners?.();
      } catch {}
    }
    if (targetWin && !targetWin.isDestroyed()) {
      try {
        targetWin.destroy();
      } catch {}
    }
    if (win === targetWin) {
      win = null;
      wc = null;
      bootstrapped = false;
    }
  }

  function clearRecoveryTimer() {
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    nextRestartAt = 0;
  }

  function pruneCrashWindow(t) {
    crashTimes = crashTimes.filter((ts) => t - ts < CRASH_WINDOW_MS);
  }

  function handleCrash(reason = 'crashed') {
    if (disposed) return;
    cleanupWindow();
    lastError = reason;

    const t = now();
    pruneCrashWindow(t);
    crashTimes.push(t);
    const count = crashTimes.length;

    if (count > MAX_AUTO_RESTARTS) {
      clearRecoveryTimer();
      status = 'failed';
      logger.warn?.(
        `[OriginHost] ${slotId}/${platform} permanently failed after ${count} crashes (${reason})`,
      );
      onCrash({ slotId, platform, reason, permanent: true });
      return;
    }

    const delayMs = CRASH_BACKOFF_MS[Math.min(count - 1, CRASH_BACKOFF_MS.length - 1)];
    status = 'restarting';
    nextRestartAt = t + delayMs;
    logger.warn?.(
      `[OriginHost] ${slotId}/${platform} renderer exited (${reason}); restarting in ${delayMs}ms (${count}/${MAX_AUTO_RESTARTS})`,
    );
    onCrash({ slotId, platform, reason, permanent: false, attempt: count, delayMs });

    if (recoveryTimer) clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      nextRestartAt = 0;
      if (disposed || status === 'failed') return;
      restarts += 1;
      ensureStarted().catch((error) => {
        logger.warn?.(`[OriginHost] ${slotId}/${platform} automatic restart failed:`, error);
      });
    }, delayMs);
    recoveryTimer.unref?.();
  }

  async function ensureStarted() {
    if (disposed) {
      throw new Error(`Origin host for ${slotId}/${platform} is destroyed`);
    }
    if (status === 'failed') {
      throw new Error(`Origin host for ${slotId}/${platform} failed permanently after repeated crashes`);
    }
    if (status === 'restarting' && recoveryTimer) {
      if (now() < nextRestartAt) {
        throw new Error(`Origin host for ${slotId}/${platform} is waiting for crash recovery backoff`);
      }
      clearRecoveryTimer();
      restarts += 1;
    }
    if (isAlive() && bootstrapped) {
      return { win, wc };
    }
    if (startPromise) {
      return startPromise;
    }

    startPromise = (async () => {
      cleanupWindow();
      status = 'starting';
      const partition = prepareSession(slotId);
      const currentWin = new BrowserWindow({
        show: false,
        skipTaskbar: true,
        width: 64,
        height: 64,
        title: `Stream farm lite · ${slotId} · ${platform}`,
        webPreferences: {
          partition,
          offscreen: false,
          backgroundThrottling: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
        },
      });
      const currentWc = currentWin.webContents;
      win = currentWin;
      wc = currentWc;
      bootstrapped = false;

      try {
        currentWc.setAudioMuted?.(true);
        currentWc.setImageAnimationPolicy?.('noAnimation');
        currentWc.setWindowOpenHandler?.(() => ({ action: 'deny' }));

        const guardNav = (event, urlArg) => {
          const navUrl = extractNavUrl(event, urlArg);
          if (!isAllowedWorkerUrl(navUrl)) {
            event?.preventDefault?.();
          }
        };
        currentWc.on?.('will-navigate', guardNav);
        currentWc.on?.('will-redirect', guardNav);

        if (currentWc.debugger) {
          if (!currentWc.debugger.isAttached?.()) {
            currentWc.debugger.attach?.('1.3');
          }
          currentWc.debugger.on?.('message', (_event, method, params) => {
            if (method !== 'Fetch.requestPaused') return;
            const reqUrl = String(params?.request?.url || '');
            if (reqUrl.startsWith(targetUrl)) {
              Promise.resolve(currentWc.debugger.sendCommand('Fetch.fulfillRequest', {
                requestId: params.requestId,
                responseCode: 200,
                responseHeaders: [
                  { name: 'content-type', value: 'text/html; charset=utf-8' },
                  { name: 'cache-control', value: 'no-store' },
                ],
                body: ORIGIN_WORKER_HTML_B64,
              })).catch(() => {});
            } else {
              Promise.resolve(currentWc.debugger.sendCommand('Fetch.continueRequest', {
                requestId: params.requestId,
              })).catch(() => {});
            }
          });
          await currentWc.debugger.sendCommand('Fetch.enable', {
            patterns: [{ urlPattern: `${targetUrl}*`, requestStage: 'Request' }],
          });
        }

        currentWin.on?.('closed', () => {
          if (win === currentWin) {
            win = null;
            wc = null;
            bootstrapped = false;
          }
        });

        currentWc.on?.('render-process-gone', (_event, details) => {
          if (wc !== currentWc || disposed) return;
          handleCrash(details?.reason || 'crashed');
        });

        await currentWc.loadURL(targetUrl);
        if (disposed || win !== currentWin || currentWin.isDestroyed() || currentWc.isDestroyed()) {
          throw new Error(`Origin host for ${slotId}/${platform} stopped during load`);
        }

        // Gate 0 S2a: synthetic document is fulfilled; detach CDP immediately so the origin
        // worker runs without an attached debugger while keeping will-navigate/will-redirect guards.
        if (currentWc.debugger) {
          try {
            if (currentWc.debugger.isAttached?.()) {
              await Promise.resolve(currentWc.debugger.sendCommand?.('Fetch.disable')).catch(() => {});
              currentWc.debugger.detach?.();
            }
          } catch {}
        }

        if (typeof buildWorkerBootstrapScript === 'function') {
          const bootstrapCode = buildWorkerBootstrapScript({ slotId, platform });
          if (typeof bootstrapCode === 'string' && bootstrapCode.trim()) {
            await currentWc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: bootstrapCode }]);
          }
        }

        if (disposed || win !== currentWin || currentWin.isDestroyed() || currentWc.isDestroyed()) {
          throw new Error(`Origin host for ${slotId}/${platform} stopped during bootstrap`);
        }

        bootstrapped = true;
        status = 'ready';
        startedAt = now();
        lastError = null;
        return { win: currentWin, wc: currentWc };
      } catch (error) {
        lastError = error?.message || String(error);
        cleanupWindow(currentWin, currentWc);
        if (!disposed && status !== 'failed' && status !== 'restarting') {
          status = 'error';
        }
        throw error;
      } finally {
        startPromise = null;
      }
    })();

    return startPromise;
  }

  async function sync(command = {}) {
    assertNoCredentialLeak(command);
    if (typeof buildWorkerSyncScript !== 'function') {
      throw new Error('Origin host requires buildWorkerSyncScript for sync()');
    }
    const { wc: activeWc } = await ensureStarted();
    const code = buildWorkerSyncScript(command);
    const raw = await activeWc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code }]);
    return validateWorkerEnvelope(raw);
  }

  async function claimChest(params = {}) {
    assertNoCredentialLeak(params);
    if (typeof buildWorkerClaimScript !== 'function') {
      return { ok: false, gated: false, balance: null, detail: 'claim-unsupported' };
    }
    const { wc: activeWc } = await ensureStarted();
    const code = buildWorkerClaimScript(params);
    const res = await activeWc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code }]);
    assertNoCredentialLeak(res);
    return {
      ok: Boolean(res?.ok),
      gated: Boolean(res?.gated),
      balance: Number.isFinite(res?.balance) ? Math.round(res.balance) : null,
      detail: res?.detail ? String(res.detail).slice(0, 160) : null,
    };
  }

  async function reload() {
    if (disposed) {
      throw new Error(`Origin host for ${slotId}/${platform} is destroyed`);
    }
    clearRecoveryTimer();
    crashTimes = [];
    cleanupWindow();
    status = 'idle';
    return ensureStarted();
  }

  function destroy() {
    if (disposed) return;
    disposed = true;
    clearRecoveryTimer();
    cleanupWindow();
    status = 'destroyed';
  }

  function getState() {
    const t = now();
    pruneCrashWindow(t);
    return {
      slotId,
      platform,
      url: targetUrl,
      status,
      alive: isAlive(),
      bootstrapped,
      restarts,
      recentCrashes: crashTimes.length,
      nextRestartAt: recoveryTimer ? nextRestartAt : 0,
      startedAt,
      lastError,
    };
  }

  return {
    ensureStarted,
    sync,
    claimChest,
    reload,
    destroy,
    isAlive,
    getWebContents,
    getState,
  };
}

module.exports = {
  ORIGIN_WORKER_URLS,
  ORIGIN_WORKER_HTML,
  ISOLATED_WORLD_ID,
  ALLOWED_WORKER_EVENT_KINDS,
  assertNoCredentialLeak,
  validateWorkerEnvelope,
  createOriginHost,
};
