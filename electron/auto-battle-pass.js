'use strict';

const PASSE_DAY_MS = 24 * 60 * 60 * 1000;
const PASSE_DAY_OFFSET_MS = 3 * 60 * 60 * 1000;
const PASSE_DAYS = 30;
const PASSE_LEVEL_MIN = 10;

function getPassDay(now = Date.now()) {
  const timestamp = Number(now);
  return Number.isFinite(timestamp)
    ? Math.floor((timestamp - PASSE_DAY_OFFSET_MS) / PASSE_DAY_MS)
    : null;
}

function getDailyPassState(player, now = Date.now()) {
  const day = getPassDay(now);
  const pass = player?.passe && typeof player.passe === 'object' ? player.passe : {};
  const lastClaimDay = Number.isSafeInteger(Number(pass.ultimo)) ? Number(pass.ultimo) : null;
  const rawStep = Number.isSafeInteger(Number(pass.degrau)) ? Number(pass.degrau) : 0;
  const previousStep = rawStep >= 0 && rawStep <= PASSE_DAYS ? rawStep : 0;

  let step = 1;
  // The day marker can arrive before the progress step. It is the same
  // confirmation used by reportAutoBattlePassCompletion.
  const freeClaimedToday = day != null && lastClaimDay === day;
  if (freeClaimedToday && previousStep >= 1) {
    step = previousStep;
  } else if (day != null && lastClaimDay === day - 1 && previousStep >= 1) {
    step = previousStep >= PASSE_DAYS ? 1 : previousStep + 1;
  }

  const eligible = Boolean(player) && (Boolean(player.admin) || Number(player.level) >= PASSE_LEVEL_MIN);
  const premiumUntil = Number(pass.vipAte) || 0;
  const premiumActive = Number.isFinite(Number(now)) && premiumUntil > Number(now);
  const premiumClaimedToday = Number(pass.ultimoVip) === day;

  return {
    day,
    step,
    eligible,
    freeClaimedToday,
    premiumActive,
    premiumClaimedToday,
  };
}

function getNextAutoBattlePassRedeemAction(player, now = Date.now()) {
  const passState = getDailyPassState(player, now);
  if (passState.day == null || !passState.eligible) return null;

  let track = null;
  if (!passState.freeClaimedToday) {
    track = 'free';
  } else if (passState.premiumActive && !passState.premiumClaimedToday) {
    track = 'paid';
  }
  if (!track) return null;

  return {
    track,
    day: passState.day,
    step: passState.step,
    packet: { t: 'passe.resgatar' },
  };
}

function createAutoBattlePassState({ enabled = false } = {}) {
  return {
    enabled: Boolean(enabled),
    nextRequestId: 0,
    pending: null,
    timeouts: null,
  };
}

function chooseAutoBattlePassRedeemAction(state, player, now = Date.now()) {
  if (!state?.enabled || state.pending) return null;
  const action = getNextAutoBattlePassRedeemAction(player, now);
  if (!action) return null;
  const timeouts = state.timeouts;
  if (timeouts?.day === action.day && timeouts.track === action.track && timeouts.count >= 2) return null;

  state.nextRequestId += 1;
  state.pending = {
    requestId: state.nextRequestId,
    track: action.track,
    day: action.day,
    step: action.step,
    sent: false,
  };
  return { ...action, requestId: state.nextRequestId };
}

function reportAutoBattlePassSendResult(state, requestId, sent) {
  if (!state?.pending || state.pending.requestId !== requestId) return false;
  if (!sent) {
    state.pending = null;
    return true;
  }
  state.pending.sent = true;
  return true;
}

function reportAutoBattlePassCompletion(state, player) {
  const pending = state?.pending;
  if (!pending) return null;

  const pass = player?.passe;
  if (!pass || typeof pass !== 'object') return null;
  const confirmedDay = pending.track === 'free'
    ? Number(pass.ultimo)
    : Number(pass.ultimoVip);
  if (confirmedDay !== pending.day) return null;

  state.pending = null;
  return {
    requestId: pending.requestId,
    track: pending.track,
    day: pending.day,
    step: pending.step,
  };
}

module.exports = {
  getPassDay,
  getDailyPassState,
  getNextAutoBattlePassRedeemAction,
  createAutoBattlePassState,
  chooseAutoBattlePassRedeemAction,
  reportAutoBattlePassSendResult,
  reportAutoBattlePassCompletion,
};
