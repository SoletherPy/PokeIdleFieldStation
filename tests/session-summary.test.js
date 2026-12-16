'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionSummary } = require('../electron/session-summary');

test('session summary aggregates hunt rewards, pace, captures, and catalog-priced ball spend', () => {
  const summary = createSessionSummary();
  summary.start(1_000);
  const changed = summary.recordEvents([
    { k: 'morte', quem: 'selvagem', xpTreinador: 120, xpPokemon: 80, ouro: 15 },
    { k: 'morte', quem: 'jogador', xpTreinador: 900, ouro: 900 },
    { k: 'bossMorto', xpTreinador: 30, xpPokemon: 20, valor: 45 },
    { k: 'capturado', pokemon: { speciesId: 25 } },
    { k: 'bola', ballId: 2 },
  ], {
    ballCatalog: [{ id: 2, priceGold: 10 }],
  });

  assert.equal(changed, true);
  assert.deepEqual(summary.snapshot(3_601_000), {
    startedAt: 1_000,
    elapsedMs: 3_600_000,
    trainerXp: 150,
    pokemonXp: 100,
    gold: 60,
    spent: 10,
    netProfit: 50,
    spendComplete: true,
    defeats: 1,
    captures: 1,
    rates: {
      trainerXp: 150,
      pokemonXp: 100,
      gold: 60,
      defeats: 1,
      captures: 1,
    },
  });
});

test('session summary withholds net profit when observed expenses cannot be priced', () => {
  const summary = createSessionSummary();
  summary.start(5_000);
  summary.recordEvents([
    { k: 'morte', quem: 'selvagem', xp: 20, ouro: 7 },
    { k: 'bola', ballId: 999 },
    { k: 'cura', itemId: 123 },
  ]);

  const snapshot = summary.snapshot(65_000);
  assert.equal(snapshot.gold, 7);
  assert.equal(snapshot.spent, 0);
  assert.equal(snapshot.spendComplete, false);
  assert.equal(snapshot.netProfit, null);
  assert.equal(snapshot.rates.trainerXp, 1200);
  assert.equal(snapshot.pokemonXp, 0);
  assert.equal(snapshot.rates.pokemonXp, 0);
});

test('generic xp credits only the trainer for wild and boss defeats', () => {
  const summary = createSessionSummary();
  summary.start(0);
  summary.recordEvents([
    { k: 'morte', quem: 'selvagem', xp: 20 },
    { k: 'bossMorto', xp: 30 },
  ]);
  const snapshot = summary.snapshot(60_000);
  assert.equal(snapshot.trainerXp, 50);
  assert.equal(snapshot.pokemonXp, 0);
});

test('battle events using the t discriminator contribute to the same session totals', () => {
  const summary = createSessionSummary();
  summary.start(0);
  summary.recordEvents([
    { t: 'bola', ballId: 1 }, { t: 'capturado' }, { t: 'morte', quem: 'selvagem', ouro: 25 },
  ], { ballCatalog: [{ id: 1, priceGold: 10 }] });
  const { defeats, captures, netProfit } = summary.snapshot(60000);
  assert.deepEqual({ defeats, captures, netProfit }, { defeats: 1, captures: 1, netProfit: 15 });
});

test('session summary reprices pending item spends when the catalog arrives later', () => {
  const summary = createSessionSummary();
  summary.start(1_000);
  summary.recordEvents([
    { k: 'morte', quem: 'selvagem', xp: 20, ouro: 100 },
    { k: 'cura', itemId: 123 },
    { k: 'revive', itemId: 123 },
  ]);

  assert.equal(summary.snapshot(2_000).netProfit, null);
  assert.equal(summary.reconcileItemPrices({ 123: 25 }), true);
  assert.equal(summary.reconcileItemPrices({ 123: 25 }), false);
  assert.deepEqual(
    {
      spent: summary.snapshot(2_000).spent,
      spendComplete: summary.snapshot(2_000).spendComplete,
      netProfit: summary.snapshot(2_000).netProfit,
    },
    { spent: 50, spendComplete: true, netProfit: 50 },
  );
});

test('session summary can be reset on a new game page session', () => {
  const summary = createSessionSummary();
  assert.equal(summary.snapshot(), null);
  summary.start(10);
  summary.recordEvents([{ k: 'capturado' }]);
  summary.reset();
  assert.equal(summary.snapshot(20), null);
  assert.equal(summary.reconcileItemPrices({ 123: 25 }), false);
  summary.start(30);
  assert.equal(summary.snapshot(40).captures, 0);
});

test('non-purchasable catalog balls and 0-price items resolve at 0 spend so netProfit remains complete', () => {
  const summary = createSessionSummary();
  summary.start(1_000);
  summary.recordEvents([
    { k: 'morte', quem: 'selvagem', ouro: 80 },
    { k: 'bola', ballId: 99 },
    { k: 'cura', itemId: 500 },
  ], {
    ballCatalog: [{ id: 99, nome: 'Beast Ball', compravel: false, priceGold: null }],
    itemPrices: { 500: 0 },
  });

  const snapshot = summary.snapshot(61_000);
  assert.equal(snapshot.spent, 0);
  assert.equal(snapshot.spendComplete, true);
  assert.equal(snapshot.netProfit, 80);
});
