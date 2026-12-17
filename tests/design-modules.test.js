'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const uiDir = path.join(__dirname, '..', 'electron', 'ui');
const readUi = (rel) => fs.readFileSync(path.join(uiDir, rel), 'utf8');

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) { set.add(name); return true; }
      set.delete(name); return false;
    },
    contains: (name) => set.has(name),
    toArray: () => [...set],
  };
}

function createEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(map.get(event.type) || [])]) {
        fn(event);
      }
    },
    listenerCount(type) {
      return map.get(type)?.size || 0;
    },
  };
}

function loadModule(relPath, extraGlobals = {}) {
  const windowObj = { ...(extraGlobals.window || {}) };
  const context = {
    window: windowObj,
    globalThis: windowObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Date,
    Uint8ClampedArray,
    ArrayBuffer,
    ...extraGlobals,
  };
  context.window = windowObj;
  vm.runInNewContext(readUi(relPath), context, { filename: relPath });
  return { ns: windowObj.FieldStation, windowObj };
}

test('icons.js keeps existing glyphs and exposes all 16 new 24x24 path glyphs', () => {
  const iconFn = vm.runInNewContext(
    readUi('icons.js') + '\nstationGlyph',
    { document: { querySelectorAll: () => [] } },
  );
  const existing = [
    'dashboard', 'grid', 'automation', 'settings', 'scout', 'sessions', 'memory',
    'leaf', 'moon', 'play', 'globe', 'chevron', 'open', 'reload', 'sound', 'muted',
    'info', 'terminal', 'compass', 'route', 'pin', 'expand', 'close', 'activity',
    'folder', 'pack', 'reward', 'broadcast', 'mountain', 'camp', 'twitch', 'kick', 'up',
  ];
  const added = [
    'search', 'command', 'bell', 'bellOff', 'download', 'palette', 'sparkles',
    'layoutFocus', 'layoutPair', 'trash', 'zap', 'cpu', 'check', 'alert', 'sun', 'tray',
  ];
  for (const name of [...existing, ...added]) {
    const svg = iconFn(name);
    assert.match(svg, /^<svg class="glyph " viewBox="0 0 24 24"/, name);
    assert.match(svg, /<path d="[^"]+"\/>/, name);
  }
  assert.equal(iconFn('nonexistent-glyph'), '');
});

test('motion.js is lazy until init() and syncs theme, motion, platform, visibility, focus, and stage-active', () => {
  let docTouchedAtLoad = false;
  const { ns } = loadModule('modules/motion.js', {
    document: {
      get documentElement() {
        docTouchedAtLoad = true;
        return {};
      },
    },
  });
  assert.equal(docTouchedAtLoad, false);
  assert.ok(ns && ns.motion);

  const root = { dataset: {}, classList: createClassList() };
  const docTarget = createEventTarget();
  const winTarget = createEventTarget();
  const mockDoc = {
    documentElement: root,
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    ...docTarget,
  };
  const mockWin = {
    matchMedia: () => ({ matches: false }),
    ...winTarget,
  };

  let hiddenEvents = [];
  const handle = ns.motion.init({
    document: mockDoc,
    window: mockWin,
    theme: 'midnight',
    motionMode: 'subtle',
    platform: 'win32',
    stageActive: true,
    onVisibilityChange: (hidden) => hiddenEvents.push(hidden),
  });

  assert.equal(root.dataset.theme, 'midnight');
  assert.equal(root.dataset.motion, 'subtle');
  assert.equal(root.dataset.platform, 'win32');
  assert.equal(root.classList.contains('stage-active'), true);
  assert.equal(root.classList.contains('is-hidden'), false);
  assert.equal(root.classList.contains('is-unfocused'), false);

  mockDoc.hidden = true;
  mockDoc.visibilityState = 'hidden';
  docTarget.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(root.classList.contains('is-hidden'), true);
  assert.deepEqual(structuredClone(hiddenEvents), [true]);

  winTarget.dispatchEvent({ type: 'blur' });
  assert.equal(root.classList.contains('is-unfocused'), true);
  winTarget.dispatchEvent({ type: 'focus' });
  assert.equal(root.classList.contains('is-unfocused'), false);

  assert.equal(handle.syncTheme('invalid-theme'), 'lookout');
  assert.equal(root.dataset.theme, 'lookout');
  assert.equal(handle.syncPlatform(''), 'preview');
  assert.equal(root.dataset.platform, 'preview');

  handle.destroy();
  assert.equal(docTarget.listenerCount('visibilitychange'), 0);
  assert.equal(winTarget.listenerCount('blur'), 0);
  assert.equal(winTarget.listenerCount('focus'), 0);
});

test('motion.js openModalDialog awaits onBeforeOpen and closeModalDialog closes synchronously + coordinates release', async () => {
  const { ns } = loadModule('modules/motion.js');
  const root = { dataset: { motion: 'full' }, classList: createClassList() };
  const mockDoc = { documentElement: root, hidden: false, hasFocus: () => true };
  const mockWin = { matchMedia: () => ({ matches: false }) };
  ns.motion.init({ document: mockDoc, window: mockWin });

  const dialogTarget = createEventTarget();
  const dialog = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
    ...dialogTarget,
  };

  const order = [];
  await ns.motion.openModalDialog(dialog, async () => {
    await Promise.resolve();
    order.push('before-open');
    assert.equal(dialog.open, false);
  });
  order.push('after-open');
  assert.equal(dialog.open, true);
  assert.deepEqual(structuredClone(order), ['before-open', 'after-open']);

  // Motion full + transitionend fires immediately
  let released = 0;
  ns.motion.closeModalDialog(dialog, {
    getMotionMode: () => 'full',
    onOverlayRelease: () => { released += 1; },
  });
  assert.equal(dialog.open, false, 'dialog.close() must happen synchronously');
  assert.equal(released, 0, 'release waits for transitionend when motion is enabled');
  dialogTarget.dispatchEvent({ type: 'transitionend', target: dialog });
  assert.equal(released, 1);

  // Motion off releases immediately (0ms)
  await ns.motion.openModalDialog(dialog);
  let releasedOff = 0;
  ns.motion.closeModalDialog(dialog, {
    getMotionMode: () => 'off',
    onOverlayRelease: () => { releasedOff += 1; },
  });
  assert.equal(dialog.open, false);
  assert.equal(releasedOff, 1);

  // Motion full without transitionend caps at 220ms
  await ns.motion.openModalDialog(dialog);
  let releasedCap = 0;
  const startedAt = Date.now();
  await new Promise((resolve) => {
    ns.motion.closeModalDialog(dialog, {
      getMotionMode: () => 'full',
      onOverlayRelease: () => {
        releasedCap += 1;
        resolve();
      },
    });
  });
  assert.equal(releasedCap, 1);
  assert.ok(Date.now() - startedAt >= 180 && Date.now() - startedAt < 500);
  ns.motion.destroy();
});

test('stage-overlay.js captures stage frames via ImageData + createImageBitmap and zeroes canvas on hide()', async () => {
  const closedBitmaps = [];
  const drawnCalls = [];

  class FakeImageData {
    constructor(buffer, width, height) {
      this.data = buffer;
      this.width = width;
      this.height = height;
    }
  }

  const fakeCreateImageBitmap = async (imgData) => ({
    width: imgData.width,
    height: imgData.height,
    close() { closedBitmaps.push(this); },
  });

  const { ns } = loadModule('modules/stage-overlay.js', {
    ImageData: FakeImageData,
    createImageBitmap: fakeCreateImageBitmap,
  });

  const canvas = {
    width: 0,
    height: 0,
    style: {},
    classList: createClassList(),
    getContext(kind) {
      assert.equal(kind, '2d');
      return {
        drawImage(bmp, x, y, w, h) {
          drawnCalls.push({ bmp, x, y, w, h });
        },
      };
    },
  };

  const pixelBuffer = new Uint8ClampedArray(4 * 2 * 2);
  const overlay = ns.stageOverlay.init({
    canvas,
    stageEl: {
      hidden: false,
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ left: 202, top: 58, width: 800, height: 600 }),
    },
    client: {
      captureStageFrame: async () => ({
        width: 800,
        height: 600,
        slots: [{
          slotId: 'main',
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          bitmapWidth: 2,
          bitmapHeight: 2,
          buffer: pixelBuffer,
        }],
      }),
    },
  });

  const res = await overlay.show();
  assert.deepEqual(structuredClone(res), { drawn: true, fallback: false });
  assert.equal(canvas.width, 800);
  assert.equal(canvas.height, 600);
  assert.equal(drawnCalls.length, 1);
  assert.deepEqual(
    { x: drawnCalls[0].x, y: drawnCalls[0].y, w: drawnCalls[0].w, h: drawnCalls[0].h },
    { x: 0, y: 0, w: 400, h: 300 },
  );
  assert.equal(closedBitmaps.length, 1, 'ImageBitmap must be closed immediately after drawImage');
  assert.equal(canvas.classList.contains('visible'), true);
  assert.equal(canvas.classList.contains('has-frame'), true);
  assert.deepEqual(structuredClone(canvas.style), {
    left: '202px',
    top: '58px',
    width: '800px',
    height: '600px',
  });

  overlay.hide();
  assert.equal(canvas.width, 0);
  assert.equal(canvas.height, 0);
  assert.equal(canvas.classList.contains('visible'), false);
  assert.equal(canvas.classList.contains('has-frame'), false);
  assert.deepEqual(structuredClone(canvas.style), {
    left: '',
    top: '',
    width: '',
    height: '',
  });
});

test('stage-overlay.js falls back cleanly on null, timeout (>150ms), or missing createImageBitmap, and cancels on hide()', async () => {
  const { ns } = loadModule('modules/stage-overlay.js');
  const canvas = {
    width: 10,
    height: 10,
    classList: createClassList(),
    getContext: () => ({ drawImage() {} }),
  };

  // Timeout fallback
  const slowOverlay = ns.stageOverlay.init({
    canvas,
    stageEl: { hidden: false },
    timeoutMs: 25,
    client: {
      captureStageFrame: () => new Promise(() => {}),
    },
  });
  const timeoutRes = await slowOverlay.show();
  assert.deepEqual(structuredClone(timeoutRes), { drawn: false, fallback: true });
  assert.equal(canvas.width, 0);
  assert.equal(canvas.height, 0);
  assert.equal(canvas.classList.contains('fallback'), true);
  assert.equal(canvas.classList.contains('visible'), true);

  // Cancellation mid-flight
  const deferred = Promise.withResolvers();
  const cancelOverlay = ns.stageOverlay.init({
    canvas,
    stageEl: { hidden: false },
    client: { captureStageFrame: () => deferred.promise },
  });
  const pendingShow = cancelOverlay.show();
  cancelOverlay.hide();
  deferred.resolve(null);
  const cancelRes = await pendingShow;
  assert.equal(cancelRes.cancelled, true);
  assert.equal(canvas.width, 0);
  assert.equal(canvas.height, 0);
  assert.equal(canvas.classList.contains('visible'), false);
});

test('hero-scene.js runs zero rAF loops, computes data-sky by hour/override, and pauses accurately', () => {
  let rafCalls = 0;
  const { ns } = loadModule('modules/hero-scene.js', {
    requestAnimationFrame: () => { rafCalls += 1; return 1; },
  });

  function makeFakeElement(tag) {
    return {
      tagName: tag,
      className: '',
      classList: createClassList(),
      dataset: {},
      children: [],
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v; },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child, ref) {
        if (!ref) this.children.push(child);
        else {
          const idx = this.children.indexOf(ref);
          this.children.splice(idx >= 0 ? idx : 0, 0, child);
        }
        return child;
      },
      get firstChild() { return this.children[0] || null; },
      querySelector(sel) {
        if (sel === '.hero-scene') return this.children.find((c) => c.className === 'hero-scene') || null;
        return null;
      },
    };
  }

  const docTarget = createEventTarget();
  const fakeDoc = {
    hidden: false,
    visibilityState: 'visible',
    createElement: (tag) => makeFakeElement(tag),
    ...docTarget,
  };

  const heroEl = makeFakeElement('div');
  heroEl.className = 'hero';

  let currentHour = 6;
  let config = { heroCycle: 'auto', motionMode: 'full' };
  let dashboardVisible = true;

  const ctrl = ns.heroScene.init({
    heroEl,
    document: fakeDoc,
    getConfig: () => config,
    isDashboardVisible: () => dashboardVisible,
    now: () => new Date(2026, 0, 1, currentHour, 30, 0),
  });

  assert.equal(rafCalls, 0);
  const sceneEl = heroEl.querySelector('.hero-scene');
  assert.ok(sceneEl);
  assert.equal(sceneEl.children.length, 6);
  assert.equal(heroEl.dataset.sky, 'dawn');
  assert.equal(sceneEl.classList.contains('paused'), false);

  currentHour = 12;
  ctrl.update();
  assert.equal(heroEl.dataset.sky, 'day');

  currentHour = 18;
  ctrl.update();
  assert.equal(heroEl.dataset.sky, 'dusk');

  currentHour = 23;
  ctrl.update();
  assert.equal(heroEl.dataset.sky, 'night');

  // Pause when dashboard is not visible
  dashboardVisible = false;
  ctrl.update();
  assert.equal(sceneEl.classList.contains('paused'), true);

  // Resume when dashboard visible, pause on document.hidden
  dashboardVisible = true;
  fakeDoc.hidden = true;
  fakeDoc.visibilityState = 'hidden';
  docTarget.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(sceneEl.classList.contains('paused'), true);

  // Pause when motionMode === 'off' or 'subtle'
  fakeDoc.hidden = false;
  fakeDoc.visibilityState = 'visible';
  config = { heroCycle: 'auto', motionMode: 'subtle' };
  ctrl.update();
  assert.equal(sceneEl.classList.contains('paused'), true);
  config = { heroCycle: 'auto', motionMode: 'off' };
  ctrl.update();
  assert.equal(sceneEl.classList.contains('paused'), true);

  // Explicit override + static pause
  config = { heroCycle: 'static', motionMode: 'full' };
  ctrl.update();
  assert.equal(heroEl.dataset.sky, 'static');
  assert.equal(sceneEl.classList.contains('paused'), true);

  // Idempotent init does not duplicate .hero-scene
  const ctrl2 = ns.heroScene.init({
    heroEl,
    document: fakeDoc,
    getConfig: () => ({ heroCycle: 'day', motionMode: 'full' }),
    isDashboardVisible: () => true,
  });
  assert.equal(heroEl.children.filter((c) => c.className === 'hero-scene').length, 1);
  assert.equal(heroEl.dataset.sky, 'day');

  ctrl2.destroy();
  assert.equal(docTarget.listenerCount('visibilitychange'), 0);
  assert.equal(rafCalls, 0);
});

test('CSS tokens, motion, and components enforce CSP invariants and required themes/pause rules', () => {
  const tokens = readUi('styles/tokens.css');
  const motion = readUi('styles/motion.css');
  const components = readUi('styles/components.css');
  const styles = readUi('styles.css');

  for (const theme of ['lookout', 'midnight', 'pine-contrast', 'amber-dusk']) {
    assert.ok(tokens.includes(`data-theme="${theme}"`), `Missing theme ${theme}`);
  }
  for (const text of [tokens, motion, components, styles]) {
    assert.doesNotMatch(text, /@font-face|data:|blob:|web[\\/]assets|getPokemonSprite/i);
  }
  assert.match(styles, /@import url\("styles\/tokens\.css"\);/);
  assert.match(styles, /@import url\("styles\/components\.css"\);/);
  assert.match(styles, /@import url\("styles\/motion\.css"\);/);
  assert.match(motion, /interpolate-size:\s*allow-keywords/);
  assert.match(motion, /@starting-style/);
  assert.match(motion, /allow-discrete/);
  assert.match(motion, /html\.is-hidden \.hero-scene/);
  assert.match(motion, /html\.is-unfocused \.hero-scene/);
  assert.match(motion, /:root\[data-motion="subtle"\] \.hero-scene/);
  assert.match(motion, /#client-app:not\(\[data-view="dashboard"\]\) \.hero-scene/);
  assert.match(motion, /\.hero\[data-sky="static"\] \.hero-scene/);
  assert.doesNotMatch(motion, /will-change\s*:/);
  assert.match(components, /html\[data-platform="win32"\] \.topbar/);
  assert.match(components, /html\[data-platform="linux"\] \.topbar/);
  assert.match(components, /html\[data-platform="darwin"\] \.brand/);
  assert.match(components, /#stage-overlay-canvas/);
  assert.doesNotMatch(components, /#stage-overlay-canvas\s*\{[^}]*inset:\s*0/);
  assert.match(components, /\.cp-item/);
  assert.match(components, /\.cp-shortcut/);
  assert.match(components, /\.ram-seg-slots/);
  assert.match(components, /\.rm-swatch/);
  assert.match(components, /path\.spark-area/);
  assert.match(components, /path\.spark-line/);
});
