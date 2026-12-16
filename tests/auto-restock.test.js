'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  POTION_USE_THRESHOLD,
  selectRestockPokemon,
  planAutoRestock,
} = require('../electron/auto-restock');

const itemCatalog = [
  { id: 10, name: 'Small Potion', category: 'heal', healAmount: 100, npcPrice: 20 },
  { id: 11, name: 'Potion', category: 'heal', healAmount: 400, npcPrice: 80 },
  { id: 12, name: 'Hyper Potion', category: 'heal', healAmount: 800, npcPrice: 150 },
  { id: 20, name: 'Revive', category: 'revive', revivePct: 0.5, npcPrice: 100 },
  { id: 21, name: 'Max Revive', category: 'revive', revivePct: 1, npcPrice: 500 },
];

const ballCatalog = [
  { id: 1, nome: 'Poké Ball', compravel: true, catchRate: 10, priceGold: 10 },
  { id: 2, nome: 'Great Ball', compravel: true, catchRate: 30, priceGold: 100 },
  { id: 3, nome: 'Unavailable Ball', compravel: false, catchRate: 80, priceGold: 1 },
];

test('uses the first occupied party slot to size the potion', () => {
  const player = {
    activeId: 2,
    gold: 1000,
    pokemons: [
      { id: 2, slot: 2, level: 90, maxHp: 700 },
      { id: 1, slot: 1, level: 20, maxHp: 180 },
      { id: 3, level: 1000, maxHp: 9000 },
    ],
  };

  assert.equal(selectRestockPokemon(player).id, 1);
  assert.equal(planAutoRestock({ player, itemCatalog }).potion.itemId, 10);
  assert.equal(selectRestockPokemon({ pokemons: [{ id: 4, level: 99 }] }), null);
});

test('sizes the potion to the team Pokémon and configures the 20% use threshold', () => {
  const result = planAutoRestock({
    player: {
      activeId: 1,
      gold: 1000,
      pokemons: [{ id: 1, slot: 1, level: 50, maxHp: 500 }],
      items: {},
      automation: { autoBallSemParar: true, autoVoltarHunt: true },
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 0,
  });

  assert.equal(POTION_USE_THRESHOLD, 0.2);
  assert.deepEqual(result.potion, {
    itemId: 11,
    healing: 400,
    targetHealing: 400,
    stock: 0,
    purchaseQty: 1,
  });
  assert.deepEqual(result.orders[0], { t: 'shop.buy', kind: 'item', id: 11, qty: 1 });
  assert.equal(result.automationPacket.t, 'auto.set');
  assert.equal(result.automationPacket.hpLimiar, 0.2);
  assert.equal(result.automationPacket.autoPotion, true);
  assert.deepEqual(result.automationPacket.potionIds, [11]);
  assert.equal(result.automationPacket.autoBallSemParar, true);
  assert.equal(result.automationPacket.autoVoltarHunt, true);
});

test('prefers a close lower potion over a much larger heal for a smaller team Pokémon', () => {
  const result = planAutoRestock({
    player: {
      gold: 1000,
      pokemons: [{ id: 1, slot: 1, level: 50, maxHp: 180 }],
      items: {},
    },
    itemCatalog,
    defeatsPerHour: 0,
  });

  assert.equal(result.potion.targetHealing, 144);
  assert.equal(result.potion.itemId, 10);
  assert.equal(result.potion.healing, 100);
});

test('reserves potion funds before selecting the ball tier and buying hourly stock', () => {
  const result = planAutoRestock({
    player: {
      gold: 380,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: {},
      balls: { 2: 1 },
      automation: { autoRevive: false },
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 4,
  });

  assert.equal(result.reservedPotionGold, 80);
  assert.equal(result.ball.id, 2);
  assert.equal(result.ball.targetStock, 4);
  assert.equal(result.ball.purchaseQty, 3);
  assert.deepEqual(result.orders, [
    { t: 'shop.buy', kind: 'item', id: 11, qty: 1 },
    { t: 'shop.buy', kind: 'ball', id: 2, qty: 3 },
  ]);
  assert.deepEqual(result.automationPacket.ballIds, [2]);
});

test('chooses a lower ball tier when that is the only tier that meets hourly demand', () => {
  const result = planAutoRestock({
    player: {
      gold: 500,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: { 11: 1, 20: 1 },
      balls: {},
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 10,
  });

  assert.equal(result.ball.id, 1);
  assert.equal(result.ball.purchaseQty, 10);
  assert.deepEqual(result.orders, [{ t: 'shop.buy', kind: 'ball', id: 1, qty: 10 }]);
});

test('waits until ball stock is low and prefers coverage when no tier can meet the full target', () => {
  const options = {
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 4,
  };
  const healthyStock = planAutoRestock({
    ...options,
    player: {
      gold: 100,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: { 11: 1 },
      balls: { 1: 2 },
    },
  });
  assert.equal(healthyStock.ball, null);

  const lowFunds = planAutoRestock({
    ...options,
    player: {
      gold: 39,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: { 11: 1 },
      balls: {},
    },
  });
  assert.equal(lowFunds.ball.id, 1);
  assert.equal(lowFunds.ball.purchaseQty, 3);
});

test('does not spend on balls or revives when potion reserve cannot be funded', () => {
  const result = planAutoRestock({
    player: {
      gold: 50,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: {},
      balls: {},
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 10,
  });

  assert.equal(result.reservedPotionGold, 50);
  assert.equal(result.remainingGold, 0);
  assert.deepEqual(result.orders, []);
});

test('buys only a basic revive, one at a time, after potion and ball needs', () => {
  const result = planAutoRestock({
    player: {
      gold: 300,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: { 11: 1 },
      balls: {},
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 1,
  });

  assert.equal(result.revive.itemId, 20);
  assert.equal(result.revive.purchaseQty, 1);
  assert.deepEqual(result.orders, [
    { t: 'shop.buy', kind: 'ball', id: 2, qty: 1 },
    { t: 'shop.buy', kind: 'item', id: 20, qty: 1 },
  ]);
  assert.equal(result.automationPacket.autoRevive, true);
  assert.deepEqual(result.automationPacket.reviveIds, [20]);
});

test('maintains one basic revive even when Auto Restock options are all disabled', () => {
  const options = {
    itemCatalog,
    refillPotions: false,
    refillPokeballs: false,
    refillRevives: false,
    ensureBasicRevive: true,
  };
  const missing = planAutoRestock({
    ...options,
    player: { gold: 100, items: {} },
  });

  assert.equal(missing.revive.itemId, 20);
  assert.equal(missing.revive.purchaseQty, 1);
  assert.deepEqual(missing.orders, [
    { t: 'shop.buy', kind: 'item', id: 20, qty: 1 },
  ]);
  assert.equal(missing.automationPacket.autoRevive, undefined);

  const stocked = planAutoRestock({
    ...options,
    player: { gold: 100, items: { 20: 1 } },
  });
  assert.equal(stocked.revive.stock, 1);
  assert.equal(stocked.revive.purchaseQty, 0);
  assert.deepEqual(stocked.orders, []);
});

test('recognizes the basic Revive by its stable item ID when catalog metadata is missing', () => {
  const result = planAutoRestock({
    player: { gold: 100, items: {} },
    itemCatalog: [
      { id: 205, npcPrice: 100 },
      { id: 206, category: 'revive', revivePct: 1, npcPrice: 5000 },
    ],
    refillPotions: false,
    refillPokeballs: false,
    refillRevives: false,
    ensureBasicRevive: true,
  });

  assert.equal(result.revive.itemId, 205);
  assert.equal(result.revive.purchaseQty, 1);
  assert.deepEqual(result.orders, [
    { t: 'shop.buy', kind: 'item', id: 205, qty: 1 },
  ]);
});

test('does not request more than one basic revive or spend unavailable funds', () => {
  const options = {
    itemCatalog,
    refillPotions: false,
    refillPokeballs: false,
    refillRevives: false,
    ensureBasicRevive: true,
  };
  const alreadyStocked = planAutoRestock({
    ...options,
    player: { gold: 1000, items: { 20: 3 } },
  });
  assert.equal(alreadyStocked.revive.purchaseQty, 0);
  assert.deepEqual(alreadyStocked.orders, []);

  const insufficientFunds = planAutoRestock({
    ...options,
    player: { gold: 99, items: {} },
  });
  assert.equal(insufficientFunds.revive.purchaseQty, 0);
  assert.deepEqual(insufficientFunds.orders, []);
});

test('uses route clear rate as a conservative defeats-per-hour fallback and avoids redundant stock', () => {
  const result = planAutoRestock({
    player: {
      gold: 1000,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: { 11: 1, 20: 1 },
      balls: { 2: 8 },
    },
    itemCatalog,
    ballCatalog,
    route: { clearsPerHour: 6 },
  });

  assert.equal(result.ball, null);
  assert.deepEqual(result.orders, []);
});

test('respects each independent restock toggle', () => {
  const result = planAutoRestock({
    player: {
      gold: 1000,
      pokemons: [{ id: 1, slot: 1, level: 10, maxHp: 500 }],
      items: {},
      balls: {},
    },
    itemCatalog,
    ballCatalog,
    defeatsPerHour: 2,
    refillPotions: false,
    refillPokeballs: true,
    refillRevives: false,
  });

  assert.equal(result.potion, null);
  assert.equal(result.revive, null);
  assert.equal(result.ball.purchaseQty, 2);
  assert.deepEqual(result.orders, [
    { t: 'shop.buy', kind: 'ball', id: 2, qty: 2 },
  ]);
  assert.equal(result.automationPacket.hpLimiar, undefined);
});

test('firstTeamPokemon selects the first occupied slot regardless of list order, level, or active partner', () => {
  const { firstTeamPokemon } = require('../electron/team');
  const player = {
    activeId: 9,
    pokemons: [
      { id: 1, slot: null, level: 99 },
      { id: 9, slot: 2, level: 50 },
      { id: 7, slot: 0, level: 12 },
      { id: 8, slot: 1, level: 40 },
    ],
  };
  assert.equal(firstTeamPokemon(player).id, 7);
  assert.equal(firstTeamPokemon({
    pokemons: [{ id: 1, slot: null }, { id: 2, slot: 4 }, { id: 3, slot: 1 }],
  }).id, 3);
  assert.equal(firstTeamPokemon({
    pokemons: [{ id: 1, slot: null }],
  }), null);
});

test('unfunded potion or revive plans do not overwrite configured IDs with out-of-stock items', () => {
  const result = planAutoRestock({
    player: {
      activeId: 1,
      gold: 0,
      pokemons: [{ id: 1, slot: 1, level: 50, maxHp: 500 }],
      items: {},
      balls: {},
      automation: { potionIds: [10], reviveIds: [20] },
    },
    itemCatalog,
    ballCatalog,
    refillPotions: true,
    refillRevives: true,
    defeatsPerHour: 0,
  });

  assert.equal(result.orders.length, 0);
  assert.deepEqual(result.automationPacket.potionIds, [10]);
  assert.deepEqual(result.automationPacket.reviveIds, [20]);
});

test('sanitizes null or malformed automation fields before emitting auto.set packets', () => {
  const result = planAutoRestock({
    player: {
      activeId: 1,
      gold: 1000,
      pokemons: [{ id: 1, slot: 1, level: 50, maxHp: 500 }],
      items: { 11: 1 },
      automation: {
        potionIds: null,
        ballIds: ['2', 0, -1, 'bad'],
        reviveIds: null,
        hpLimiar: null,
        prey: null,
        bounties: null,
      },
    },
    itemCatalog,
    refillPotions: false,
    refillPokeballs: false,
    refillRevives: false,
    ensureBasicRevive: false,
  });

  assert.equal(result.automationPacket.potionIds, undefined);
  assert.deepEqual(result.automationPacket.ballIds, [2]);
  assert.equal(result.automationPacket.reviveIds, undefined);
  assert.equal(result.automationPacket.hpLimiar, undefined);
  assert.equal(result.automationPacket.prey, undefined);
  assert.equal(result.automationPacket.bounties, undefined);
});
