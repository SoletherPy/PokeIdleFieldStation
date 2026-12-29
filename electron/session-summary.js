'use strict';

const MIN_RATE_DURATION_MS = 60_000;

function createSessionSummary() {
  let startedAt = null;
  const totals = {
    trainerXp: 0,
    pokemonXp: 0,
    gold: 0,
    spent: 0,
    defeats: 0,
    captures: 0,
    unpricedSpends: 0,
  };
  const pendingItemSpends = new Map();
  const pendingBallSpends = new Map();

  function isNumericPrice(value) {
    return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) &&
      Number.isFinite(Number(value)) && Number(value) >= 0;
  }

  function ballCost(ball) {
    if (isNumericPrice(ball?.priceGold)) return Number(ball.priceGold);
    // A partial catalog can name a ball before its replacement cost arrives.
    return (ball?.purchasable ?? ball?.compravel) === false ? 0 : null;
  }

  function start(timestamp = Date.now()) {
    if (startedAt == null && Number.isFinite(Number(timestamp))) {
      startedAt = Number(timestamp);
    }
  }

  function reset() {
    startedAt = null;
    for (const key of Object.keys(totals)) totals[key] = 0;
    pendingItemSpends.clear();
    pendingBallSpends.clear();
  }

  function reconcileItemPrices(itemPrices = {}) {
    let changed = false;
    for (const [itemId, count] of pendingItemSpends) {
      const price = itemPrices[itemId];
      if (!isNumericPrice(price)) continue;
      totals.spent += Math.max(0, Number(price)) * count;
      totals.unpricedSpends -= count;
      pendingItemSpends.delete(itemId);
      changed = true;
    }
    return changed;
  }

  function reconcileBallPrices(ballCatalog = []) {
    if (!Array.isArray(ballCatalog) || ballCatalog.length === 0 || pendingBallSpends.size === 0) {
      return false;
    }
    let changed = false;
    for (const [ballId, count] of pendingBallSpends) {
      const ball = ballCatalog.find((entry) => Number(entry?.id) === ballId);
      const cost = ballCost(ball);
      if (cost === null) continue;
      totals.spent += cost * count;
      totals.unpricedSpends -= count;
      pendingBallSpends.delete(ballId);
      changed = true;
    }
    return changed;
  }

  function recordEvents(events, { ballCatalog = [], itemPrices = {} } = {}) {
    if (!Array.isArray(events)) return false;
    let changed = reconcileItemPrices(itemPrices);
    changed = reconcileBallPrices(ballCatalog) || changed;

    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      const kind = event.k ?? event.t;
      if (kind === 'morte' && event.quem === 'selvagem') {
        totals.defeats += 1;
        totals.trainerXp += Number(event.xpTreinador ?? event.xp ?? 0) || 0;
        totals.pokemonXp += Number(event.xpPokemon ?? 0) || 0;
        totals.gold += Number(event.ouro) || 0;
        changed = true;
      } else if (kind === 'bossMorto') {
        totals.trainerXp += Number(event.xpTreinador ?? event.xp ?? 0) || 0;
        totals.pokemonXp += Number(event.xpPokemon ?? 0) || 0;
        totals.gold += Number(event.valor) || 0;
        changed = true;
      } else if (kind === 'capturado') {
        totals.captures += 1;
        changed = true;
      } else if (kind === 'bola') {
        const ballId = Number(event.ballId);
        const ball = Array.isArray(ballCatalog)
          ? ballCatalog.find((entry) => Number(entry?.id) === ballId)
          : null;
        const cost = ballCost(ball);
        if (cost !== null) {
          totals.spent += cost;
        } else {
          totals.unpricedSpends += 1;
          if (Number.isSafeInteger(ballId) && ballId > 0) {
            pendingBallSpends.set(ballId, (pendingBallSpends.get(ballId) || 0) + 1);
          }
        }
        changed = true;
      } else if (kind === 'cura' || kind === 'revive') {
        const price = itemPrices[event.itemId];
        if (isNumericPrice(price)) {
          totals.spent += Math.max(0, Number(price));
        } else {
          totals.unpricedSpends += 1;
          if (event.itemId != null && String(event.itemId) !== '') {
            const itemId = String(event.itemId);
            pendingItemSpends.set(itemId, (pendingItemSpends.get(itemId) || 0) + 1);
          }
        }
        changed = true;
      }
    }
    return changed;
  }

  function snapshot(now = Date.now()) {
    if (startedAt == null) return null;
    const elapsedMs = Math.max(0, Number(now) - startedAt);
    const rateDurationHours = Math.max(elapsedMs, MIN_RATE_DURATION_MS) / 3_600_000;
    const netProfit = totals.unpricedSpends === 0 ? totals.gold - totals.spent : null;
    return {
      startedAt,
      elapsedMs,
      trainerXp: totals.trainerXp,
      pokemonXp: totals.pokemonXp,
      gold: totals.gold,
      spent: totals.spent,
      netProfit,
      spendComplete: totals.unpricedSpends === 0,
      defeats: totals.defeats,
      captures: totals.captures,
      rates: {
        trainerXp: Math.round(totals.trainerXp / rateDurationHours),
        pokemonXp: Math.round(totals.pokemonXp / rateDurationHours),
        gold: Math.round(totals.gold / rateDurationHours),
        defeats: totals.defeats / rateDurationHours,
        captures: totals.captures / rateDurationHours,
      },
    };
  }

  return { start, reset, recordEvents, reconcileItemPrices, reconcileBallPrices, snapshot };
}

module.exports = { MIN_RATE_DURATION_MS, createSessionSummary };
