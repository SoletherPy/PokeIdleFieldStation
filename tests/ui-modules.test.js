'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULES_DIR = path.resolve(__dirname, '..', 'electron', 'ui', 'modules');

function loadModuleInVm(filename, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(MODULES_DIR, filename), 'utf8');
  const windowObj = extraGlobals.window || {};
  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...extraGlobals,
  };
  sandbox.window = windowObj;
  sandbox.globalThis = windowObj;
  vm.runInNewContext(code, sandbox, { filename });
  return windowObj.FieldStation;
}

function createMockElement(tagName, ownerDocument) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    ownerDocument,
    parentNode: null,
    children: [],
    style: {},
    dataset: {},
    hidden: false,
    disabled: false,
    value: '',
    title: '',
    open: false,
    isContentEditable: false,
    _innerHTML: '',
    _textContent: '',
    classList: {
      toggle(name, force) {
        const next = force === undefined ? !classSet.has(name) : Boolean(force);
        if (next) classSet.add(name);
        else classSet.delete(name);
        return next;
      },
      contains(name) {
        return classSet.has(name);
      },
    },
    get className() {
      return [...classSet].join(' ');
    },
    set className(val) {
      classSet.clear();
      for (const tok of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(tok);
    },
    get id() {
      return attrs.get('id') || '';
    },
    set id(val) {
      attrs.set('id', String(val));
    },
    get textContent() {
      return el._textContent;
    },
    set textContent(val) {
      el._textContent = String(val ?? '');
    },
    get innerHTML() {
      return el._innerHTML;
    },
    set innerHTML(val) {
      el._innerHTML = String(val ?? '');
      el.children = [];
      // Parse top-level elements with key attributes for listbox tests
      const liMatches = el._innerHTML.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g);
      for (const match of liMatches) {
        const attrStr = match[1];
        const child = createMockElement('li', ownerDocument);
        for (const attrMatch of attrStr.matchAll(/([\w-]+)="([^"]*)"/g)) {
          child.setAttribute(attrMatch[1], attrMatch[2]);
        }
        el.appendChild(child);
      }
    },
    setAttribute(name, value) {
      const str = String(value);
      attrs.set(name, str);
      if (name === 'class') el.className = str;
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = str;
      }
    },
    getAttribute(name) {
      if (name === 'class') return el.className;
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name) || (name === 'open' && el.open);
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === 'open') el.open = false;
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
        el.parentNode = null;
      }
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const attrEq = selector.match(/^\[([\w-]+)="([^"]*)"\]$/);
      const attrAny = selector.match(/^\[([\w-]+)\]$/);
      const byId = selector.match(/^#([\w-]+)$/);
      const visit = (node) => {
        for (const child of node.children) {
          let matched = false;
          if (attrEq) matched = child.getAttribute(attrEq[1]) === attrEq[2];
          else if (attrAny) matched = child.hasAttribute(attrAny[1]);
          else if (byId) matched = child.id === byId[1];
          if (matched) results.push(child);
          visit(child);
        }
      };
      visit(el);
      return results;
    },
    closest(selector) {
      const attrAny = selector.match(/^\[([\w-]+)\]$/);
      let cur = el;
      while (cur) {
        if (attrAny && cur.hasAttribute?.(attrAny[1])) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const ev = { target: el, preventDefault() { ev.defaultPrevented = true; }, defaultPrevented: false, ...event };
      for (const fn of listeners.get(ev.type) || []) fn(ev);
      return !ev.defaultPrevented;
    },
    focus() {
      ownerDocument.activeElement = el;
    },
    scrollIntoView() {},
    showModal() {
      el.open = true;
    },
    close() {
      el.open = false;
      el.dispatchEvent({ type: 'close' });
    },
  };
  return el;
}

function createMockDocument() {
  const listeners = new Map();
  const doc = {
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag, doc);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const ev = { preventDefault() { ev.defaultPrevented = true; }, defaultPrevented: false, ...event };
      for (const fn of listeners.get(ev.type) || []) fn(ev);
      return ev;
    },
  };
  return doc;
}

test('all Track D modules load lazily in vm without touching DOM or window.pokeidleClient', () => {
  const files = ['format.js', 'sparkline.js', 'shortcuts.js', 'command-palette.js', 'resource-monitor.js'];
  for (const file of files) {
    let clientRead = false;
    const win = {};
    Object.defineProperty(win, 'pokeidleClient', {
      get() {
        clientRead = true;
        return {};
      },
    });
    const fsNamespace = loadModuleInVm(file, {
      window: win,
      document: undefined,
    });
    assert.equal(clientRead, false, `${file} must not read window.pokeidleClient at parse time`);
    assert.ok(fsNamespace && typeof fsNamespace === 'object', `${file} must populate window.FieldStation`);
  }
});

test('format.js formats numbers, rates, TTK, ETAs, bytes, and shortcuts across platforms', () => {
  const { format } = loadModuleInVm('format.js');
  assert.equal(format.formatInt(1234.6), '1,235');
  assert.equal(format.formatInt('bad'), '0');
  assert.equal(format.formatCompact(9500), '9,500');
  assert.equal(format.formatCompact(15400), '15.4K');
  assert.equal(format.formatSmallNumber(0.03456), '0.035');
  assert.equal(format.formatSmallPct(0.00125), '0.125%');
  assert.equal(format.formatSignedPct(0.1234), '+12.3%');
  assert.equal(format.formatSignedPct(-0.056), '−5.6%');
  assert.equal(format.formatElapsed(125 * 60_000), '2h 5m');
  assert.equal(format.formatRate(12500, 0), '12.5K/h');
  assert.equal(format.formatRate(null, 0), '—');

  const t = (key, vars = {}) => {
    const suffix = Object.entries(vars).map(([k, v]) => `|${k}=${v}`).join('');
    return `${key}${suffix}`;
  };
  assert.equal(format.formatTtk(0.5, t), 'time.underOneSecond');
  assert.equal(format.formatTtk(12.34, t), 'time.seconds|value=12.3');
  assert.equal(format.formatTtk(80, t), 'time.minutesSeconds|minutes=1|seconds=20');
  assert.equal(format.formatEtaFromPerHour(2, t), 'time.minutesShort|value=30');
  assert.equal(format.formatEtaFromPerHour(1, t), 'time.hoursShort|value=1');
  assert.equal(format.formatEtaFromPerHour(1 / 240, t), 'time.daysShort|value=10');
  assert.equal(format.formatLevelEta(200, 500, 600, 19, t), 'dashboard.etaMinutes|minutes=30');

  assert.equal(format.formatBytes(0), '0 B');
  assert.equal(format.formatBytes(512), '512 B');
  assert.equal(format.formatBytes(1536), '1.5 KB');
  assert.equal(format.formatBytes(12 * 1024 * 1024), '12 MB');
  assert.equal(format.formatBytes(1.25 * 1024 * 1024 * 1024), '1.25 GB');

  assert.equal(format.formatShortcut('Mod+K', 'win32'), 'Ctrl+K');
  assert.equal(format.formatShortcut('Mod+K', 'linux'), 'Ctrl+K');
  assert.equal(format.formatShortcut('Mod+K', 'preview'), 'Ctrl+K');
  assert.equal(format.formatShortcut('Mod+K', 'darwin'), '⌘K');
  assert.equal(format.formatShortcut('Mod+Shift+A', 'win32'), 'Ctrl+Shift+A');
  assert.equal(format.formatShortcut('Mod+Shift+A', 'darwin'), '⌘⇧A');
  assert.equal(format.formatShortcut('Mod+,', 'darwin'), '⌘,');
});

test('sparkline.js renders SVG paths without churn and handles empty, single, and flat series safely', () => {
  const { sparkline } = loadModuleInVm('sparkline.js');
  const doc = createMockDocument();
  const svg = doc.createElement('svg');

  sparkline.renderSparkline(svg, []);
  assert.equal(svg.children.length, 2);
  const areaEl = svg.querySelector('[data-spark="area"]');
  const lineEl = svg.querySelector('[data-spark="line"]');
  assert.equal(lineEl.getAttribute('d'), '');
  assert.equal(areaEl.getAttribute('d'), '');

  sparkline.renderSparkline(svg, [42]);
  assert.equal(svg.children.length, 2);
  assert.doesNotMatch(lineEl.getAttribute('d'), /NaN|Infinity/);
  assert.match(lineEl.getAttribute('d'), /^M[\d.]+ [\d.]+ L[\d.]+ [\d.]+$/);

  sparkline.renderSparkline(svg, [100, 100, 100]);
  assert.doesNotMatch(lineEl.getAttribute('d'), /NaN|Infinity/);

  sparkline.renderSparkline(svg, [120, 180, 150, 240], { width: 120, height: 28 });
  assert.equal(svg.children.length, 2);
  assert.equal(svg.getAttribute('viewBox'), '0 0 120 28');
  assert.doesNotMatch(lineEl.getAttribute('d'), /NaN|Infinity/);
  assert.match(areaEl.getAttribute('d'), /Z$/);

  const bar = doc.createElement('div');
  sparkline.renderStackedBar(bar, [
    { key: 'slots', value: 300, title: 'Sessions' },
    { key: 'streams', value: 100, title: 'Streams' },
    { key: 'gpu', value: 50 },
    { key: 'shell', value: 50 },
    { key: 'other', value: 0 },
  ]);
  assert.equal(bar.children.length, 5);
  const slotsSeg = bar.querySelector('[data-segment="slots"]');
  const otherSeg = bar.querySelector('[data-segment="other"]');
  assert.equal(slotsSeg.style.width, '60.00%');
  assert.equal(slotsSeg.hidden, false);
  assert.equal(otherSeg.hidden, true);
  assert.equal(otherSeg.style.width, '0%');

  sparkline.renderStackedBar(bar, [
    { key: 'slots', value: 250 },
    { key: 'streams', value: 250 },
  ]);
  assert.equal(bar.children.length, 2);
  assert.equal(bar.querySelector('[data-segment="slots"]'), slotsSeg);
  assert.equal(slotsSeg.style.width, '50.00%');
});

test('shortcuts.js matches platform modifiers, blocks reload, ignores text inputs, and listens to client.onShortcut', () => {
  const { shortcuts } = loadModuleInVm('shortcuts.js');
  const doc = createMockDocument();
  let platform = 'win32';
  let forwardedHandler = null;
  let unsubscribed = false;
  const triggered = [];

  const ctrl = shortcuts.init({
    document: doc,
    window: null,
    getPlatform: () => platform,
    client: {
      onShortcut(fn) {
        forwardedHandler = fn;
        return () => { unsubscribed = true; };
      },
    },
    onCommand: (id, meta) => triggered.push({ id, source: meta.source }),
  });

  const evPalette = doc.dispatchEvent({ type: 'keydown', key: 'k', ctrlKey: true, target: doc.createElement('div') });
  assert.equal(evPalette.defaultPrevented, true);
  assert.deepEqual(triggered.at(-1), { id: 'open-palette', source: 'keyboard' });

  const evReload = doc.dispatchEvent({ type: 'keydown', key: 'r', ctrlKey: true, target: doc.createElement('div') });
  assert.equal(evReload.defaultPrevented, true);
  assert.deepEqual(triggered.at(-1), { id: 'reload-slot', source: 'keyboard' });

  const evAuto = doc.dispatchEvent({ type: 'keydown', key: 'A', ctrlKey: true, shiftKey: true, target: doc.createElement('div') });
  assert.equal(evAuto.defaultPrevented, true);
  assert.deepEqual(triggered.at(-1), { id: 'view-automation', source: 'keyboard' });

  const evSettings = doc.dispatchEvent({ type: 'keydown', key: ',', ctrlKey: true, target: doc.createElement('div') });
  assert.equal(evSettings.defaultPrevented, true);
  assert.deepEqual(triggered.at(-1), { id: 'view-settings', source: 'keyboard' });

  // Inside an <input>, typing shortcuts like Ctrl+R or Ctrl+G are ignored, while Escape & Mod+K still work.
  const inputTarget = doc.createElement('input');
  const beforeCount = triggered.length;
  const evInInput = doc.dispatchEvent({ type: 'keydown', key: 'g', ctrlKey: true, target: inputTarget });
  assert.equal(evInInput.defaultPrevented, false);
  assert.equal(triggered.length, beforeCount);

  doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: inputTarget });
  assert.deepEqual(triggered.at(-1), { id: 'close-modal', source: 'keyboard' });

  platform = 'darwin';
  assert.equal(ctrl.formatCombo('Mod+Shift+S'), '⌘⇧S');
  doc.dispatchEvent({ type: 'keydown', key: 's', metaKey: true, shiftKey: true, target: doc.createElement('div') });
  assert.deepEqual(triggered.at(-1), { id: 'view-streams', source: 'keyboard' });

  forwardedHandler('hibernate-farms');
  assert.deepEqual(triggered.at(-1), { id: 'hibernate-farms', source: 'client' });

  ctrl.destroy();
  assert.equal(unsubscribed, true);
});

test('command-palette.js filters, scores, navigates with keyboard, and executes commands accessibly', () => {
  const { commandPalette } = loadModuleInVm('command-palette.js');
  const doc = createMockDocument();
  const dialogEl = doc.createElement('dialog');
  const inputEl = doc.createElement('input');
  const listEl = doc.createElement('ul');
  listEl.id = 'cp-list';
  const emptyEl = doc.createElement('p');
  const executed = [];

  const commands = [
    { id: 'view-dashboard', title: 'Go to Dashboard', subtitle: 'Workspace', shortcut: 'Mod+0', keywords: ['home'] },
    { id: 'view-grid', title: 'Open 2x2 Grid', subtitle: 'Workspace', shortcut: 'Mod+G' },
    { id: 'trim-ram', title: 'Trim RAM now', subtitle: 'Diagnostics', keywords: ['memory', 'gc'] },
    { id: 'theme-midnight', title: 'Theme: Midnight', subtitle: 'Appearance', keywords: ['dark'] },
  ];

  const palette = commandPalette.init({
    dialogEl,
    inputEl,
    listEl,
    emptyEl,
    getCommands: () => commands,
    getPlatform: () => 'win32',
    onExecute: (cmd) => executed.push(cmd.id),
  });

  palette.open();
  assert.equal(palette.isOpen(), true);
  assert.equal(inputEl.getAttribute('aria-expanded'), 'true');
  assert.equal(listEl.children.length, 4);
  assert.equal(inputEl.getAttribute('aria-activedescendant'), 'cp-list-opt-0');

  inputEl.value = 'ram';
  inputEl.dispatchEvent({ type: 'input' });
  assert.equal(palette.getFilteredCommands().length, 1);
  assert.equal(palette.getFilteredCommands()[0].id, 'trim-ram');

  inputEl.value = '';
  inputEl.dispatchEvent({ type: 'input' });
  assert.equal(listEl.children.length, 4);

  inputEl.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.equal(palette.getActiveIndex(), 1);
  assert.equal(inputEl.getAttribute('aria-activedescendant'), 'cp-list-opt-1');

  inputEl.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
  assert.equal(palette.getActiveIndex(), 0);

  inputEl.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
  assert.equal(palette.getActiveIndex(), 3);

  inputEl.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(palette.isOpen(), false);
  assert.deepEqual(executed, ['theme-midnight']);

  palette.open();
  inputEl.value = 'zzzz-no-match';
  inputEl.dispatchEvent({ type: 'input' });
  assert.equal(listEl.hidden, true);
  assert.equal(emptyEl.hidden, false);
  inputEl.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(palette.isOpen(), false);
  palette.destroy();
});

test('resource-monitor.js fetches diagnostics and storage, updates sparkline/stacked bar, and wires Trim/Clear', async () => {
  const doc = createMockDocument();
  const win = {};
  loadModuleInVm('format.js', { window: win });
  loadModuleInVm('sparkline.js', { window: win });
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js', { window: win });

  const dialogEl = doc.createElement('dialog');
  const totalRamEl = doc.createElement('strong');
  const ramBarEl = doc.createElement('div');
  const ramLegendEl = doc.createElement('div');
  const sparklineEl = doc.createElement('svg');
  const processesBodyEl = doc.createElement('tbody');
  const streamsBodyEl = doc.createElement('tbody');
  const storageTotalEl = doc.createElement('span');
  const storageBodyEl = doc.createElement('tbody');
  const trimBtn = doc.createElement('button');
  const clearCachesBtn = doc.createElement('button');

  let currentTotalMB = 640;
  let cacheBytes = 2_000_000;
  const toasts = [];
  let diagCalls = 0;

  const client = {
    async getDiagnostics() {
      diagCalls += 1;
      return {
        memory: {
          totalMB: currentTotalMB,
          sharedMB: 120,
          streamsMB: 90,
          gpuMB: 60,
          shellMB: 50,
          bySlot: { main: 180, 'farm-1': 140, 'farm-2': 0, 'farm-3': 0 },
          history: [{ at: 1, totalMB: 600 }, { at: 2, totalMB: currentTotalMB }],
        },
        processes: [
          { pid: 1001, type: 'Browser', role: 'shell', memoryMB: 50, cpuPercent: 0.5 },
          { pid: 1002, type: 'GPU', role: 'gpu', memoryMB: 60, cpuPercent: 1.2 },
          { pid: 1003, type: 'Tab', slotId: 'main', memoryMB: 180, cpuPercent: 4.0 },
          { pid: 1004, type: 'Worker', platform: 'twitch', mode: 'lite', memoryMB: 90, cpuPercent: 0.8 },
        ],
      };
    },
    async getStorageUsage() {
      return {
        totalBytes: 10_000_000 + cacheBytes,
        cacheBytes,
        logsBytes: 250_000,
        telemetryBytes: 500_000,
        bySlot: {
          main: { totalBytes: 5_000_000, cacheBytes: cacheBytes / 2 },
          'farm-1': { totalBytes: 3_000_000, cacheBytes: cacheBytes / 2 },
          'farm-2': { totalBytes: 1_000_000, cacheBytes: 0 },
          'farm-3': { totalBytes: 1_000_000, cacheBytes: 0 },
        },
      };
    },
    async trimMemory() {
      const beforeMB = currentTotalMB;
      currentTotalMB = 510;
      return { ok: true, beforeMB, afterMB: 510, freedMB: beforeMB - 510 };
    },
    async clearAllCaches() {
      cacheBytes = 0;
      return { ok: true, cleared: ['main', 'farm-1', 'farm-2', 'farm-3'] };
    },
  };

  const monitor = resourceMonitor.init({
    dialogEl,
    totalRamEl,
    ramBarEl,
    ramLegendEl,
    sparklineEl,
    processesBodyEl,
    streamsBodyEl,
    storageTotalEl,
    storageBodyEl,
    trimBtn,
    clearCachesBtn,
    client,
    pollIntervalMs: 0,
    onToast: (msg, isError) => toasts.push({ msg, isError }),
  });

  await monitor.open();
  assert.equal(monitor.isOpen(), true);
  assert.equal(totalRamEl.textContent, '640 MB');
  assert.equal(ramBarEl.children.length, 5);
  assert.match(processesBodyEl.innerHTML, /1003/);
  assert.match(streamsBodyEl.innerHTML, /Twitch/);
  assert.match(storageBodyEl.innerHTML, /Main/);
  assert.match(storageTotalEl.textContent, /Logs/);

  await monitor.trimMemory();
  assert.equal(totalRamEl.textContent, '510 MB');
  assert.match(toasts.at(-1).msg, /640 MB → 510 MB \(130 MB freed\)/);
  assert.ok(diagCalls >= 2);

  await monitor.clearAllCaches();
  assert.match(storageTotalEl.textContent, /Cache: 0 B/);
  assert.equal(toasts.at(-1).isError, false);

  monitor.close();
  assert.equal(monitor.isOpen(), false);
  monitor.destroy();
});
