'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const {
  buildProfilePerformancePolicyScript,
} = require('../electron/profile-performance-policy');

function createPageStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    values,
  };
}

function runPolicy(storage, policy) {
  const ultraToggle = {
    click() {
      storage.setItem('cfg-ultra', storage.getItem('cfg-ultra') === '1' ? '0' : '1');
    },
  };
  const settingsHost = {
    onclick() {},
    querySelector(selector) {
      return selector === '#cfg-ultra' ? ultraToggle : null;
    },
  };
  const modal = { classList: { contains: () => true } };
  const document = {
    getElementById(id) {
      if (id === 'cfg-corpo') return settingsHost;
      if (id === 'modal') return modal;
      return null;
    },
  };
  vm.runInNewContext(buildProfilePerformancePolicyScript(policy), {
    localStorage: storage,
    document,
    console: { warn() {} },
    setTimeout,
  });
}

test('Low-RAM defaults Optimized mode and temporarily enables Ultra only while a profile is hidden', () => {
  const storage = createPageStorage({ 'cfg-ultra': '0' });

  runPolicy(storage, { lowRamMode: true, ultraSaver: true });
  assert.equal(storage.getItem('cfg-otimizado'), '1');
  assert.equal(storage.getItem('cfg-ultra'), '1');
  assert.deepEqual(JSON.parse(storage.getItem('pifm:previous-ultra-setting')), { value: '0' });

  runPolicy(storage, { lowRamMode: false, ultraSaver: false });
  assert.equal(storage.getItem('cfg-ultra'), '0');
  assert.equal(storage.getItem('pifm:previous-ultra-setting'), null);
  assert.equal(storage.getItem('cfg-otimizado'), '1');
});

test('performance policy preserves an account’s explicit Optimized and Ultra preferences', () => {
  const storage = createPageStorage({
    'cfg-otimizado': '0',
    'cfg-ultra': '1',
  });

  runPolicy(storage, { lowRamMode: true, ultraSaver: true });
  runPolicy(storage, { lowRamMode: false, ultraSaver: false });

  assert.equal(storage.getItem('cfg-otimizado'), '0');
  assert.equal(storage.getItem('cfg-ultra'), '1');
  assert.equal(storage.getItem('pifm:previous-ultra-setting'), null);
});

test('an asynchronous Ultra click is not repeated once the stored value catches up', () => {
  const storage = createPageStorage({ 'cfg-ultra': '0' });
  const timers = [];
  let clicks = 0;
  const toggle = {
    click() {
      clicks += 1;
      // The game writes localStorage after the click handler returns.
    },
  };
  const settingsHost = {
    onclick() {},
    querySelector(selector) { return selector === '#cfg-ultra' ? toggle : null; },
  };
  const document = {
    getElementById(id) {
      if (id === 'cfg-corpo') return settingsHost;
      if (id === 'modal') return { classList: { contains: () => true } };
      return null;
    },
  };

  vm.runInNewContext(buildProfilePerformancePolicyScript({ lowRamMode: true, ultraSaver: true }), {
    globalThis: {},
    window: {},
    localStorage: storage,
    document,
    console: { warn() {} },
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
  });

  assert.equal(clicks, 1);
  assert.equal(timers.length, 1);
  storage.setItem('cfg-ultra', '1');
  timers.shift().callback();
  assert.equal(clicks, 1);
  assert.equal(timers.length, 0);
});

test('a delayed Ultra attempt cannot override a newer visible-profile policy', () => {
  const storage = createPageStorage({ 'cfg-ultra': '0' });
  const timers = [];
  let toggleReady = false;
  const toggle = { click() { storage.setItem('cfg-ultra', '1'); } };
  const settingsHost = {
    onclick() {},
    querySelector(selector) { return toggleReady && selector === '#cfg-ultra' ? toggle : null; },
  };
  const document = {
    getElementById(id) {
      if (id === 'cfg-corpo') return settingsHost;
      if (id === 'modal') return { classList: { contains: () => true } };
      return null;
    },
  };
  const window = {};

  vm.runInNewContext(buildProfilePerformancePolicyScript({ lowRamMode: true, ultraSaver: true }), {
    globalThis: window,
    window,
    localStorage: storage,
    document,
    console: { warn() {} },
    setTimeout(callback) { timers.push(callback); return timers.length; },
  });
  vm.runInNewContext(buildProfilePerformancePolicyScript({ lowRamMode: false, ultraSaver: false }), {
    globalThis: window,
    window,
    localStorage: storage,
    document,
    console: { warn() {} },
    setTimeout(callback) { timers.push(callback); return timers.length; },
  });

  assert.equal(timers.length, 1);
  toggleReady = true;
  timers.shift()();

  assert.equal(storage.getItem('cfg-ultra'), '0');
  assert.equal(storage.getItem('pifm:previous-ultra-setting'), null);
});
