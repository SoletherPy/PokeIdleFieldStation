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
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, target: inputTarget });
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

test('Command Palette ignores a delayed close after reopen and Enter during text composition', () => {
  const { commandPalette } = loadModuleInVm('command-palette.js');
  const doc = createMockDocument();
  const dialogEl = doc.createElement('dialog');
  const inputEl = doc.createElement('input');
  const listEl = doc.createElement('ul');
  let executed = 0;
  const palette = commandPalette.init({
    dialogEl, inputEl, listEl,
    getCommands: () => [{ id: 'hibernate', title: 'Hibernate', run: () => executed++ }],
  });
  palette.open();
  palette.close();
  palette.open();
  dialogEl.dispatchEvent({ type: 'close' });
  const expanded = inputEl.getAttribute('aria-expanded');
  inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
  assert.deepEqual([expanded, executed, palette.isOpen()], ['true', 0, true]);
  inputEl.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(executed, 1);
  palette.destroy();
});

test('Resource Monitor ignores late polls and disk reads across close and reopen', async () => {
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js');
  const doc = createMockDocument();
  const dialogEl = doc.createElement('dialog');
  const totalRamEl = doc.createElement('strong');
  const reports = [];
  const oldPoll = Promise.withResolvers();
  const oldDiskRead = Promise.withResolvers();
  let totalMB = 100;
  const monitor = resourceMonitor.init({
    dialogEl, totalRamEl, pollIntervalMs: 0,
    client: {
      getDiagnostics: () => totalMB === 200 ? oldPoll.promise : { memory: { totalMB } },
      getStorageUsage: () => totalMB === 200 ? oldDiskRead.promise : { totalBytes: totalMB },
    },
    onDiagnostics: diag => reports.push(diag.memory.totalMB),
  });
  await monitor.open();
  totalMB = 200;
  const poll = monitor.refreshDiagnostics();
  const diskRead = monitor.refreshStorage();
  dialogEl.close();
  totalMB = 300;
  await monitor.open();
  oldPoll.resolve({ memory: { totalMB: 200 } });
  oldDiskRead.resolve({ totalBytes: 200 });
  await Promise.all([poll, diskRead]);
  assert.deepEqual(reports, [100, 300]);
  assert.equal(totalRamEl.textContent, '300 MB');
  assert.equal(monitor.getLastStorage().totalBytes, 300);
  monitor.destroy();
});

test('Resource Monitor survives a deferred close event while awaiting overlay IPC on reopen', async () => {
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js');
  const dialogEl = createMockDocument().createElement('dialog');
  const overlay = Promise.withResolvers();
  let calls = 0;
  const monitor = resourceMonitor.init({
    dialogEl, pollIntervalMs: 0,
    openDialog: async el => {
      if (calls) await overlay.promise;
      el.showModal();
    },
    client: {
      getDiagnostics: () => ({ memory: { totalMB: ++calls } }),
      getStorageUsage: () => ({ totalBytes: 120 }),
    },
  });
  await monitor.open();
  monitor.close();
  const reopening = monitor.open();
  // Chromium queues the previous dialog's close event until a later frame.
  dialogEl.dispatchEvent({ type: 'close' });
  overlay.resolve();
  await reopening;
  assert.equal(monitor.isOpen(), true);
  assert.equal(calls, 2);
  assert.equal(monitor.getLastDiagnostics().memory.totalMB, 2);
  monitor.destroy();
});

test('Resource Monitor ignores actions from a previous opening and clears readings on failed reopen', async () => {
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js');
  const doc = createMockDocument();
  const trim = Promise.withResolvers();
  const clear = Promise.withResolvers();
  const totalRamEl = doc.createElement('strong');
  const storageTotalEl = doc.createElement('span');
  const toasts = [];
  let reads = 0;
  let offline = false;
  const monitor = resourceMonitor.init({
    dialogEl: doc.createElement('dialog'), totalRamEl, storageTotalEl, pollIntervalMs: 0,
    onToast: (...args) => toasts.push(args),
    client: {
      trimMemory: () => trim.promise, clearAllCaches: () => clear.promise,
      getDiagnostics: async () => { reads++; if (offline) throw Error('offline'); return { memory: { totalMB: 321 } }; },
      getStorageUsage: async () => { reads++; if (offline) throw Error('offline'); return { totalBytes: 123 }; },
    },
  });
  await monitor.open();
  const actions = [monitor.trimMemory(), monitor.clearAllCaches()];
  monitor.close();
  offline = true;
  await monitor.open();
  trim.resolve({ freedMB: 50 });
  clear.resolve({ ok: true });
  await Promise.all(actions);
  assert.equal(reads, 4, 'late actions issued requests in the new dialog');
  assert.equal(toasts.length, 0);
  assert.equal(totalRamEl.textContent, '—');
  assert.equal(storageTotalEl.textContent, '—');
  assert.equal(monitor.getLastStorage(), null);
  monitor.destroy();
});

test('Resource Monitor suspends hidden polls and refreshes once on restore without reviving old reads', async () => {
  const timers = new Set();
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js', {
    setInterval(callback) { timers.add(callback); return callback; },
    clearInterval(callback) { timers.delete(callback); },
  });
  const doc = createMockDocument();
  const visibility = hidden => {
    doc.hidden = hidden;
    doc.dispatchEvent({ type: 'visibilitychange' });
  };
  let reads = 0;
  const delayed = Promise.withResolvers();
  const monitor = resourceMonitor.init({
    dialogEl: doc.createElement('dialog'),
    client: { getDiagnostics: () => ++reads === 2 ? delayed.promise : { memory: { totalMB: reads } } },
  });
  await monitor.open();
  const [poll] = timers;
  const old = poll();
  visibility(true);
  assert.equal(timers.size, 0);
  visibility(false);
  visibility(false);
  assert.equal(timers.size, 1);
  assert.equal(reads, 3);
  delayed.resolve({ memory: { totalMB: 2 } });
  await old;
  assert.equal(monitor.getLastDiagnostics().memory.totalMB, 3);
  visibility(true);
  monitor.close();
  visibility(false);
  assert.equal(timers.size, 0);
  assert.equal(reads, 3);
  await monitor.open();
  assert.equal(timers.size, 1);
  visibility(true);
  monitor.destroy();
  visibility(false);
  assert.equal(timers.size, 0);
  assert.equal(reads, 4);
});

test('Resource Monitor cannot restart polling after closing during the initial read', async () => {
  const timers = new Set();
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js', {
    setInterval(callback) { timers.add(callback); return callback; },
    clearInterval(callback) { timers.delete(callback); },
  });
  const firstRead = Promise.withResolvers();
  const monitor = resourceMonitor.init({
    dialogEl: createMockDocument().createElement('dialog'),
    client: { getDiagnostics: () => firstRead.promise },
  });
  const opening = monitor.open();
  monitor.close();
  firstRead.resolve({ memory: { totalMB: 128 } });
  await opening;
  assert.equal(timers.size, 0);
  assert.equal(monitor.getLastDiagnostics(), null);
  await monitor.open();
  assert.equal(timers.size, 1);
  monitor.destroy();
  assert.equal(timers.size, 0);
});

test('monitor does not invent totals, partial stream sums, history or trim savings', async () => {
  const doc = createMockDocument();
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js', { window: {} });
  const els = Object.fromEntries(['totalRamEl', 'ramBarEl', 'ramLegendEl', 'sparklineEl', 'processesBodyEl',
    'streamsBodyEl', 'storageBodyEl', 'storageTotalEl'].map(key => [key, doc.createElement('div')]));
  let samples, bar, feedback;
  const diag = {
    memory: { totalMB: null, streamsMB: null, slotsMB: 0, history: [{ totalMB: null }, { totalMB: 57 }] },
    processes: [
      { platform: 'kick', mode: 'lite', memoryMB: 12, cpuPercent: 0.1 },
      { platform: 'kick', mode: 'lite', memoryMB: null, cpuPercent: null },
    ],
  };
  const monitor = resourceMonitor.init({
    ...els,
    client: { getDiagnostics: () => diag, trimMemory: () => ({ beforeMB: 50, afterMB: null, freedMB: null }) },
    sparkline: {
      renderSparkline: (_, values) => { samples = Array.from(values); },
      renderStackedBar: (_, segments) => { bar = segments; },
    },
    onToast: msg => { feedback = msg; },
  });
  await monitor.trimMemory();
  assert.equal(els.totalRamEl.textContent, '—');
  assert.match(els.ramLegendEl.innerHTML, /Sessions<\/span><strong>0 MB/);
  assert.match(els.ramLegendEl.innerHTML, /Stream Farm<\/span><strong>—/);
  assert.equal(bar.length, 0);
  assert.deepEqual(samples, [57]);
  assert.doesNotMatch(els.streamsBodyEl.innerHTML, /12 MB|0\.1%/);
  assert.doesNotMatch(feedback, /0 MB freed|→ 0 MB/);
  monitor.renderAll({ memory: {}, slots: { main: { status: 'running' } } }, {
    bySlot: { main: { totalBytes: null, cacheBytes: null }, 'farm-1': { totalBytes: 0, cacheBytes: 0 } },
  });
  assert.doesNotMatch(els.processesBodyEl.innerHTML, /0 MB|hibernated/);
  assert.match(els.storageBodyEl.innerHTML, /0 B/);
  assert.doesNotMatch(els.storageTotalEl.textContent, /Cache: 0 B/);
  monitor.renderAll({ streams: [{ platform: 'kick' }] });
  assert.doesNotMatch(els.streamsBodyEl.innerHTML, /0 MB|>0</);
  monitor.destroy();
});

test('monitor identifies each stream process and keeps invalid storage readings separate from zero', () => {
  const doc = createMockDocument();
  const { resourceMonitor } = loadModuleInVm('resource-monitor.js', { window: {} });
  const processesBodyEl = doc.createElement('tbody');
  const storageBodyEl = doc.createElement('tbody');
  const storageTotalEl = doc.createElement('span');
  const monitor = resourceMonitor.init({
    processesBodyEl, storageBodyEl, storageTotalEl,
    t: key => ({ 'diagnostics.stream.viewer': 'Account viewer', 'diagnostics.stream.broker': 'Rewards page' })[key],
  });
  monitor.renderAll({ processes: ['viewer', 'broker'].map((mode, i) => ({
    pid: 24 + i, role: 'stream', mode, platform: 'kick', slotId: 'main',
  })) }, {
    cacheBytes: NaN, logsBytes: Infinity, telemetryBytes: 'missing',
    bySlot: { main: { cacheBytes: NaN, totalBytes: 4242 }, 'farm-1': { cacheBytes: 0, totalBytes: 256 } },
  });
  assert.doesNotMatch(storageTotalEl.textContent, /0 B|Infinity|NaN/);
  assert.equal(storageBodyEl.innerHTML.match(/>0 B</g)?.length, 1);
  assert.match(processesBodyEl.innerHTML, /Kick[\s\S]*Account viewer[\s\S]*24[\s\S]*Kick[\s\S]*Rewards page[\s\S]*25/);
  monitor.destroy();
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
          { pid: 1004, type: 'Worker', platform: 'twitch', mode: 'lite', memoryMB: 22, cpuPercent: 0.8 },
          { pid: 1005, type: 'Tab', platform: 'twitch', mode: 'broker', memoryMB: 68, cpuPercent: 0.3 },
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
  assert.match(streamsBodyEl.innerHTML, /lite[\s\S]*22 MB/);
  assert.match(streamsBodyEl.innerHTML, /broker[\s\S]*68 MB/);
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
