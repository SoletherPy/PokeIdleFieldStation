'use strict';

// On-demand full-page broker for channel-point redemptions and integrity-gated bonus chests.
// Serializes transient full-page BrowserWindows per account slot (at most 1 open per slot across
// Twitch and Kick), enforces a hard open-time cap (<= 45 s) plus inter-window cooldown, and
// deduplicates concurrent chest claims for the same channel.

const { cleanLogin } = require('../planner');

const CHEST_FIND_TIMEOUT_MS = 20_000;
const CHEST_POST_CLICK_WAIT_MS = 1_200;

function extractStreamWebContents(stream) {
  if (!stream || typeof stream !== 'object') return null;
  const wc = stream.wc || stream.webContents || stream.win?.webContents || null;
  if (!wc || wc.isDestroyed?.()) return null;
  return wc;
}

function createTaskHandle(slotId) {
  const listeners = new Set();
  const handle = {
    slotId,
    cancelled: false,
    reason: 'cancelled',
    onCancel(fn) {
      if (handle.cancelled) {
        fn();
        return () => {};
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    cancel(reason = 'cancelled') {
      if (handle.cancelled) return;
      handle.cancelled = true;
      handle.reason = reason;
      for (const fn of [...listeners]) {
        listeners.delete(fn);
        try {
          fn();
        } catch {}
      }
    },
  };
  return handle;
}

function waitMs(ms, task) {
  const duration = Math.max(0, Math.round(Number(ms) || 0));
  if (duration <= 0 || task?.cancelled) return Promise.resolve();
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      resolve();
    }, duration);
    if (task) {
      unsubscribe = task.onCancel(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

function raceWithDeadline(promise, timeoutMs, task) {
  const budget = Math.max(0, Math.round(Number(timeoutMs) || 0));
  if (task?.cancelled) {
    return Promise.resolve({ __aborted: task.reason });
  }
  if (budget <= 0) {
    return Promise.resolve({ __timedOut: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve({ __timedOut: true });
    }, budget);

    if (task) {
      unsubscribe = task.onCancel(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ __aborted: task.reason });
      });
    }

    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        reject(error);
      },
    );
  });
}

function clickGates(stream, probe, clickPoint) {
  const clicks = Array.isArray(probe?.clicks) ? probe.clicks : [];
  let clicked = 0;
  for (const click of clicks) {
    if (click && (click.reason === 'gate' || click.reason === 'consent')) {
      clickPoint(stream, click);
      clicked += 1;
    }
  }
  return clicked;
}

const MAX_POPUP_DISMISS_ROUNDS = 2;
const POPUP_DISMISS_WAIT_MS = 600;
const ACTIONABLE_POPUP_TYPES = new Set(['cookie-consent', 'security-challenge', 'welcome']);

function dismissBlockingPopups(stream, probe, clickPoint) {
  const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
  let dismissed = 0;
  let actionRequired = null;
  for (const popup of popups) {
    if (!popup.safeToDismiss) {
      actionRequired = popup;
      break;
    }
    const candidates = Array.isArray(popup.dismissCandidates) ? popup.dismissCandidates : [];
    for (const point of candidates) {
      if (point && typeof point.x === 'number' && typeof point.y === 'number') {
        clickPoint(stream, point);
        dismissed += 1;
        break;
      }
    }
  }
  return { dismissed, actionRequired };
}

function createRedemptionBroker({
  openChannelWindow,
  probeChannelWindow,
  runRedeemSteps,
  destroyChannelWindow,
  clickPoint = () => {},
  logger = console,
  now = () => Date.now(),
  maxOpenMs = 45_000,
  pollIntervalMs = 1_200,
  readinessTimeoutMs = 18_000,
  cooldownMs = 2_500,
}) {
  if (typeof openChannelWindow !== 'function') {
    throw new Error('RedemptionBroker requires openChannelWindow');
  }
  if (typeof probeChannelWindow !== 'function') {
    throw new Error('RedemptionBroker requires probeChannelWindow');
  }
  if (typeof runRedeemSteps !== 'function') {
    throw new Error('RedemptionBroker requires runRedeemSteps');
  }
  if (typeof destroyChannelWindow !== 'function') {
    throw new Error('RedemptionBroker requires destroyChannelWindow');
  }

  let disposed = false;
  const tailBySlot = new Map();
  const tasksBySlot = new Map();
  const activeBySlot = new Map();
  const lastClosedBySlot = new Map();
  const inFlightClaims = new Map();
  const popupStatsBySlot = new Map();

  function recordPopupEvent(slotId, eventType, description) {
    const stats = popupStatsBySlot.get(slotId) || {
      autoDismissed: 0,
      actionRequired: 0,
      lastPopupDescription: null,
    };
    if (eventType === 'auto-dismissed') stats.autoDismissed += 1;
    else if (eventType === 'action-required') stats.actionRequired += 1;
    if (description) stats.lastPopupDescription = description.slice(0, 160);
    popupStatsBySlot.set(slotId, stats);
  }

  function trackSlotTask(slotId, task) {
    let set = tasksBySlot.get(slotId);
    if (!set) {
      set = new Set();
      tasksBySlot.set(slotId, set);
    }
    set.add(task);
    return () => {
      const current = tasksBySlot.get(slotId);
      if (!current) return;
      current.delete(task);
      if (current.size === 0) tasksBySlot.delete(slotId);
    };
  }

  async function waitSlotCooldown(slotId, task) {
    const lastClose = lastClosedBySlot.get(slotId);
    if (!lastClose || cooldownMs <= 0 || task.cancelled) return;
    const elapsedSinceClose = Math.max(
      now() - lastClose.logicalAt,
      Date.now() - lastClose.wallAt,
    );
    const remainingCooldown = cooldownMs - elapsedSinceClose;
    if (remainingCooldown > 0) {
      await waitMs(remainingCooldown, task);
    }
  }

  function enqueueForSlot(slotId, workFn) {
    if (disposed) {
      return Promise.resolve({ ok: false, detail: 'disposed' });
    }
    const task = createTaskHandle(slotId);
    const untrack = trackSlotTask(slotId, task);
    const prev = tailBySlot.get(slotId) || Promise.resolve();

    const run = async () => {
      if (disposed || task.cancelled) {
        return { ok: false, detail: disposed ? 'disposed' : task.reason };
      }
      await waitSlotCooldown(slotId, task);
      if (disposed || task.cancelled) {
        return { ok: false, detail: disposed ? 'disposed' : task.reason };
      }
      return workFn(task);
    };

    const current = prev.then(run, run).finally(() => {
      untrack();
      if (tailBySlot.get(slotId) === current) {
        tailBySlot.delete(slotId);
      }
    });
    tailBySlot.set(slotId, current);
    return current;
  }

  async function withTransientStream({ slotId, platform, login, name }, task, runner) {
    const cleanSlug = cleanLogin(login);
    const displayName = (typeof name === 'string' && name.trim()) ? name.trim() : cleanSlug;
    if (!cleanSlug) {
      return { ok: false, detail: 'invalid-channel' };
    }

    const startLogical = now();
    const startWall = Date.now();
    const elapsed = () => Math.max(now() - startLogical, Date.now() - startWall);
    const remaining = () => Math.max(0, maxOpenMs - elapsed());

    let stream = null;
    try {
      const opened = await raceWithDeadline(
        openChannelWindow({
          slotId,
          platform,
          channel: { login: cleanSlug, name: displayName },
        }),
        maxOpenMs,
        task,
      );
      if (opened && opened.__aborted) {
        return { ok: false, detail: opened.__aborted };
      }
      if (opened && opened.__timedOut) {
        return { ok: false, detail: 'timeout' };
      }
      stream = opened;
      if (!stream) {
        return { ok: false, detail: 'window-open-failed' };
      }
      if (task.cancelled || disposed) {
        return { ok: false, detail: disposed ? 'disposed' : task.reason };
      }

      activeBySlot.set(slotId, {
        slotId,
        platform,
        login: cleanSlug,
        stream,
      });

      return await runner({ stream, elapsed, remaining });
    } catch (error) {
      logger.warn?.(`[RedemptionBroker] ${slotId}/${platform}/${cleanSlug} failed:`, error);
      return { ok: false, detail: error?.message || 'broker-error' };
    } finally {
      activeBySlot.delete(slotId);
      if (stream) {
        try {
          await destroyChannelWindow(stream);
        } catch (error) {
          logger.warn?.(`[RedemptionBroker] Failed to destroy window for ${slotId}/${platform}:`, error);
        }
        lastClosedBySlot.set(slotId, {
          logicalAt: now(),
          wallAt: Date.now(),
        });
      }
    }
  }

  function redeem({ slotId, platform, login, name, plan, onConfirmClick = null }) {
    if (!slotId || !platform || !plan) {
      return Promise.resolve({ ok: false, detail: 'invalid-redeem-request' });
    }
    const targetLogin = login || plan.login;
    const targetName = name || plan.channel || targetLogin;

    return enqueueForSlot(slotId, (task) => (
      withTransientStream({ slotId, platform, login: targetLogin, name: targetName }, task, async ({
        stream,
        elapsed,
        remaining,
      }) => {
        const readinessBudget = Math.min(readinessTimeoutMs, maxOpenMs);
        let gateRounds = 0;
        let popupDismissRounds = 0;

        while (!task.cancelled && !disposed) {
          const budgetLeft = remaining();
          if (budgetLeft <= 0) {
            return { ok: false, detail: 'timeout' };
          }
          const probe = await raceWithDeadline(probeChannelWindow(stream), budgetLeft, task);
          if (probe && probe.__aborted) return { ok: false, detail: probe.__aborted };
          if (probe && probe.__timedOut) return { ok: false, detail: 'timeout' };

          if (probe?.loggedIn === false) {
            return { ok: false, detail: 'signed-out' };
          }

          // Detect and handle blocking popups before attempting redemption.
          const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
          const hasBlockingPopups = popups.length > 0;
          if (hasBlockingPopups) {
            const { dismissed, actionRequired } = dismissBlockingPopups(stream, probe, clickPoint);
            if (dismissed > 0) {
              recordPopupEvent(slotId, 'auto-dismissed',
                actionRequired?.description || `Dismissed ${dismissed} popup(s)`);
              logger.info?.(
                `[RedemptionBroker] ${slotId}/${platform} auto-dismissed ${dismissed} popup(s)`,
              );
            }
            if (actionRequired) {
              break;
            }
            popupDismissRounds += 1;
            if (popupDismissRounds >= MAX_POPUP_DISMISS_ROUNDS) {
              break;
            }
            // Wait for the popup to close and page to settle before re-probing.
            await waitMs(POPUP_DISMISS_WAIT_MS, task);
            continue;
          }

          const clickedGates = gateRounds < 2 ? clickGates(stream, probe, clickPoint) : 0;
          if (clickedGates > 0) gateRounds += 1;

          // Wait for the clickable channel points button to mount, not only the navbar user
          // menu: Twitch mounts user-menu-toggle seconds before community-points-summary, and
          // Kick mounts chat-input before channel-points-button finishes loading.
          const authOrBalanceReady = probe?.loggedIn === true || Number.isFinite(probe?.balance);
          const pointsReady = probe?.hasPointsButton === true
            ? authOrBalanceReady
            : (probe?.hasPointsButton === undefined && Number.isFinite(probe?.balance));
          if (pointsReady && clickedGates === 0) {
            break;
          }
          const readinessLeft = readinessBudget - elapsed();
          if (readinessLeft <= 0) {
            break;
          }
          const sleepFor = Math.min(pollIntervalMs, readinessLeft, remaining());
          if (sleepFor <= 0) break;
          await waitMs(sleepFor, task);
        }

        if (task.cancelled || disposed) {
          return { ok: false, detail: disposed ? 'disposed' : task.reason };
        }
        const redeemBudget = remaining();
        if (redeemBudget <= 0) {
          return { ok: false, detail: 'timeout' };
        }

        const outcome = await raceWithDeadline(
          runRedeemSteps(stream, plan, onConfirmClick),
          redeemBudget,
          task,
        );
        if (outcome && outcome.__aborted) return { ok: false, detail: outcome.__aborted };
        if (outcome && outcome.__timedOut) return { ok: false, detail: 'timeout' };
        if (!outcome || typeof outcome !== 'object') {
          return { ok: false, detail: 'no-redeem-result' };
        }
        const normalizedOutcome = { ...outcome, ok: Boolean(outcome.ok) };
        if (
          !normalizedOutcome.ok &&
          normalizedOutcome.detail === 'rewards-panel-missing'
        ) {
          const finalProbe = await raceWithDeadline(probeChannelWindow(stream), remaining(), task);
          const finalPopups = Array.isArray(finalProbe?.blockingPopups) ? finalProbe.blockingPopups : [];
          const blocker = finalPopups.find((popup) => (
            popup &&
            ACTIONABLE_POPUP_TYPES.has(popup.type) &&
            typeof popup.description === 'string'
          ));
          if (blocker) {
            recordPopupEvent(slotId, 'action-required', blocker.description);
            logger.warn?.(
              `[RedemptionBroker] ${slotId}/${platform} action required: ${blocker.description}`,
            );
            return {
              ...normalizedOutcome,
              detail: 'popup-action-required',
              popupType: blocker.type || 'unknown',
              popupDescription: blocker.description,
              popupAutoDismissed: popupDismissRounds,
            };
          }
        }
        return normalizedOutcome;
      })
    ));
  }

  function claimChest({ slotId, platform, login, name }) {
    const cleanSlug = cleanLogin(login);
    if (!slotId || !platform || !cleanSlug) {
      return Promise.resolve({ ok: false, detail: 'invalid-claim-request' });
    }
    if (disposed) {
      return Promise.resolve({ ok: false, detail: 'disposed' });
    }

    const dedupeKey = `${slotId}:${platform}:${cleanSlug}`;
    const existing = inFlightClaims.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const claimPromise = enqueueForSlot(slotId, (task) => (
      withTransientStream({ slotId, platform, login: cleanSlug, name }, task, async ({
        stream,
        elapsed,
        remaining,
      }) => {
        const chestBudget = Math.min(CHEST_FIND_TIMEOUT_MS, maxOpenMs);
        let popupDismissRounds = 0;

        while (!task.cancelled && !disposed) {
          const budgetLeft = Math.min(chestBudget - elapsed(), remaining());
          if (budgetLeft <= 0) break;

          const probe = await raceWithDeadline(probeChannelWindow(stream), budgetLeft, task);
          if (probe && probe.__aborted) return { ok: false, detail: probe.__aborted };
          if (probe && probe.__timedOut) break;

          // Detect and handle blocking popups before looking for the chest.
          const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
          if (popups.length > 0) {
            const { dismissed, actionRequired } = dismissBlockingPopups(stream, probe, clickPoint);
            if (dismissed > 0) {
              recordPopupEvent(slotId, 'auto-dismissed',
                actionRequired?.description || `Dismissed ${dismissed} popup(s)`);
              logger.info?.(
                `[RedemptionBroker] ${slotId}/${platform} auto-dismissed ${dismissed} popup(s)`,
              );
            }
            if (actionRequired) {
              popupDismissRounds = MAX_POPUP_DISMISS_ROUNDS;
            }
            if (dismissed > 0 && popupDismissRounds < MAX_POPUP_DISMISS_ROUNDS) {
              popupDismissRounds += 1;
              await waitMs(POPUP_DISMISS_WAIT_MS, task);
              continue;
            }
          }

          clickGates(stream, probe, clickPoint);

          const clicks = Array.isArray(probe?.clicks) ? probe.clicks : [];
          const chestClick = clicks.find((c) => c && c.reason === 'chest');
          if (chestClick) {
            clickPoint(stream, chestClick);
            const finalProbeReserveMs = Math.min(250, Math.max(25, Math.floor(maxOpenMs * 0.2)));
            const settleMs = Math.min(
              CHEST_POST_CLICK_WAIT_MS,
              Math.max(0, remaining() - finalProbeReserveMs),
            );
            if (settleMs > 0) {
              await waitMs(settleMs, task);
            }
            if (task.cancelled || disposed) {
              return { ok: false, detail: disposed ? 'disposed' : task.reason };
            }
            let updatedBalance = Number.isFinite(probe?.balance) ? Math.round(probe.balance) : null;
            const finalBudget = Math.max(finalProbeReserveMs, remaining());
            const finalProbe = await raceWithDeadline(probeChannelWindow(stream), finalBudget, task);
            if (finalProbe && !finalProbe.__aborted && !finalProbe.__timedOut && Number.isFinite(finalProbe.balance)) {
              updatedBalance = Math.round(finalProbe.balance);
            }
            return { ok: true, balance: updatedBalance };
          }

          if (probe?.loggedIn === false) {
            return { ok: false, detail: 'signed-out' };
          }

          const nextWait = Math.min(pollIntervalMs, chestBudget - elapsed(), remaining());
          if (nextWait <= 0) break;
          await waitMs(nextWait, task);
        }

        if (task.cancelled || disposed) {
          return { ok: false, detail: disposed ? 'disposed' : task.reason };
        }
        return { ok: false, detail: 'chest-not-found' };
      })
    )).finally(() => {
      if (inFlightClaims.get(dedupeKey) === claimPromise) {
        inFlightClaims.delete(dedupeKey);
      }
    });

    inFlightClaims.set(dedupeKey, claimPromise);
    return claimPromise;
  }

  function listWebContents() {
    const entries = [];
    for (const entry of activeBySlot.values()) {
      const wc = extractStreamWebContents(entry.stream);
      if (wc) {
        entries.push({
          slotId: entry.slotId,
          platform: entry.platform,
          login: entry.login,
          webContents: wc,
          broker: true,
        });
      }
    }
    return entries;
  }

  function isBusy(slotId) {
    if (slotId !== undefined) {
      return Boolean(activeBySlot.has(slotId) || (tasksBySlot.get(slotId)?.size > 0));
    }
    if (activeBySlot.size > 0) return true;
    for (const set of tasksBySlot.values()) {
      if (set.size > 0) return true;
    }
    return false;
  }

  function cancelSlot(slotId, reason = 'cancelled') {
    const tasks = tasksBySlot.get(slotId);
    if (tasks) {
      for (const task of [...tasks]) {
        task.cancel(reason);
      }
    }
    const prefix = `${slotId}:`;
    for (const key of [...inFlightClaims.keys()]) {
      if (key.startsWith(prefix)) {
        inFlightClaims.delete(key);
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const slotId of new Set([...tasksBySlot.keys(), ...activeBySlot.keys()])) {
      cancelSlot(slotId, 'disposed');
    }
    inFlightClaims.clear();
  }

  function getPopupStats(slotId) {
    if (slotId) {
      return popupStatsBySlot.get(slotId) || { autoDismissed: 0, actionRequired: 0, lastPopupDescription: null };
    }
    const total = { autoDismissed: 0, actionRequired: 0, lastPopupDescription: null };
    for (const stats of popupStatsBySlot.values()) {
      total.autoDismissed += stats.autoDismissed;
      total.actionRequired += stats.actionRequired;
      if (stats.lastPopupDescription && !total.lastPopupDescription) {
        total.lastPopupDescription = stats.lastPopupDescription;
      }
    }
    return total;
  }

  return {
    redeem,
    claimChest,
    listWebContents,
    isBusy,
    cancelSlot,
    dispose,
    getPopupStats,
  };
}

module.exports = {
  createRedemptionBroker,
  dismissBlockingPopups,
};
