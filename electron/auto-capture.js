'use strict';

// Auto Capture: one Poke Ball at every downed wild Pokemon while its body is on the ground.
// PokeIdle gives each body a single ball (a miss makes it flee), so a body that is still on the
// ground after a throw was not hit yet and must be thrown at again until it leaves the ground.

const MAX_THROW_ATTEMPTS = 10;
const DEFAULT_GROUND_MS = 30_000;
// A hit body leaves `campo` within ~0.5-1.5 s. If a body we thought was confirmed is still
// lying dead on the ground after this grace period, either the confirmation was mismatched or
// the slot was reused by the same species without clearing `x` — throw at it again.
const PROCESSED_STILL_ON_GROUND_MS = 5_000;
const UNACCOUNTED_CONFIRM_TTL_MS = 5_000;

function createAutoCaptureStats() {
  return {
    bodies: 0,
    thrown: 0,
    missed: 0,
    timeouts: 0,
    noBall: 0,
  };
}

function createAutoCaptureState() {
  return {
    enabled: false,
    player: null,
    ballCatalog: [],
    mobs: new Map(),
    nextEncounterId: 0,
    processed: new Map(),
    pending: new Map(),
    pendingEncounters: new Set(),
    reservedBalls: new Map(),
    unaccountedConfirmations: new Map(),
    inventorySnapshot: {},
    nextRequestId: 0,
    stats: createAutoCaptureStats(),
  };
}

function resetAutoCaptureGameState(state, { keepStats = false } = {}) {
  state.player = null;
  state.ballCatalog = [];
  state.mobs.clear();
  state.processed.clear();
  state.pending.clear();
  state.pendingEncounters.clear();
  state.reservedBalls.clear();
  state.unaccountedConfirmations.clear();
  state.inventorySnapshot = {};
  if (!keepStats) state.stats = createAutoCaptureStats();
}

function parseSlot(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const slot = Number(raw);
  return Number.isSafeInteger(slot) ? slot : null;
}

function identityOf(mob) {
  return mob?.encounterId != null ? `${mob.slot}:${mob.encounterId}` : null;
}

function newMob(slot) {
  return {
    slot,
    dead: false,
    boss: false,
    expiresAt: 0,
    encounterId: null,
    name: null,
    level: null,
    attempts: 0,
    counted: false,
    thrownCounted: false,
    settled: false,
    noBallCounted: false,
    fromBattle: false,
  };
}

// A body appears on the ground: a new encounter starts.
function startEncounter(state, mob, expiresAt) {
  mob.finished = false;
  mob.encounterId = ++state.nextEncounterId;
  mob.expiresAt = expiresAt;
  mob.attempts = 0;
  mob.settled = false;
  mob.thrownCounted = false;
  mob.noBallCounted = false;
  mob.counted = Boolean(state.enabled && !mob.boss);
  if (mob.counted) state.stats.bodies += 1;
}

// The encounter is over (caught, fled, expired, slot reused). A counted body that never had a
// ball thrown at it is recorded as missed.
function endEncounter(state, mob) {
  const identity = identityOf(mob);
  if (identity) {
    let inFlight = false;
    for (const pending of state.pending.values()) {
      if (pending.identity === identity && pending.sent) {
        inFlight = true;
        break;
      }
    }
    if (mob.counted && !mob.settled && !mob.thrownCounted && !inFlight && !state.processed.has(identity)) {
      state.stats.missed += 1;
    }
    mob.settled = true;
    state.processed.delete(identity);
    state.pendingEncounters.delete(identity);
  }
}

function releaseReservation(state, ballId) {
  const reserved = Number(state.reservedBalls.get(ballId)) || 0;
  state.reservedBalls.set(ballId, Math.max(0, reserved - 1));
}

function recentConfirmations(state, ballId, now) {
  const list = state.unaccountedConfirmations.get(ballId);
  if (!list) return null;
  let expired = 0;
  while (expired < list.length && now - list[expired] >= UNACCOUNTED_CONFIRM_TTL_MS) expired++;
  if (expired) list.splice(0, expired);
  if (list.length) return list;
  state.unaccountedConfirmations.delete(ballId);
  return null;
}

function recordUnaccountedConfirmation(state, ballId, now) {
  const list = recentConfirmations(state, ballId, now) ?? [];
  if (!list.length) state.unaccountedConfirmations.set(ballId, list);
  list.push(now);
}

function recordExternalAutoCaptureBall(state, slot, ballId, { now = Date.now() } = {}) {
  const normalizedSlot = parseSlot(slot);
  const mob = state.mobs.get(normalizedSlot);
  // The inventory or an earlier event may have settled this exact body.
  if (mob?.settled && state.processed.has(identityOf(mob))) return false;
  const normalizedBallId = Number(ballId);
  if (Number.isSafeInteger(normalizedBallId) && normalizedBallId > 0) {
    recordUnaccountedConfirmation(state, normalizedBallId, now);
  }
  if (normalizedSlot === null) return false;

  for (const [requestId, pending] of state.pending) {
    if (pending.slot === normalizedSlot && !pending.sent) {
      state.pending.delete(requestId);
      state.pendingEncounters.delete(pending.identity);
      releaseReservation(state, pending.ballId);
    }
  }

  if (!mob?.dead) return false;
  const identity = identityOf(mob);
  if (identity) {
    if (!state.processed.has(identity) && !mob.thrownCounted && mob.counted) {
      state.stats.thrown += 1;
    }
    mob.settled = true;
    mob.thrownCounted = true;
    state.processed.set(identity, now);
    state.pendingEncounters.delete(identity);
  }
  return true;
}

function consumeUnaccountedConfirmations(state, ballId, consumed, now) {
  const list = recentConfirmations(state, ballId, now);
  if (!list) return consumed;
  const absorbed = Math.min(consumed, list.length);
  list.splice(0, absorbed);
  if (!list.length) state.unaccountedConfirmations.delete(ballId);
  return consumed - absorbed;
}

function updateAutoCapturePlayer(state, player, ballCatalog, { now = Date.now() } = {}) {
  const nextInventory = player?.balls && typeof player.balls === 'object'
    ? player.balls
    : {};
  const ballIds = new Set([
    ...Object.keys(state.inventorySnapshot),
    ...Object.keys(nextInventory),
  ]);
  const consumedByBall = new Map();
  for (const rawBallId of ballIds) {
    const ballId = Number(rawBallId);
    const previous = Number(state.inventorySnapshot[rawBallId]) || 0;
    const next = Number(nextInventory[rawBallId]) || 0;
    if (next > previous) {
      // A restock or reward already reflects server-side ball counts up to this packet.
      state.unaccountedConfirmations.delete(ballId);
      continue;
    }
    const rawConsumed = Math.max(0, previous - next);
    if (rawConsumed <= 0) continue;
    // Subtract balls already accounted for by per-slot battle/field confirmations so a delayed
    // `estado` from an earlier catch cannot falsely confirm a newer in-flight throw.
    const remaining = consumeUnaccountedConfirmations(state, ballId, rawConsumed, now);
    if (remaining > 0) consumedByBall.set(ballId, remaining);
  }
  state.inventorySnapshot = { ...nextInventory };
  state.player = player;
  if (Array.isArray(ballCatalog) && ballCatalog.length) {
    state.ballCatalog = ballCatalog;
  }

  // A ball leaving the inventory confirms a throw only when attribution is unambiguous: either
  // a single sent throw is in flight for that ball type, or every sent throw of that ball type
  // was consumed. When several throws of the same ball are in flight and fewer balls left the
  // bag, we cannot tell which slot hit — wait for the per-slot battle/field signal or timeout.
  const confirmedRequestIds = [];
  for (const [ballId, consumed] of consumedByBall) {
    const sentForBall = [];
    for (const [requestId, pending] of state.pending) {
      if (pending.sent && pending.ballId === ballId) sentForBall.push([requestId, pending]);
    }
    if (!sentForBall.length) continue;
    if (sentForBall.length > 1 && consumed < sentForBall.length) continue;

    let remaining = consumed;
    for (const [requestId, pending] of sentForBall) {
      if (remaining <= 0) break;
      if (!pending.accepted) {
        pending.confirmedEarly = true;
        pending.confirmedEarlyFromInventory = true;
        remaining -= 1;
        continue;
      }
      if (resolveAutoCaptureThrow(state, requestId, true, { fromInventory: true, now })) {
        confirmedRequestIds.push(requestId);
        remaining -= 1;
      }
    }
  }
  return confirmedRequestIds;
}

function handleDeadSlotTimerUpdate(state, mob, rawMob, previousName, previousLevel, now, endedSlots) {
  const expiresAt = now + Number(rawMob.xr);
  const identity = identityOf(mob);
  const confirmedAt = identity ? state.processed.get(identity) : undefined;
  const processedStale = confirmedAt !== undefined && (now - confirmedAt >= PROCESSED_STILL_ON_GROUND_MS);
  const touched = Boolean(
    identity && ((confirmedAt !== undefined && !processedStale) || state.pendingEncounters.has(identity)),
  );
  // A dead body never moves, so fresh coordinates or species fields alongside a jumped timer
  // mean a new Pokemon spawned and fell in this slot between two packets (even the same species).
  const spawnData = rawMob.n !== undefined || rawMob.nv !== undefined || rawMob.lt !== undefined ||
    rawMob.mhp !== undefined || rawMob.c !== undefined || rawMob.r !== undefined;
  const differentPokemon = (previousName != null && mob.name !== previousName) ||
    (previousLevel != null && mob.level !== previousLevel);
  const fastRespawn = Boolean(
    mob.settled && spawnData && !mob.fromBattle && expiresAt > mob.expiresAt + 500,
  );
  if (differentPokemon || fastRespawn ||
      (expiresAt > mob.expiresAt + 2000 && !mob.fromBattle && (spawnData || !touched))) {
    endEncounter(state, mob);
    endedSlots.push(mob.slot);
    startEncounter(state, mob, expiresAt);
  } else {
    mob.expiresAt = expiresAt;
  }
  mob.fromBattle = false;
}

/**
 * Applies a field packet. Returns the slots whose body left the ground (removed, revived or
 * replaced), so in-flight throws at them can be settled.
 */
function updateAutoCaptureField(state, packet, { reset = false, refresh = false, now = Date.now() } = {}) {
  const endedSlots = [];
  if (reset) {
    for (const mob of state.mobs.values()) {
      if (mob.dead) endEncounter(state, mob);
    }
    state.mobs.clear();
    state.processed.clear();
    state.pending.clear();
    state.pendingEncounters.clear();
    state.reservedBalls.clear();
  } else if (refresh) {
    // A second full snapshot of a tagged scene replaces the roster. Keep
    // encounter IDs and pending throws only for bodies still on the ground.
    const bodies = new Map();
    for (const raw of packet.mobs ?? []) {
      if (raw?.x) bodies.set(parseSlot(raw.s), raw);
    }
    for (const [slot, mob] of state.mobs) {
      const body = bodies.get(slot);
      const species = body?.pokeId ?? body?.speciesId;
      if (mob.dead && body && (species == null || mob.pokeId == null || Number(species) === mob.pokeId) &&
          (body.n == null || mob.name == null || body.n === mob.name) &&
          (body.nv == null || mob.level == null || body.nv === mob.level)) continue;
      if (mob.dead) {
        endEncounter(state, mob);
        endedSlots.push(slot);
      }
      state.mobs.delete(slot);
    }
  }

  for (const rawMob of packet?.mobs ?? []) {
    const slot = parseSlot(rawMob?.s);
    if (slot === null) continue;
    const mob = state.mobs.get(slot) || newMob(slot);
    const previousName = mob.name;
    const previousLevel = mob.level;
    if (rawMob.n !== undefined && rawMob.n !== previousName) {
      mob.pokeId = null;
      mob.looktype = null;
    }
    if (rawMob.lt !== undefined) mob.looktype = rawMob.lt;
    if (rawMob.pokeId != null || rawMob.speciesId != null) mob.pokeId = Number(rawMob.pokeId ?? rawMob.speciesId);
    if (rawMob.n !== undefined) mob.name = rawMob.n;
    if (rawMob.nv !== undefined) mob.level = rawMob.nv;
    if (rawMob.ch !== undefined) {
      mob.boss = Boolean(rawMob.ch);
    } else if (rawMob.n !== undefined || rawMob.lt !== undefined) {
      mob.boss = false;
    }

    const hasXr = rawMob.xr !== undefined && rawMob.xr !== null && Number.isFinite(Number(rawMob.xr));
    if (rawMob.x !== undefined) {
      const isDead = Boolean(rawMob.x);
      if (isDead && !mob.dead) {
        mob.dead = true;
        mob.fromBattle = false;
        startEncounter(state, mob, now + (hasXr ? Number(rawMob.xr) : DEFAULT_GROUND_MS));
      } else if (!isDead && mob.dead) {
        endEncounter(state, mob);
        endedSlots.push(slot);
        mob.dead = false;
        mob.boss = false;
        mob.encounterId = null;
        mob.expiresAt = 0;
      } else if (isDead && hasXr) {
        handleDeadSlotTimerUpdate(state, mob, rawMob, previousName, previousLevel, now, endedSlots);
      }
    } else if (hasXr && mob.dead) {
      handleDeadSlotTimerUpdate(state, mob, rawMob, previousName, previousLevel, now, endedSlots);
    }

    state.mobs.set(slot, mob);
  }

  for (const rawSlot of packet?.removedSlots ?? packet?.fora ?? []) {
    const slot = parseSlot(rawSlot);
    if (slot === null) continue;
    const mob = state.mobs.get(slot);
    if (mob?.dead) {
      endEncounter(state, mob);
      endedSlots.push(slot);
    }
    state.mobs.delete(slot);
  }
  return endedSlots;
}

function updateAutoCaptureBattle(state, packet, { now = Date.now() } = {}) {
  for (const event of packet?.ev ?? []) {
    if ((event?.k ?? event?.t) !== 'morte' || event?.quem !== 'selvagem') continue;
    const slot = parseSlot(event.slot ?? event.s);
    if (slot === null) continue;

    const mob = state.mobs.get(slot) || newMob(slot);
    const isBossEvent = Boolean(event.chefeTorre || event.boss || event.ch);
    if (typeof event.nome === 'string' && event.nome.trim() && event.nome !== mob.name) {
      mob.name = event.nome;
      mob.looktype = null;
      mob.pokeId = null;
    }
    if (event.pokeId != null || event.speciesId != null) mob.pokeId = Number(event.pokeId ?? event.speciesId);
    const hasXr = event.xr !== undefined && event.xr !== null && Number.isFinite(Number(event.xr));
    const expiresAt = now + (hasXr ? Number(event.xr) : DEFAULT_GROUND_MS);
    const identity = identityOf(mob);
    if (!mob.dead) {
      mob.boss = mob.boss || isBossEvent;
      mob.dead = true;
      mob.fromBattle = true;
      startEncounter(state, mob, expiresAt);
    } else if (mob.settled || (identity && state.processed.has(identity))) {
      // Previous body on this slot was already hit; a new morte on the same slot is a new body.
      endEncounter(state, mob);
      mob.boss = isBossEvent;
      mob.dead = true;
      mob.fromBattle = true;
      startEncounter(state, mob, expiresAt);
    } else if (isBossEvent) {
      mob.boss = true;
    }
    state.mobs.set(slot, mob);
  }
}

function availableBalls(state, now, sentOnly = false) {
  const available = {};
  for (const ball of state.ballCatalog) {
    const id = Number(ball.id);
    // A field or battle confirmation can precede the matching inventory drop.
    const spent = recentConfirmations(state, id, now)?.length ?? 0;
    const reserved = sentOnly ? 0 : (state.reservedBalls.get(id) || 0);
    available[id] = (Number(state.player?.balls?.[id]) || 0) - spent - reserved;
  }
  if (sentOnly) {
    for (const pending of state.pending.values()) {
      if (pending.sent) available[pending.ballId]--;
    }
  }
  return available;
}

function collectAutoCaptureThrows(state, now = Date.now()) {
  if (!state.enabled || !state.player || !state.ballCatalog.length) return [];

  const bodies = [];
  for (const mob of state.mobs.values()) {
    if (!mob.dead || mob.boss || mob.encounterId == null) continue;
    if (mob.expiresAt <= now) {
      if (!mob.settled) endEncounter(state, mob);
      state.mobs.delete(mob.slot);
      continue;
    }
    if (!mob.counted) {
      mob.counted = true;
      state.stats.bodies += 1;
    }
    const identity = identityOf(mob);
    const confirmedAt = identity ? state.processed.get(identity) : undefined;
    if (confirmedAt !== undefined && now - confirmedAt >= PROCESSED_STILL_ON_GROUND_MS) {
      // Still lying on the ground long after we thought it was hit: clear the stale confirmation
      // so Auto Capture throws again instead of abandoning a live corpse in NEARBY TO CAPTURE.
      state.processed.delete(identity);
      mob.settled = false;
    }
    bodies.push(mob);
  }
  const activeIdentities = new Set(bodies.map(identityOf));
  for (const identity of state.processed.keys()) {
    if (!activeIdentities.has(identity)) state.processed.delete(identity);
  }

  if (!bodies.length) return [];
  const available = availableBalls(state, now);

  const selectedIds = new Set(
    (state.player.automation?.ballIds ?? []).map(Number).filter(Number.isFinite),
  );
  const byCatchRateDesc = (a, b) => (Number(b.catchRate) || 0) - (Number(a.catchRate) || 0);
  const sortedAllBalls = [...state.ballCatalog].sort(byCatchRateDesc);
  const sortedSelectedBalls = sortedAllBalls.filter((ball) => selectedIds.has(Number(ball.id)));
  const firstAvailableBall = (list) => list.find((ball) => (Number(available[Number(ball.id)]) || 0) > 0);

  // Bodies nobody has thrown at come first, then the ones about to vanish.
  const candidates = bodies
    .filter((mob) => {
      const identity = identityOf(mob);
      return (!state.shouldThrow || state.shouldThrow(mob)) &&
        !state.processed.has(identity) &&
        !state.pendingEncounters.has(identity) &&
        mob.attempts < MAX_THROW_ATTEMPTS;
    })
    .sort((left, right) => left.attempts - right.attempts || left.expiresAt - right.expiresAt);

  const budget = speciesBudget(state);

  const requests = [];
  for (let index = 0; index < candidates.length; index += 1) {
    // Generic filter hooks without a species budget serialize one throw at a time.
    if (state.shouldThrow && !budget && state.pending.size) break;
    const mob = candidates[index];
    let throwKey = null;
    if (budget) {
      throwKey = state.getThrowKey(mob);
      if (!budget.allows(throwKey)) continue;
    }
    const identity = identityOf(mob);
    const ball = firstAvailableBall(sortedSelectedBalls) || firstAvailableBall(sortedAllBalls);
    if (!ball) {
      for (let rest = index; rest < candidates.length; rest += 1) {
        const waiting = candidates[rest];
        if (waiting.counted && !waiting.noBallCounted) {
          waiting.noBallCounted = true;
          state.stats.noBall += 1;
        }
      }
      break;
    }

    const ballId = Number(ball.id);
    const requestId = ++state.nextRequestId;
    state.pending.set(requestId, {
      identity,
      ballId,
      slot: mob.slot,
      mob,
      throwKey,
      sent: false,
      accepted: false,
      confirmedEarly: false,
      confirmedEarlyFromInventory: false,
      sentAt: 0,
    });
    if (budget) budget.keys.add(throwKey);
    state.pendingEncounters.add(identity);
    state.reservedBalls.set(ballId, (Number(state.reservedBalls.get(ballId)) || 0) + 1);
    available[ballId] -= 1;
    requests.push({ requestId, ballId, slot: mob.slot });
  }
  return requests;
}

/**
 * Wake up for bodies still present after confirmation or a missing inventory update.
 */
function nextAutoCaptureRecheckDelay(state, now = Date.now()) {
  if (!state.enabled || (!state.processed.size && !state.unaccountedConfirmations.size)) return null;
  let earliest = Infinity;
  let stockCheck = Infinity;
  for (const list of state.unaccountedConfirmations.values()) {
    const due = list[0] + UNACCOUNTED_CONFIRM_TTL_MS;
    if (due > now) stockCheck = Math.min(stockCheck, due);
  }
  for (const mob of state.mobs.values()) {
    if (!mob.dead || mob.boss || mob.encounterId == null || mob.expiresAt <= now) continue;
    if (mob.attempts >= MAX_THROW_ATTEMPTS) continue;
    const identity = identityOf(mob);
    const confirmedAt = identity ? state.processed.get(identity) : undefined;
    if (mob.noBallCounted && !state.pendingEncounters.has(identity) && stockCheck < mob.expiresAt) {
      earliest = Math.min(earliest, stockCheck);
    }
    if (confirmedAt === undefined) continue;
    const dueAt = confirmedAt + PROCESSED_STILL_ON_GROUND_MS;
    if (dueAt < mob.expiresAt && dueAt < earliest) earliest = dueAt;
  }
  return Number.isFinite(earliest) ? Math.max(50, earliest - now) : null;
}

function isAutoCaptureThrowCurrent(state, request, now) {
  const mob = state.mobs.get(request.slot);
  return Boolean(mob?.dead && !mob.boss && mob.expiresAt > now &&
    (!state.shouldThrow || state.shouldThrow(mob)) &&
    state.pending.get(request.requestId)?.identity === identityOf(mob));
}

function speciesBudget(state, sentOnly = false) {
  if (typeof state.getThrowKey !== 'function' || typeof state.getMaxDistinctKeys !== 'function') return null;
  const limit = Math.max(0, Number(state.getMaxDistinctKeys()) || 0);
  const keys = new Set();
  for (const pending of state.pending.values()) {
    if (sentOnly && !pending.sent) continue;
    // A throw can predate the change from general capture to Chase.
    const key = pending.throwKey ?? state.getThrowKey(pending.mob);
    if (key != null) keys.add(key);
  }
  return { keys, allows: key => key != null && (keys.has(key) || keys.size < limit) };
}

function filterAutoCaptureQueue(state, queue, now) {
  // Goals and weekly progress can change between sends. In-flight throws
  // count first, then admit queued species in the original dispatch order.
  const budget = speciesBudget(state, true);
  const available = availableBalls(state, now, true);
  return queue.filter(request => {
    if (available[request.ballId] > 0 && isAutoCaptureThrowCurrent(state, request, now)) {
      const pending = state.pending.get(request.requestId);
      const key = budget ? state.getThrowKey(pending.mob) : null;
      if (!budget || budget.allows(key)) {
        pending.throwKey = key;
        budget?.keys.add(key);
        available[request.ballId]--;
        return true;
      }
    }
    resolveAutoCaptureThrow(state, request.requestId, false);
    return false;
  });
}

function findAutoCaptureThrowBySlot(state, slot) {
  const normalized = parseSlot(slot);
  if (normalized === null) return null;
  for (const [requestId, pending] of state.pending) {
    // This finds the queued throw so a confirmation can be recorded. Settlement still goes
    // through confirmAutoCaptureThrow, which requires the socket to have accepted it.
    if (pending.sent && pending.slot === normalized) return requestId;
  }
  return null;
}

function markAutoCaptureThrowSent(state, requestId, now = Date.now()) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  pending.sent = true;
  pending.sentAt = now;
  const mob = state.mobs.get(pending.slot);
  if (mob && identityOf(mob) === pending.identity) mob.attempts += 1;
  return true;
}

// The preload reports whether the socket accepted the packet. Acceptance is not proof that
// the game threw the ball: keep the encounter pending until a battle event, the inventory
// count or the body leaving the ground confirms the throw.
function reportAutoCaptureSendResult(state, requestId, sent, { now = Date.now() } = {}) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  if (sent) {
    pending.accepted = true;
    if (pending.confirmedEarly) {
      const fromInventory = Boolean(pending.confirmedEarlyFromInventory);
      pending.confirmedEarly = false;
      pending.confirmedEarlyFromInventory = false;
      return resolveAutoCaptureThrow(state, requestId, true, { fromInventory, now });
    }
    return true;
  }
  // The packet never left: this was not an attempt.
  const mob = state.mobs.get(pending.slot);
  if (mob && identityOf(mob) === pending.identity) mob.attempts = Math.max(0, mob.attempts - 1);
  return resolveAutoCaptureThrow(state, requestId, false, { now });
}

function confirmAutoCaptureThrow(state, requestId, { now = Date.now() } = {}) {
  const pending = state.pending.get(requestId);
  if (!pending?.sent) return false;
  if (!pending.accepted) {
    // The game event arrived before the socket result. Hold it until the preload confirms
    // that the socket accepted the packet; a rejection drops it.
    pending.confirmedEarly = true;
    pending.confirmedEarlyFromInventory = false;
    return false;
  }
  return resolveAutoCaptureThrow(state, requestId, true, { fromInventory: false, now });
}

// No confirmation in time: release the ball. The body is thrown at again only while it is
// still on the ground (a ball that hit would have made it vanish).
function timeoutAutoCaptureThrow(state, requestId, { now = Date.now() } = {}) {
  if (!state.pending.has(requestId)) return false;
  state.stats.timeouts += 1;
  return resolveAutoCaptureThrow(state, requestId, false, { now });
}

function resolveAutoCaptureThrow(state, requestId, sent, { fromInventory = false, now = Date.now() } = {}) {
  const pending = state.pending.get(requestId);
  if (!pending) return false;
  // Confirmation is only meaningful after the socket accepted the packet. Recording an
  // early confirmation lets a delayed acceptance settle it without treating a rejected
  // write as a finished throw.
  if (sent && !pending.accepted) {
    pending.confirmedEarly = true;
    pending.confirmedEarlyFromInventory = Boolean(fromInventory);
    return false;
  }
  state.pending.delete(requestId);
  state.pendingEncounters.delete(pending.identity);
  // Reservations cover throws in flight only; the inventory reflects the rest.
  releaseReservation(state, pending.ballId);

  if (sent) {
    if (!fromInventory) recordUnaccountedConfirmation(state, pending.ballId, now);
    const currentMob = state.mobs.get(pending.slot);
    const mob = (currentMob && identityOf(currentMob) === pending.identity ? currentMob : null) ||
      pending.mob ||
      null;
    if (!state.processed.has(pending.identity) && (!mob || !mob.thrownCounted)) {
      if (!mob || mob.counted) state.stats.thrown += 1;
    }
    if (mob) {
      mob.settled = true;
      mob.thrownCounted = true;
    }
    state.processed.set(pending.identity, now);
  }
  return true;
}

/** Sent throws at the given slots, settled because the body left the ground. */
function settleThrowsForEndedSlots(state, slots, { now = Date.now() } = {}) {
  const settled = [];
  const wanted = new Set(slots.map(parseSlot).filter((slot) => slot !== null));
  for (const [requestId, pending] of state.pending) {
    if (!pending.sent || !wanted.has(pending.slot)) continue;
    if (confirmAutoCaptureThrow(state, requestId, { now })) settled.push(requestId);
  }
  return settled;
}

function autoCaptureStatsSnapshot(state) {
  return { ...state.stats };
}

module.exports = {
  MAX_THROW_ATTEMPTS,
  PROCESSED_STILL_ON_GROUND_MS,
  createAutoCaptureState,
  resetAutoCaptureGameState,
  updateAutoCapturePlayer,
  updateAutoCaptureField,
  updateAutoCaptureBattle,
  collectAutoCaptureThrows,
  nextAutoCaptureRecheckDelay,
  isAutoCaptureThrowCurrent,
  filterAutoCaptureQueue,
  findAutoCaptureThrowBySlot,
  markAutoCaptureThrowSent,
  reportAutoCaptureSendResult,
  confirmAutoCaptureThrow,
  timeoutAutoCaptureThrow,
  resolveAutoCaptureThrow,
  settleThrowsForEndedSlots,
  recordExternalAutoCaptureBall,
  autoCaptureStatsSnapshot,
};
