'use strict';

// LiteScheduler coordinates per-(account x platform) OriginHost workers, virtual stream
// lifecycles, platform-authoritative live checks, bonus-chest routing (worker -> RedemptionBroker
// fallback when Client-Integrity gated), and 25-minute rate-drop / anti-bot challenge fallback
// back to Browser mode. Main-process code: never reads or handles cookies or tokens.

const { cleanLogin } = require('../planner');
const { createOriginHost } = require('./origin-host');
const {
  buildTwitchWorkerBootstrapScript,
  buildTwitchWorkerSyncScript,
  buildTwitchWorkerClaimScript,
} = require('./twitch-worker');
const {
  buildKickWorkerBootstrapScript,
  buildKickWorkerSyncScript,
  buildKickWorkerClaimScript,
} = require('./kick-worker');

const DEFAULT_WORKER_BUILDERS = Object.freeze({
  twitch: Object.freeze({
    buildWorkerBootstrapScript: buildTwitchWorkerBootstrapScript,
    buildWorkerSyncScript: buildTwitchWorkerSyncScript,
    buildWorkerClaimScript: buildTwitchWorkerClaimScript,
  }),
  kick: Object.freeze({
    buildWorkerBootstrapScript: buildKickWorkerBootstrapScript,
    buildWorkerSyncScript: buildKickWorkerSyncScript,
    buildWorkerClaimScript: buildKickWorkerClaimScript,
  }),
});

const STALL_GRACE_MS = 75_000;
const MAX_TRACKED_CLAIMS = 24;

function createLiteScheduler({
  BrowserWindow,
  prepareSession,
  broker = null,
  history = null,
  workerBuilders = DEFAULT_WORKER_BUILDERS,
  createHost = createOriginHost,
  nextStreamId = (() => {
    let id = 10_000;
    return () => id++;
  })(),
  onBalance = () => {},
  onWatchTime = () => {},
  onChest = () => {},
  onFallback = () => {},
  onNotLive = () => {},
  onLog = () => {},
  onChange = () => {},
  notLiveCooldownMs = 15 * 60_000,
  chestDebounceMs = 15_000,
  tickCapMs = 60_000,
  logger = console,
  now = () => Date.now(),
}) {
  const entries = new Map();
  let disposed = false;

  function keyFor(slotId, platform) {
    return `${slotId}:${platform}`;
  }

  function entryFor(slotId, platform, { create = false } = {}) {
    const key = keyFor(slotId, platform);
    let entry = entries.get(key);
    if (!entry && create) {
      entry = {
        key,
        slotId,
        platform,
        host: null,
        streams: [],
        forcePollNext: true,
        syncInFlight: false,
      };
      entries.set(key, entry);
    }
    return entry || null;
  }

  function accrueWatchTime(vStream, t = now()) {
    if (!vStream.playing || !vStream.accruedAt) {
      vStream.accruedAt = null;
      return;
    }
    const delta = Math.max(0, Math.min(t - vStream.accruedAt, tickCapMs));
    vStream.accruedAt = t;
    if (delta > 0) {
      onWatchTime(vStream.slotId, vStream.platform, delta);
    }
  }

  function createVirtualStream(slotId, platform, index, channel, t) {
    return {
      id: nextStreamId(),
      mode: 'lite',
      slotId,
      platform,
      index,
      login: channel.login,
      name: channel.name || channel.login,
      status: 'loading',
      loadedAt: t,
      watchStartedAt: t,
      accruedAt: null,
      playing: false,
      quality: null,
      rendition: null,
      qualityGuard: false,
      live: null,
      loggedIn: null,
      balance: null,
      balanceAt: 0,
      rewards: null,
      earned: 0,
      chests: 0,
      heartbeats: 0,
      lastHeartbeatAt: 0,
      lastChestClickAt: 0,
      claimedIds: new Set(),
      lastError: null,
    };
  }

  function ensureHost(entry) {
    if (entry.host) return entry.host;
    const builders = workerBuilders[entry.platform] || DEFAULT_WORKER_BUILDERS[entry.platform];
    if (!builders) {
      throw new Error(`No lite worker builders configured for platform: ${entry.platform}`);
    }
    entry.host = createHost({
      BrowserWindow,
      slotId: entry.slotId,
      platform: entry.platform,
      prepareSession,
      buildWorkerBootstrapScript: builders.buildWorkerBootstrapScript,
      buildWorkerSyncScript: builders.buildWorkerSyncScript,
      buildWorkerClaimScript: builders.buildWorkerClaimScript,
      logger,
      now,
      onCrash: ({ permanent }) => {
        if (disposed || !permanent) return;
        stopWatcher(entry.slotId, entry.platform);
        onFallback(entry.slotId, entry.platform, 'worker-crashed');
      },
    });
    entry.forcePollNext = true;
    return entry.host;
  }

  function destroyHost(entry) {
    if (!entry?.host) return;
    const host = entry.host;
    entry.host = null;
    try {
      host.destroy();
    } catch {}
  }

  function stopWatcher(slotId, platform, { logStops = false, stopReason = () => 'limit' } = {}) {
    const entry = entryFor(slotId, platform);
    if (!entry) return;
    const t = now();
    for (const vStream of entry.streams) {
      accrueWatchTime(vStream, t);
      if (logStops) {
        onLog(slotId, platform, 'info', 'watch-stop', {
          channel: vStream.name,
          reason: stopReason(vStream),
        });
      }
    }
    entry.streams = [];
    destroyHost(entry);
  }

  function reloadWatcher(slotId, platform) {
    const entry = entryFor(slotId, platform);
    if (!entry) return;
    entry.forcePollNext = true;
    if (entry.host) {
      entry.host.reload().catch((error) => {
        logger.warn?.(`[LiteScheduler] ${slotId}/${platform} reload failed:`, error);
      });
    }
  }

  function applyBalanceUpdate(vStream, nextBalance, at) {
    if (!Number.isFinite(nextBalance) || vStream.loggedIn === false) return;
    const rounded = Math.round(nextBalance);
    const prev = vStream.balance;
    let gained = 0;
    if (Number.isFinite(prev) && rounded > prev) {
      const delta = rounded - prev;
      if (delta <= 600) {
        gained = delta;
        vStream.earned += delta;
      }
    }
    vStream.balance = rounded;
    vStream.balanceAt = at;
    onBalance(vStream.slotId, vStream.platform, vStream.login, rounded, at, gained);
  }

  function rememberClaimId(vStream, claimId) {
    vStream.claimedIds.add(claimId);
    if (vStream.claimedIds.size > MAX_TRACKED_CLAIMS) {
      const oldest = vStream.claimedIds.values().next().value;
      if (oldest !== undefined) vStream.claimedIds.delete(oldest);
    }
  }

  async function handleAvailableChest(entry, host, vStream, ch, claimId, t) {
    if (!claimId || vStream.claimedIds.has(claimId)) return;
    if (t - (vStream.lastChestClickAt || 0) < chestDebounceMs) return;

    rememberClaimId(vStream, claimId);
    vStream.lastChestClickAt = t;

    let claimRes;
    try {
      claimRes = await host.claimChest({
        login: vStream.login,
        channelId: ch?.channelId || null,
        claimId,
      });
    } catch (error) {
      vStream.lastError = error?.message || 'claim-error';
      return;
    }

    if (disposed || entry.host !== host) return;

    if (claimRes?.ok) {
      const claimAt = now();
      vStream.chests += 1;
      if (Number.isFinite(claimRes.balance)) {
        applyBalanceUpdate(vStream, claimRes.balance, claimAt);
      }
      onChest(entry.slotId, entry.platform, vStream.name);
      return;
    }

    if (claimRes?.gated && broker) {
      onLog(entry.slotId, entry.platform, 'info', 'broker-chest', { channel: vStream.name });
      const targetLogin = vStream.login;
      const targetName = vStream.name;
      void broker.claimChest({
        slotId: entry.slotId,
        platform: entry.platform,
        login: targetLogin,
        name: targetName,
      }).then((brokerRes) => {
        if (disposed) return;
        const currentEntry = entryFor(entry.slotId, entry.platform);
        const currentStream = currentEntry?.streams.find((s) => s.login === targetLogin);
        if (brokerRes?.ok) {
          const settledAt = now();
          if (currentStream) {
            currentStream.chests += 1;
            if (Number.isFinite(brokerRes.balance)) {
              applyBalanceUpdate(currentStream, brokerRes.balance, settledAt);
            }
          }
          onChest(entry.slotId, entry.platform, targetName);
          onChange();
        }
      }).catch((error) => {
        logger.warn?.(`[LiteScheduler] Broker chest claim failed on ${targetLogin}:`, error);
      });
    }
  }

  function reconcileDesiredStreams(entry, info, desiredLogins, liveLoginsSet, t) {
    const byLogin = new Map((info?.channels || []).map((ch) => [ch.login, ch]));
    const stopReason = (vStream) => (liveLoginsSet.has(vStream.login) ? 'limit' : 'offline');

    if (!desiredLogins.length) {
      for (const vStream of entry.streams) {
        accrueWatchTime(vStream, t);
        onLog(entry.slotId, entry.platform, 'info', 'watch-stop', {
          channel: vStream.name,
          reason: stopReason(vStream),
        });
      }
      entry.streams = [];
      destroyHost(entry);
      return [];
    }

    const desiredSet = new Set(desiredLogins);
    const keptByLogin = new Map();
    for (const vStream of entry.streams) {
      if (desiredSet.has(vStream.login) && !keptByLogin.has(vStream.login)) {
        const ch = byLogin.get(vStream.login);
        if (ch?.name) vStream.name = ch.name;
        keptByLogin.set(vStream.login, vStream);
      } else {
        accrueWatchTime(vStream, t);
        onLog(entry.slotId, entry.platform, 'info', 'watch-stop', {
          channel: vStream.name,
          reason: stopReason(vStream),
        });
      }
    }

    const ordered = [];
    for (const login of desiredLogins) {
      let vStream = keptByLogin.get(login);
      if (!vStream) {
        const ch = byLogin.get(login) || { login, name: login };
        vStream = createVirtualStream(entry.slotId, entry.platform, ordered.length, ch, t);
        onLog(entry.slotId, entry.platform, 'info', 'watch-start', { channel: vStream.name });
      } else {
        vStream.index = ordered.length;
      }
      ordered.push(vStream);
    }

    entry.streams = ordered;
    return ordered;
  }

  async function syncWatcher({
    slotId,
    platform,
    info,
    desiredLogins,
    eligibleLogins = [],
    pollNow = false,
  }) {
    if (disposed) return [];
    const entry = entryFor(slotId, platform, { create: true });
    const t = now();
    const cleanDesired = [...new Set((desiredLogins || []).map(cleanLogin).filter(Boolean))];
    const cleanEligible = [...new Set((eligibleLogins || []).map(cleanLogin).filter(Boolean))];
    const liveLoginsSet = new Set(cleanEligible);

    const activeStreams = reconcileDesiredStreams(entry, info, cleanDesired, liveLoginsSet, t);
    if (!activeStreams.length) {
      return [];
    }

    if (entry.syncInFlight) {
      return entry.streams;
    }

    entry.syncInFlight = true;
    try {
      const host = ensureHost(entry);
      const shouldForcePoll = Boolean(pollNow || entry.forcePollNext);
      entry.forcePollNext = false;

      const checkLogins = cleanEligible
        .filter((login) => !cleanDesired.includes(login))
        .slice(0, 6);

      let envelope;
      try {
        envelope = await host.sync({
          channels: cleanDesired,
          checkLogins,
          pollNow: shouldForcePoll,
        });
      } catch (error) {
        const errMsg = error?.message || String(error);
        for (const vStream of entry.streams) {
          accrueWatchTime(vStream, now());
          vStream.playing = false;
          vStream.accruedAt = null;
          vStream.status = 'error';
          vStream.lastError = errMsg;
        }
        return entry.streams;
      }

      if (disposed || entry.host !== host) return entry.streams;

      const syncAt = now();
      const hasChallenge = envelope.challenged || envelope.events.some((ev) => ev.kind === 'challenge');
      if (hasChallenge) {
        stopWatcher(slotId, platform);
        onFallback(slotId, platform, 'challenge');
        return [];
      }

      const byLogin = new Map((info?.channels || []).map((ch) => [ch.login, ch]));
      const claimEventsByChannel = new Map();
      const balanceEventsByChannel = new Map();
      for (const ev of envelope.events) {
        if (ev.kind === 'worker-warn' && ev.detail) {
          logger.info?.(`[LiteScheduler] ${slotId}/${platform}${ev.channel ? `/${ev.channel}` : ''}: ${ev.detail}`);
          continue;
        }
        if (!ev.channel) continue;
        if (ev.kind === 'claim-available' && ev.claimId) {
          claimEventsByChannel.set(ev.channel, ev.claimId);
        } else if (ev.kind === 'points-earned' && Number.isFinite(ev.balance)) {
          balanceEventsByChannel.set(ev.channel, ev.balance);
        }
      }

      // Mark any candidate channel that the platform itself confirmed offline so pickChannels
      // skips it immediately instead of trusting the stale game list.
      for (const [slug, ch] of Object.entries(envelope.channels)) {
        if (ch.live === false && !cleanDesired.includes(slug)) {
          const chMeta = byLogin.get(slug);
          onNotLive(slotId, platform, slug, chMeta?.name || slug, syncAt + notLiveCooldownMs, { quiet: true });
        }
      }

      for (const vStream of entry.streams) {
        const ch = envelope.channels[vStream.login] || null;
        if (typeof envelope.loggedIn === 'boolean') {
          vStream.loggedIn = envelope.loggedIn;
        }

        if (vStream.loggedIn === false) {
          accrueWatchTime(vStream, syncAt);
          vStream.playing = false;
          vStream.accruedAt = null;
          vStream.status = 'signed-out';
          continue;
        }

        const latestBalance = Number.isFinite(ch?.balance)
          ? ch.balance
          : (balanceEventsByChannel.has(vStream.login) ? balanceEventsByChannel.get(vStream.login) : null);
        if (Number.isFinite(latestBalance)) {
          applyBalanceUpdate(vStream, latestBalance, ch?.balanceAt || syncAt);
        }
        if (Array.isArray(ch?.rewards)) {
          vStream.rewards = ch.rewards;
        }

        if (ch?.live === false) {
          accrueWatchTime(vStream, syncAt);
          vStream.playing = false;
          vStream.accruedAt = null;
          vStream.live = false;
          vStream.status = 'offline';
          onNotLive(slotId, platform, vStream.login, vStream.name, syncAt + notLiveCooldownMs, { quiet: false });
          continue;
        }

        if (ch?.live === true && ch?.watching === true) {
          vStream.live = true;
          vStream.heartbeats = ch.heartbeats || 0;
          vStream.lastHeartbeatAt = ch.lastHeartbeatAt || 0;
          vStream.lastError = ch.error || null;
          if (!vStream.playing) {
            vStream.playing = true;
            vStream.watchStartedAt = syncAt;
            vStream.accruedAt = syncAt;
          } else {
            accrueWatchTime(vStream, syncAt);
          }
          vStream.status = 'watching';
          const diagKey = `${vStream.status}|${vStream.heartbeats === 0 ? 0 : (vStream.heartbeats === 1 ? 1 : 2)}|${vStream.balance ?? 'n'}|${vStream.lastError || ''}`;
          if (vStream._diagKey !== diagKey) {
            vStream._diagKey = diagKey;
            logger.info?.(
              `[LiteScheduler] ${slotId}/${platform}/${vStream.login}: watching hb=${vStream.heartbeats} bal=${vStream.balance ?? '-'} err=${vStream.lastError || 'none'}`,
            );
          }

          if (platform === 'twitch') {
            const claimId = ch.availableClaimId || claimEventsByChannel.get(vStream.login) || null;
            if (claimId) {
              await handleAvailableChest(entry, host, vStream, ch, claimId, syncAt);
            }
          }
        } else if (ch?.live === true) {
          vStream.live = true;
          vStream.heartbeats = ch.heartbeats || 0;
          vStream.lastHeartbeatAt = ch.lastHeartbeatAt || 0;
          vStream.lastError = ch.error || null;
          accrueWatchTime(vStream, syncAt);
          vStream.playing = false;
          vStream.accruedAt = null;
          vStream.status = syncAt - vStream.loadedAt < STALL_GRACE_MS ? 'loading' : 'stalled';
        } else {
          vStream.live = null;
          vStream.lastError = ch?.error || envelope.detail || null;
          if (syncAt - vStream.loadedAt < STALL_GRACE_MS) {
            vStream.status = 'loading';
          } else {
            accrueWatchTime(vStream, syncAt);
            vStream.playing = false;
            vStream.accruedAt = null;
            vStream.status = 'stalled';
          }
        }
      }

      if (
        history &&
        entry.streams.length > 0 &&
        history.shouldTriggerRateDropFallback(
          slotId,
          platform,
          entry.streams.map((s) => ({
            login: s.login,
            live: s.live,
            watchingSince: s.playing ? s.watchStartedAt : (s.live === true ? s.loadedAt : null),
          })),
          { now: syncAt },
        )
      ) {
        stopWatcher(slotId, platform);
        onFallback(slotId, platform, 'rate-drop');
        return [];
      }

      return entry.streams;
    } finally {
      entry.syncInFlight = false;
    }
  }

  function getStreams(slotId, platform) {
    return entryFor(slotId, platform)?.streams ?? [];
  }

  function listWebContents() {
    const out = [];
    for (const entry of entries.values()) {
      const wc = entry.host?.getWebContents?.();
      if (wc) {
        out.push({
          slotId: entry.slotId,
          platform: entry.platform,
          webContents: wc,
          lite: true,
        });
      }
    }
    return out;
  }

  function stopAll() {
    for (const entry of entries.values()) {
      stopWatcher(entry.slotId, entry.platform);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopAll();
    entries.clear();
  }

  return {
    syncWatcher,
    stopWatcher,
    reloadWatcher,
    getStreams,
    listWebContents,
    stopAll,
    dispose,
  };
}

module.exports = {
  DEFAULT_WORKER_BUILDERS,
  createLiteScheduler,
};
