'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MarketPublisher } = require('../electron/market-publisher');
const { MarketSniper } = require('../electron/market-sniping');
const { create } = require('../electron/ui/modules/market-feed');

function state(revision = 8, viewMode = 'market') {
  return {
    viewMode, slots: {
      main: { connected: true, welcomeRevision: revision },
      'farm-1': { connected: true, welcomeRevision: 3 },
    },
  };
}

function bridge(watchMarket, getMarketItems = async () => []) {
  let push;
  const updates = [];
  const feed = create({
    onMarketChanged(cb) { push = cb; }, watchMarket, getMarketItems,
  }, id => updates.push(id));
  feed.sync(state());
  return { feed, updates, push: message => push(structuredClone(message)) };
}

test('one catalog request per slot/session, including rapid re-entry and failure recovery', async () => {
  let reads = 0;
  const { feed } = bridge(null, async (id, revision) => {
    reads++;
    if (reads === 1) throw new Error('offline');
    return [[revision, id]];
  });
  await assert.rejects(feed.getMarketItems('main'), /offline/);
  const pending = feed.getMarketItems('main');
  feed.sync(state(8, 'dashboard'));
  feed.sync(state());
  assert.equal(pending, feed.getMarketItems('main'));
  assert.deepEqual(await pending, [[8, 'main']]);
  assert.deepEqual(await feed.getMarketItems('farm-1'), [[3, 'farm-1']]);
  feed.sync(state(9));
  assert.deepEqual(await feed.getMarketItems('main'), [[9, 'main']]);
  assert.equal(reads, 4);
  const offline = state(9);
  offline.slots.main.connected = false;
  feed.sync(offline);
  assert.deepEqual(await feed.getMarketItems('main'), []);
  assert.equal(reads, 4);
});

test('5,000 quotes cross IPC once, then only changed prices and removals are sent', async () => {
  const publisher = new MarketPublisher();
  const market = new MarketSniper({});
  const runtime = { market, id: 'main', welcomeRevision: 8 };
  const resumo = {};
  for (let id = 1; id <= 5000; id++) {
    market.catalog.set(id, 'Item ' + id);
    resumo[id] = { minGold: id, minOrb: 5 };
  }
  market.watchPair({ itemId: 1, currency: 'gold' });
  market.observe({ aba: 'itens', resumo }, 1, 1);
  const item = { aba: 'item', itemId: 1, moeda: 'gold', linhas: [
    { id: 21, tipo: 'item', itemId: 1, moeda: 'gold', preco: 1, qtd: 3 },
  ] };
  market.observe(item, 2, 2);
  const replies = [];
  const { feed, push, updates } = bridge(async (_id, _item, _quote, _force, revision) => {
    const message = publisher.message(runtime, true, revision);
    replies.push(message);
    return structuredClone(message);
  });
  await feed.watchMarket('main', 1, 'gold');
  assert.equal(Object.keys(replies[0].book.summary).length, 5000);
  const { levels, summary } = feed.bookFor('main');
  assert.equal(publisher.message(runtime), null);
  resumo[31].minGold = 77;
  delete resumo[5000];
  market.observe({ aba: 'itens', resumo }, 3, 3);
  const delta = publisher.message(runtime);
  assert.equal(delta.book.summary, undefined);
  assert.equal(delta.book.levels, undefined);
  assert.deepEqual(delta.book.summaryPatch, { 31: { gold: 77, gems: 5 }, 5000: null });
  push(delta);
  assert.equal(feed.bookFor('main').summary, summary);
  assert.equal(summary[31].gold, 77);
  assert.equal(summary[5000], undefined);
  assert.equal(feed.bookFor('main').levels, levels);
  assert.equal(feed.bookFor('main').summaryRevision, delta.book.summaryRevision);
  market.observe(item, 4, 4);
  const refresh = publisher.message(runtime);
  assert.equal(refresh.book.levels, undefined);
  assert.equal(refresh.book.summary, undefined);
  push(refresh);
  push(delta);
  assert.equal(feed.bookFor('main').updatedAt, 4);
  assert.equal(updates.length, 3);
  feed.sync(state(8, 'dashboard'));
  market.watchPair(null);
  publisher.reset();
  assert.equal(publisher.message(runtime), null);
  feed.sync(state());
  assert.equal(feed.bookFor('main').levels, levels);
  market.watchPair({ itemId: 1, currency: 'gold' });
  await feed.watchMarket('main', 1, 'gold');
  assert.equal(replies.at(-1).book.summary, undefined);
  assert.equal(feed.bookFor('main').summary, summary);
  assert.deepEqual(feed.bookFor('main').levels, levels);
});

test('discard responses after switching slot, pair, session or leaving the market', async () => {
  const slow = Promise.withResolvers();
  const message = (slotId, welcomeRevision, itemId) => ({
    slotId, welcomeRevision, book: { itemId, currency: 'gold', levels: [], summary: {}, summaryRevision: 1 },
  });
  const { feed, push, updates } = bridge(async (id, item, _quote, _force, _base, revision) =>
    item === 1 ? slow.promise : message(id, revision, item));
  const first = feed.watchMarket('main', 1, 'gold');
  await feed.watchMarket('main', 2, 'gold');
  slow.resolve(message('main', 8, 1));
  await first;
  assert.equal(feed.bookFor('main').itemId, 2);
  await feed.watchMarket('farm-1', 2, 'gold');
  push(message('main', 8, 2));
  push(message('farm-1', 2, 2));
  push(message('farm-1', 3, 3));
  feed.sync(state(9, 'dashboard'));
  push(message('farm-1', 3, 2));
  assert.equal(feed.bookFor('main'), null);
  assert.deepEqual(updates, ['main', 'farm-1']);
});

test('a missing summary delta triggers one local resubscription without a forced game refresh', async () => {
  let reads = 0;
  const { feed, push } = bridge(async (slotId, itemId, currency, force, base, welcomeRevision) => {
    assert.equal(force, false);
    assert.equal(base == null, true);
    reads++;
    return { slotId, welcomeRevision, book: {
      itemId, currency, summary: { 1: { gold: reads } }, summaryRevision: reads, levels: [],
    } };
  });
  await feed.watchMarket('main', 1, 'gold');
  for (let i = 0; i < 2; i++) push({
    slotId: 'main', welcomeRevision: 8, book: {
      itemId: 1, currency: 'gold', summaryRevision: 5, baseSummaryRevision: 4, summaryPatch: {},
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(feed.bookFor('main').summary[1].gold, 2);
});
