'use strict';

const { firstTeamPokemon } = require('./team');

const POTION_USE_THRESHOLD = 0.2;
const DEFAULT_COVERAGE_HOURS = 1;
const MAX_COVERAGE_HOURS = 24;
const MAX_STOCK_TARGET = 9999;
const BASIC_REVIVE_ITEM_ID = 205;
const AUTO_SET_FIELDS = [
  'autoBallAteCapturar', 'autoBallSemParar', 'autoBall',
  'ballIds',
  'autoRevive', 'reviveIds',
  'autoPotion', 'potionIds',
  'hpLimiar',
  'autoVoltarHunt',
  'pvpAutoFila',
];

function asCatalogList(catalog) {
  if (Array.isArray(catalog)) return catalog;
  if (catalog instanceof Map) return [...catalog.values()];
  return [];
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function nonnegativeInteger(value) {
  return Math.max(0, Math.floor(positiveNumber(value)));
}

function readInventory(inventory, id) {
  if (!inventory || typeof inventory !== 'object') return 0;
  return nonnegativeInteger(inventory[id] ?? inventory[String(id)]);
}

function potionHealing(item, maxHp) {
  const fixedHealing = positiveNumber(item.healAmount);
  if (fixedHealing) return fixedHealing;
  const percentageHealing = positiveNumber(item.healPct);
  return percentageHealing ? percentageHealing * maxHp : 0;
}

function selectPotion(itemCatalog, maxHp) {
  const targetHealing = maxHp * (1 - POTION_USE_THRESHOLD);
  const potions = asCatalogList(itemCatalog)
    .filter((item) => item?.category === 'heal')
    .map((item) => ({
      item,
      id: Number(item.id),
      price: positiveNumber(item.npcPrice),
      healing: potionHealing(item, maxHp),
    }))
    .filter((entry) => (
      Number.isSafeInteger(entry.id) && entry.id > 0 && entry.price > 0 && entry.healing > 0
    ));

  if (!potions.length) return null;
  potions.sort((a, b) => (
    Math.abs(a.healing - targetHealing) - Math.abs(b.healing - targetHealing) ||
    a.healing - b.healing ||
    a.price - b.price
  ));
  return { ...potions[0], targetHealing };
}

function isBasicRevive(item) {
  if (Number(item?.id) === BASIC_REVIVE_ITEM_ID) return true;
  if (item?.revivePct != null && Number.isFinite(Number(item.revivePct))) {
    return Number(item.revivePct) > 0 && Number(item.revivePct) < 1;
  }
  return /^revive$/i.test(String(item?.name ?? item?.nome ?? '').trim());
}

function selectBasicRevive(itemCatalog) {
  const revives = asCatalogList(itemCatalog)
    .filter((item) => (
      (item?.category === 'revive' || Number(item?.id) === BASIC_REVIVE_ITEM_ID) &&
      isBasicRevive(item)
    ))
    .map((item) => ({
      item,
      id: Number(item.id),
      price: positiveNumber(item.npcPrice),
      revivePct: positiveNumber(item.revivePct),
    }))
    .filter((entry) => (
      Number.isSafeInteger(entry.id) && entry.id > 0 && entry.price > 0
    ));

  return revives.sort((a, b) => (
    (a.revivePct || 0.5) - (b.revivePct || 0.5) ||
    a.price - b.price
  ))[0] ?? null;
}

function resolveDefeatsPerHour(defeatsPerHour, route) {
  const rate = defeatsPerHour ?? route?.defeatsPerHour ?? route?.clearsPerHour;
  return Number.isFinite(Number(rate)) && Number(rate) > 0 ? Number(rate) : 0;
}

const AUTO_SET_BOOLEAN_FIELDS = new Set([
  'autoBallAteCapturar', 'autoBallSemParar', 'autoBall',
  'autoRevive', 'autoPotion', 'autoVoltarHunt', 'pvpAutoFila',
]);
const AUTO_SET_ID_LIST_FIELDS = new Set(['ballIds', 'reviveIds', 'potionIds']);

function buildAutomationPacket(player, { potion, ball, revive }) {
  const current = player?.automation && typeof player.automation === 'object'
    ? player.automation
    : {};
  const packet = { t: 'auto.set' };
  for (const field of AUTO_SET_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(current, field)) continue;
    const value = current[field];
    if (AUTO_SET_BOOLEAN_FIELDS.has(field)) {
      if (typeof value === 'boolean') packet[field] = value;
    } else if (AUTO_SET_ID_LIST_FIELDS.has(field)) {
      if (Array.isArray(value)) {
        packet[field] = value
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0)
          .slice(0, 100);
      }
    } else if (field === 'hpLimiar') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
        packet.hpLimiar = value;
      }
    }
  }

  if (potion) {
    packet.autoPotion = true;
    packet.potionIds = [potion.id];
    packet.hpLimiar = POTION_USE_THRESHOLD;
  }
  if (ball) packet.ballIds = [ball.id];
  if (revive) {
    packet.autoRevive = true;
    packet.reviveIds = [revive.id];
  }
  return packet;
}

/**
 * Plan a restock from the official state/catalog payloads.
 * `itemCatalog` is the welcome payload's `itensNossos`; `ballCatalog` is
 * `catalogoBolas`. Prefer explicit defeats/hour; `route.clearsPerHour` is the
 * conservative fallback. The plan is pure; callers send `orders` and then
 * `automationPacket` through the game's existing transport.
 *
 * @param {object} options
 * @param {object} options.player Official player snapshot (`pokemons`, `gold`,
 *   `items`, `balls`, `automation`).
 * @param {Array|Map} [options.itemCatalog]
 * @param {Array} [options.ballCatalog]
 * @param {number} [options.defeatsPerHour]
 * @param {object} [options.route] Route Scout report route.
 * @param {number} [options.coverageHours=1] Desired ball coverage, capped at 24h.
 * @returns {object} Recommended purchases and official `shop.buy`/`auto.set` packets.
 */
function planAutoRestock({
  player,
  itemCatalog = [],
  ballCatalog = [],
  defeatsPerHour,
  route,
  coverageHours = DEFAULT_COVERAGE_HOURS,
  refillPotions = true,
  refillPokeballs = true,
  refillRevives = true,
  ensureBasicRevive = false,
} = {}) {
  const pokemon = firstTeamPokemon(player);
  const maxHp = positiveNumber(pokemon?.maxHp);
  const potion = refillPotions && maxHp ? selectPotion(itemCatalog, maxHp) : null;
  const revive = refillRevives || ensureBasicRevive ? selectBasicRevive(itemCatalog) : null;
  const funds = nonnegativeInteger(player?.gold ?? player?.coins ?? player?.ouro);
  const items = player?.items ?? {};
  const balls = player?.balls ?? {};

  const potionStock = potion ? readInventory(items, potion.id) : 0;
  const potionQty = potion ? Math.max(0, 1 - potionStock) : 0;
  const potionCost = potionQty * (potion?.price ?? 0);
  const potionFunded = potionCost === 0 || potionCost <= funds;
  let remainingGold = potionFunded ? funds - potionCost : 0;
  const reviveStock = revive ? readInventory(items, revive.id) : 0;
  let reviveQty = 0;
  if (
    ensureBasicRevive &&
    revive &&
    reviveStock < 1 &&
    potionFunded &&
    revive.price <= remainingGold
  ) {
    reviveQty = 1;
    remainingGold -= revive.price;
  }

  const validCoverage = Number.isFinite(Number(coverageHours)) && Number(coverageHours) > 0
    ? Math.min(MAX_COVERAGE_HOURS, Number(coverageHours))
    : DEFAULT_COVERAGE_HOURS;
  const rate = resolveDefeatsPerHour(defeatsPerHour, route);
  const targetBalls = refillPokeballs
    ? Math.min(MAX_STOCK_TARGET, Math.ceil(rate * validCoverage))
    : 0;
  const totalBallStock = Object.values(balls).reduce(
    (total, quantity) => total + nonnegativeInteger(quantity),
    0,
  );
  const ballReorderPoint = targetBalls > 0 ? Math.max(1, Math.ceil(targetBalls * 0.25)) : 0;
  const ballDeficit = totalBallStock <= ballReorderPoint
    ? Math.max(0, targetBalls - totalBallStock)
    : 0;
  const ballCatalogEntries = asCatalogList(ballCatalog)
    .filter((ball) => ball?.compravel === true)
    .map((ball) => ({
      ball,
      id: Number(ball.id),
      price: positiveNumber(ball.priceGold),
      catchRate: positiveNumber(ball.catchRate),
    }))
    .filter((entry) => (
      Number.isSafeInteger(entry.id) &&
      entry.id > 0 &&
      entry.price > 0 &&
      entry.catchRate > 0
    ))
    .sort((a, b) => b.catchRate - a.catchRate || a.price - b.price);

  let ball = null;
  let ballQty = 0;
  if (potionFunded && ballDeficit > 0) {
    ball = ballCatalogEntries.find((entry) => (
      entry.price * ballDeficit <= remainingGold
    )) ?? [...ballCatalogEntries]
      .filter((entry) => entry.price <= remainingGold)
      .sort((a, b) => a.price - b.price || b.catchRate - a.catchRate)[0] ?? null;
    if (ball) {
      ballQty = Math.min(ballDeficit, Math.floor(remainingGold / ball.price));
      remainingGold -= ballQty * ball.price;
    }
  }

  if (
    !ensureBasicRevive &&
    revive &&
    reviveStock < 1 &&
    potionFunded &&
    revive.price <= remainingGold
  ) {
    reviveQty = 1;
    remainingGold -= revive.price;
  }

  const orders = [];
  const orderCosts = [];
  if (potion && potionQty > 0 && potionFunded) {
    orders.push({ t: 'shop.buy', kind: 'item', id: potion.id, qty: potionQty });
    orderCosts.push(potionCost);
  }
  if (ball && ballQty > 0) {
    orders.push({ t: 'shop.buy', kind: 'ball', id: ball.id, qty: ballQty });
    orderCosts.push(ball.price * ballQty);
  }
  if (revive && reviveQty > 0) {
    orders.push({ t: 'shop.buy', kind: 'item', id: revive.id, qty: reviveQty });
    orderCosts.push(revive.price * reviveQty);
  }

  const automationPacket = buildAutomationPacket(player, {
    potion: potion && (potionStock > 0 || (potionQty > 0 && potionFunded)) ? potion : null,
    ball: ballQty > 0 ? ball : null,
    revive: refillRevives && revive && (reviveStock > 0 || reviveQty > 0) ? revive : null,
  });

  return {
    pokemon: pokemon ? { id: pokemon.id, level: pokemon.level, maxHp } : null,
    potion: potion ? {
      itemId: potion.id,
      healing: potion.healing,
      targetHealing: potion.targetHealing,
      stock: potionStock,
      purchaseQty: potionQty && potionFunded ? potionQty : 0,
    } : null,
    ball: ball ? {
      id: ball.id,
      catchRate: ball.catchRate,
      defeatsPerHour: rate,
      targetStock: targetBalls,
      stock: readInventory(balls, ball.id),
      totalStock: totalBallStock,
      purchaseQty: ballQty,
    } : null,
    revive: revive ? {
      itemId: revive.id,
      stock: reviveStock,
      purchaseQty: reviveQty,
    } : null,
    reservedPotionGold: potionFunded ? potionCost : funds,
    remainingGold,
    orders,
    orderCosts,
    automationPacket,
  };
}

module.exports = {
  POTION_USE_THRESHOLD,
  selectRestockPokemon: firstTeamPokemon,
  planAutoRestock,
};
