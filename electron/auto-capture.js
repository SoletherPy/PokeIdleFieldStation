'use strict';

function createAutoCaptureState() {
  return {
    enabled: false,
    player: null,
    ballCatalog: [],
    mobs: new Map(),
    nextEncounterId: 0,
    processed: new Set(),
    pending: new Map(),
    pendingEncounters: new Set(),
    reservedBalls: new Map(),
    inventorySnapshot: {},
    nextRequestId: 0,
  };
}

function resetAutoCaptureGameState(state) {
  state.player = null;
  state.ballCatalog = [];
  state.mobs.clear();
  state.processed.clear();
  state.pending.clear();
  state.pendingEncounters.clear();
  state.reservedBalls.clear();
  state.inventorySnapshot = {};
}

function updateAutoCapturePlayer(state, player, ballCatalog) {
  const nextInventory = player?.balls && typeof player.balls === 'object'
    ? player.balls
    : {};
  const ballIds = new Set([
    ...Object.keys(state.inventorySnapshot),
    ...Object.keys(nextInventory),
  ]);
  const consumedByBall = new Map();
  for (const ballId of ballIds) {
    const previous = Number(state.inventorySnapshot[ballId]) || 0;
    const next = Number(nextInventory[ballId]) || 0;
    const consumed = Math.max(0, previous - next);
    if (consumed > 0) {
      const id = Number(ballId);
      consumedByBall.set(id, consumed);
      const reserved = Number(state.reservedBalls.get(id)) || 0;
      state.reservedBalls.set(id, Math.max(0, reserved - consumed));
    }
  }
  state.inventorySnapshot = { ...nextInventory };
  state.player = player;
  if (Array.isArray(ballCatalog) && ballCatalog.length) {
    state.ballCatalog = ballCatalog;
  }

  // A ball leaving the inventory confirms a throw that was already accepted by the
  // socket. The reservation was released above, so confirmation must not release it again.
  // A confirmation that races ahead of the socket result is held and applied only if the
  // socket then reports acceptance.
  const confirmedRequestIds = [];
  for (const [requestId, pending] of state.pending) {
    const remaining = consumedByBall.get(pending.ballId) ?? 0;
    if (remaining <= 0) continue;
    if (!pending.sent) continue;
    if (!pending.accepted) {
      pending.confirmedEarly = true;
      continue;
    }
    if (resolveAutoCaptureThrow(state, requestId, true)) {
      confirmedRequestIds.push(requestId);
      consumedByBall.set(pending.ballId, remaining - 1);
    }
  }
  return confirmedRequestIds;
}

function updateAutoCaptureField(state, packet, { reset = false, now = Date.now() } = {}) {
  if (reset) {
    state.mobs.clear();
    state.processed.clear();
    state.pending.clear();
    state.pendingEncounters.clear();
    state.reservedBalls.clear();
  }

  for (const rawMob of packet?.mobs ?? []) {
    if (!rawMob || !Number.isSafeInteger(Number(rawMob.s))) continue;
    const slot = Number(rawMob.s);
    const mob = state.mobs.get(slot) || {
      slot,
      dead: false,
      boss: false,
      expiresAt: 0,
      encounterId: null,
    };

    if (rawMob.ch !== undefined) mob.boss = Boolean(rawMob.ch);
    if (rawMob.x !== undefined) {
      const isDead = Boolean(rawMob.x);
      if (isDead && !mob.dead) {
        mob.encounterId = ++state.nextEncounterId;
        mob.expiresAt = now + (Number(rawMob.xr) || 30000);
      } else if (!isDead) {
        mob.encounterId = null;
        mob.expiresAt = 0;
      } else if (
        rawMob.xr !== undefined &&
        now + Number(rawMob.xr) > mob.expiresAt + 2000
      ) {
        mob.encounterId = ++state.nextEncounterId;
        mob.expiresAt = now + Number(rawMob.xr);
      }
      mob.dead = isDead;
    } else if (rawMob.xr !== undefined && mob.dead) {
      mob.expiresAt = now + Number(rawMob.xr);
    }

    state.mobs.set(slot, mob);
  }

  for (const rawSlot of packet?.fora ?? []) {
    const slot = Number(rawSlot);
    const mob = state.mobs.get(slot);
    if (mob?.encounterId != null) {
      const identity = `${slot}:${mob.encounterId}`;
      state.processed.delete(identity);
      state.pendingEncounters.delete(identity);
    }
    state.mobs.delete(slot);
  }
}

function updateAutoCaptureBattle(state, packet, { now = Date.now() } = {}) {
  for (const event of packet?.ev ?? []) {
    if ((event?.k ?? event?.t) !== 'morte' || event?.quem !== 'selvagem') continue;
    const slot = Number(event.slot ?? event.s);
    if (!Number.isSafeInteger(slot)) continue;

    const mob = state.mobs.get(slot) || {
      slot,
      dead: false,
      boss: false,
      expiresAt: 0,
      encounterId: null,
    };
    mob.boss = mob.boss || Boolean(event.chefeTorre || event.boss || event.ch);
    if (!mob.dead) {
      mob.dead = true;
      mob.encounterId = ++state.nextEncounterId;
      mob.expiresAt = now + (Number(event.xr) || 30_000);
    }
    state.mobs.set(slot, mob);
  }
}

function collectAutoCaptureThrows(state, now = Date.now()) {
  if (!state.enabled || !state.player || !state.ballCatalog.length) return [];

  const bodies = [...state.mobs.values()].filter((mob) => (
    mob.dead && !mob.boss && mob.encounterId != null && mob.expiresAt > now
  ));
  const activeIdentities = new Set(bodies.map((mob) => `${mob.slot}:${mob.encounterId}`));
  for (const identity of state.processed) {
    if (!activeIdentities.has(identity)) state.processed.delete(identity);
  }

  const playerBalls = state.player.balls ?? {};
  const available = {};
  for (const ball of state.ballCatalog) {
    const id = Number(ball.id);
    available[id] = Math.max(
      0,
      (Number(playerBalls[id]) || 0) - (Number(state.reservedBalls.get(id)) || 0),
    );
  }

  const selectedIds = new Set(
    (state.player.automation?.ballIds ?? []).map(Number).filter(Number.isFinite),
  );
  const bestBall = (candidates) => candidates
    .filter((ball) => (Number(available[Number(ball.id)]) || 0) > 0)
    .sort((a, b) => (Number(b.catchRate) || 0) - (Number(a.catchRate) || 0))[0];

  const requests = [];
  for (const mob of bodies) {
    const identity = `${mob.slot}:${mob.encounterId}`;
    if (state.processed.has(identity) || state.pendingEncounters.has(identity)) continue;

    const selected = bestBall(state.ballCatalog.filter((ball) => selectedIds.has(Number(ball.id))));
    const ball = selected || bestBall(state.ballCatalog);
    if (!ball) break;

    const ballId = Number(ball.id);
    const requestId = ++state.nextRequestId;
    state.pending.set(requestId, {
      identity,
      ballId,
      slot: mob.slot,
      sent: false,
      accepted: false,
      confirmedEarly: false,
    });
    state.pendingEncounters.add(identity);
    state.reservedBalls.set(ballId, (Number(state.reservedBalls.get(ballId)) || 0) + 1);
    available[ballId] -= 1;
    requests.push({ requestId, ballId, slot: mob.slot });
  }
  return requests;
}

function isAutoCaptureThrowCurrent(state, request, now) {
  const mob = state.mobs.get(request.slot);
  return mob?.dead && !mob.boss && mob.expiresAt > now &&
    state.pending.get(request.requestId)?.identity === `${mob.slot}:${mob.encounterId}`;
}

function findAutoCaptureThrowBySlot(state, slot) {
  const normalized = Number(slot);
  if (!Number.isSafeInteger(normalized)) return null;
  for (const [requestId, pending] of state.pending) {
    // This finds the queued throw so a confirmation can be recorded. Settlement still goes
    // through confirmAutoCaptureThrow, which requires the socket to have accepted it.
    if (pending.sent && pending.slot === normalized) return requestId;
  }
  return null;
}

function markAutoCaptureThrowSent(state, requestId) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  pending.sent = true;
  return true;
}

// The preload reports whether the socket accepted the packet. Acceptance is not proof that
// the game threw the ball: keep the encounter pending until a battle event or the inventory
// count confirms the throw.
function reportAutoCaptureSendResult(state, requestId, sent) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  if (sent) {
    pending.accepted = true;
    if (pending.confirmedEarly) {
      pending.confirmedEarly = false;
      return resolveAutoCaptureThrow(state, requestId, true);
    }
    return true;
  }
  return resolveAutoCaptureThrow(state, requestId, false);
}

function confirmAutoCaptureThrow(state, requestId) {
  const pending = state.pending.get(requestId);
  if (!pending?.sent) return false;
  if (!pending.accepted) {
    // The game event/inventory delta arrived before the socket result. Hold it until the
    // preload confirms that the socket accepted the packet; a rejection drops it.
    pending.confirmedEarly = true;
    return false;
  }
  return resolveAutoCaptureThrow(state, requestId, true);
}

function resolveAutoCaptureThrow(state, requestId, sent) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  // Confirmation is only meaningful after the socket accepted the packet. Recording an
  // early confirmation lets a delayed acceptance settle it without treating a rejected
  // write as a finished throw.
  if (sent && !pending.accepted) {
    pending.confirmedEarly = true;
    return false;
  }
  state.pending.delete(requestId);
  state.pendingEncounters.delete(pending.identity);

  if (sent) {
    state.processed.add(pending.identity);
    return true;
  }

  const reserved = Number(state.reservedBalls.get(pending.ballId)) || 0;
  state.reservedBalls.set(pending.ballId, Math.max(0, reserved - 1));
  return true;
}

module.exports = {
  createAutoCaptureState,
  resetAutoCaptureGameState,
  updateAutoCapturePlayer,
  updateAutoCaptureField,
  updateAutoCaptureBattle,
  collectAutoCaptureThrows,
  isAutoCaptureThrowCurrent,
  findAutoCaptureThrowBySlot,
  markAutoCaptureThrowSent,
  reportAutoCaptureSendResult,
  confirmAutoCaptureThrow,
  resolveAutoCaptureThrow,
};
