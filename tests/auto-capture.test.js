'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  createAutoCaptureState,
  updateAutoCapturePlayer,
  updateAutoCaptureField,
  updateAutoCaptureBattle,
  collectAutoCaptureThrows,
  filterAutoCaptureQueue,
  findAutoCaptureThrowBySlot,
  markAutoCaptureThrowSent,
  reportAutoCaptureSendResult,
  confirmAutoCaptureThrow,
  resolveAutoCaptureThrow,
} = require('../electron/auto-capture');

function loadGameSocketObserverBuilder() {
  const preloadPath = path.join(__dirname, '..', 'electron', 'game-preload.js');
  const source = fs.readFileSync(preloadPath, 'utf8');
  const start = source.indexOf('function buildGameSocketObserverScript(secret) {');
  const end = source.indexOf('\nfunction buildCatalogExtractorScript()', start);
  assert.notEqual(start, -1, 'Sandboxed game preload must include its socket bridge inline');
  assert.notEqual(end, -1, 'Socket bridge definition must end before the catalog extractor');

  const testContext = { module: { exports: {} } };
  vm.runInNewContext(
    `${source.slice(start, end)}\nmodule.exports = buildGameSocketObserverScript;`,
    testContext,
  );
  return testContext.module.exports;
}

const buildGameSocketObserverScript = loadGameSocketObserverBuilder();

function createCaptureState({
  bodies = [],
  balls = {},
  selectedBallIds = [],
  catalog = [
    { id: 1, catchRate: 10 },
    { id: 2, catchRate: 20 },
    { id: 3, catchRate: 30 },
  ],
} = {}) {
  const state = createAutoCaptureState();
  state.enabled = true;
  updateAutoCapturePlayer(state, {
    balls,
    automation: { ballIds: selectedBallIds },
  }, catalog);
  updateAutoCaptureField(state, {
    mobs: bodies.map((body) => ({
      s: body.slot,
      x: true,
      ch: body.boss,
      xr: body.remaining ?? 30000,
    })),
  }, { reset: true });
  return state;
}

function resolveAll(state, requests, sent = true) {
  for (const request of requests) {
    if (sent) {
      markAutoCaptureThrowSent(state, request.requestId);
      reportAutoCaptureSendResult(state, request.requestId, true);
      resolveAutoCaptureThrow(state, request.requestId, true);
    } else {
      resolveAutoCaptureThrow(state, request.requestId, false);
    }
  }
}

test('Auto Capture throws at every body, beyond the six shown in PokeIdle UI, using selected balls by efficiency', () => {
  const state = createCaptureState({
    bodies: Array.from({ length: 9 }, (_, index) => ({ slot: index + 1 })),
    balls: { 1: 5, 2: 4, 3: 20 },
    selectedBallIds: [1, 2],
  });

  const requests = collectAutoCaptureThrows(state);

  assert.equal(requests.length, 9);
  assert.equal(requests.filter((request) => request.ballId === 2).length, 4);
  assert.equal(requests.filter((request) => request.ballId === 1).length, 5);
  assert.equal(requests.some((request) => request.ballId === 3), false);
  assert.deepEqual(requests.map((request) => request.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('Auto Capture falls back to another owned ball when selected types are out of stock', () => {
  const state = createCaptureState({
    bodies: [{ slot: 1 }],
    balls: { 1: 0, 2: 2, 3: 1 },
    selectedBallIds: [1],
  });

  assert.equal(collectAutoCaptureThrows(state)[0].ballId, 3);
});

test('failed sends can retry, while successful sends are deduplicated until the next encounter', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });
  const failed = collectAutoCaptureThrows(state);
  resolveAll(state, failed, false);
  const retry = collectAutoCaptureThrows(state);
  assert.equal(retry.length, 1);

  resolveAll(state, retry);
  assert.equal(collectAutoCaptureThrows(state).length, 0);

  updateAutoCaptureField(state, { mobs: [{ s: 7, x: false }] });
  updateAutoCaptureField(state, { mobs: [{ s: 7, x: true, xr: 30000 }] });
  assert.equal(collectAutoCaptureThrows(state).length, 1);
});

test('an accepted socket write stays pending until the throw is confirmed', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });
  const [request] = collectAutoCaptureThrows(state);
  markAutoCaptureThrowSent(state, request.requestId);
  assert.equal(reportAutoCaptureSendResult(state, request.requestId, true), true);
  assert.equal(state.pending.has(request.requestId), true);
  assert.equal(state.pending.get(request.requestId).accepted, true);
  assert.equal(findAutoCaptureThrowBySlot(state, 7), request.requestId);
  assert.equal(collectAutoCaptureThrows(state).length, 0);

  const confirmed = updateAutoCapturePlayer(state, {
    balls: { 1: 1 },
    automation: { ballIds: [1] },
  });
  assert.deepEqual(confirmed, [request.requestId]);
  assert.equal(state.pending.has(request.requestId), false);
  assert.equal(state.processed.has('7:1'), true);
  assert.equal(collectAutoCaptureThrows(state).length, 0);
});

test('an inventory decrease before socket acceptance is held until the socket accepts', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });
  const [request] = collectAutoCaptureThrows(state);
  markAutoCaptureThrowSent(state, request.requestId);

  const early = updateAutoCapturePlayer(state, {
    balls: { 1: 1 },
    automation: { ballIds: [1] },
  });
  assert.deepEqual(early, []);
  const pending = state.pending.get(request.requestId);
  assert.equal(pending.accepted, false);
  assert.equal(pending.confirmedEarly, true);
  assert.equal(state.processed.has('7:1'), false);

  assert.equal(reportAutoCaptureSendResult(state, request.requestId, true), true);
  assert.equal(state.pending.has(request.requestId), false);
  assert.equal(state.processed.has('7:1'), true);
});

test('a battle event before socket acceptance is held until the socket accepts', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });
  const [request] = collectAutoCaptureThrows(state);
  markAutoCaptureThrowSent(state, request.requestId);

  assert.equal(confirmAutoCaptureThrow(state, request.requestId), false);
  assert.equal(resolveAutoCaptureThrow(state, request.requestId, true), false);
  assert.equal(state.pending.get(request.requestId).confirmedEarly, true);
  assert.equal(state.processed.has('7:1'), false);

  assert.equal(reportAutoCaptureSendResult(state, request.requestId, true), true);
  assert.equal(state.processed.has('7:1'), true);
  assert.equal(state.pending.has(request.requestId), false);
});

test('a rejected socket write drops a confirmation that arrived early', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 1 },
    selectedBallIds: [1],
  });
  const [request] = collectAutoCaptureThrows(state);
  markAutoCaptureThrowSent(state, request.requestId);

  assert.equal(confirmAutoCaptureThrow(state, request.requestId), false);
  assert.equal(reportAutoCaptureSendResult(state, request.requestId, false), true);
  assert.equal(state.pending.has(request.requestId), false);
  assert.equal(state.processed.has('7:1'), false);
  assert.equal(state.reservedBalls.get(1), 0);
});

test('a rejected socket write releases the reservation so the same corpse can retry', () => {
  const state = createCaptureState({
    bodies: [{ slot: 7 }],
    balls: { 1: 1 },
    selectedBallIds: [1],
  });
  const [request] = collectAutoCaptureThrows(state);
  markAutoCaptureThrowSent(state, request.requestId);
  assert.equal(reportAutoCaptureSendResult(state, request.requestId, false), true);
  assert.equal(state.pending.has(request.requestId), false);
  assert.equal(state.reservedBalls.get(1), 0);

  const retry = collectAutoCaptureThrows(state);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].slot, 7);
  assert.notEqual(retry[0].requestId, request.requestId);
});

test('Auto Capture excludes tower bosses and ignores dead encounters after they expire', () => {
  const state = createCaptureState({
    bodies: [{ slot: 1, boss: true }, { slot: 2, remaining: 1 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });

  assert.equal(collectAutoCaptureThrows(state, Date.now() + 10).length, 0);
});

test('Auto Capture detects defeats from battle events when field updates are unavailable', () => {
  const state = createCaptureState({
    balls: { 1: 2 },
    selectedBallIds: [1],
  });

  updateAutoCaptureBattle(state, {
    ev: [
      { k: 'morte', quem: 'selvagem', slot: 7 },
      { k: 'morte', quem: 'jogador', slot: 8 },
      { k: 'morte', quem: 'selvagem', slot: 9, chefeTorre: true },
      { k: 'morte', quem: 'selvagem' },
    ],
  });
  const requests = collectAutoCaptureThrows(state);
  assert.deepEqual(requests.map((request) => request.slot), [7]);

  updateAutoCaptureField(state, { mobs: [{ s: 7, x: true, xr: 30000 }] });
  assert.equal(collectAutoCaptureThrows(state).length, 0);
});

test('inventory updates release reservations for balls the server consumed', () => {
  const state = createCaptureState({
    bodies: [{ slot: 1 }, { slot: 2 }],
    balls: { 1: 2 },
    selectedBallIds: [1],
  });
  const requests = collectAutoCaptureThrows(state);
  resolveAll(state, requests);
  assert.equal(collectAutoCaptureThrows(state).length, 0);

  updateAutoCapturePlayer(state, {
    balls: { 1: 0 },
    automation: { ballIds: [1] },
  });
  updateAutoCaptureField(state, { mobs: [{ s: 3, x: true, xr: 30000 }] });
  assert.equal(collectAutoCaptureThrows(state).length, 0);
});

test('game socket bridge allows repeated supported commands and reports socket results', () => {
  const messages = [];
  const sockets = [];
  const listeners = new Map();
  const window = {
    location: {
      href: 'https://pokeidle.io/app',
      origin: 'https://pokeidle.io',
      host: 'pokeidle.io',
    },
    addEventListener: (type, listener) => {
      const current = listeners.get(type) || [];
      current.push(listener);
      listeners.set(type, current);
    },
    postMessage: (data) => {
      messages.push(data);
      for (const listener of listeners.get('message') || []) {
        listener({ source: window, data });
      }
    },
  };
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
    }

    addEventListener(type, listener) {
      const current = this.listeners.get(type) || [];
      current.push(listener);
      this.listeners.set(type, current);
    }

    send(message) {
      this.sent.push(message);
    }
  }
  window.WebSocket = MockWebSocket;

  vm.runInNewContext(buildGameSocketObserverScript('test-secret'), {
    window,
    URL,
    Set,
    Proxy,
    Reflect,
    JSON,
    Number,
    String,
  });
  const socket = new window.WebSocket('wss://pokeidle.io/game');
  const receive = (ws, data) => {
    for (const listener of ws.listeners.get('message')) listener({ data: JSON.stringify(data) });
  };
  window.postMessage({
    __pifmSecret: 'test-secret', kind: 'send-game-packet', requestId: 11,
    packet: { t: 'passe.resgatar' },
  }, window.location.origin);
  assert.equal(socket.sent.length, 0, 'No commands before a welcome');
  receive(socket, { t: 'welcome', estado: { xp: 1 } });
  const socketRevision = messages.at(-1).socketRevision;
  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 12,
    packet: { t: 'ball.throw', ballId: 3, slot: 44 },
  }, window.location.origin);

  assert.deepEqual(JSON.parse(socket.sent[0]), {
    t: 'ball.throw',
    ballId: 3,
    slot: 44,
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 12 &&
    message.packetType === 'ball.throw' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 13,
    packet: { t: 'hunt.select', slug: 'kanto-route-1' },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[1]), {
    t: 'hunt.select',
    slug: 'kanto-route-1',
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 13 &&
    message.packetType === 'hunt.select' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 14,
    packet: { t: 'hunt.select', slug: 'kanto-route-1' },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[2]), {
    t: 'hunt.select',
    slug: 'kanto-route-1',
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 14 &&
    message.packetType === 'hunt.select' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 16,
    packet: { t: 'hunt.select', slug: 'invalid/slug' },
  }, window.location.origin);
  assert.equal(socket.sent.length, 3);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 18,
    packet: { t: 'passe.resgatar' },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[3]), { t: 'passe.resgatar' });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 18 &&
    message.packetType === 'passe.resgatar' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 19,
    packet: { t: 'shop.buy', kind: 'ball', id: 2, qty: 3 },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[4]), {
    t: 'shop.buy',
    kind: 'ball',
    id: 2,
    qty: 3,
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 19 &&
    message.packetType === 'shop.buy' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 20,
    packet: { t: 'auto.set', autoPotion: true, potionIds: [11], hpLimiar: 0.2 },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[5]), {
    t: 'auto.set',
    autoPotion: true,
    potionIds: [11],
    hpLimiar: 0.2,
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 20 &&
    message.packetType === 'auto.set' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet', socketRevision,
    requestId: 21,
    packet: { t: 'shop.buy', kind: 'item', id: 11, qty: 10000 },
  }, window.location.origin);
  assert.equal(socket.sent.length, 6);
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 21 &&
    message.packetType === 'shop.buy' &&
    message.sent === false
  )), true);

  for (const listener of socket.listeners.get('message') || []) {
    listener({
      data: JSON.stringify({ t: 'batalha', ev: [{ t: 'bola', slot: 44 }] }),
    });
  }
  assert.equal(messages.some((message) => (
    message.kind === 'ws-packet' && message.packetType === 'batalha'
  )), true);

  const read = { t: 'market.item', itemId: 70000, moeda: 'orb' };
  const refresh = { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }, { t: 'market.item', itemId: 70000, moeda: 'gold' }] };
  const buy = { t: 'market.comprar', id: 401, qtd: 1, preco: 20, moeda: 'orb', sorteioUi: 1 };
  const buyMulti = { ...buy, qtd: 5 };
  for (const packet of [
    read,
    refresh,
    buy,
    buyMulti,
    { ...buy, qtd: 0 },
    { ...buy, qtd: 10000 },
    { ...buy, qtd: 1.5 },
    { ...buy, preco: 0 },
    { ...buy, extra: true },
    { ...read, moeda: 'gems' },
    { ...read, itemId: -1 },
    { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }] },
    { t: 'market.atualizar', pedidos: [{ t: 'market.itens', extra: 1 }, read] },
    { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }, buy] },
    { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }, { ...read, moeda: 'gems' }] },
    { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }, read], extra: true },
  ]) {
    window.postMessage({
      __pifmSecret: 'test-secret', kind: 'send-game-packet', socketRevision, requestId: 22, packet,
    }, window.location.origin);
  }
  assert.deepEqual(socket.sent.slice(6).map(raw => JSON.parse(raw)), [read, refresh, buy, buyMulti]);
  const rawPayload = JSON.stringify({ t: 'market', aba: 'item', itemId: 70000, moeda: 'orb', linhas: [] });
  for (const listener of socket.listeners.get('message')) listener({ data: rawPayload });
  assert.ok(messages.some(message => message.packetType === 'market' && message.rawPayload === rawPayload));
  const summaryPayload = JSON.stringify({ t: 'market', aba: 'itens', resumo: { 70000: { minGold: 12000, minOrb: 40 } } });
  for (const listener of socket.listeners.get('message')) listener({ data: summaryPayload });
  assert.ok(messages.some(message => message.packetType === 'market' && message.rawPayload === summaryPayload));
  const weekly = { t: 'topcatch.pedir' };
  for (const packet of [weekly, { ...weekly, extra: true }, { t: 'topCatch' }]) {
    window.postMessage({
      __pifmSecret: 'test-secret', kind: 'send-game-packet', socketRevision, requestId: 23, packet,
    }, window.location.origin);
  }
  assert.deepEqual(socket.sent.slice(10).map(raw => JSON.parse(raw)), [weekly]);
  const list = JSON.stringify({ t: 'topCatch', s: '2026-12-27', n: 1, e: [['25', 0]] });
  for (const listener of socket.listeners.get('message')) listener({ data: list });
  assert.ok(messages.some(message => message.packetType === 'topCatch' && message.rawPayload === list));

  // During a reconnect both sockets can still be open. Opening a socket
  // alone must not divert commands, and its welcome retires the old one.
  const command = socketRevision => window.postMessage({
    __pifmSecret: 'test-secret', kind: 'send-game-packet', requestId: 24, packet: read, socketRevision,
  });
  assert.equal(messages.at(-1).socketRevision, socketRevision);
  const oldRevision = socketRevision;
  const next = new window.WebSocket('wss://pokeidle.io/game');
  command(oldRevision);
  assert.equal(next.sent.length, 0, 'Command diverted before welcome');
  receive(next, { t: 'welcome', estado: { xp: 2 } });
  const revision = messages.at(-1).socketRevision;
  const count = messages.length;
  receive(socket, { t: 'estado', estado: { xp: 900 } });
  receive(socket, { t: 'welcome', estado: { xp: 1 } });
  assert.equal(messages.length, count, 'Old socket overwrote a newer welcome');
  command(oldRevision);
  assert.equal(messages.at(-1).sent, false);
  command(revision);
  assert.equal(next.sent.length, 1);
  next.readyState = 3;
  for (const listener of next.listeners.get('close')) listener();
  command(revision);
  assert.equal(messages.at(-1).sent, false, 'Fell back to the retired socket');
});

test('Auto Capture throws concurrently normally and serializes when a filter hook is active', () => {
  const state = createAutoCaptureState();
  state.enabled = true;
  updateAutoCapturePlayer(state, { balls: { 1: 5 }, automation: { ballIds: [1] } }, [{ id: 1, catchRate: 1 }]);
  updateAutoCaptureField(state, {
    mobs: [{ s: 1, n: 'A', x: true }, { s: 2, n: 'B', x: true }],
  }, { now: 100 });
  // Without shouldThrow (Chase off): both downed bodies are queued concurrently.
  const concurrent = collectAutoCaptureThrows(state, 100);
  assert.deepEqual(concurrent.map(r => r.slot), [1, 2]);

  // With shouldThrow (Chase on): only one throw is queued while pending is non-empty.
  const chaseState = createAutoCaptureState();
  chaseState.enabled = true;
  chaseState.shouldThrow = () => true;
  updateAutoCapturePlayer(chaseState, { balls: { 1: 5 }, automation: { ballIds: [1] } }, [{ id: 1, catchRate: 1 }]);
  updateAutoCaptureField(chaseState, {
    mobs: [{ s: 1, n: 'A', x: true }, { s: 2, n: 'B', x: true }],
  }, { now: 100 });
  const serialized = collectAutoCaptureThrows(chaseState, 100);
  assert.deepEqual(serialized.map(r => r.slot), [1]);
  assert.deepEqual(collectAutoCaptureThrows(chaseState, 101), []);
});

// ---- Coverage: every body on the ground gets a ball ----------------------------------------

const {
  MAX_THROW_ATTEMPTS,
  PROCESSED_STILL_ON_GROUND_MS,
  timeoutAutoCaptureThrow,
  settleThrowsForEndedSlots,
  recordExternalAutoCaptureBall,
  autoCaptureStatsSnapshot,
  isAutoCaptureThrowCurrent,
  nextAutoCaptureRecheckDelay,
} = require('../electron/auto-capture');

function sendAndAccept(state, request) {
  markAutoCaptureThrowSent(state, request.requestId);
  reportAutoCaptureSendResult(state, request.requestId, true);
}

test('bodies about to vanish are thrown at first, and fresh bodies before retries', () => {
  const state = createCaptureState({
    bodies: [{ slot: 1, remaining: 25_000 }, { slot: 2, remaining: 5_000 }, { slot: 3, remaining: 15_000 }],
    balls: { 1: 10 },
  });
  assert.deepEqual(collectAutoCaptureThrows(state).map((request) => request.slot), [2, 3, 1]);
});

test('an unconfirmed throw is retried while the body is still on the ground, a few times at most', () => {
  const state = createCaptureState({ bodies: [{ slot: 4 }], balls: { 1: 10 } });
  for (let attempt = 1; attempt <= MAX_THROW_ATTEMPTS; attempt += 1) {
    const [request] = collectAutoCaptureThrows(state);
    assert.ok(request, `attempt ${attempt} is thrown`);
    sendAndAccept(state, request);
    assert.equal(timeoutAutoCaptureThrow(state, request.requestId), true);
    assert.equal(state.reservedBalls.get(1), 0);
  }
  assert.equal(collectAutoCaptureThrows(state).length, 0, 'gives up after the attempt limit');
  assert.equal(autoCaptureStatsSnapshot(state).timeouts, MAX_THROW_ATTEMPTS);
});

test('a body leaving the ground after a throw counts as thrown; an untried body counts as missed', () => {
  const state = createCaptureState({ bodies: [{ slot: 1 }, { slot: 2 }], balls: { 1: 10 } });
  const requests = collectAutoCaptureThrows(state);
  const first = requests.find((request) => request.slot === 1);
  sendAndAccept(state, first);

  // Slot 1 vanishes (caught or fled) before any battle event; slot 2 expires untried.
  const ended = updateAutoCaptureField(state, { fora: [1, 2] });
  assert.deepEqual(ended, [1, 2]);
  assert.deepEqual(settleThrowsForEndedSlots(state, ended), [first.requestId]);
  assert.equal(state.pending.has(first.requestId), false);

  const stats = autoCaptureStatsSnapshot(state);
  assert.equal(stats.bodies, 2);
  assert.equal(stats.thrown, 1);
  assert.equal(stats.missed, 1);
  const queued = requests.find((request) => request.slot === 2);
  assert.equal(isAutoCaptureThrowCurrent(state, queued, Date.now()), false, 'queued throws at vanished bodies are dropped');
});

test('the same body re-sent with a fresh timer is not thrown at twice, a reused slot is', () => {
  const state = createCaptureState({ bodies: [{ slot: 5, remaining: 20_000 }], balls: { 1: 10 } });
  const [request] = collectAutoCaptureThrows(state);
  sendAndAccept(state, request);
  confirmAutoCaptureThrow(state, request.requestId);

  // Timer refreshed for the same body: no new encounter.
  updateAutoCaptureField(state, { mobs: [{ s: 5, x: true, xr: 30_000 }] });
  assert.equal(collectAutoCaptureThrows(state).length, 0);

  // A new Pokemon spawned and fell in the same slot between two packets.
  updateAutoCaptureField(state, { mobs: [{ s: 5, x: true, xr: 30_000, n: 'Pidgey', nv: 4 }] }, { now: Date.now() + 5_000 });
  assert.equal(collectAutoCaptureThrows(state, Date.now() + 5_000).length, 1);
});

test('a body first seen in a battle event keeps its identity when the field timer arrives late', () => {
  const state = createCaptureState({ balls: { 1: 10 } });
  const t0 = Date.now();
  updateAutoCaptureBattle(state, { ev: [{ k: 'morte', quem: 'selvagem', slot: 6 }] }, { now: t0 });
  const [request] = collectAutoCaptureThrows(state, t0);
  sendAndAccept(state, request);
  confirmAutoCaptureThrow(state, request.requestId);
  updateAutoCaptureField(state, { mobs: [{ s: 6, x: true, xr: 30_000 }] }, { now: t0 + 4_000 });
  assert.equal(collectAutoCaptureThrows(state, t0 + 4_000).length, 0);
  assert.equal(autoCaptureStatsSnapshot(state).bodies, 1);
});

test('balls are reserved only while a throw is in flight, so restocks cannot leak reservations', () => {
  const state = createCaptureState({ bodies: [{ slot: 1 }], balls: { 1: 1 } });
  const [request] = collectAutoCaptureThrows(state);
  sendAndAccept(state, request);
  assert.equal(state.reservedBalls.get(1), 1);
  confirmAutoCaptureThrow(state, request.requestId);
  assert.equal(state.reservedBalls.get(1), 0);

  // The ball was spent and a restock arrived in the same state packet: 1 -> 11.
  updateAutoCapturePlayer(state, { balls: { 1: 11 }, automation: { ballIds: [] } });
  updateAutoCaptureField(state, { mobs: [{ s: 2, x: true, xr: 30_000 }] });
  assert.equal(collectAutoCaptureThrows(state).length, 1);
});

test('a confirmed last ball cannot be assigned again while the inventory is stale', () => {
  const now = Date.now();
  const state = createCaptureState({ bodies: [{ slot: 1 }], balls: { 1: 1 } });
  const [first] = collectAutoCaptureThrows(state, now);
  sendAndAccept(state, first);
  confirmAutoCaptureThrow(state, first.requestId, { now });
  updateAutoCaptureField(state, { fora: [1], mobs: [{ s: 2, x: true }] }, { now });
  assert.deepEqual(collectAutoCaptureThrows(state, now + 1), []);
  assert.equal(nextAutoCaptureRecheckDelay(state, now + 1000), 4000);
  assert.equal(collectAutoCaptureThrows(state, now + 4999).length, 0);
  assert.equal(collectAutoCaptureThrows(state, now + 5000)[0].slot, 2, 'missing inventory packets cannot stall capture forever');
});

test('capture rechecks balls queued before a stock correction and uses the available fallback', () => {
  const state = createCaptureState({
    bodies: [{ slot: 1 }, { slot: 2 }], balls: { 1: 2, 2: 1 }, selectedBallIds: [1],
  });
  const [first, second] = collectAutoCaptureThrows(state);
  sendAndAccept(state, first);
  updateAutoCapturePlayer(state, { balls: { 1: 0, 2: 1 }, automation: { ballIds: [1] } });
  assert.deepEqual(filterAutoCaptureQueue(state, [second], Date.now()), []);
  assert.equal(state.reservedBalls.get(1), 0);
  assert.deepEqual(collectAutoCaptureThrows(state).map(r => [r.slot, r.ballId]), [[2, 2]]);
});

test('a late battle event cannot charge an inventory-confirmed ball to the next throw', () => {
  const state = createCaptureState({ bodies: [{ slot: 1 }], balls: { 1: 2 } });
  const [first] = collectAutoCaptureThrows(state);
  sendAndAccept(state, first);
  updateAutoCapturePlayer(state, { balls: { 1: 1 } });
  recordExternalAutoCaptureBall(state, 1, 1);
  updateAutoCaptureField(state, { mobs: [{ s: 2, x: true }] });
  const [second] = collectAutoCaptureThrows(state);
  sendAndAccept(state, second);
  assert.deepEqual(updateAutoCapturePlayer(state, { balls: { 1: 0 } }), [second.requestId]);
});

test('bodies waiting for balls are reported', () => {
  const state = createCaptureState({ bodies: [{ slot: 1 }, { slot: 2 }], balls: { 1: 1 } });
  assert.equal(collectAutoCaptureThrows(state).length, 1);
  assert.equal(autoCaptureStatsSnapshot(state).noBall, 1);
  collectAutoCaptureThrows(state);
  assert.equal(autoCaptureStatsSnapshot(state).noBall, 1, 'each body is reported once');
});

test('the main process keeps several throws in flight and refills as they settle or time out', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const start = mainSource.indexOf('function dispatchAutoCaptureThrows(');
  const end = mainSource.indexOf('\nfunction cancelAutoCaptureDispatch(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const capture = require('../electron/auto-capture');
  const timers = [];
  const sandbox = {
    ...capture,
    AUTO_CAPTURE_CONFIRM_TIMEOUT_MS: 2500,
    AUTO_CAPTURE_MAX_IN_FLIGHT: 3,
    AUTO_CAPTURE_SEND_GAP_MS: 150,
    AUTO_CAPTURE_STATS_LOG_MS: 300_000,
    Date,
    JSON,
    console: { info() {}, error() {}, warn() {} },
    isOfficialPokeIdleUrl: () => true,
    setTimeout: (fn, delay) => {
      const timer = { fn, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.cleared = true; },
  };
  vm.runInNewContext(
    `${mainSource.slice(start, end)}\nglobalThis.dispatch = dispatchAutoCaptureThrows;\nglobalThis.settle = settleAutoCaptureInFlight;`,
    sandbox,
  );
  const sent = [];
  const state = createCaptureState({
    bodies: [1, 2, 3, 4, 5].map((slot) => ({ slot })),
    balls: { 1: 20 },
  });
  const runtime = {
    autoCapture: state,
    autoCaptureQueue: [],
    autoCaptureDispatchTimer: null,
    autoCaptureInFlight: new Map(),
    autoCaptureStatsLoggedAt: 0,
    autoCaptureStatsLogged: '',
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://pokeidle.io/app',
        send: (_channel, request) => sent.push(request),
      },
    },
  };
  const runGapTimers = () => {
    for (let guard = 0; guard < 20; guard += 1) {
      const timer = timers.find((entry) => !entry.cleared && !entry.ran && entry.delay === 150);
      if (!timer) return;
      timer.ran = true;
      timer.fn();
    }
  };

  sandbox.dispatch('main', runtime);
  runGapTimers();
  assert.equal(sent.length, 3, 'three throws go out, spaced');
  assert.equal(runtime.autoCaptureInFlight.size, 3);

  // The first throw is confirmed by its battle event: the next body is thrown at.
  reportAutoCaptureSendResult(state, sent[0].requestId, true);
  confirmAutoCaptureThrow(state, sent[0].requestId);
  sandbox.settle(runtime, [sent[0].requestId]);
  sandbox.dispatch('main', runtime);
  runGapTimers();
  assert.equal(sent.length, 4);

  // The second throw times out while its body stays on the ground: it is thrown at again.
  const timeout = timers.find((entry) => entry.delay === 2500 && !entry.cleared && !entry.ran &&
    runtime.autoCaptureInFlight.get(sent[1].requestId) === entry);
  timeout.ran = true;
  timeout.fn();
  runGapTimers();
  assert.equal(sent.length, 5);
  assert.ok(sent.slice(4).some((request) => request.slot === sent[1].slot) ||
    runtime.autoCaptureQueue.some((request) => request.slot === sent[1].slot),
  'the timed-out body is queued again');
});

test('a delayed estado from an earlier confirmed catch does not falsely confirm a newer in-flight throw', () => {
  const t0 = 100_000;
  const state = createCaptureState({
    bodies: [{ slot: 1 }],
    balls: { 3: 50 },
    selectedBallIds: [3],
  });

  // Catch #1 is sent and confirmed by battle event before its estado ball delta arrives.
  const [req1] = collectAutoCaptureThrows(state, t0);
  markAutoCaptureThrowSent(state, req1.requestId, t0);
  reportAutoCaptureSendResult(state, req1.requestId, true, { now: t0 });
  assert.equal(confirmAutoCaptureThrow(state, req1.requestId, { now: t0 + 80 }), true);

  // While estado for catch #1 is still in transit, slot 2 dies and we throw at it.
  updateAutoCaptureField(state, { fora: [1], mobs: [{ s: 2, x: true, xr: 30_000 }] }, { now: t0 + 100 });
  const [req2] = collectAutoCaptureThrows(state, t0 + 100);
  assert.equal(req2.slot, 2);
  markAutoCaptureThrowSent(state, req2.requestId, t0 + 150);
  reportAutoCaptureSendResult(state, req2.requestId, true, { now: t0 + 155 });

  // Now estado for catch #1 arrives (balls[3]: 50 -> 49). It must be absorbed by catch #1,
  // leaving slot 2 pending so slot 2 can retry if the server ignored it.
  const confirmed = updateAutoCapturePlayer(state, {
    balls: { 3: 49 },
    automation: { ballIds: [3] },
  }, null, { now: t0 + 160 });
  assert.deepEqual(confirmed, []);
  assert.equal(state.pending.has(req2.requestId), true);
  assert.equal(state.processed.has('2:2'), false);

  // If slot 2 was dropped by the server, it times out and retries cleanly.
  assert.equal(timeoutAutoCaptureThrow(state, req2.requestId, { now: t0 + 2650 }), true);
  const retry = collectAutoCaptureThrows(state, t0 + 2650);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].slot, 2);
});

test('partial inventory consumption with multiple throws of the same ball in flight does not guess the wrong slot', () => {
  const t0 = 200_000;
  const state = createCaptureState({
    bodies: [{ slot: 1 }, { slot: 2 }, { slot: 3 }],
    balls: { 3: 50 },
    selectedBallIds: [3],
  });
  const [req1, req2, req3] = collectAutoCaptureThrows(state, t0);
  for (const req of [req1, req2, req3]) {
    markAutoCaptureThrowSent(state, req.requestId, t0);
    reportAutoCaptureSendResult(state, req.requestId, true, { now: t0 });
  }

  // Only 1 of 3 Ultra Balls left the bag (say slot 2 hit while slot 1 was dropped): must not
  // guess slot 1 and mark it processed.
  const partial = updateAutoCapturePlayer(state, {
    balls: { 3: 49 },
    automation: { ballIds: [3] },
  }, null, { now: t0 + 100 });
  assert.deepEqual(partial, []);
  assert.equal(state.pending.size, 3);
  assert.equal(state.processed.size, 0);

  // Per-slot battle confirmation settles slot 2; slots 1 and 3 remain pending for their own
  // confirmations or timeout retries.
  assert.equal(confirmAutoCaptureThrow(state, findAutoCaptureThrowBySlot(state, 2), { now: t0 + 120 }), true);
  assert.equal(state.pending.has(req1.requestId), true);
  assert.equal(state.pending.has(req2.requestId), false);
  assert.equal(state.pending.has(req3.requestId), true);
});

test('same-species slot reuse (via coordinates, omitted x, or battle morte) starts a new encounter', () => {
  const t0 = 300_000;
  const state = createCaptureState({
    balls: { 3: 20 },
    selectedBallIds: [3],
  });
  updateAutoCaptureField(state, {
    mobs: [{ s: 4, x: true, xr: 30_000, n: 'Ancient Pupitar', nv: 150, c: 10, r: 10 }],
  }, { reset: true, now: t0 });
  const [req1] = collectAutoCaptureThrows(state, t0);
  sendAndAccept(state, req1);
  confirmAutoCaptureThrow(state, req1.requestId, { now: t0 + 50 });

  // Same species reused slot 4 at a new tile (c/r) without clearing x first.
  updateAutoCaptureField(state, {
    mobs: [{ s: 4, xr: 30_000, c: 12, r: 9 }],
  }, { now: t0 + 3_000 });
  const [req2] = collectAutoCaptureThrows(state, t0 + 3_000);
  assert.ok(req2, 'reused slot with omitted x and fresh coordinates is thrown at');
  assert.equal(req2.slot, 4);
  sendAndAccept(state, req2);
  confirmAutoCaptureThrow(state, req2.requestId, { now: t0 + 3_050 });

  // Another wild death on slot 4 reported by battle morte while mob.dead was still true.
  updateAutoCaptureBattle(state, {
    ev: [{ k: 'morte', quem: 'selvagem', slot: 4 }],
  }, { now: t0 + 4_000 });
  const [req3] = collectAutoCaptureThrows(state, t0 + 4_000);
  assert.ok(req3, 'battle morte on an already-processed dead slot starts a new encounter');
  assert.equal(req3.slot, 4);
});

test('a body still on the ground after the confirmation grace window is rechecked and thrown at again', () => {
  const t0 = 400_000;
  const state = createCaptureState({
    bodies: [{ slot: 9, remaining: 30_000 }],
    balls: { 3: 20 },
    selectedBallIds: [3],
  });
  const [req1] = collectAutoCaptureThrows(state, t0);
  markAutoCaptureThrowSent(state, req1.requestId, t0);
  reportAutoCaptureSendResult(state, req1.requestId, true, { now: t0 });
  // Suppose a manual click spent 1 ball and falsely confirmed req1 via inventory.
  assert.deepEqual(
    updateAutoCapturePlayer(state, { balls: { 3: 19 }, automation: { ballIds: [3] } }, null, { now: t0 + 100 }),
    [req1.requestId],
  );
  assert.equal(collectAutoCaptureThrows(state, t0 + 1_000).length, 0);
  const recheckDelay = nextAutoCaptureRecheckDelay(state, t0 + 1_000);
  assert.equal(recheckDelay, PROCESSED_STILL_ON_GROUND_MS - 900);

  // After the grace window, slot 9 is STILL dead in campo -> Auto Capture recovers and throws again.
  const [retry] = collectAutoCaptureThrows(state, t0 + 100 + PROCESSED_STILL_ON_GROUND_MS);
  assert.ok(retry, 'body still lying on the ground after grace period is retried');
  assert.equal(retry.slot, 9);
  assert.equal(autoCaptureStatsSnapshot(state).bodies, 1);
});

test('null or empty slot values cannot falsely match slot 0', () => {
  const state = createCaptureState({ bodies: [{ slot: 0 }], balls: { 1: 5 } });
  const [req] = collectAutoCaptureThrows(state);
  sendAndAccept(state, req);
  assert.equal(findAutoCaptureThrowBySlot(state, null), null);
  assert.equal(findAutoCaptureThrowBySlot(state, ''), null);
  assert.equal(findAutoCaptureThrowBySlot(state, 0), req.requestId);
});

test('external ball throws register unaccounted confirmations so inventory deltas do not resolve unrelated throws', () => {
  const t0 = 500_000;
  const state = createCaptureState({
    bodies: [{ slot: 1, remaining: 25_000 }],
    balls: { 1: 10 },
    selectedBallIds: [1],
  });
  recordExternalAutoCaptureBall(state, 99, 1, { now: t0 });
  const [req] = collectAutoCaptureThrows(state, t0 + 10);
  sendAndAccept(state, req);
  // First state drop (10 -> 9) is absorbed by the external ball throw instead of confirming req.
  const confirmed = updateAutoCapturePlayer(state, { balls: { 1: 9 }, automation: { ballIds: [1] } }, null, { now: t0 + 50 });
  assert.deepEqual(confirmed, []);
  assert.equal(state.pending.has(req.requestId), true);
});

test('campo.init preserves unaccounted confirmations for delayed estado ball updates', () => {
  const t0 = 600_000;
  const state = createCaptureState({
    bodies: [{ slot: 2, remaining: 25_000 }],
    balls: { 1: 5 },
    selectedBallIds: [1],
  });
  const [req] = collectAutoCaptureThrows(state, t0);
  sendAndAccept(state, req);
  confirmAutoCaptureThrow(state, req.requestId, { now: t0 + 20 });
  updateAutoCaptureField(state, { mobs: [{ s: 3, x: true, xr: 25_000 }] }, { reset: true, now: t0 + 40 });
  assert.equal(state.unaccountedConfirmations.get(1) > 0, true);
});

test('fora before settleThrowsForEndedSlots does not double-count stats.thrown', () => {
  const state = createCaptureState({ bodies: [{ slot: 7 }], balls: { 1: 5 } });
  const [req] = collectAutoCaptureThrows(state);
  sendAndAccept(state, req);
  const ended = updateAutoCaptureField(state, { fora: [7] });
  assert.deepEqual(ended, [7]);
  assert.deepEqual(settleThrowsForEndedSlots(state, ended), [req.requestId]);
  assert.equal(autoCaptureStatsSnapshot(state).thrown, 1);
});

test('fast same-slot respawns under 2s and blank battle nome updates are handled cleanly', () => {
  const t0 = 700_000;
  const state = createCaptureState({ balls: { 3: 20 }, selectedBallIds: [3] });
  updateAutoCaptureField(state, {
    mobs: [{ s: 4, x: true, xr: 30_000, n: 'Gengar', nv: 80, c: 5, r: 5 }],
  }, { reset: true, now: t0 });
  const [req1] = collectAutoCaptureThrows(state, t0);
  sendAndAccept(state, req1);
  confirmAutoCaptureThrow(state, req1.requestId, { now: t0 + 100 });

  // Fast AoE kill: new body of same species falls on slot 4 just 1.2s later with fresh coordinates.
  updateAutoCaptureField(state, {
    mobs: [{ s: 4, x: true, xr: 30_000, c: 8, r: 6 }],
  }, { now: t0 + 1_200 });
  const [req2] = collectAutoCaptureThrows(state, t0 + 1_200);
  assert.ok(req2, 'fast respawn under 2s on a settled slot starts a new encounter');
  assert.equal(req2.slot, 4);

  // Blank event.nome on battle morte must not erase an already known mob name/looktype.
  updateAutoCaptureField(state, {
    mobs: [{ s: 6, x: false, n: 'Pikachu', lt: 25 }],
  }, { now: t0 + 1_300 });
  updateAutoCaptureBattle(state, {
    ev: [{ k: 'morte', quem: 'selvagem', slot: 6, nome: '   ' }],
  }, { now: t0 + 1_400 });
  assert.equal(state.mobs.get(6).name, 'Pikachu');
  assert.equal(state.mobs.get(6).looktype, 25);
});

test('main process Auto Capture pacing supports fast multi-body waves', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const maxInFlight = Number(mainSource.match(/AUTO_CAPTURE_MAX_IN_FLIGHT\s*=\s*(\d+)/)?.[1]);
  const sendGapMs = Number(mainSource.match(/AUTO_CAPTURE_SEND_GAP_MS\s*=\s*(\d+)/)?.[1]);
  const confirmTimeoutMs = Number(mainSource.match(/AUTO_CAPTURE_CONFIRM_TIMEOUT_MS\s*=\s*(\d+)/)?.[1]);
  assert.ok(maxInFlight >= 6, `expected AUTO_CAPTURE_MAX_IN_FLIGHT >= 6, got ${maxInFlight}`);
  assert.ok(sendGapMs > 0 && sendGapMs <= 80, `expected AUTO_CAPTURE_SEND_GAP_MS <= 80, got ${sendGapMs}`);
  assert.ok(confirmTimeoutMs >= 1000 && confirmTimeoutMs <= 1500, `expected AUTO_CAPTURE_CONFIRM_TIMEOUT_MS <= 1500, got ${confirmTimeoutMs}`);
});
