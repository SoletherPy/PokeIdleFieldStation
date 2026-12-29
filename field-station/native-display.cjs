'use strict';

// Optional desktop pass for native-test.cjs. Send input only to the fixture's
// own Electron webContents. Never use global shortcuts or the system keyboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkDisplay({ win, evaluate, until, switchView, xp, display, captures }) {
  const contents = win.webContents;
  const frame = () => evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  const dpr = await evaluate('devicePixelRatio');
  if (display !== 'system') assert.equal(dpr, Number(display));
  const mod = process.platform === 'darwin' ? 'meta' : 'control';
  const key = async (keyCode, modifiers = [], target = contents) => {
    for (const type of ['keyDown', 'keyUp']) target.sendInputEvent({ type, keyCode, modifiers });
    await frame();
  };
  const focus = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').focus()');
  const checkFocus = async selector => {
    const readFocus = () => evaluate(`(() => {
      const el = document.activeElement;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return {
        target: el.matches(${JSON.stringify(selector)}), name: el.id || el.dataset.view || el.tagName,
        outline: getComputedStyle(el).outlineStyle, visible: el.matches(':focus-visible'),
        documentFocused: document.hasFocus(), hovered: el.matches(':hover'),
        exposed: el.contains(hit), covering: hit?.id || hit?.className,
      };
    })()`);
    let state = await readFocus();
    // Chromium suppresses :focus-visible in a blurred window even though the
    // document retains activeElement. Restore only the fixture window once.
    // Never refocus a missed control or override focus inside an attached game.
    if (state.target && !state.documentFocused && !win.isFocused()) {
      console.log('FOCUS-LOSS:' + JSON.stringify({ selector, ...state }));
      win.focus();
      await frame();
      state = await readFocus();
    }
    assert.ok(state.documentFocused && state.target && state.visible && state.outline !== 'none' && state.exposed,
      selector + ' keyboard focus: ' + JSON.stringify(state));
  };
  const capture = async label => {
    if (!captures) return;
    await frame();
    fs.mkdirSync(captures, { recursive: true });
    const image = await contents.capturePage();
    assert.ok(!image.isEmpty());
    fs.writeFileSync(path.join(captures, display + '-' + label + '.png'), image.toPNG({ scaleFactor: dpr }));
  };
  const active = id => evaluate('document.getElementById("client-app").dataset.activeView === ' + JSON.stringify(id));
  const checkAutomation = async width => {
    await switchView('automation');
    await focus('#automation-account');
    await key('Home');
    await key('Down');
    await checkFocus('#automation-account');
    assert.equal(await evaluate('document.querySelector("#chase-owner").dataset.accountId'), 'farm-1');
    const before = await xp();
    for (const selector of [
      ...['autoCapture', 'autoSwitchXp', 'refillPotions', 'refillPokeballs', 'refillRevives', 'autoRedeemPass',
        'streamTwitch', 'streamKick'].map(key => '[data-automation-option="' + key + '"]'),
      '#chase-enabled', '#chase-smart', '#chase-target',
    ]) {
      await key('Tab');
      await checkFocus(selector);
    }
    await key('Up');
    const draft = await evaluate('document.activeElement.value');
    await key('Tab');
    await checkFocus('#chase-first');
    await key('Down');
    await until(async () => (await xp()).every((n, i) => n > before[i]), 'XP during goal edit');
    await checkFocus('#chase-first');
    assert.ok(await evaluate('!document.querySelector("#chase-draft").hidden'));
    await key('Tab');
    await checkFocus('#chase-form button');
    await capture(width + '-automation-goal');
    await key('Space');
    await until(() => evaluate('document.querySelector("#chase-draft").hidden'), 'save goal');
    const state = await evaluate('pokeidleClient.getState().then(s => s.config.gameAutomation)');
    assert.equal(state['farm-1'].chase.target, Number(draft));
    assert.equal(state.main.chase.target, 1);
    assert.ok(Object.values(state).every(s => !s.chase.enabled && !s.market.enabled));
    assert.equal(await evaluate('document.querySelectorAll("#automation-panel input:checked").length'), 0);
    console.log('PASS  Automation keyboard order and isolated goal edit with live XP at ' + width);
  };
  const checkRoster = async width => {
    const row = id => '#dashboard-accounts [data-card-slot="' + id + '"] ';
    const farm = row('farm-2');
    const tabTo = async selector => {
      await key('Tab');
      await checkFocus(selector);
    };
    await focus('#start-all-btn');
    for (const selector of ['#hibernate-farms-btn', '#dashboard-trim-ram', '#open-resource-monitor', '.grid-link']) {
      await tabTo(selector);
    }
    const start = await xp();
    for (const id of ['main', 'farm-1', 'farm-2', 'farm-3']) {
      await tabTo(row(id) + 'summary');
      await key('Space');
      await checkFocus(row(id) + 'summary');
      for (const button of ['[data-slot-action="toggle-mute"]', '.card-tools [data-slot-action="reload"]',
        '[data-open-scout]', '[data-slot-action="hibernate"]', '.open-slot']) {
        await tabTo(row(id) + button);
      }
    }
    await until(async () => (await xp()).every((n, i) => n > start[i]), 'roster XP');
    assert.equal(await evaluate('document.querySelectorAll(".account-session-summary[open]").length'), 4);
    await capture(width + '-expanded');
    await press(farm + '[data-open-scout]');
    await until(async () => await scout() === 'farm-2', 'Farm 2 Scout');
    await key('Escape');
    await checkFocus(farm + '[data-open-scout]');
    await evaluate('document.querySelectorAll(".account-session-summary").forEach(el => { el.open = false; })');
    await press(farm + '.open-slot');
    await until(() => active('farm-2'), 'Farm 2 open tab');
    await press('#brand-home');
    await until(() => active('dashboard'), 'return from Farm 2');
    await press(farm + '.power-button');
    await until(async () => (await xp()).every((v, i) => i === 2 ? v === null : Number.isFinite(v)), 'only Farm 2 sleeping');
    await focus(farm + '[data-open-scout]');
    await tabTo(farm + '.open-slot');
    await tabTo(farm + '[data-slot-action="start"]');
    await key('Space');
    await until(async () => (await xp()).every(Number.isFinite), 'Farm 2 start');
    await press('#hibernate-farms-btn');
    await until(async () => (await xp()).every((v, i) => i ? v === null : Number.isFinite(v)), 'farms sleeping');
    await checkFocus('#hibernate-farms-btn');
    await capture(width + '-farms-asleep');
    await press('#start-all-btn');
    await until(async () => (await xp()).every(Number.isFinite), 'staggered start');
    await checkFocus('#start-all-btn');
    console.log('PASS  Dashboard keyboard order, live summaries, Scout, individual and bulk power at ' + width);
  };
  const scout = () => evaluate('document.querySelector("#scout-drawer:not([hidden]) .scout-slot-tab.active")?.dataset.scoutSlot');
  const press = async selector => {
    await focus(selector);
    await key('Space');
  };
  const click = async selector => {
    const point = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    contents.sendInputEvent({ type: 'mouseMove', ...point });
    for (const type of ['mouseDown', 'mouseUp']) contents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    await frame();
  };
  const inspectHeader = async () => evaluate(`(() => {
    const bar = document.querySelector('.topbar');
    const current = document.querySelectorAll('#topbar-nav [aria-current="page"]');
    const name = document.getElementById('view-name');
    const buttons = [...bar.querySelectorAll('button, select')].filter(el => el.getClientRects().length);
    const area = navigator.windowControlsOverlay?.getTitlebarAreaRect();
    const right = area?.width ? area.x + area.width : innerWidth;
    return {
      current: [...current].map(el => el.dataset.view),
      label: current[0]?.querySelector('.nav-label').textContent, name: name.textContent,
      nameWidth: name.clientWidth, drag: getComputedStyle(bar).webkitAppRegion,
      clipped: buttons.filter(el => el.id === 'quick-hibernate' && el.scrollWidth > el.clientWidth + 1).map(el => el.id),
      blocked: buttons.filter(el => {
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).webkitAppRegion !== 'no-drag' || r.right > right + 1 ||
          r.width < 18 || !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map(el => el.id),
      actions: [...document.querySelectorAll('#slot-quick-actions:not([hidden]) button')].map(el => el.title),
    };
  })()`);
  contents.focus();
  for (const width of [1280, 960]) {
    win.setSize(width, width === 1280 ? 800 : 620);
    await frame();
    const dimensions = await evaluate('[innerWidth, innerHeight, devicePixelRatio, matchMedia("(prefers-reduced-motion: reduce)").matches]');
    console.log('DISPLAY:' + JSON.stringify({ width, dimensions, focused: win.isFocused() }));
    const overflow = await evaluate(`(() => {
      const rail = document.getElementById('topbar-nav');
      return rail.scrollHeight - rail.clientHeight;
    })()`);
    assert.ok(overflow <= 1, 'Default destinations overflow by ' + overflow + ' px');
    await until(() => evaluate('[...document.querySelectorAll(".brand img, .hero img, .account-tab img")].every(i => i.naturalWidth > 0)'), 'artwork');
    await focus('#brand-home');
    const destinations = ['dashboard', 'grid', 'automation', 'market', 'streams', 'settings', 'main', 'farm-1', 'farm-2', 'farm-3'];
    for (const id of destinations) {
      await key('Tab');
      await checkFocus('#topbar-nav [data-view="' + id + '"]');
      const label = await evaluate(`(() => {
        const el = document.activeElement.querySelector('.nav-label');
        const r = el.getBoundingClientRect();
        return el.textContent.trim() && r.width > 0 && r.left >= 0 && r.right <= innerWidth &&
          r.top >= 0 && r.bottom <= innerHeight;
      })()`);
      assert.ok(label, 'Missing keyboard caption for ' + id);
      if (id === 'market') await capture(width + '-dashboard');
      if (id === 'farm-1') await capture(width + '-farm');
      await key('Space');
      await until(() => active(id), 'Space ' + id);
      const state = await inspectHeader();
      assert.deepEqual(state.current, [id]);
      assert.equal(state.name, state.label);
      assert.equal(state.drag, 'drag');
      if (id === 'farm-1' || state.blocked.length || !state.nameWidth) {
        console.log('HEADER:' + JSON.stringify({ width, ...state }));
        await capture(width + '-header-' + id);
      }
      assert.deepEqual(state.blocked, [], id + ' title bar');
      assert.ok(state.nameWidth > 0, 'Hidden breadcrumb on ' + id);
      if (id === 'main' || id.startsWith('farm-')) {
        assert.equal(state.actions.length, 3);
        assert.ok(state.actions.every(label => label.includes(state.name)));
      } else if (id !== 'grid') assert.equal(state.actions.length, 0);
    }
    await key('Tab');
    await checkFocus('#open-about');
    await key('Space');
    await until(() => evaluate('document.getElementById("about-dialog").open'), 'About');
    await checkFocus('#close-about');
    await key('G', [mod]);
    assert.ok(await active('farm-3'), 'Grid shortcut changed the view behind About');
    await key('K', [mod]);
    await until(() => evaluate('document.getElementById("command-palette").open'), 'Commands replacing About');
    await checkFocus('#command-palette-input');
    await key('End');
    await contents.insertText('a');
    await until(() => evaluate(`(() => {
      const list = document.getElementById('command-palette-list');
      return document.getElementById('command-palette-input').value === 'a' &&
        list.firstElementChild?.matches('.active') && list.scrollTop === 0;
    })()`), 'first result after filtering');
    await capture(width + '-filtered');
    await key('Escape');
    await checkFocus('#open-about');
    for (const id of destinations) {
      await click('#topbar-nav [data-view="' + id + '"]');
      await until(() => active(id), 'mouse ' + id);
    }
    await click('[data-slot-tab="farm-1"]');
    await until(() => active('farm-1'), 'long account');
    await focus('#language');
    for (const locale of ['es', 'it', 'pt-BR', 'en']) {
      await evaluate(`(() => {
        const select = document.getElementById('language');
        select.value = '${locale}';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await frame();
      const state = await inspectHeader();
      console.log('LOCALE:' + JSON.stringify({ width, locale, ...state }));
      await capture(width + '-' + locale + '-controls');
      assert.equal(await evaluate('document.documentElement.lang'), locale);
      assert.deepEqual(state.blocked, [], locale + ' title bar');
      assert.deepEqual(state.clipped, [], locale + ' truncated account action');
      assert.ok(state.nameWidth >= 64, locale + ' account name disappeared');
    }
    await press('#toggle-scout-drawer');
    assert.equal(await scout(), 'farm-1');
    await checkFocus('#scout-close');
    await press('#scout-pin-slot');
    await press('[data-slot-tab="farm-2"]');
    await until(() => active('farm-2'), 'switch under pinned Scout');
    await focus('#quick-mute');
    await capture(width + '-pinned');
    assert.equal(await scout(), 'farm-1');
    const mute = () => evaluate('pokeidleClient.getState().then(s => Object.values(s.slots).map(a => a.muted))');
    const original = await mute();
    await press('#quick-mute');
    await until(async () => (await mute())[2] !== original[2], 'mute Farm 2');
    assert.deepEqual(await mute(), original.map((v, i) => i === 2 ? !v : v));
    await press('#quick-mute');
    await until(async () => (await mute())[2] === original[2], 'restore Farm 2 mute');
    await key('Escape');
    await checkFocus('#toggle-scout-drawer');
    const partition = require('electron').session.fromPartition('persist:pokeidle-farm-2');
    const game = win.contentView.children.find(v => v.webContents.session === partition).webContents;
    game.focus();
    await until(() => game.isFocused(), 'embedded Farm 2 focus');
    await key('B', [mod], game);
    await until(async () => await scout() === 'farm-1', 'forwarded Scout shortcut');
    await until(() => contents.isFocused(), 'Scout focus transfer from embedded game');
    await checkFocus('#scout-close');
    await press('#scout-pin-slot');
    assert.equal(await scout(), 'farm-2', 'Unpin should resume following the active game');
    await press('[data-slot-tab="farm-3"]');
    await until(async () => await scout() === 'farm-3', 'unpinned follow');
    await key('Escape');
    await checkFocus('#toggle-scout-drawer');
    const activeGame = win.contentView.children.find(v => v.webContents?.getURL()?.startsWith('http://127.0.0.1:')).webContents;
    activeGame.focus();
    await until(() => activeGame.isFocused(), 'game focus before Commands');
    await key('K', [mod], activeGame);
    await until(() => contents.isFocused() && evaluate('document.getElementById("command-palette").open'), 'palette from game');
    await checkFocus('#command-palette-input');
    await key('Escape');
    await until(() => evaluate('!document.querySelector("dialog[open]")'), 'closed game palette');
    await until(() => evaluate('!document.getElementById("stage-overlay-canvas").width'), 'release game palette');
    await press('#brand-home');
    await until(() => active('dashboard'), 'brand home');
    await checkRoster(width);
    await checkAutomation(width);
    await switchView('settings');
    await focus('#game-url');
    await key('Tab');
    const name = 'input[data-account-name="main"]';
    await checkFocus(name);
    await contents.insertText('Draft');
    const draft = await evaluate('document.activeElement.value');
    assert.ok(draft.includes('Draft'));
    await key('G', [mod]);
    await checkFocus(name);
    await key('K', [mod]);
    await until(() => evaluate('document.activeElement.id === "command-palette-input"'), 'palette search focus');
    await checkFocus('#command-palette-input');
    await capture(width + '-palette');
    await key('Escape');
    await until(() => evaluate('!document.querySelector("dialog[open]")'), 'palette dismissal');
    await checkFocus(name);
    for (let i = 0; i < 4; i++) await key('Tab');
    await checkFocus('#setting-theme');
    const start = await xp();
    for (const theme of ['midnight', 'pine-contrast', 'amber-dusk']) {
      await key('Down');
      assert.equal(await evaluate('document.documentElement.dataset.theme'), theme);
      await checkFocus('#setting-theme');
      await capture(width + '-' + theme);
    }
    await key('Tab');
    await checkFocus('#setting-motion-mode');
    for (const mode of ['subtle', 'off']) {
      await key('Down');
      assert.equal(await evaluate('document.documentElement.dataset.motion'), mode);
    }
    await until(async () => (await xp()).every((n, i) => n > start[i]), 'live XP during edit');
    await checkFocus('#setting-motion-mode');
    assert.equal(await evaluate('document.querySelector(' + JSON.stringify(name) + ').value'), draft);
    for (const selector of ['#setting-theme', ...[3, 2, 1].map(n => '[data-account-name="farm-' + n + '"]'),
      name, '#game-url', '#save-settings', '#discard-settings']) {
      await key('Tab', ['shift']);
      await checkFocus(selector);
    }
    await key('Space');
    await until(() => evaluate('document.getElementById("discard-settings").hidden'), 'keyboard Cancel');
    await checkFocus('#save-settings');
    assert.deepEqual(await evaluate('[document.documentElement.dataset.theme, document.documentElement.dataset.motion]'), ['lookout', 'full']);
    assert.notEqual(await evaluate('document.querySelector(' + JSON.stringify(name) + ').value'), draft);
    await focus('#reset-settings');
    await key('Space');
    await until(() => evaluate('document.getElementById("reset-confirm-dialog").open'), 'Reset confirmation');
    await checkFocus('#cancel-reset-btn');
    await key('Tab');
    await checkFocus('#confirm-reset-btn');
    await key('Escape');
    await checkFocus('#reset-settings');
    // The supervisor verified this profile is disposable. Only touch the
    // four loopback games and keep their storage markers through cache clears.
    const { webContents } = require('electron');
    const games = webContents.getAllWebContents().filter(page => page.getURL().startsWith('http://127.0.0.1:'));
    assert.equal(games.length, 4);
    const before = await xp();
    for (const [i, game] of games.entries()) {
      await game.executeJavaScript(`localStorage.setItem('test-cache-marker', '${i}')`);
    }
    await press('#settings-partitions [data-slot-action="clear-cache"][data-slot-id="farm-1"]');
    await until(() => evaluate('document.querySelector("#toast.show")?.textContent.includes("Northern Highlands Farm")'),
      'single partition cache result');
    await press('#settings-open-monitor');
    await until(() => evaluate('!!document.querySelector("dialog[open] #rm-storage-body tr")'), 'partition totals');
    await press('#rm-clear-caches-btn');
    await until(() => evaluate('!document.querySelector("#rm-feedback").hidden && document.querySelector("#rm-feedback").textContent.includes("logins")'),
      'all partition cache result');
    await key('Escape');
    await until(() => evaluate('!document.querySelector("dialog[open]")'), 'monitor dismissal');
    for (const [i, game] of games.entries()) {
      assert.equal(await game.executeJavaScript("localStorage.getItem('test-cache-marker')"), String(i));
    }
    await until(async () => (await xp()).every((n, i) => n > before[i]), 'local sessions after cache clears');
    console.log('PASS  Individual and bulk cache clears preserved four isolated loopback markers at ' + width);
    await switchView('dashboard');
  }
  if (process.platform === 'win32' && display === 'system') {
    const { app } = require('electron');
    const prefs = await evaluate('pokeidleClient.getState().then(s => s.config)');
    const configure = (minimizeToTray, closeToTray) => evaluate(
      'pokeidleClient.saveConfig(' + JSON.stringify({ minimizeToTray, closeToTray }) + ').then(() => true)');
    await configure(true, true);
    for (const action of ['minimize', 'close']) {
      win[action]();
      await until(() => !win.isVisible(), 'hidden via ' + action);
      assert.ok(!win.isDestroyed());
      app.emit('second-instance');
      await until(() => win.isVisible() && !win.isMinimized() && win.isFocused(), 'restored after ' + action);
      assert.equal(await active('dashboard'), true);
    }
    await configure(prefs.minimizeToTray, prefs.closeToTray);
    console.log('PASS  Windows tray hide on minimize and close, second-instance restore');
  }
  console.log('PASS  Desktop artwork, ten destinations by keyboard and mouse, localized title bar, pinned Scout, game focus, palette and draft at ' + dpr + 'x');
};
