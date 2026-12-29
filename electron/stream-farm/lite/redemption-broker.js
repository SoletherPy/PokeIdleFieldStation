'use strict';

// On-demand full-page broker for channel-point redemptions and integrity-gated bonus chests.
// Serializes transient full-page BrowserWindows per account slot (at most 1 open per slot across
// Twitch and Kick), coalesces compatible same-(slotId, platform, login) actions into a single
// open window within the hard open-time cap (<= 45 s), enforces inter-window cooldown between
// distinct opens, and deduplicates concurrent chest claims for the same channel.

const { cleanLogin } = require('../planner');

// Twitch brokerOnly windows block HLS segments, which defers community-points-summary
// mounting until after the player's ~9–11 s Error #2000 backoff (~15–22 s under multi-account
// load). Keep readiness/chest budgets generous inside maxOpenMs (45 s) so opener + redeem still
// have ~17–19 s of headroom.
const CHEST_FIND_TIMEOUT_MS = 28_000;
const CHEST_POST_CLICK_WAIT_MS = 1_200;
const DEFAULT_READINESS_TIMEOUT_MS = 26_000;
const DEFAULT_MIN_COALESCE_REMAINING_MS = 10_000;

const FATAL_BLOCKER_DETAILS = new Set([
  'popup-action-required',
  'signed-out',
  'not-logged-in',
]);

const STOP_COALESCING_DETAILS = new Set([
  ...FATAL_BLOCKER_DETAILS,
  'timeout',
  'disposed',
  'stopped',
  'hibernated',
  'cancelled',
  'stream-closed',
  'window-crashed',
]);

function extractStreamWebContents(stream) {
  if (!stream || typeof stream !== 'object') return null;
  const wc = stream.wc || stream.webContents || stream.win?.webContents || null;
  if (!wc || wc.isDestroyed?.()) return null;
  return wc;
}

function isStreamAlive(stream) {
  if (!stream || typeof stream !== 'object') return false;
  if (stream.status === 'crashed' || stream.status === 'closed') return false;
  if ('win' in stream && !stream.win) return false;
  if (stream.win?.isDestroyed?.() === true) return false;
  if (stream.wc?.isDestroyed?.() === true) return false;
  if (stream.webContents?.isDestroyed?.() === true) return false;
  return true;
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

function clickGateTargets(stream, probe, clickPoint) {
  const clicks = Array.isArray(probe?.clicks) ? probe.clicks : [];
  const clickedPoints = [];
  for (const click of clicks) {
    if (click && (click.reason === 'gate' || click.reason === 'consent')) {
      clickPoint(stream, click);
      clickedPoints.push(click);
    }
  }
  return clickedPoints;
}

const MAX_POPUP_DISMISS_ROUNDS = 2;
const POPUP_DISMISS_WAIT_MS = 600;
const ACTIONABLE_POPUP_TYPES = new Set(['cookie-consent', 'security-challenge', 'welcome']);
const POPUP_BLOCKED_DETAILS = new Set(['rewards-panel-missing', 'points-button-missing']);

function dismissBlockingPopups(stream, probe, clickPoint, skipPoints = []) {
  const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
  let dismissed = 0;
  let dismissedDescription = null;
  let actionRequired = null;
  const alreadyClicked = (pt) => Array.isArray(skipPoints)
    && skipPoints.some((other) => other && other.x === pt.x && other.y === pt.y);
  for (const popup of popups) {
    if (!popup || typeof popup !== 'object') continue;
    if (popup.safeToDismiss === false) {
      if (!actionRequired) actionRequired = popup;
      continue;
    }
    if (!popup.safeToDismiss) continue;
    const candidates = Array.isArray(popup.dismissCandidates) ? popup.dismissCandidates : [];
    for (const point of candidates) {
      if (point && typeof point.x === 'number' && typeof point.y === 'number') {
        if (alreadyClicked(point)) break;
        clickPoint(stream, point);
        dismissed += 1;
        if (!dismissedDescription && typeof popup.description === 'string' && popup.description.trim()) {
          dismissedDescription = popup.description.trim();
        }
        break;
      }
    }
  }
  return { dismissed, dismissedDescription, actionRequired };
}

function createRedemptionBroker({
  openChannelWindow,
  probeChannelWindow,
  runRedeemSteps,
  destroyChannelWindow,
  resetChannelState = null,
  clickPoint = () => {},
  logger = console,
  now = () => Date.now(),
  maxOpenMs = 45_000,
  minCoalesceRemainingMs,
  pollIntervalMs = 1_200,
  readinessTimeoutMs,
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

  const effectiveReadinessTimeoutMs = Number.isFinite(readinessTimeoutMs)
    ? Math.max(0, Math.round(readinessTimeoutMs))
    : Math.min(DEFAULT_READINESS_TIMEOUT_MS, Math.floor(maxOpenMs * 0.6));
  const effectiveMinCoalesceRemainingMs = Number.isFinite(minCoalesceRemainingMs)
    ? Math.max(0, Math.round(minCoalesceRemainingMs))
    : Math.min(DEFAULT_MIN_COALESCE_REMAINING_MS, Math.floor(maxOpenMs * 0.25));

  let disposed = false;
  const slotQueues = new Map();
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

  function getSlotState(slotId, { create = false } = {}) {
    let state = slotQueues.get(slotId);
    if (!state && create) {
      state = { queue: [], running: false };
      slotQueues.set(slotId, state);
    }
    return state || null;
  }

  function settleJob(job, outcome) {
    if (!job || job.settled) return;
    job.settled = true;
    job.untrack?.();
    job.resolve(outcome);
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

  function popNextJob(state) {
    while (state.queue.length > 0) {
      const job = state.queue.shift();
      if (!job || job.settled) continue;
      if (disposed || job.task.cancelled) {
        settleJob(job, { ok: false, detail: disposed ? 'disposed' : job.task.reason });
        continue;
      }
      return job;
    }
    return null;
  }

  function pullCompatibleJob(state, platform, login) {
    for (let i = 0; i < state.queue.length; i += 1) {
      const candidate = state.queue[i];
      if (!candidate || candidate.settled) {
        state.queue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (disposed || candidate.task.cancelled) {
        state.queue.splice(i, 1);
        i -= 1;
        settleJob(candidate, { ok: false, detail: disposed ? 'disposed' : candidate.task.reason });
        continue;
      }
      if (candidate.platform === platform && candidate.login === login) {
        state.queue.splice(i, 1);
        return candidate;
      }
    }
    return null;
  }

  function drainCompatibleQueuedJobs(state, platform, login) {
    const drained = [];
    for (let i = 0; i < state.queue.length; i += 1) {
      const candidate = state.queue[i];
      if (!candidate || candidate.settled) {
        state.queue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (candidate.platform === platform && candidate.login === login) {
        state.queue.splice(i, 1);
        i -= 1;
        drained.push(candidate);
      }
    }
    return drained;
  }

  async function executeRedeemOnStream(job, stream, { remaining }) {
    const { slotId, platform, plan, onConfirmClick, task } = job;
    const actionStartLogical = now();
    const actionStartWall = Date.now();
    const actionElapsed = () => Math.max(now() - actionStartLogical, Date.now() - actionStartWall);
    const readinessBudget = Math.min(effectiveReadinessTimeoutMs, maxOpenMs);
    let gateRounds = 0;
    let popupDismissRounds = 0;
    let unrecoverableBlocker = null;

    while (!task.cancelled && !disposed) {
      if (!isStreamAlive(stream)) {
        return { ok: false, detail: 'stream-closed' };
      }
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

      // Always allow mature/consent gate clicks and safe popup dismissal while waiting for
      // channel-points readiness. Never abort the 18s readiness loop for dismissible popups.
      const clickedGatePoints = gateRounds < 2 ? clickGateTargets(stream, probe, clickPoint) : [];
      const clickedGates = clickedGatePoints.length;
      if (clickedGates > 0) gateRounds += 1;

      const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
      let actionRequired = popups.find((popup) => popup && popup.safeToDismiss === false) || null;
      let dismissedSafePopups = 0;
      if (popups.length > 0 && popupDismissRounds < MAX_POPUP_DISMISS_ROUNDS) {
        const dismissRes = dismissBlockingPopups(stream, probe, clickPoint, clickedGatePoints);
        if (!actionRequired && dismissRes.actionRequired) {
          actionRequired = dismissRes.actionRequired;
        }
        if (dismissRes.dismissed > 0) {
          dismissedSafePopups = dismissRes.dismissed;
          popupDismissRounds += 1;
          recordPopupEvent(
            slotId,
            'auto-dismissed',
            dismissRes.dismissedDescription || `Dismissed ${dismissRes.dismissed} popup(s)`,
          );
          logger.info?.(
            `[RedemptionBroker] ${slotId}/${platform} auto-dismissed ${dismissRes.dismissed} popup(s)`,
          );
        }
      }

      // Wait for the clickable channel points button to mount, not only the navbar user
      // menu: Twitch mounts user-menu-toggle seconds before community-points-summary, and
      // Kick mounts chat-input before channel-points-button finishes loading.
      const authOrBalanceReady = probe?.loggedIn === true || Number.isFinite(probe?.balance);
      const pointsReady = probe?.hasPointsButton === true
        ? authOrBalanceReady
        : (probe?.hasPointsButton === undefined && Number.isFinite(probe?.balance));
      if (pointsReady && clickedGates === 0 && dismissedSafePopups === 0) {
        break;
      }

      // Only abort readiness early when a verified unrecoverable blocker prevents readiness.
      if (actionRequired && !pointsReady && clickedGates === 0 && dismissedSafePopups === 0) {
        unrecoverableBlocker = actionRequired;
        break;
      }

      const readinessLeft = Math.min(readinessBudget - actionElapsed(), remaining());
      if (readinessLeft <= 0) {
        if (actionRequired) unrecoverableBlocker = actionRequired;
        break;
      }
      const stepWait = dismissedSafePopups > 0
        ? Math.min(POPUP_DISMISS_WAIT_MS, pollIntervalMs)
        : pollIntervalMs;
      const sleepFor = Math.min(stepWait, readinessLeft, remaining());
      if (sleepFor <= 0) break;
      await waitMs(sleepFor, task);
    }

    if (task.cancelled || disposed) {
      return { ok: false, detail: disposed ? 'disposed' : task.reason };
    }
    if (!isStreamAlive(stream)) {
      return { ok: false, detail: 'stream-closed' };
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
      POPUP_BLOCKED_DETAILS.has(normalizedOutcome.detail)
    ) {
      let finalPopups = [];
      let finalProbeResolved = false;
      const finalBudget = remaining();
      if (finalBudget > 0 && !task.cancelled && !disposed && isStreamAlive(stream)) {
        const finalProbe = await raceWithDeadline(probeChannelWindow(stream), finalBudget, task);
        if (finalProbe && finalProbe.__aborted) return { ok: false, detail: finalProbe.__aborted };
        if (finalProbe && !finalProbe.__timedOut) {
          finalProbeResolved = true;
          finalPopups = Array.isArray(finalProbe.blockingPopups) ? finalProbe.blockingPopups : [];
        }
      }
      const isUnrecoverable = (popup) => Boolean(
        popup &&
        popup.safeToDismiss === false &&
        ACTIONABLE_POPUP_TYPES.has(popup.type),
      );
      const unrecoverable = finalPopups.find(isUnrecoverable)
        || (!finalProbeResolved && isUnrecoverable(unrecoverableBlocker) ? unrecoverableBlocker : null);
      const persistent = !unrecoverable &&
        normalizedOutcome.detail === 'rewards-panel-missing' &&
        Boolean(normalizedOutcome.occluder) &&
        popupDismissRounds >= MAX_POPUP_DISMISS_ROUNDS
        ? finalPopups.find((popup) => (
          popup &&
          popup.safeToDismiss === true &&
          ACTIONABLE_POPUP_TYPES.has(popup.type)
        )) || null
        : null;
      const blocker = unrecoverable || persistent;
      if (blocker) {
        const description = (typeof blocker.description === 'string' && blocker.description.trim())
          ? blocker.description.trim()
          : (blocker.type || 'security-challenge');
        recordPopupEvent(slotId, 'action-required', description);
        logger.warn?.(
          `[RedemptionBroker] ${slotId}/${platform} action required: ${description}`,
        );
        return {
          ...normalizedOutcome,
          detail: 'popup-action-required',
          popupType: blocker.type || 'security-challenge',
          popupDescription: description,
          popupAutoDismissed: popupDismissRounds,
        };
      }
    }
    return normalizedOutcome;
  }

  async function executeChestOnStream(job, stream, { remaining }) {
    const { slotId, platform, task } = job;
    const actionStartLogical = now();
    const actionStartWall = Date.now();
    const actionElapsed = () => Math.max(now() - actionStartLogical, Date.now() - actionStartWall);
    const chestBudget = Math.min(CHEST_FIND_TIMEOUT_MS, maxOpenMs);
    let popupDismissRounds = 0;

    while (!task.cancelled && !disposed) {
      if (!isStreamAlive(stream)) {
        return { ok: false, detail: 'stream-closed' };
      }
      const budgetLeft = Math.min(chestBudget - actionElapsed(), remaining());
      if (budgetLeft <= 0) break;

      const probe = await raceWithDeadline(probeChannelWindow(stream), budgetLeft, task);
      if (probe && probe.__aborted) return { ok: false, detail: probe.__aborted };
      if (probe && probe.__timedOut) break;

      if (probe?.loggedIn === false) {
        return { ok: false, detail: 'signed-out' };
      }

      // If the bonus chest is already visible and hit-testable, claim it immediately
      // without letting unrelated background popups delay or interfere.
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
        if (isStreamAlive(stream)) {
          const finalBudget = Math.max(finalProbeReserveMs, remaining());
          const finalProbe = await raceWithDeadline(probeChannelWindow(stream), finalBudget, task);
          if (finalProbe && !finalProbe.__aborted && !finalProbe.__timedOut && Number.isFinite(finalProbe.balance)) {
            updatedBalance = Math.round(finalProbe.balance);
          }
        }
        return { ok: true, balance: updatedBalance };
      }

      const clickedGatePoints = clickGateTargets(stream, probe, clickPoint);
      let dismissedSafePopups = 0;
      const popups = Array.isArray(probe?.blockingPopups) ? probe.blockingPopups : [];
      const actionRequired = popups.find((popup) => (
        popup &&
        popup.safeToDismiss === false &&
        ACTIONABLE_POPUP_TYPES.has(popup.type)
      )) || null;
      if (popups.length > 0 && popupDismissRounds < MAX_POPUP_DISMISS_ROUNDS) {
        const dismissRes = dismissBlockingPopups(stream, probe, clickPoint, clickedGatePoints);
        if (dismissRes.dismissed > 0) {
          dismissedSafePopups = dismissRes.dismissed;
          popupDismissRounds += 1;
          recordPopupEvent(
            slotId,
            'auto-dismissed',
            dismissRes.dismissedDescription || `Dismissed ${dismissRes.dismissed} popup(s)`,
          );
          logger.info?.(
            `[RedemptionBroker] ${slotId}/${platform} auto-dismissed ${dismissRes.dismissed} popup(s)`,
          );
        }
      }

      if (actionRequired && clickedGatePoints.length === 0 && dismissedSafePopups === 0) {
        const description = (typeof actionRequired.description === 'string' && actionRequired.description.trim())
          ? actionRequired.description.trim()
          : (actionRequired.type || 'security-challenge');
        recordPopupEvent(slotId, 'action-required', description);
        logger.warn?.(
          `[RedemptionBroker] ${slotId}/${platform} action required: ${description}`,
        );
        return {
          ok: false,
          detail: 'popup-action-required',
          popupType: actionRequired.type || 'security-challenge',
          popupDescription: description,
          popupAutoDismissed: popupDismissRounds,
        };
      }

      const stepWait = dismissedSafePopups > 0
        ? Math.min(POPUP_DISMISS_WAIT_MS, pollIntervalMs)
        : pollIntervalMs;
      const nextWait = Math.min(stepWait, chestBudget - actionElapsed(), remaining());
      if (nextWait <= 0) break;
      await waitMs(nextWait, task);
    }

    if (task.cancelled || disposed) {
      return { ok: false, detail: disposed ? 'disposed' : task.reason };
    }
    return { ok: false, detail: 'chest-not-found' };
  }

  async function runCoalescedWindowSession(slotId, state, firstJob) {
    const { platform, login: cleanSlug, name: displayName } = firstJob;
    const startLogical = now();
    const startWall = Date.now();
    const windowElapsed = () => Math.max(now() - startLogical, Date.now() - startWall);
    const remaining = () => Math.max(0, maxOpenMs - windowElapsed());

    let stream = null;
    let currentJob = firstJob;
    const deferredSettlements = [];

    try {
      const opening = openChannelWindow({
        slotId,
        platform,
        channel: { login: cleanSlug, name: displayName },
        brokerOnly: true,
      });
      // Take ownership synchronously for the native factory. If an asynchronous
      // factory loses the race, its eventual window still belongs to this job.
      const opened = typeof opening?.then === 'function'
        ? await raceWithDeadline(opening, remaining(), firstJob.task)
        : opening;
      if (opened?.__aborted || opened?.__timedOut) {
        void Promise.resolve(opening).then(late => {
          if (late) return destroyChannelWindow(late);
        }).catch(error => logger.warn?.('[RedemptionBroker] Late window cleanup failed:', error));
        deferredSettlements.push({
          job: firstJob,
          outcome: { ok: false, detail: opened.__aborted || 'timeout' },
        });
        currentJob = null;
        return;
      }
      stream = opened;
      if (!stream) {
        deferredSettlements.push({ job: firstJob, outcome: { ok: false, detail: 'window-open-failed' } });
        currentJob = null;
        return;
      }
      if (firstJob.task.cancelled || disposed) {
        deferredSettlements.push({
          job: firstJob,
          outcome: { ok: false, detail: disposed ? 'disposed' : firstJob.task.reason },
        });
        currentJob = null;
        return;
      }

      activeBySlot.set(slotId, {
        slotId,
        platform,
        login: cleanSlug,
        stream,
      });

      let actionCount = 0;
      while (currentJob) {
        actionCount += 1;
        const job = currentJob;
        currentJob = null;

        let outcome;
        try {
          if (job.task.cancelled || disposed) {
            outcome = { ok: false, detail: disposed ? 'disposed' : job.task.reason };
          } else if (!isStreamAlive(stream)) {
            outcome = { ok: false, detail: 'stream-closed' };
          } else if (job.kind === 'redeem') {
            outcome = await executeRedeemOnStream(job, stream, { remaining });
          } else {
            outcome = await executeChestOnStream(job, stream, { remaining });
          }
        } catch (error) {
          logger.warn?.(`[RedemptionBroker] ${slotId}/${platform}/${cleanSlug} failed:`, error);
          outcome = { ok: false, detail: error?.message || 'broker-error' };
        }

        // Unrecoverable blocker: abort queued same-channel jobs and close window before settling.
        if (outcome && !outcome.ok && FATAL_BLOCKER_DETAILS.has(outcome.detail)) {
          deferredSettlements.push({ job, outcome });
          const abortedOutcome = {
            ok: false,
            detail: outcome.detail,
            ...(outcome.popupType ? { popupType: outcome.popupType } : {}),
            ...(outcome.popupDescription ? { popupDescription: outcome.popupDescription } : {}),
          };
          for (const abortedJob of drainCompatibleQueuedJobs(state, platform, cleanSlug)) {
            deferredSettlements.push({ job: abortedJob, outcome: { ...abortedOutcome } });
          }
          break;
        }

        const canCoalesce = !disposed
          && !(outcome && !outcome.ok && STOP_COALESCING_DETAILS.has(outcome.detail))
          && isStreamAlive(stream);

        let nextJob = null;
        if (canCoalesce) {
          const remBeforeNext = remaining();
          if (remBeforeNext > 0 && remBeforeNext >= effectiveMinCoalesceRemainingMs) {
            nextJob = pullCompatibleJob(state, platform, cleanSlug);
          }
        }

        if (!nextJob) {
          deferredSettlements.push({ job, outcome });
          break;
        }

        // Resolve the completed action immediately while keeping the window open for nextJob.
        settleJob(job, outcome);
        logger.info?.(
          `[RedemptionBroker] ${slotId}/${platform}/${cleanSlug} coalescing ${nextJob.kind} into open window (${remaining()}ms remaining)`,
        );

        if (typeof resetChannelState === 'function') {
          const resetBudget = remaining();
          if (resetBudget <= 0 || resetBudget < effectiveMinCoalesceRemainingMs) {
            state.queue.push(nextJob);
            break;
          }
          try {
            const resetRes = await raceWithDeadline(
              resetChannelState(stream, {
                slotId,
                platform,
                login: cleanSlug,
                prevKind: job.kind,
                nextKind: nextJob.kind,
                prevOutcome: outcome,
                actionIndex: actionCount,
              }),
              resetBudget,
              nextJob.task,
            );
            if (resetRes && resetRes.__aborted) {
              deferredSettlements.push({ job: nextJob, outcome: { ok: false, detail: resetRes.__aborted } });
              break;
            }
            if (resetRes && resetRes.__timedOut) {
              state.queue.push(nextJob);
              break;
            }
          } catch (error) {
            logger.warn?.(`[RedemptionBroker] Reset state failed for ${slotId}/${platform}/${cleanSlug}:`, error);
          }
          if (disposed || nextJob.task.cancelled) {
            deferredSettlements.push({
              job: nextJob,
              outcome: { ok: false, detail: disposed ? 'disposed' : nextJob.task.reason },
            });
            break;
          }
          if (!isStreamAlive(stream)) {
            state.queue.push(nextJob);
            break;
          }
          const remAfterReset = remaining();
          if (remAfterReset <= 0 || remAfterReset < effectiveMinCoalesceRemainingMs) {
            state.queue.push(nextJob);
            break;
          }
        }

        currentJob = nextJob;
      }
    } catch (error) {
      logger.warn?.(`[RedemptionBroker] ${slotId}/${platform}/${cleanSlug} failed:`, error);
      if (currentJob && !currentJob.settled) {
        deferredSettlements.push({
          job: currentJob,
          outcome: { ok: false, detail: error?.message || 'broker-error' },
        });
        currentJob = null;
      }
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
      if (currentJob && !currentJob.settled) {
        deferredSettlements.push({ job: currentJob, outcome: { ok: false, detail: 'broker-error' } });
      }
      for (const item of deferredSettlements) {
        settleJob(item.job, item.outcome);
      }
    }
  }

  async function drainSlotQueue(slotId, state) {
    try {
      while (true) {
        const firstJob = popNextJob(state);
        if (!firstJob) break;

        await waitSlotCooldown(slotId, firstJob.task);
        if (disposed || firstJob.task.cancelled) {
          settleJob(firstJob, { ok: false, detail: disposed ? 'disposed' : firstJob.task.reason });
          continue;
        }

        await runCoalescedWindowSession(slotId, state, firstJob);
      }
    } finally {
      state.running = false;
      if (disposed) {
        while (state.queue.length > 0) {
          const leftover = state.queue.shift();
          settleJob(leftover, { ok: false, detail: 'disposed' });
        }
        slotQueues.delete(slotId);
      } else if (state.queue.length > 0) {
        state.running = true;
        void drainSlotQueue(slotId, state);
      } else {
        slotQueues.delete(slotId);
      }
    }
  }

  function enqueueJob(jobSpec) {
    if (disposed) {
      return Promise.resolve({ ok: false, detail: 'disposed' });
    }
    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    const task = createTaskHandle(jobSpec.slotId);
    const untrack = trackSlotTask(jobSpec.slotId, task);
    const job = {
      ...jobSpec,
      task,
      untrack,
      resolve: resolveFn,
      settled: false,
    };
    const state = getSlotState(job.slotId, { create: true });
    state.queue.push(job);
    if (!state.running) {
      state.running = true;
      void drainSlotQueue(job.slotId, state);
    }
    return promise;
  }

  function redeem({ slotId, platform, login, name, plan, onConfirmClick = null }) {
    if (!slotId || !platform || !plan) {
      return Promise.resolve({ ok: false, detail: 'invalid-redeem-request' });
    }
    if (disposed) {
      return Promise.resolve({ ok: false, detail: 'disposed' });
    }
    const targetLogin = login || plan.login;
    const cleanSlug = cleanLogin(targetLogin);
    if (!cleanSlug) {
      return Promise.resolve({ ok: false, detail: 'invalid-channel' });
    }
    const targetName = name || plan.channel || cleanSlug;
    const displayName = (typeof targetName === 'string' && targetName.trim()) ? targetName.trim() : cleanSlug;

    return enqueueJob({
      kind: 'redeem',
      slotId,
      platform,
      login: cleanSlug,
      name: displayName,
      plan,
      onConfirmClick,
    });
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

    const displayName = (typeof name === 'string' && name.trim()) ? name.trim() : cleanSlug;
    const claimPromise = enqueueJob({
      kind: 'chest',
      slotId,
      platform,
      login: cleanSlug,
      name: displayName,
    }).finally(() => {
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
      return Boolean(
        activeBySlot.has(slotId)
        || (tasksBySlot.get(slotId)?.size > 0)
        || (slotQueues.get(slotId)?.queue.length > 0),
      );
    }
    if (activeBySlot.size > 0) return true;
    for (const set of tasksBySlot.values()) {
      if (set.size > 0) return true;
    }
    for (const state of slotQueues.values()) {
      if (state.queue.length > 0) return true;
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
    const state = slotQueues.get(slotId);
    if (state && state.queue.length > 0) {
      const detail = disposed ? 'disposed' : reason;
      while (state.queue.length > 0) {
        const queued = state.queue.shift();
        settleJob(queued, { ok: false, detail });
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
    const allSlots = new Set([
      ...tasksBySlot.keys(),
      ...activeBySlot.keys(),
      ...slotQueues.keys(),
    ]);
    for (const slotId of allSlots) {
      cancelSlot(slotId, 'disposed');
    }
    inFlightClaims.clear();
    popupStatsBySlot.clear();
  }

  function getPopupStats(slotId) {
    if (slotId) {
      const stats = popupStatsBySlot.get(slotId);
      return stats
        ? { ...stats }
        : { autoDismissed: 0, actionRequired: 0, lastPopupDescription: null };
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
  DEFAULT_MIN_COALESCE_REMAINING_MS,
  createRedemptionBroker,
  dismissBlockingPopups,
};
