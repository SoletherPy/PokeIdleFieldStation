'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createConfigStore } = require('../electron/config-store');
const { normalizeMarket, matchListing, askLevels, MarketSniper } = require('../electron/market-sniping');
const marketChart = require('../electron/ui/modules/market-chart');

const rule = { enabled: true, itemId: 70000, currency: 'gems', maxPrice: 40, qty: 3, bought: 0 };
const row = { id: 33, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 40, qtd: 8, vendedorId: 2 };
const frame = { t: 'market', aba: 'item', itemId: 70000, moeda: 'orb', linhas: [row] };
const player = { gold: 10000, orbs: 200, id: '1' };

function setup(options = {}) {
  const packets = [], log = [], history = [], savedMarkets = [];
  const market = new MarketSniper({
    send: packet => packets.push(packet), forget() {},
    remember: id => history.push(id),
    activity: code => log.push(code),
    onRulesChanged: next => savedMarkets.push(structuredClone(next)),
    ...options,
  });
  market.configure({ enabled: true, rules: [structuredClone(rule)] });
  market.catalog.set(70000, 'Boss Token');
  market.catalog.set(70011, 'Key Fragment');
  return { market, packets, log, history, savedMarkets };
}

test('market requires exact currency, item, open listing, valid quantities and elapsed hold', () => {
  const match = changes => matchListing(rule, { ...frame, linhas: [{ ...row, ...changes }] }, player, new Set(), 100);
  assert.equal(match({ compravelEm: 100 }).code, 'buy');
  assert.equal(match({ expiraEm: 0 }).code, 'buy');
  assert.equal(match({ preco: 41 }).code, 'price');
  assert.equal(match({ compravelEm: 101 }).code, 'held');
  for (const changes of [
    { id: 0 }, { tipo: 'pokemon' }, { itemId: 70001 }, { moeda: 'gold' }, { vendedorId: 1 },
    { qtd: 0 }, { preco: 0 }, { preco: 2.5 }, { estado: 'vendido' }, { expiraEm: 100 },
  ]) assert.notEqual(match(changes).code, 'buy');
  assert.equal(matchListing(rule, { ...frame, moeda: 'gold' }, player, new Set(), 100).code, 'invalid');
  assert.equal(matchListing({ ...rule, enabled: false }, frame, player, new Set(), 100).code, 'invalid');
  assert.equal(matchListing({ ...rule, bought: 3 }, frame, player, new Set(), 100).code, 'invalid');
});

test('buy quantity respects remaining target, listing stock, and affordable balance in the selected currency', () => {
  for (const orbs of [39, null, undefined, NaN, '40', Infinity]) {
    assert.equal(matchListing(rule, frame, { ...player, orbs }, new Set(), 0).code, 'funds');
  }
  // Wants 3 units at 40 orbs, listing has 8, balance 90 orbs -> affordable is 2.
  assert.equal(matchListing(rule, frame, { ...player, orbs: 90 }, new Set(), 0).qty, 2);
  // Balance 200 orbs, already bought 2 of 3 -> remaining is 1.
  assert.equal(matchListing({ ...rule, bought: 2 }, frame, player, new Set(), 0).qty, 1);
  // Listing has only 2 units while wanting 5 -> caps at listing stock (2).
  assert.equal(matchListing({ ...rule, qty: 5 }, { ...frame, linhas: [{ ...row, qtd: 2 }] }, player, new Set(), 0).qty, 2);

  const gold = { ...rule, currency: 'gold', qty: 2 };
  const offers = {
    ...frame, moeda: 'gold',
    linhas: [row, { ...row, preco: 38, id: 4, qtd: 5 }].map(r => ({ ...r, moeda: 'gold' })),
  };
  const matched = matchListing(gold, offers, { ...player, gold: 80 }, new Set(), 0);
  assert.equal(matched.listing.id, 4);
  assert.equal(matched.qty, 2);
  assert.equal(matchListing(gold, offers, { ...player, gold: 37 }, new Set(), 0).code, 'funds');
  assert.equal(normalizeMarket({ rules: [{ ...rule, qty: 0 }, { ...rule, currency: 'orb' }] }).rules.length, 0);
  // Legacy reserve rules normalize safely disabled.
  const legacy = normalizeMarket({
    enabled: true,
    rules: [{ enabled: true, itemId: 70000, currency: 'gems', maxPrice: 40, reserve: 10 }],
  });
  assert.equal(legacy.enabled, false);
  assert.deepEqual(legacy.rules, [{ itemId: 70000, currency: 'gems', maxPrice: 40, qty: 1, bought: 0, enabled: false }]);
});

test('askLevels aggregates ascending prices, tracks held quantities, and excludes invalid or expired listings', () => {
  const bookFrame = {
    t: 'market', aba: 'item', itemId: 70000, moeda: 'orb',
    linhas: [
      { id: 1, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 45, qtd: 3, vendedorId: 2 },
      { id: 2, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 38, qtd: 4, vendedorId: 3, compravelEm: 200 },
      { id: 3, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 38, qtd: 6, vendedorId: 4, compravelEm: 100 },
      { id: 4, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 30, qtd: 2, vendedorId: 5, expiraEm: 100 },
      { id: 5, tipo: 'item', itemId: 70000, moeda: 'orb', preco: 31, qtd: 2, vendedorId: 5, estado: 'vendido' },
      { id: 6, tipo: 'pokemon', itemId: 70000, moeda: 'orb', preco: 32, qtd: 1, vendedorId: 5 },
      { id: 7, tipo: 'item', itemId: 70011, moeda: 'orb', preco: 33, qtd: 1, vendedorId: 5 },
      { id: 8, tipo: 'item', itemId: 70000, moeda: 'gold', preco: 34, qtd: 1, vendedorId: 5 },
    ],
  };
  assert.deepEqual(askLevels(bookFrame, 100), [
    { price: 38, units: 10, held: 4 },
    { price: 45, units: 3, held: 0 },
  ]);
  assert.deepEqual(askLevels({ ...bookFrame, linhas: null }, 100), []);
});

test('read-only previews watch pairs, ignore stale replies, share polling fairly, and never authorize buys', () => {
  const { market, packets, log, history } = setup();
  market.watchPair({ itemId: 70000, currency: 'gems' });
  market.poll(100);
  assert.deepEqual(packets[0], {
    t: 'market.atualizar',
    pedidos: [{ t: 'market.itens' }, { t: 'market.item', itemId: 70000, moeda: 'orb' }],
  });
  // Summary frame updates minGold/minOrb, 7d averages, and pair history without completing or buying.
  market.receive({
    t: 'market', aba: 'itens',
    resumo: { 70000: { minGold: 12000, minOrb: 40 }, 70011: { minGold: 4500, minOrb: 0 } },
    medias: { 70000: { gold: { media: 12400, unidades: 80 }, orb: { media: 42, unidades: 19 } } },
  }, player, 105, 105);
  assert.deepEqual(market.snapshot().summary, {
    70000: { gold: 12000, gems: 40 },
    70011: { gold: 4500, gems: null },
  });
  assert.deepEqual(market.snapshot().avg7d, { avg: 42, units: 19 });
  assert.equal(market.snapshot().history.length, 1);
  // Stale reply for another item or currency is ignored.
  market.receive({ ...frame, itemId: 70011 }, player, 106, 106);
  market.receive({ ...frame, moeda: 'gold' }, player, 107, 107);
  assert.equal(market.snapshot().levels, null);
  // Matching detail reply populates book, appends history, and NEVER buys even though rule is enabled and matches!
  market.receive(frame, player, 110, 110);
  assert.deepEqual(market.snapshot().levels, [{ price: 40, units: 8, held: 0 }]);
  assert.equal(market.snapshot().history.length, 2);
  assert.equal(market.snapshot().updatedAt, 110);
  assert.equal(packets.length, 1);
  assert.deepEqual(log, []);
  assert.deepEqual(history, []);

  // Fair alternation: 5s later the rule scanner gets its turn.
  market.poll(5100);
  assert.deepEqual(packets[1], { t: 'market.item', itemId: 70000, moeda: 'orb' });
  // Switching watch clears old levels without cancelling the rule scan.
  market.watchPair({ itemId: 70011, currency: 'gold' });
  assert.equal(market.snapshot().levels, null);
  // Leaving Market stops the watch but keeps the account's data for this session.
  market.watchPair(null);
  assert.equal(market.snapshot(), null);
  assert.equal(market.summary[70000].gems, 40);
  // Disconnect clears cached history and averages.
  market.disconnect();
  assert.deepEqual(market.summary, {});
  assert.equal(market.history.size, 0);
  assert.deepEqual(market.averages, {});
});

const gemsPair = { itemId: 70000, currency: 'gems' };
const summaryFrame = { t: 'market', aba: 'itens', resumo: {
  70000: { minGold: 12000, minOrb: 40 }, 70011: { minGold: 4500 },
} };

function openPreview() {
  const context = setup();
  const { market } = context;
  market.configure({ enabled: false, rules: [] });
  market.watchPair(gemsPair);
  market.poll(0);
  market.receive(summaryFrame, player, 10, 10);
  market.receive(frame, player, 20, 20);
  return context;
}

test('warm reopen restores cached levels, independently revalidates detail and summary, and clears on disconnect', () => {
  const { market, packets } = openPreview();
  const initial = market.snapshot();
  assert.equal(initial.summaryAt, 10);
  assert.equal(initial.updatedAt, 20);
  market.watchPair(null);
  market.watchPair(gemsPair);
  const warm = market.snapshot();
  assert.equal(warm.summary, initial.summary);
  assert.equal(warm.levels, initial.levels);
  assert.equal(warm.updatedAt, 20);
  market.poll(5019);
  assert.equal(packets.length, 1);
  market.poll(5020);
  assert.deepEqual(packets.at(-1), { t: 'market.item', itemId: 70000, moeda: 'orb' });
  assert.equal(market.pending.preview, true);
  market.receive(frame, player, 5030, 5030);
  assert.equal(market.snapshot().summaryAt, 10);
  assert.equal(market.snapshot().levels, initial.levels);
  assert.equal(market.snapshot().updatedAt, 5030);
  market.watchPair(null);
  market.poll(60000);
  assert.equal(packets.length, 2);
  market.watchPair(gemsPair);
  market.poll(60001);
  assert.equal(packets.at(-1).t, 'market.atualizar');
  assert.equal(market.snapshot().levels, initial.levels);
  market.onError('market.atualizarEspera');
  assert.equal(market.snapshot().readFailed, true);
  assert.equal(market.snapshot().levels, initial.levels);
  assert.equal(market.snapshot().updatedAt, 5030);
  market.disconnect();
  market.watchPair(gemsPair);
  assert.equal(market.snapshot().levels, null);
  assert.equal(market.snapshot().summaryAt, null);
  assert.ok(market.snapshot().summaryRevision > initial.summaryRevision);
  assert.equal(market.books.size, 0);
});

test('summary revisions follow changed prices and removals, never repeated timestamps or book depth alone', () => {
  const { market } = openPreview();
  const initial = market.snapshot();
  market.receive(summaryFrame, player, 100, 100);
  assert.equal(market.snapshot().summaryAt, 100);
  assert.equal(market.snapshot().summary, initial.summary);
  market.receive({ ...frame, linhas: [{ ...row, qtd: 1 }] }, player, 110, 110);
  assert.equal(market.snapshot().summaryRevision, initial.summaryRevision);
  assert.equal(market.snapshot().summary, initial.summary);
  assert.notEqual(market.snapshot().levels, initial.levels);
  market.receive({ ...frame, linhas: [] }, player, 120, 120);
  assert.equal(market.snapshot().summary[70000].gems, null);
  assert.equal(market.snapshot().summary[70000].gold, 12000);
  assert.equal(initial.summary[70000].gems, 40);
  assert.equal(market.snapshot().summaryRevision, initial.summaryRevision + 1);
  market.receive({ ...summaryFrame, resumo: { 70000: { minGold: 12000 } } }, player, 130, 130);
  assert.equal(market.snapshot().summary[70011], undefined);
  assert.equal(market.snapshot().summaryRevision, initial.summaryRevision + 2);
});

test('the 20-book LRU separates currencies and accounts, including empty books', () => {
  const { market } = openPreview();
  const { market: another } = setup();
  another.watchPair(gemsPair);
  assert.equal(another.snapshot().levels, null);
  assert.deepEqual(another.snapshot().summary, {});
  for (let i = 0; i < 19; i++) {
    const itemId = 70000 + i;
    market.catalog.set(itemId, 'Test');
    market.watchPair({ itemId, currency: 'gold' });
    market.receive({ ...frame, moeda: 'gold', itemId, linhas: [] }, player, 100, 100);
  }
  market.watchPair(gemsPair);
  assert.equal(market.snapshot().levels[0].units, 8);
  market.watchPair({ itemId: 70011, currency: 'gems' });
  market.receive({ ...frame, itemId: 70011, linhas: [] }, player, 110, 110);
  assert.equal(market.books.size, 20);
  market.watchPair({ itemId: 70000, currency: 'gold' });
  assert.equal(market.snapshot().levels, null);
  market.watchPair({ itemId: 70001, currency: 'gold' });
  assert.deepEqual(market.snapshot().levels, []);
  market.watchPair(gemsPair);
  assert.equal(market.snapshot().levels[0].price, 40);
});

test('a bulk update of 5,000 item quotes does not churn watched history', () => {
  const { market } = openPreview();
  const resumo = {};
  for (let i = 70000; i < 75000; i++) {
    market.catalog.set(i, 'Item ' + i);
    resumo[i] = { minGold: i, minOrb: 1 };
  }
  market.receive({ ...summaryFrame, resumo }, player, 100, 100);
  assert.equal(Object.keys(market.snapshot().summary).length, 5000);
  assert.equal(market.history.size, 1);
  assert.equal(market.snapshot().history.length, 3);
  assert.equal(market.snapshot().history[0].price, 40);
});

test('hidden windows suppress previews while a fresh rule scan still runs and ignores cached offers', () => {
  const { market, packets, log } = openPreview();
  market.poll(6000, false);
  assert.equal(packets.length, 1);
  market.configure({ enabled: true, rules: [rule] });
  market.poll(7000, false);
  assert.equal(packets.length, 2);
  assert.equal(market.pending.preview, undefined);
  assert.equal(packets[1].t, 'market.item');
  market.receive({ ...frame, linhas: [] }, player, 7010, 7010);
  assert.deepEqual(log, ['empty']);
  assert.equal(packets.length, 2);
});

test('force refresh honors global pacing and canceled preview replies can never fulfill a scan', () => {
  const { market, packets, log } = openPreview();
  market.watchPair(gemsPair, { force: true });
  market.poll(4999);
  assert.equal(packets.length, 1);
  market.poll(5000);
  assert.equal(packets.length, 2);
  assert.equal(packets[1].t, 'market.item');
  assert.equal(market.pending.preview, true);
  market.watchPair(null);
  market.configure({ enabled: true, rules: [rule] });
  market.poll(10000);
  assert.equal(packets.length, 2);
  market.receive(frame, player, 10001, 10001);
  assert.equal(packets.length, 2);
  assert.deepEqual(log, []);
  market.poll(10002);
  assert.equal(packets[2].t, 'market.item');
  market.receive({ ...frame, linhas: [] }, player, 10003, 10003);
  assert.deepEqual(log, ['empty']);
  assert.equal(packets.length, 3);
});

test('slow or canceled previews never starve other rule scans', () => {
  const { market, packets } = setup();
  market.watchPair({ itemId: 70011, currency: 'gold' });
  market.poll(0);
  market.poll(15001);
  assert.deepEqual(packets[1], { t: 'market.item', itemId: 70000, moeda: 'orb' });
  assert.equal(market.pending.preview, undefined);
});

test('trading chart builder produces CSP-safe price and depth SVGs with 7d average and max-price limit overlays', () => {
  const priceSvg = marketChart.buildPriceChartSvg({
    history: [{ at: 1000, price: 44 }, { at: 2000, price: 41 }, { at: 3000, price: 38 }],
    bestAsk: 38,
    avg7d: { avg: 42, units: 20 },
    limitPrice: 40,
  });
  assert.equal(priceSvg.empty, false);
  assert.match(priceSvg.html, /mc-line/);
  assert.match(priceSvg.html, /mc-ref-avg/);
  assert.match(priceSvg.html, /mc-ref-limit/);
  assert.doesNotMatch(priceSvg.html, /\bstyle=/);

  const singlePoint = marketChart.buildPriceChartSvg({ bestAsk: 38 });
  assert.equal(singlePoint.empty, false);
  assert.match(singlePoint.html, /mc-last-dot/);

  const depthSvg = marketChart.buildDepthChartSvg({
    levels: [{ price: 38, units: 4, held: 1 }, { price: 42, units: 6, held: 0 }],
    limitPrice: 40,
  });
  assert.equal(depthSvg.empty, false);
  assert.match(depthSvg.html, /mc-depth-line/);
  assert.match(depthSvg.html, /mc-depth-held/);
  assert.match(depthSvg.html, /data-ask="38"/);
  assert.match(depthSvg.html, /mc-ref-limit/);
  assert.doesNotMatch(depthSvg.html, /\bstyle=/);
});

test('Market keeps the original quote time and labels held units separately from cumulative depth', () => {
  const quote = { bestAsk: 42, updatedAt: 123000 };
  const chart = marketChart.buildPriceChartSvg(quote);
  assert.equal(chart.points[0].at, quote.updatedAt);
  assert.doesNotMatch(marketChart.buildPriceChartSvg({ bestAsk: 42 }).html, /mc-axis-x/);
  const depth = marketChart.buildDepthChartSvg({
    levels: [{ price: 44, units: 7, held: 2 }, { price: 42, units: 4 }],
    t: (key, vars) => vars ? vars.count + ' held' : key.split('.')[1],
    currencyLabel: 'Gems & <test>',
  });
  assert.equal(depth.steps[1].label, 'ask 44 Gems & <test> · units 7 (2 held) · depth 11');
  assert.match(depth.html, /Gems &amp; &lt;test&gt;/);
  assert.doesNotMatch(depth.steps[0].label, /held/);
});

test('Market spaces irregular price samples by elapsed time without overlapping time labels', () => {
  const history = [0, 5, 6, 60].map((seconds, i) => ({ at: 100000 + 1000 * seconds, price: 90 + i }));
  const chart = marketChart.buildPriceChartSvg({ history });
  const xs = Array.from(chart.html.matchAll(/class="mc-hit"[^>]+ cx="([\d.]+)"/g), match => +match[1]);
  assert.equal(xs.length, 4);
  assert.ok(Math.abs((xs[2] - xs[0]) / (xs[3] - xs[0]) - .1) < .001);
  assert.equal(chart.html.match(/mc-axis-x/g).length, 2);
  assert.deepEqual(chart.points.map(p => p.at), history.map(p => p.at));
  const untimed = marketChart.buildPriceChartSvg({ history: [{ price: 2 }, { price: 3 }] });
  assert.doesNotMatch(untimed.html, /NaN|Infinity|mc-axis-x/);
});

test('Market axes distinguish adjacent prices, small depths and a single-unit range', () => {
  const axis = (chart, suffix = '') => [...chart.html.matchAll(new RegExp(
    '<text class="mc-axis' + suffix + '"[^>]*>([^<]*)</text>', 'g',
  ))].map(match => match[1]);
  const levels = Array.from({ length: 12 }, (_, i) => ({ price: 1234500 + i * 100, units: 1 }));
  const dense = marketChart.buildDepthChartSvg({ levels });
  const labels = axis(dense, ' mc-axis-x');
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(labels[0], '1234500');
  assert.equal(labels.at(-1), '1235600');
  const single = marketChart.buildDepthChartSvg({ levels: levels.slice(0, 1) });
  assert.deepEqual(axis(single), ['1', '0']);
  const prices = marketChart.buildPriceChartSvg({ history: [{ price: 1234500 }, { price: 1234501 }] });
  const ticks = axis(prices);
  assert.ok(ticks.length >= 2 && new Set(ticks).size === ticks.length);
});

test('preview read failure sets readFailed without logging purchase errors and recovers on next valid frame', () => {
  const { market, packets, log } = setup();
  market.configure({ enabled: false, rules: [] });
  market.watchPair({ itemId: 70000, currency: 'gems' });
  market.poll(100);
  assert.equal(packets.length, 1);
  market.onError('market.atualizarEspera');
  assert.equal(market.snapshot().readFailed, true);
  assert.deepEqual(log, []);

  market.poll(5100);
  assert.equal(packets.length, 2);
  market.receive(frame, player, 5150, 5150);
  assert.equal(market.snapshot().readFailed, false);
  assert.deepEqual(market.snapshot().levels, [{ price: 40, units: 8, held: 0 }]);
  // Preview timeout marks readFailed without pausing autobuy.
  market.poll(15100);
  market.poll(30100);
  assert.equal(market.snapshot().readFailed, true);
  assert.equal(market.paused, false);
  assert.deepEqual(log, []);
});

test('market locks price and quantity, tracks confirmed fills across listings, stops at target qty, and deduplicates', () => {
  const { market, packets, log, history, savedMarkets } = setup();
  // First listing only has 2 units while rule wants 3 -> buys 2, rule stays enabled at 2/3.
  const partialFrame = { ...frame, linhas: [{ ...row, id: 33, qtd: 2 }] };
  market.poll(100);
  assert.deepEqual(packets[0], { t: 'market.item', itemId: 70000, moeda: 'orb' });
  market.receive({ ...partialFrame, itemId: 2 }, player, 110, 110);
  assert.equal(packets.length, 1);
  market.receive(partialFrame, player, 120, 120);
  market.receive(partialFrame, player, 121, 121);
  assert.deepEqual(packets[1], { t: 'market.comprar', id: 33, qtd: 2, preco: 40, moeda: 'orb', sorteioUi: 1 });
  assert.deepEqual(history, [33]);
  market.report({ requestId: 2, sent: true });
  // Non-fatal draw-entry notices do not abort settlement.
  market.onError('market.sorteio');
  market.onError('market.sorteioEspera');
  market.onEvent({ k: 'marketComprado', id: 999 });
  market.onState({ gold: 500 });
  market.onEvent({ k: 'marketComprado', id: 33, qtd: 2 });
  assert.deepEqual(log, ['sent']);
  market.onState({ orbs: 120 });
  assert.deepEqual(log, ['sent', 'bought']);
  assert.equal(market.options.rules[0].bought, 2);
  assert.equal(market.options.rules[0].enabled, true);
  assert.equal(market.options.enabled, true);
  assert.equal(savedMarkets.length, 1);

  // Per-rule 15s cooldown holds until 15120.
  market.poll(15119);
  assert.equal(packets.length, 2);
  market.poll(15120);
  // Duplicate listing 33 is skipped.
  market.receive(partialFrame, player, 15125, 15125);
  assert.equal(log.at(-1), 'duplicate');
  assert.equal(packets.length, 3);

  // Next scan finds listing 34 with 8 units; rule only needs 1 remaining -> buys qtd: 1 and auto-stops!
  market.poll(20125);
  market.receive({ ...frame, linhas: [{ ...row, id: 34, qtd: 8 }] }, { ...player, orbs: 120 }, 20130, 20130);
  assert.deepEqual(packets[4], { t: 'market.comprar', id: 34, qtd: 1, preco: 40, moeda: 'orb', sorteioUi: 1 });
  market.onEvent({ k: 'marketComprado', id: 34, qtd: 1 });
  market.onState({ orbs: 80 });
  assert.equal(market.options.rules[0].bought, 3);
  assert.equal(market.options.rules[0].enabled, false);
  assert.equal(market.options.enabled, false);
  // Further polling does not scan once target quantity is filled.
  market.poll(60000);
  assert.equal(packets.length, 5);
});

const fragmentRule = { enabled: true, itemId: 70011, currency: 'gold', maxPrice: 959027519, qty: 6, bought: 0 };
const fragment = { ...row, itemId: 70011, id: 4482891, moeda: 'gold', preco: 959027518, qtd: 1 };
const fragmentBook = { ...frame, itemId: 70011, moeda: 'gold', linhas: [fragment] };
const trainer = { ...player, gold: 8_000_000_000, items: { 70011: 12 } };

function orderFragments(linhas = [fragment], account = trainer) {
  const context = setup();
  const { market } = context;
  market.configure({ enabled: true, rules: [{ ...fragmentRule }] });
  market.poll(1);
  market.receive({ ...fragmentBook, linhas }, account, 2, 2);
  return context;
}

test('a seven-unit ASK split 1 + 6 buys six from the larger eligible listing at the same price', () => {
  const large = { ...fragment, id: 4482892, qtd: 6 };
  const { market, packets, savedMarkets, log } = orderFragments([
    fragment, large, { ...fragment, id: 4482893, qtd: 9, compravelEm: 500 },
  ]);
  assert.deepEqual(packets[1], {
    t: 'market.comprar', id: large.id, qtd: 6, preco: large.preco, moeda: 'gold', sorteioUi: 1,
  });
  market.onState({ gold: trainer.gold - 6 * large.preco, items: { 70011: 18 } });
  market.onEvent({ k: 'marketComprado', id: large.id, qtd: 6 });
  market.poll(30_000);
  assert.deepEqual(log, ['sent', 'bought']);
  assert.equal(savedMarkets.length, 1);
  assert.equal(savedMarkets[0].rules[0].bought, 6);
  assert.equal(savedMarkets[0].enabled, false);
  assert.equal(packets.length, 2);
});

test('six one-unit listings finish one order, even with no listing ID and concurrent combat income', () => {
  const { market, packets, history, savedMarkets, log } = orderFragments();
  const account = structuredClone(trainer);
  const rows = Array.from({ length: 7 }, (_, i) => ({ ...fragment, id: fragment.id + i }));
  for (let i = 0; i < 6; i++) {
    const now = 2 + i * 15_000;
    if (i) {
      market.poll(now - 1);
      assert.equal(packets.length, i * 2);
      market.poll(now);
      market.receive({ ...fragmentBook, linhas: rows }, account, now, now);
    }
    assert.equal(packets.at(-1).id, rows[i].id);
    assert.equal(packets.at(-1).qtd, 1);
    const receipt = { k: 'marketComprado', descricao: 'Key Fragment' };
    if (i % 2) market.onEvent(receipt);
    account.gold -= fragment.preco - 42;
    account.items[70011]++;
    market.onState({ gold: account.gold });
    market.onState({ items: { ...account.items } });
    if (!(i % 2)) market.onEvent(receipt);
    market.poll(now + 1000);
    assert.equal(log.at(-1), 'bought');
    assert.equal(savedMarkets[i].rules[0].bought, i + 1);
    assert.equal(market.paused, false);
  }
  market.poll(100_000);
  assert.equal(market.options.enabled, false);
  assert.deepEqual(history, rows.slice(0, 6).map(r => r.id));
  assert.equal(packets.length, 12);
});

test('a later wallet or inventory correction invalidates earlier Market evidence independently per account', () => {
  for (const changes of [
    [{ orbs: 80 }, { orbs: 200 }, { items: { 70000: 3 } }],
    [{ items: { 70000: 3 } }, { items: {} }, { orbs: 80 }],
  ]) {
    const a = setup(), b = setup();
    for (const { market } of [a, b]) {
      market.poll(1);
      market.receive(frame, { ...player, items: {} }, 2, 2);
    }
    a.market.onState(changes[0]);
    b.market.onState({ orbs: 80 });
    a.market.onState(changes[1]);
    b.market.onState({ items: { 70000: 3 } });
    a.market.onState(changes[2]);
    assert.deepEqual(b.log, ['sent', 'bought']);
    assert.deepEqual(a.log, ['sent']);
    a.market.disconnect();
    assert.equal(a.market.options.enabled, false);
    assert.equal(a.market.options.rules[0].bought, 0);
    assert.deepEqual(a.log, ['sent', 'unknown']);
  }
});

test('Market keeps a confirmed debit reserved across unchanged balances until funds reflect it', () => {
  const { market, packets } = setup();
  market.poll(1);
  market.receive({ ...frame, linhas: [{ ...row, qtd: 1 }] }, { ...player, orbs: 80 }, 2, 2);
  market.onEvent({ k: 'marketComprado', id: row.id, qtd: 1 });
  market.poll(1002);
  market.onState({ orbs: 80 });
  market.onState({ orbs: 81 });
  market.poll(15002);
  market.receive({ ...frame, linhas: [{ ...row, id: 45 }] }, { ...player, orbs: 81 }, 15003, 15003);
  assert.equal(packets.at(-1).qtd, 1);
  market.onError('market.rejected');
  market.onState({ orbs: 41 });
  market.poll(30004);
  market.receive({ ...frame, linhas: [{ ...row, id: 46 }] }, { ...player, orbs: 41 }, 30005, 30005);
  assert.equal(packets.at(-1).id, 46);
  assert.equal(packets.at(-1).qtd, 1);
});

test('Market keeps the outstanding portion of a cost after a small debit and a later combined charge', () => {
  const { market, packets } = setup();
  market.poll(1);
  market.receive({ ...frame, linhas: [{ ...row, qtd: 1 }] }, { ...player, orbs: 100 }, 2, 2);
  market.onState({ orbs: 99 });
  market.onEvent({ k: 'marketComprado', id: row.id, qtd: 1 });
  market.poll(15002);
  market.receive({ ...frame, linhas: [{ ...row, id: 45 }] }, { ...player, orbs: 99 }, 15003, 15003);
  assert.equal(packets.at(-1).qtd, 1);
  market.onEvent({ k: 'marketComprado', id: 45, qtd: 1 });
  market.poll(16003);
  market.onState({ gold: 0, orbs: 60 });
  assert.equal(market.unreflectedCost.orbs, 40);
  market.onState({ orbs: 20 });
  assert.equal(market.unreflectedCost.orbs, 0);
  assert.equal(market.options.rules[0].bought, 2);
});

test('a restock delivery keeps the same wallet guard with coins and ouro balances', () => {
  for (const field of ['coins', 'ouro']) {
    const { market } = setup();
    market.reserveDeliveredShopOrder(150, 50, 100);
    market.onState({ [field]: 50 }, { gold: 150, [field]: 50 });
    assert.equal(market.unreflectedCost.gold, 100);
    market.onState({ [field]: 150 });
    assert.equal(market.unreflectedCost.gold, 100);
    market.onState({ [field]: 50 });
    assert.equal(market.unreflectedCost.gold, 0);
  }
});

test('Market rejects a negative receipt for the active purchase even if later frames resemble a fill', () => {
  for (const ok of [false, 0]) {
    const { market, log } = setup();
    market.poll(1);
    market.receive(frame, { ...player, items: {} }, 2, 2);
    market.onEvent({ k: 'marketComprado', id: row.id + 1, ok });
    assert.ok(market.pending);
    market.onEvent({ k: 'marketComprado', id: row.id, ok });
    market.onState({ orbs: 80, items: { 70000: 3 } });
    assert.deepEqual(log, ['sent', 'error']);
    assert.equal(market.options.rules[0].bought, 0);
    market.poll(15002);
    market.receive(frame, player, 15003, 15003);
    assert.equal(log.at(-1), 'duplicate');
  }
});

test('Market session range outlasts the rolling chart and resets on disconnect', () => {
  const { market } = setup();
  market.watchPair({ itemId: rule.itemId, currency: 'gems' });
  for (let i = 1; i <= 62; i++) market.recordPoint(rule.itemId, 'gems', i, i);
  market.recordPoint(rule.itemId, 'gold', 900, 63);
  assert.equal(market.snapshot().history.length, 60);
  assert.deepEqual(market.snapshot().range, { low: 1, high: 62 });
  market.disconnect();
  market.watchPair({ itemId: rule.itemId, currency: 'gems' });
  assert.equal(market.snapshot().range, null);
});

test('a late Market preview cannot make an old book look live just before the timeout poll', () => {
  const { market } = openPreview();
  market.poll(5020);
  const at = market.pending.deadline;
  market.receive({ ...frame, linhas: [{ ...row, preco: 10 }] }, player, at, at);
  const current = market.snapshot();
  assert.equal(current.updatedAt, 20);
  assert.equal(current.levels[0].price, 40);
  assert.equal(current.readFailed, true);
  assert.equal(market.pending, null);
});

test('a malformed Market reply does not refresh or clear the last valid book', () => {
  const { market } = setup();
  market.watchPair({ itemId: rule.itemId, currency: 'gems' });
  market.observe(frame, 50, 50);
  market.observe({ ...frame, linhas: null }, 100, 100);
  assert.equal(market.snapshot().updatedAt, 50);
  assert.equal(market.snapshot().levels[0].price, 40);
  assert.equal(market.snapshot().readFailed, true);
  market.observe({ ...frame, linhas: [] }, 101, 101);
  assert.equal(market.snapshot().updatedAt, 101);
  assert.equal(market.snapshot().readFailed, false);
});

test('inventory gain and the exact debit independently prove a fill in either packet order', () => {
  for (const reverse of [false, true]) {
    const { market, savedMarkets } = setup();
    market.poll(1);
    market.receive(frame, { ...player, items: {} }, 2, 2);
    const changes = [{ items: { 70000: 3 } }, { orbs: 80 }];
    if (reverse) changes.reverse();
    market.onState(changes[0]);
    assert.equal(savedMarkets.length, 0);
    market.onState(changes[1]);
    assert.equal(savedMarkets.length, 1);
    assert.equal(savedMarkets[0].rules[0].bought, 3);
    market.poll(20_000);
    assert.equal(market.paused, false);
  }
});

test('a matching draw result credits only the awarded quantity even without a balance packet', () => {
  const { market, log, savedMarkets } = orderFragments([{ ...fragment, qtd: 7 }]);
  market.onEvent({ k: 'mktSorteio', fase: 'fim', ok: true, id: String(fragment.id), qtd: 2 });
  market.poll(1002);
  assert.equal(market.options.rules[0].bought, 2);
  market.onEvent({ k: 'marketComprado', id: fragment.id, qtd: 2 });
  market.onState({ items: { 70011: 14 }, gold: trainer.gold - 2 * fragment.preco });
  assert.deepEqual(log, ['sent', 'bought']);
  assert.equal(savedMarkets.length, 1);
  market.poll(15002);
  market.receive({ ...fragmentBook, linhas: [{ ...fragment, id: 4482892, qtd: 7 }] },
    { ...trainer, gold: trainer.gold - 2 * fragment.preco }, 15002, 15002);
  assert.equal(market.pending.buyQty, 4);
});

test('a confirmed order reserves its cost until a fresh wallet delta, without blocking read-only quotes', () => {
  const account = { ...trainer, gold: fragment.preco * 2 };
  const { market, packets, log } = orderFragments([fragment], account);
  market.onEvent({ k: 'marketComprado', id: String(fragment.id), qtd: 1 });
  market.poll(1002);
  assert.equal(market.options.rules[0].bought, 1);
  market.onState({ orbs: 1000 });
  market.watchPair({ itemId: 70011, currency: 'gold' });
  const book = { ...fragmentBook, linhas: [{ ...fragment, id: 4482892, qtd: 5 }] };
  market.poll(10002);
  assert.equal(packets.at(-1).t, 'market.atualizar');
  market.receive(book, account, 10003, 10003);
  market.poll(15002);
  market.receive(book, account, 15003, 15003);
  assert.equal(packets.at(-1).qtd, 1);
  market.onState({ gold: 0 });
  market.onEvent({ k: 'marketComprado', id: 4482892, qtd: 1 });
  assert.deepEqual(log, ['sent', 'bought', 'sent', 'bought']);
  market.watchPair(null);
  market.poll(30003);
  market.receive({ ...fragmentBook, linhas: [{ ...fragment, id: 4482893, qtd: 5 }] }, account, 30004, 30004);
  assert.equal(packets.at(-1).qtd, 2);
});

test('an item receipt with the exact charge works without inventory frames and ignores later duplicates', () => {
  const { market, log } = orderFragments();
  market.onState({ gold: trainer.gold - fragment.preco });
  market.onEvent({ k: 'marketComprado', itemId: 70011, moeda: 'gold' });
  market.onEvent({ k: 'marketComprado', id: fragment.id });
  assert.deepEqual(log, ['sent', 'bought']);
  assert.equal(market.options.rules[0].bought, 1);
});

test('a send, unrelated receipt, loot, or ambiguous spend alone never credits or retries an order', () => {
  for (const [receipt, delta] of [
    [null, { gold: trainer.gold - fragment.preco }],
    [null, { items: { 70011: 13 } }],
    [null, { items: { 70011: 13 }, gold: trainer.gold - 1 }],
    [{ k: 'marketComprado' }, { items: { 23: 1, 70011: 12 }, gold: trainer.gold - 100 }],
    [{ k: 'marketComprado', id: 42 }, { gold: trainer.gold - fragment.preco }],
    [{ k: 'marketComprado', id: fragment.id, qtd: 0 }, { gold: trainer.gold - 1 }],
    [{ k: 'marketComprado', id: fragment.id, moeda: 'orb' }, { orbs: 30 }],
    [{ k: 'marketComprado', itemId: 23 }, { items: { 70011: 13 } }],
  ]) {
    const { market, packets, log, savedMarkets } = orderFragments();
    market.report({ requestId: 2, sent: true });
    if (receipt) market.onEvent(receipt);
    market.onState(delta);
    market.poll(16_000);
    assert.equal(market.options.rules[0].bought, 0);
    assert.equal(market.paused, true);
    assert.equal(savedMarkets.at(-1).enabled, false);
    assert.deepEqual(log, ['sent', 'unknown']);
    assert.equal(packets.length, 2);
  }
});

test('global cooldown, edits, and late responses cannot create unrequested purchases', () => {
  const { market, packets } = setup();
  market.configure({ enabled: true, rules: [rule, { ...rule, currency: 'gold' }] });
  market.poll(1);
  market.receive(frame, player, 100, 100);
  market.onEvent({ k: 'mktSorteio', fase: 'fim', id: 33, ok: false });
  market.poll(5099);
  assert.equal(packets.length, 2);
  market.poll(5100);
  assert.equal(packets[2].moeda, 'gold');
  market.configure({ enabled: false, rules: [rule] });
  market.receive(frame, player, 5600, 5600);
  market.poll(60000);
  assert.equal(packets.length, 3);
});

test('verification requests, lost confirmations and storage failure stop further buying', () => {
  for (const reason of ['verify', 'timeout', 'storage']) {
    const { market, packets } = setup(reason === 'storage' ? { remember() { throw new Error('disk'); } } : {});
    market.poll(1);
    market.receive(frame, player, 2, 2);
    if (reason === 'verify') market.onEvent({ k: 'tfaPedir', acao: 'compra' });
    market.poll(60000);
    assert.equal(market.paused, true);
    assert.equal(packets.length, reason === 'storage' ? 1 : 2);
  }
});

test('automation and duplicate guards survive reset and restart, isolated per slot, and safely disable legacy configs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createConfigStore(dir);
  const main = {
    market: { enabled: true, rules: [{ ...rule, bought: 1 }] }, submitted: [33], lastBuy: 10,
    chase: { enabled: true, target: 3, catchFirst: 'xp', smartMode: true,
      run: { week: '2026-12-27', baseline: 12, origin: 'first' } },
  };
  const legacyFarm = {
    market: { enabled: true, rules: [{ enabled: true, itemId: 70000, currency: 'gems', maxPrice: 40, reserve: 10 }] },
    submitted: [], lastBuy: 0,
    chase: { enabled: true, target: 4, speciesIds: [25, 133] },
  };
  store.update({ gameAutomation: { main, 'farm-1': legacyFarm } });
  store.reset();
  const accounts = createConfigStore(dir).get().gameAutomation;
  assert.deepEqual(accounts.main, main);
  assert.equal(accounts['farm-1'].market.enabled, false);
  assert.equal(accounts['farm-1'].market.rules[0].enabled, false);
  assert.equal(accounts['farm-1'].market.rules[0].qty, 1);
  assert.equal(accounts['farm-1'].chase.enabled, false);
  assert.equal(accounts['farm-1'].chase.catchFirst, 'kills');
  assert.equal(accounts['farm-1'].chase.smartMode, false);
  assert.equal(accounts['farm-1'].chase.speciesIds, undefined);
  const { market, packets, log } = setup(main);
  market.poll(20000);
  market.receive(frame, player, 20001, 20001);
  assert.deepEqual(log, ['duplicate']);
  assert.equal(packets.length, 1);
});
