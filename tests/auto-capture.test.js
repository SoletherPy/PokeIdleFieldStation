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
  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet',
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
    kind: 'send-game-packet',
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
    kind: 'send-game-packet',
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
    kind: 'send-game-packet',
    requestId: 15,
    packet: { t: 'team.active', pokemonId: 245 },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[3]), {
    t: 'team.active',
    pokemonId: 245,
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 15 &&
    message.packetType === 'team.active' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet',
    requestId: 16,
    packet: { t: 'hunt.select', slug: 'invalid/slug' },
  }, window.location.origin);
  assert.equal(socket.sent.length, 4);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet',
    requestId: 17,
    packet: { t: 'centro.curar' },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[4]), {
    t: 'centro.curar',
  });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 17 &&
    message.packetType === 'centro.curar' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet',
    requestId: 18,
    packet: { t: 'passe.resgatar' },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[5]), { t: 'passe.resgatar' });
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 18 &&
    message.packetType === 'passe.resgatar' &&
    message.sent === true
  )), true);

  window.postMessage({
    __pifmSecret: 'test-secret',
    kind: 'send-game-packet',
    requestId: 19,
    packet: { t: 'shop.buy', kind: 'ball', id: 2, qty: 3 },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[6]), {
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
    kind: 'send-game-packet',
    requestId: 20,
    packet: { t: 'auto.set', autoPotion: true, potionIds: [11], hpLimiar: 0.2 },
  }, window.location.origin);
  assert.deepEqual(JSON.parse(socket.sent[7]), {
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
    kind: 'send-game-packet',
    requestId: 21,
    packet: { t: 'shop.buy', kind: 'item', id: 11, qty: 10000 },
  }, window.location.origin);
  assert.equal(socket.sent.length, 8);
  assert.equal(messages.some((message) => (
    message.kind === 'game-send-result' &&
    message.requestId === 21 &&
    message.packetType === null &&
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
});
