'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { startPreview } = require('./preview.cjs');
const { app, BrowserWindow, session } = require('electron');

const profile = process.env.POKEIDLE_DATA_DIR;
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

// This function runs in the isolated renderer, exercising the same controls as a user.
async function checkControls() {
  const find = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const expect = (ok, message) => { if (!ok) throw new Error(message); };
  async function until(condition, message) {
    const expires = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > expires) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const click = selector => {
    const control = find(selector);
    expect(control && !control.disabled && control.getClientRects().length, 'Unavailable control ' + selector);
    control.click();
  };
  const input = (selector, value) => {
    const control = find(selector);
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const change = (selector, value) => {
    const control = find(selector);
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  await until(() => all('.account-card').length === 4, 'Four account cards did not load');
  expect(find('#client-edition').textContent === 'Browser preview', 'Missing preview indicator');
  await until(() => all('.account-identity img').every(i => i.complete && i.naturalWidth), 'Missing original portraits');
  await until(() => find('#dashboard-heading img').naturalWidth > 0, 'Missing title artwork');
  click('#start-all-btn');
  await until(() => find('#summary-active-sessions').textContent === '4 / 4', 'Start all failed');
  const mainCard = '[data-card-slot="main"]';
  click(mainCard + ' summary');
  expect(all(mainCard + ' .session-metric').length === 5, 'Missing session metrics');
  await until(() => find(mainCard + ' .session-metric strong').textContent, 'Expanded metrics were empty');
  const preview = window.fieldStationPreview;
  const packet = await preview.getState();
  const sampling = structuredClone(packet);
  sampling.memory.bySlot.main = 0; // previous sample predates the new renderer
  preview.replayState(sampling);
  expect(find(mainCard + ' .slot-ram').textContent.trim() === '—', 'Unsampled running account showed 0 MB');
  sampling.memory.totalMB = null;
  preview.replayState(sampling);
  expect(find('#summary-total-ram').textContent === '—', 'Missing client memory showed 0 MB');
  preview.replayState(packet);
  expect(find(mainCard + ' .slot-ram').textContent.includes('MB'), 'Fresh reading did not replace pending memory');
  const partial = structuredClone(packet);
  const trainerBar = find(mainCard + ' .trainer-xp-bar');
  const partnerBar = find(mainCard + ' .xp-bar');
  const trainerPct = find(mainCard + ' .trainer-xp-percent');
  const partnerPct = find(mainCard + ' .xp-percent');
  expect(trainerBar.nextElementSibling === partnerBar &&
    trainerBar.getBoundingClientRect().bottom <= partnerBar.getBoundingClientRect().top, 'Trainer XP must be above partner XP');
  expect(trainerBar.querySelector('.xp-label').textContent === 'Trainer XP' &&
    partnerBar.querySelector('.xp-label').textContent === 'Pokémon XP' &&
    trainerPct.textContent === '39%' && partnerPct.textContent === '45%', 'Missing independent XP labels');
  const trainerNode = trainerPct.firstChild;
  const cumulative = structuredClone(packet);
  const level = cumulative.slots.main;
  Object.assign(level, { trainerXpAtLevelStart: 1000000, trainerXp: 1000250, trainerXpToNextLevel: 1001000 });
  Object.assign(level.activePokemon, { xpAtLevelStart: 900000, xp: 900120, xpToNextLevel: 900200 });
  preview.replayState(cumulative);
  expect(trainerPct.textContent === '25%' && partnerPct.textContent === '60%' &&
    trainerBar.querySelector('.xp-bar-fill').style.transform === 'scaleX(0.25)' &&
    partnerBar.querySelector('.xp-bar-fill').style.transform === 'scaleX(0.6)' &&
    trainerBar.getAttribute('aria-valuenow') === '25' && partnerBar.title.includes('120 / 200') &&
    partnerBar.getAttribute('aria-valuetext') === '120 / 200 (60%)',
    'Cumulative XP was shown as ' + trainerPct.textContent + ' / ' + partnerPct.textContent);
  level.trainerXpAtLevelStart = level.trainerXp;
  level.activePokemon.xpAtLevelStart = 900100;
  preview.replayState(cumulative);
  expect(trainerPct.textContent === '0%' && partnerPct.textContent === '20%', 'XP threshold change was ignored');
  level.trainerXp = 1000999;
  level.activePokemon.xpAtLevelStart = level.activePokemon.xpToNextLevel;
  preview.replayState(cumulative);
  expect(trainerPct.textContent === '99%' && partnerBar.hidden, 'Premature level completion or invalid XP range');
  for (const [xp, target, pct] of [[900, 1800, 50], [900, 900, 100], [0, 1200, 0]]) {
    Object.assign(partial.slots.main, { trainerXp: xp, trainerXpToNextLevel: target });
    preview.replayState(partial);
    expect(!trainerBar.hidden && trainerPct.textContent === pct + '%' && trainerPct.firstChild === trainerNode &&
      trainerBar.querySelector('.xp-bar-fill').style.transform === 'scaleX(' + pct / 100 + ')' &&
      partnerPct.textContent === '45%', 'Trainer XP did not update independently');
  }
  partial.slots.main.activePokemon.xp = null;
  preview.replayState(partial);
  expect(partnerBar.hidden && !trainerBar.hidden, 'Missing partner XP obscured trainer progress');
  partial.slots.main.trainerXp = null;
  preview.replayState(partial);
  expect(partnerBar.hidden && trainerBar.hidden, 'Unknown XP was shown as zero');
  partial.slots.main.activePokemon.xp = 0;
  partial.slots.main.trainerXp = 50;
  partial.slots.main.trainerXpToNextLevel = 0;
  preview.replayState(partial);
  expect(!partnerBar.hidden && partnerPct.textContent === '0%' && trainerBar.hidden, 'Lost true zero XP');
  partial.slots.main.connected = false;
  preview.replayState(partial);
  expect(trainerBar.hidden && partnerBar.hidden && find(mainCard + ' .scout-slug-chip').hidden &&
    find(mainCard + ' details').open && find(mainCard + ' .telemetry').textContent.includes('Waiting'),
    'Disconnected session should preserve totals while waiting for fresh telemetry');
  const railIssues = [];
  const mainTab = find('[data-slot-tab="main"]');
  if (!mainTab.title.includes('Waiting for game data') || !mainTab.ariaLabel.includes('Waiting for game data') ||
      !mainTab.querySelector('.status-dot.loading')) railIssues.push('disconnected game marked healthy');
  const alertPacket = structuredClone(packet);
  const streamsTab = find('#topbar-nav [data-view="streams"]');
  Object.assign(alertPacket.streamSummary, { watching: 2, hasError: true });
  alertPacket.streamSummary.accounts.main.kick = { enabled: true, hasError: true, status: 'signed-out' };
  preview.replayState(alertPacket);
  if (!mainTab.querySelector('.status-dot.running') || mainTab.ariaLabel.includes('Waiting')) {
    railIssues.push('waiting state survived reconnect');
  }
  if (!streamsTab.querySelector('.status-dot.failed')?.getClientRects().length || !streamsTab.title.includes('Main · Kick · Signed out') ||
      streamsTab.ariaLabel !== streamsTab.title) railIssues.push('watching masked a signed-out platform');
  const oneAsleep = structuredClone(packet);
  Object.assign(oneAsleep.slots['farm-3'], { status: 'hibernated', connected: false });
  for (const [locale, text] of [['es', '1 hibernada'], ['pt-BR', '1 hibernada'], ['it', '1 ibernata'], ['en', '1 hibernated']]) {
    change('#language', locale);
    preview.replayState(oneAsleep);
    if (find('#summary-active-sub').textContent !== text) railIssues.push(locale + ' singular sleeping count');
  }
  preview.replayState(packet);
  if (streamsTab.title !== 'Stream Farm' || streamsTab.ariaLabel !== 'Stream Farm' ||
      find('#summary-active-sub').textContent !== '0 hibernated') railIssues.push('stale status after recovery');
  expect(!railIssues.length, 'Session status — ' + railIssues.join(', '));
  const failure = structuredClone(packet);
  Object.assign(failure.slots.main, { connected: false, status: 'failed', recovering: true, sessionSummary: null });
  preview.replayState(failure);
  const recovery = find(mainCard + ' .recovery-action');
  expect(find('#summary-active-sessions').textContent === '3 / 4', 'Failed session counted as active');
  failure.slots.main.status = 'crashed';
  preview.replayState(failure);
  expect(find('#summary-active-sessions').textContent === '3 / 4', 'Crashed session counted as active');
  expect(recovery.getClientRects().length && recovery.dataset.slotId === 'main' &&
    find(mainCard + ' .telemetry').textContent.includes('Retrying'), 'Dashboard recovery is missing');
  failure.slots.main.recovering = false;
  preview.replayState(failure);
  expect(find(mainCard + ' .telemetry').hidden, 'Expired retry was still advertised');
  recovery.focus();
  preview.replayState(packet);
  expect(recovery.hidden && document.activeElement === find(mainCard + ' .card-tools [data-slot-action="reload"]'),
    'Reload lost the account after reconnect');
  const xpEl = find(mainCard + ' .xp-percent');
  const valueNode = xpEl.firstChild;
  const oldValue = xpEl.textContent;
  const xp = packet.slots.main.activePokemon;
  xp.xp = xp.xpToNextLevel;
  packet.slots.main.sessionSummary.defeats = 72;
  delete packet.config;
  preview.replayState(packet);
  expect(xpEl.firstChild === valueNode && oldValue !== xpEl.textContent && xpEl.textContent === '100%',
    'XP update replaced the live text node or did not refresh');
  expect(find(mainCard + ' .session-metric:nth-child(4) strong').textContent === '72', 'Stale expanded metrics');
  const metrics = all(mainCard + ' .session-metric');
  const xpOnly = structuredClone(packet);
  xpOnly.slots.main.trainerXp = 1799;
  const eta = metrics[0].querySelector('small').textContent;
  preview.replayState(xpOnly);
  expect(metrics[0].querySelector('small').textContent !== eta, 'Trainer progress did not refresh the estimate');
  Object.assign(xpOnly.slots.main.sessionSummary, { netProfit: null, spendComplete: false, captures: 9 });
  xpOnly.slots.main.autoCapture = { thrown: 7, bodies: 8 };
  preview.replayState(xpOnly);
  expect(metrics[2].querySelector('strong').textContent === '—' && metrics[2].textContent.includes('incomplete') &&
    metrics[4].textContent.includes('7/8') && metrics[4].querySelector('strong').textContent === '9',
    'Expense or coverage updates were lost without an XP change');
  Object.assign(xpOnly.slots.main.sessionSummary, { netProfit: -10, spent: 162, spendComplete: true });
  preview.replayState(xpOnly);
  expect(metrics[2].classList.contains('negative') && metrics[2].querySelector('strong').textContent === '−10',
    'Repriced loss was not displayed');
  click(mainCard + ' [data-slot-action="toggle-mute"]');
  await until(() => find(mainCard + ' [data-slot-action="toggle-mute"]').title.startsWith('Unmute'), 'Mute failed');
  expect(find(mainCard + ' details').open, 'Live render closed the summary');
  find(mainCard + ' [data-open-scout]').focus();
  click(mainCard + ' [data-open-scout]');
  await until(() => find('.scout-featured-card'), 'Missing offline Scout results');
  const farmChoice = '[data-scout-slot="farm-1"]';
  find(farmChoice).focus();
  click(farmChoice);
  expect(document.activeElement === find(farmChoice) && find(farmChoice).getAttribute('aria-pressed') === 'true',
    'Changing Scout accounts lost keyboard focus or the selected state');
  click('[data-scout-slot="main"]');
  click('[data-scout-mode="gold"]');
  expect(find('[data-scout-mode="gold"]').getAttribute('aria-pressed') === 'true', 'Missing selected ranking');
  await until(() => find('.scout-featured-route-title')?.textContent === 'Brook Pass', 'Gold ranking failed');
  click('[data-scout-mode="bounties"]');
  await until(() => all('.bounty-slot-card').length === 2, 'Bounty board failed');
  click('#scout-close');
  expect(document.activeElement === find(mainCard + ' [data-open-scout]'), 'Scout did not restore focus');
  click('#hibernate-farms-btn');
  await until(() => find('#summary-active-sessions').textContent === '1 / 4', 'Hibernate farms failed');
  click('#topbar-nav [data-view="grid"]');
  await until(() => all('[data-stage-slot]').length === 4, 'Grid did not open');
  const layoutButton = find('[data-grid-layout="focus"]');
  layoutButton.focus();
  click('[data-grid-layout="focus"]');
  await until(() => find('#viewport-stage.layout-focus') && all('[data-stage-slot]').length === 4, 'Focus grid layout failed');
  expect(document.activeElement === layoutButton && layoutButton.getAttribute('aria-pressed') === 'true',
    'Grid layout switch replaced the focused button');
  expect(all('[data-grid-layout]').every(button =>
    button.getAnimations().every(animation => !animation.transitionProperty?.endsWith('color'))),
  'Layout button colors kept animating after the panes switched');
  const focusSelect = find('#grid-focus-select');
  focusSelect.focus();
  change('#grid-focus-select', 'farm-1');
  await until(() => find('[data-stage-slot]')?.dataset.stageSlot === 'farm-1', 'Grid focus selector did not reorder cells');
  const unchangedCell = find('[data-stage-slot="farm-1"]');
  await preview.slotAction('farm-3', 'start');
  expect(find('[data-stage-slot="farm-1"]') === unchangedCell, 'An unrelated slot replaced a Grid cell');
  const farmAction = '#grid-subbar [data-slot-id="farm-3"]';
  expect(document.activeElement === focusSelect && focusSelect.value === 'farm-1' &&
    find(farmAction).dataset.slotAction === 'hibernate', 'A focused selector blocked the Grid session update');
  await preview.slotAction('farm-3', 'hibernate');
  expect(find(farmAction).dataset.slotAction === 'start', 'Grid retained a stale hibernate button');
  const start = find('[data-stage-slot="farm-3"] [data-slot-action="start"]');
  start.focus();
  start.click();
  await until(() => find(farmAction).dataset.slotAction === 'hibernate', 'Start from Grid pane');
  expect(document.activeElement === find('[data-grid-focus="farm-3"]') &&
    find('#quick-hibernate').textContent.includes('Farm 1'), 'Grid lost focus or changed owner during Start');
  await preview.slotAction('farm-3', 'hibernate');
  const third = find('[data-grid-focus="farm-2"]');
  third.focus();
  third.click();
  await until(() => focusSelect.value === 'farm-2' && find('[data-stage-slot]').dataset.stageSlot === 'farm-2',
    'Focus pane did not follow account button');
  expect(third.getAttribute('aria-pressed') === 'true' && find('#quick-hibernate').textContent.includes('Farm 2'),
    'Wrong quick action target in Focus');
  await new Promise(resolve => setTimeout(resolve, 0));
  click('#toggle-scout-drawer');
  expect(find('[data-scout-slot="farm-2"]').getAttribute('aria-pressed') === 'true',
    'Unpinned Scout opened on a different account than Grid quick actions');
  change('#grid-focus-select', 'main');
  await until(() => find('#quick-hibernate').textContent.includes('Main'), 'Grid focus change');
  expect(find('[data-scout-slot="main"]').getAttribute('aria-pressed') === 'true',
    'Unpinned Scout stayed on the previous Focus account');
  change('#grid-focus-select', 'farm-2');
  await until(() => find('#quick-hibernate').textContent.includes('Farm 2'), 'Grid focus return');
  expect(find('[data-scout-slot="farm-2"]').getAttribute('aria-pressed') === 'true',
    'Unpinned Scout missed the return to Farm 2');
  click('#scout-pin-slot');
  click('#scout-close');
  click('[data-grid-layout="1x2"]');
  await until(() => find('#viewport-stage.layout-1x2') && all('[data-stage-slot]').length === 2, '1x2 grid layout failed');
  expect(third.disabled && third.getAttribute('aria-pressed') === 'false' &&
    find('[data-grid-focus="main"]').getAttribute('aria-pressed') === 'true' &&
    find('#quick-hibernate').textContent.includes('Main'), 'Hidden slot remained selected after switching to pair');
  change('#grid-pair-b', 'farm-3');
  await until(() => find('[data-stage-slot="farm-3"]'), 'Grid pair selection did not update');
  expect(!focusSelect.getClientRects().length && find('#grid-pair-b').value === 'farm-3', 'Wrong Grid controls visible');
  expect(find('[data-grid-focus="farm-3"]').getAttribute('aria-pressed') === 'true' &&
    find('#quick-hibernate').textContent.includes('Farm 3'), 'Pair selection and quick actions disagree');
  click('#toggle-scout-drawer');
  expect(find('[data-scout-slot="farm-2"]').getAttribute('aria-pressed') === 'true', 'Pair switch lost pinned Scout account');
  click('#scout-pin-slot');
  expect(find('[data-scout-slot="farm-3"]').getAttribute('aria-pressed') === 'true', 'Unpin did not rejoin the Grid pair');
  change('#grid-pair-b', 'farm-1');
  await until(() => find('#quick-hibernate').textContent.includes('Farm 1'), 'Pair replacement');
  expect(find('[data-scout-slot="farm-1"]').getAttribute('aria-pressed') === 'true', 'Scout missed the changed pair');
  click('#scout-close');
  click('[data-grid-layout="2x2"]');
  await until(() => find('#viewport-stage.layout-2x2') && all('[data-stage-slot]').length === 4, '2x2 grid restore failed');
  click('[data-grid-focus="farm-2"]');
  await until(() => find('#quick-hibernate').textContent.includes('Farm 2'), 'Grid focus failed');
  click('#quick-hibernate');
  await until(() => find('[data-stage-slot="farm-2"].preview-stage'), 'Could not start the focused farm');
  // Replay the previous close while capture is pending. On a slow display
  // Chromium can deliver the real event after the 150 ms fallback has fired.
  await preview.saveConfig({ motionMode: 'off' });
  const { captureStageFrame, setOverlayOpen, hibernateFarmSlots } = preview;
  const issues = [];
  const captures = [];
  const overlay = [];
  const shortcut = (key, options = {}) => document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
  const frame = value => ({ width: 1, height: 1, slots: [{
    x: 0, y: 0, width: 1, height: 1, bitmapWidth: 1, bitmapHeight: 1, buffer: new Uint8Array([value, 0, 0, 255]),
  }] });
  try {
    let hibernations = 0;
    preview.hibernateFarmSlots = async () => { hibernations++; return preview.getState(); };
    preview.setOverlayOpen = async open => { overlay.push(open); };
    const palette = find('#command-palette');
    const search = find('#command-palette-input');
    const canvas = find('#stage-overlay-canvas');
    find('#open-command-palette').focus();
    click('#open-command-palette');
    await until(() => palette.open, 'Initial Grid palette');
    preview.captureStageFrame = () => {
      const request = Promise.withResolvers();
      captures.push(request);
      return request.promise;
    };
    const closed = new Promise(resolve => {
      function onClose(event) {
        if (!event.isTrusted) return;
        palette.removeEventListener('close', onClose);
        resolve();
      }
      palette.addEventListener('close', onClose);
    });
    shortcut('Escape');
    overlay.length = 0;
    click('#open-command-palette');
    click('#open-command-palette');
    await Promise.resolve();
    expect(captures.length === 1, 'Expected one pending Grid capture');
    palette.dispatchEvent(new Event('close'));
    if (overlay.includes(true)) issues.push('detached Grid before capture');
    captures[0].resolve(frame(25));
    await until(() => palette.open, 'Palette reopen after capture');
    await closed;
    if (search.getAttribute('aria-expanded') !== 'true' || !search.getAttribute('aria-activedescendant') ||
        document.activeElement !== search) issues.push('queued close cleared reopened selection');
    shortcut('Escape');
    click('#open-about');
    shortcut('H', { ctrlKey: true, shiftKey: true });
    shortcut('k', { ctrlKey: true });
    await Promise.resolve();
    captures[2].resolve(frame(83));
    await until(() => palette.open, 'Palette did not replace pending About');
    captures[1].resolve(frame(52));
    await new Promise(resolve => setTimeout(resolve, 0));
    if (all('dialog[open]').length !== 1 || !canvas.width || canvas.getContext('2d').getImageData(0, 0, 1, 1).data[0] !== 83) {
      issues.push('stale About frame');
    }
    find('#command-palette-close').focus();
    shortcut('H', { ctrlKey: true, shiftKey: true });
    if (hibernations) issues.push('bulk action behind dialog x' + hibernations);
    shortcut('Escape');
    const beforeShortcut = hibernations;
    shortcut('H', { ctrlKey: true, shiftKey: true });
    expect(hibernations === beforeShortcut + 1, 'Bulk shortcut control did not run');
    click('#open-about');
    await Promise.resolve();
    shortcut('Escape');
    captures[3].resolve(frame(96));
    await new Promise(resolve => setTimeout(resolve, 0));
    if (find('dialog[open]') || canvas.width || canvas.height || overlay.at(-1)) issues.push('late frame after Escape');
    click('#open-command-palette');
    await Promise.resolve();
    click('#topbar-nav [data-view="dashboard"]');
    await until(() => !find('#dashboard-panel').hidden, 'Leaving Grid during capture');
    captures[4].resolve(frame(115));
    await new Promise(resolve => setTimeout(resolve, 0));
    if (find('dialog[open]') || canvas.width || canvas.height || overlay.at(-1)) issues.push('Grid overlay after navigation');
    const monitorGate = Promise.withResolvers();
    preview.setOverlayOpen = open => open && monitorGate.promise;
    click('#open-resource-monitor');
    click('#open-resource-monitor');
    await new Promise(resolve => setTimeout(resolve, 0));
    monitorGate.resolve();
    await until(() => find('#resource-monitor-dialog').open, 'Double click monitor');
    if (!find('#rm-processes-body tr') || !find('#rm-storage-body tr')) issues.push('double click left monitor blank');
    click('#rm-close-btn');
  } finally {
    Object.assign(preview, { captureStageFrame, setOverlayOpen, hibernateFarmSlots });
    await preview.saveConfig({ motionMode: 'full' });
  }
  expect(!issues.length, 'Grid dialog transitions — ' + issues.join(', '));
  click('#topbar-nav [data-view="settings"]');
  await until(() => !find('#settings-panel').hidden, 'Settings did not open');
  const nameField = 'input[data-account-name="farm-1"]';
  find(nameField).focus();
  change(nameField, 'North plot');
  preview.replayState(await preview.getState());
  expect(find(nameField) === document.activeElement && find(nameField).value === 'North plot', 'Telemetry discarded unsaved Settings');
  click('#save-settings');
  await until(() => find('[data-slot-label="farm-1"]').textContent === 'North plot', 'Account rename failed');
  find('#reset-settings').focus();
  click('#reset-settings');
  await until(() => find('#reset-confirm-dialog').open, 'Reset dialog failed');
  click('#cancel-reset-btn');
  expect(find(nameField).value === 'North plot' && document.activeElement === find('#reset-settings'),
    'Cancel changed settings or lost focus');
  click('#reset-settings');
  await until(() => find('#reset-confirm-dialog').open, 'Second reset dialog failed');
  click('#confirm-reset-btn');
  await until(() => find(nameField).value === 'Farm 1' && !find('#save-settings').disabled,
    'Reset did not restore the default account and unlock Settings');
  change(nameField, 'Temporary draft');
  change('#setting-theme', 'amber-dusk');
  change('#setting-motion-mode', 'off');
  preview.replayState(await preview.getState());
  expect(find(nameField).value === 'Temporary draft' && document.documentElement.dataset.theme === 'amber-dusk',
    'Appearance preview lost a draft on telemetry');
  click('#discard-settings');
  expect(find(nameField).value === 'Farm 1' && document.documentElement.dataset.theme === 'lookout' &&
    document.documentElement.dataset.motion === 'full' && find('#discard-settings').hidden,
    'Cancel did not restore the saved settings and appearance');
  const settingsIssues = [];
  const setThemeOverlay = preview.setThemeOverlay;
  const themes = [];
  try {
    preview.setThemeOverlay = theme => {
      themes.push(theme);
      return setThemeOverlay.call(preview, theme);
    };
    change(nameField, 'Unsubmitted');
    change('#setting-theme', 'midnight');
    const savedSettings = await preview.getState();
    const alert = { ...savedSettings, viewMode: 'farm-1', notificationTarget: { slotId: 'farm-1' } };
    alert.slots['farm-1'].status = 'crashed';
    preview.replayState(alert);
    if (themes.at(-1) !== 'lookout') settingsIssues.push('alert left the native frame in the draft theme');
    const reload = '#viewport-stage [data-slot-id="farm-1"][data-slot-action="reload"]';
    if (document.activeElement !== find(reload)) settingsIssues.push('crash alert missed Reload');
    click('#open-about');
    await until(() => find('#about-dialog').open, 'About before repeated alert');
    preview.replayState(alert);
    if (find('dialog[open]') || document.activeElement !== find(reload)) settingsIssues.push('same-tab crash under About');
    click('#topbar-nav [data-view="settings"]');
    await until(() => !find('#settings-panel').hidden, 'Settings return after alert');
    if (find(nameField).value !== 'Unsubmitted' || document.documentElement.dataset.theme !== 'midnight' ||
        themes.at(-1) !== 'midnight') settingsIssues.push('return lost draft or frame preview');
    const writes = themes.length;
    preview.replayState(await preview.getState());
    if (themes.length !== writes) settingsIssues.push('telemetry repainted native theme');
    const memoryAlert = { ...await preview.getState(), viewMode: 'dashboard', notificationTarget: { slotId: null } };
    preview.replayState(memoryAlert);
    if (document.activeElement !== find('#open-resource-monitor') || find('dialog[open]')) {
      settingsIssues.push('RAM Guard alert missed monitor shortcut');
    }
    for (const viewMode of ['dashboard', 'grid']) {
      const state = { ...await preview.getState(), viewMode };
      preview.replayState(state);
      click('#open-about');
      await until(() => find('#about-dialog').open, 'About before tray ' + viewMode);
      preview.replayState(state);
      if (!find('#about-dialog').open) settingsIssues.push('telemetry dismissed About on ' + viewMode);
      preview.replayState({ ...state, trayNavigation: true });
      if (find('dialog[open]') || document.activeElement !== find('#topbar-nav [data-view="' + viewMode + '"]')) {
        settingsIssues.push('tray did not reveal ' + viewMode);
      }
    }
    const updateAlert = { ...await preview.getState(), update: { status: 'downloaded', version: 'fixture' },
      notificationTarget: { slotId: null } };
    preview.replayState(updateAlert);
    if (document.activeElement !== find('#settings-update-status') ||
        !document.activeElement.textContent.includes('fixture') || find(nameField).value !== 'Unsubmitted') {
      settingsIssues.push('update alert missed the status or lost the draft');
    }
    preview.replayState(await preview.getState());
    click('#discard-settings');
  } finally {
    preview.setThemeOverlay = setThemeOverlay;
  }
  const savedUrl = find('#game-url').value;
  const setOverlay = preview.setOverlayOpen;
  const overlayGate = Promise.withResolvers();
  const overlayCalls = [];
  try {
    preview.setOverlayOpen = open => {
      overlayCalls.push(open);
      if (open) return overlayGate.promise;
    };
    find('#reset-settings').focus();
    click('#reset-settings');
    await until(() => overlayCalls.includes(true), 'Reset overlay did not start');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(overlayCalls.at(-1) === false, 'Escape left the pending overlay active');
    find('#open-command-palette').focus();
    click('#open-command-palette');
    await until(() => overlayCalls.at(-1) === true, 'Palette overlay did not start');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    overlayGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(!find('dialog[open]') && overlayCalls.at(-1) === false &&
      find('#command-palette-input').getAttribute('aria-expanded') === 'false' &&
      document.activeElement === find('#open-command-palette'), 'Delayed overlay reopened a dialog after Escape');
  } finally {
    overlayGate.resolve();
    preview.setOverlayOpen = setOverlay;
  }
  change('#game-url', 'ftp://invalid.test/app');
  click('#save-settings');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(document.activeElement === find('#game-url') && find('#toast').classList.contains('error') &&
    (await preview.getState()).config.gameUrl === savedUrl, 'Invalid URL was accepted or lost its error target');
  click('#discard-settings');
  expect(find('#game-url').value === savedUrl, 'Cancel did not restore the game URL');
  const guard = '#setting-ram-guard-threshold';
  const originalSave = preview.saveConfig;
  const holdSave = Promise.withResolvers();
  const settingsWrites = [];
  try {
    preview.saveConfig = async patch => {
      settingsWrites.push(patch);
      await holdSave.promise;
      return originalSave.call(preview, patch);
    };
    change('#language', 'pt-BR');
    change(guard, '');
    if (find(guard).checkValidity()) settingsIssues.push('empty threshold accepted');
    change(guard, '2800');
    change(nameField, 'First draft');
    change('#language', 'en');
    if (find('[data-account-name="main"]').value !== 'Main') settingsIssues.push('untranslated default');
    click('#save-settings');
    await until(() => settingsWrites.length, 'Save did not start');
    if (settingsWrites[0].accounts[0].name !== 'Main') settingsIssues.push('localized default saved as a rename');
    if (!find('#save-settings').disabled) click('#save-settings');
    find(nameField).focus();
    input(nameField, 'Second draft');
    change('#setting-theme', 'midnight');
    holdSave.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    preview.replayState(await preview.getState());
    if (settingsWrites.length !== 1) settingsIssues.push('duplicate submission');
    if (document.activeElement !== find(nameField) || find(nameField).value !== 'Second draft' ||
        find('#discard-settings').hidden || document.documentElement.dataset.theme !== 'midnight') {
      settingsIssues.push('late reply discarded next draft');
    }
    if (!find('#discard-settings').hidden) click('#discard-settings');
    expect(find(nameField).value === 'First draft' && find(guard).value === '2800', 'Cancel missed last saved version');
    change('#language', 'en');
    change(nameField, 'Rejected draft');
    const failure = 'Rejected settings ' + 'FieldStation'.repeat(16);
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    preview.saveConfig = async () => { await wait(60); throw new Error(failure); };
    find('#save-settings').focus();
    click('#save-settings');
    await until(() => !find('#save-settings').disabled, 'Save did not unlock after rejection');
    if (find(nameField).value !== 'Rejected draft' || find('#discard-settings').hidden ||
        find('#save-settings').disabled) settingsIssues.push('failed save lost edit');
    const rejected = find('#toast');
    if (rejected.textContent !== failure || !rejected.classList.contains('error') ||
        rejected.scrollWidth > rejected.clientWidth) settingsIssues.push('save error missing or overflowing');
    if (document.activeElement !== find('#save-settings')) settingsIssues.push('lost save retry focus');
    await wait(1200);
    click('#save-settings');
    await until(() => !find('#save-settings').disabled, 'Retry did not finish');
    await wait(2700);
    if (rejected.textContent !== failure || !rejected.matches('.show.error')) settingsIssues.push('repeat expired early');
    preview.saveConfig = originalSave;
    click('#save-settings');
    await until(() => rejected.textContent !== failure && !find('#save-settings').disabled, 'Save feedback did not replace error');
    await wait(1200);
    if (!rejected.matches('.show:not(.error)') || !rejected.textContent) settingsIssues.push('stale error or early expiry');
    await until(() => !rejected.classList.contains('show') && getComputedStyle(rejected).visibility === 'hidden',
      'Toast did not expire');
  } finally {
    holdSave.resolve();
    preview.saveConfig = originalSave;
    await preview.resetConfig();
  }
  expect(!settingsIssues.length, 'Settings review failed — ' + settingsIssues.join(', '));
  // Check opaque theme tokens separately from composite surfaces such as the hero.
  function checkPalette(theme) {
    const palette = getComputedStyle(document.documentElement);
    const luminance = token => {
      const value = palette.getPropertyValue('--' + token).trim();
      expect(/^#[0-9a-f]{6}$/i.test(value), theme + ' needs an opaque color for ' + token);
      const channels = value.slice(1).match(/../g).map(hex => {
        const c = parseInt(hex, 16) / 255;
        return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
      });
      return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
    };
    const check = (text, surface) => {
      const a = luminance(text), b = luminance(surface);
      const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      expect(ratio >= 4.5, theme + ' ' + text + ' on ' + surface + ' has contrast ' + ratio.toFixed(2));
    };
    for (const text of ['text', 'secondary', 'muted', 'danger', 'blue', 'gold', 'leaf', 'ok', 'warn']) {
      for (const bg of ['panel', 'raised', 'inset', 'hover-surface', 'nav-active-bg', 'highlight']) check(text, bg);
    }
    for (const name of ['nav-active', 'primary-hover', 'badge', 'badge-running']) check(name + '-text', name + '-bg');
    check('primary-text', 'leaf');
  }
  for (const theme of ['midnight', 'pine-contrast', 'amber-dusk', 'lookout']) {
    change('#setting-theme', theme);
    await until(() => document.documentElement.dataset.theme === theme, 'Theme did not switch to ' + theme);
    checkPalette(theme);
  }
  for (const motion of ['subtle', 'off', 'full']) {
    change('#setting-motion-mode', motion);
    await until(() => document.documentElement.dataset.motion === motion, 'Motion mode did not switch to ' + motion);
  }
  click('#save-settings');
  await until(() => !find('#save-settings').classList.contains('dirty'), 'Settings save after theme/motion restore failed');
  // Both entry points share a simulated restart. The preview never runs an updater.
  const install = preview.installUpdate;
  const notReady = Promise.withResolvers();
  let installs = 0;
  try {
    const state = await preview.getState();
    preview.installUpdate = () => { installs++; return notReady.promise; };
    preview.replayState({ ...state, update: { status: 'downloaded', version: '0.5.0', manualOnly: false } });
    const updateButton = find('#settings-check-updates');
    const updatePill = find('#update-pill');
    const oldToast = find('#toast').textContent;
    updateButton.click();
    updatePill.click();
    notReady.resolve({ ok: false, reason: 'not-ready' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const feedback = find('#toast');
    expect(installs === 1 && feedback.classList.contains('error') && feedback.textContent !== oldToast &&
      !updateButton.disabled && !updatePill.disabled, 'Unreported restart failure or duplicate request ' + installs);
  } finally {
    notReady.resolve({ ok: false });
    preview.installUpdate = install;
    preview.replayState(await preview.getState());
  }
  for (const language of ['es', 'pt-BR', 'it', 'en']) {
    change('#language', language);
    await until(() => document.documentElement.lang === language, 'Language did not change');
    expect(all('[data-i18n]').every(n => n.textContent.trim() && n.textContent !== n.dataset.i18n), 'Missing translation in ' + language);
  }
  click('#topbar-nav [data-view="automation"]');
  await until(() => !find('#automation-panel').hidden, 'Automation did not open');
  for (const opt of ['autoCapture', 'refillPotions']) {
    const sel = `[data-automation-option="${opt}"]`;
    const prev = find(sel).checked;
    click(sel);
    await until(() => find(sel).ariaBusy === 'false' && find(sel).checked === !prev, `Automation toggle ${opt} reverted`);
    click(sel);
    await until(() => find(sel).ariaBusy === 'false' && find(sel).checked === prev, `Automation reset ${opt} failed`);
  }
  expect(!find('#automation-panel #market-sniping'), 'Old market card still present in Automation');
  expect(!find('#chase-species'), 'Obsolete Chase species field still present');
  expect(all('#chase-first option').map(o => o.value).join(',') === 'kills,xp,gold', 'Missing Chase Catch First options');
  expect(!find('#chase-smart').checked && find('#chase-smart-status').hidden, 'Smart Mode must start off');
  change('#chase-target', '3');
  change('#chase-first', 'xp');
  click('#chase-enabled');
  await until(() => find('[data-automation-option="autoSwitchXp"]').disabled &&
    find('[data-automation-option="autoCapture"]').disabled && !find('#chase-progress').hidden,
    'Chase did not suspend capture/XP controllers or show progress');
  expect(find('#chase-status').textContent.includes('0/3') &&
    find('#chase-status').textContent.includes('211 species in Weekly Top Catch'), 'Weekly and run totals must be separate');
  click('#chase-smart');
  await until(() => !find('#chase-smart-status').hidden &&
    find('#chase-smart-status').textContent === 'Shiny boost → Kills/hour · Base stage',
    'Smart Mode did not show the current boost, ranking and capture stage');
  const account = find('#automation-account').value;
  const otherAccount = account === 'main' ? 'farm-1' : 'main';
  input('#chase-target', '17');
  change('#chase-first', 'gold');
  click('#open-about');
  await until(() => find('#about-dialog').open, 'About before restock alert');
  const alertState = await preview.getState();
  preview.replayState({ ...alertState, notificationTarget: { slotId: otherAccount } });
  expect(!find('dialog[open]'), 'Restock alert left the selected account behind About');
  expect(find('#automation-account').value === otherAccount && document.activeElement === find('#automation-account') &&
    find('#chase-owner').dataset.accountId === otherAccount, 'Restock warning left the wrong account selected');
  change('#automation-account', account);
  expect(find('#chase-target').value === '17' && find('#chase-first').value === 'gold' &&
    find('#chase-status').textContent.includes('0/3'), 'Alert lost the draft or changed the running objective');
  input('#chase-target', '3');
  change('#chase-first', 'xp');
  preview.replayState(await preview.getState());
  preview.replayState({ ...alertState, notificationTarget: { slotId: otherAccount } });
  expect(find('#automation-account').value === account && find('#chase-enabled').checked,
    'Late warning changed the active account or the previous Chase');
  change('#automation-account', otherAccount);
  expect(!find('#chase-enabled').checked && !find('#chase-smart').checked &&
    find('#chase-smart-status').hidden && find('#chase-target').value === '1' &&
    find('#chase-first').value === 'kills', 'Chase settings leaked across accounts');
  change('#automation-account', account);
  expect(find('#chase-target').value === '3' && find('#chase-first').value === 'xp' &&
    find('#chase-enabled').checked && find('#chase-smart').checked, 'Chase goal, priority or smart mode was lost');
  click('#chase-smart');
  await until(() => find('#chase-smart-status').hidden && find('#chase-first').value === 'xp' &&
    find('#chase-enabled').checked, 'Disabling Smart Mode changed Chase or the saved priority');
  input('#chase-target', '');
  click('#chase-enabled');
  await until(() => !find('[data-automation-option="autoSwitchXp"]').disabled &&
    !find('[data-automation-option="autoCapture"]').disabled, 'Controllers were not restored after disabling Chase');
  expect(!find('#chase-enabled').checked && find('#chase-target').value === '', 'An invalid draft blocked Stop or was lost');
  input('#chase-target', '9');
  find('#chase-form').requestSubmit();
  await until(() => find('#chase-draft')?.hidden, 'Draft still dirty after saving');
  const savedGoal = (await preview.getState()).config.gameAutomation[account].chase;
  expect(!savedGoal.enabled && savedGoal.target === 9, 'Saving a goal started a hunt');
  input('#chase-target', '97');
  await preview.slotAction(account, 'hibernate');
  await preview.slotAction(account, 'start');
  expect(find('#chase-target').value === '9' && find('#chase-draft').hidden &&
    !find('#chase-enabled').checked, 'A draft survived a replacement session or enabled Chase');

  const pass = '[data-automation-option="autoRedeemPass"]';
  const setPass = preview.setAutoRedeemPass;
  let releasePass;
  const held = new Promise(resolve => { releasePass = resolve; });
  let calls = 0;
  preview.setAutoRedeemPass = async (id, enabled) => {
    calls++;
    await held;
    return setPass(id, enabled);
  };
  click(pass);
  preview.replayState(await preview.getState());
  find(pass).click();
  expect(calls === 1 && find(pass).checked, 'A broadcast reopened a pending pass toggle');
  change('#automation-account', otherAccount);
  expect(!find(pass).disabled && find(pass).ariaBusy === 'false' && !find(pass).checked, 'Pending pass blocked the other account');
  input('#chase-target', '24');
  find('#chase-target').focus();
  releasePass();
  await until(() => JSON.parse(localStorage.getItem('pokeidle-client-automation-prefs'))
    .accounts[account].autoRedeemPass, 'Pass preference never reached its owner');
  preview.setAutoRedeemPass = setPass;
  expect(!find(pass).checked && document.activeElement === find('#chase-target') &&
    find('#chase-target').value === '24', 'A late pass reply changed another account');
  change('#automation-account', account);
  expect(find(pass).checked && find('#chase-target').value === '9', 'Pending save missed its owner');
  click(pass);
  await until(() => find(pass).ariaBusy === 'false' && !find(pass).checked, 'Pass did not stop');

  click('#topbar-nav [data-view="market"]');
  await until(() => !find('#market-panel').hidden && find('#view-name').textContent === 'Market', 'Market page did not open');
  await until(() => all('#market-pairs .market-pair').length === 3 && all('#market-asks .market-level').length === 3,
    'Market pairs and ASK book did not load');
  expect(find('#market-asks [data-held="true"]') && find('#market-asof').textContent.trim().length > 0,
    'Missing held level indicator or freshness timestamp');
  expect(find('#market-chart .mc-line') && find('#market-chart .mc-ref-avg') && find('#market-avg').textContent !== '—',
    'Missing trading price chart or 7d average reference line');
  const quoteIssues = [];
  function checkQuote(ok, message) { if (!ok) quoteIssues.push(message); }
  const legend = () => find('.market-chart-legend').innerText;
  const readout = () => find('#market-chart-readout').textContent;
  const hoverChart = selector => find('#market-chart ' + selector)
    .dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  checkQuote(legend().includes('7d avg') && !legend().includes('Max limit'), 'phantom limit');
  hoverChart('.mc-hit');
  checkQuote(readout().includes('Gold'), 'missing price currency');
  hoverChart('.mc-line');
  checkQuote(!readout(), 'old point still shown between samples');
  click('[data-chart-mode="depth"]');
  await until(() => find('#market-chart .mc-depth-line') && all('#market-chart .mc-depth-hit').length === 3,
    'Switching to ASK depth chart failed');
  checkQuote(!legend().includes('7d avg') && legend().includes('Depth') && /held/i.test(legend()),
    'price legend on depth');
  hoverChart('.mc-depth-hit[data-ask="12000"]');
  checkQuote(/Gold/.test(readout()) && /2 held/.test(readout()) && /Units 5/.test(readout()),
    'depth missing currency, units or held quantity');
  find('#market-chart .mc-depth-hit[data-ask="12500"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  checkQuote(!readout() && legend().includes('Max limit'), 'stale depth readout after redraw');
  expect(find('#market-price').value === '12500' && !find('[data-rule="0"]') && !find('#market-enabled').checked,
    'Clicking ASK depth chart bar should only fill max price without submitting a rule');
  click('[data-chart-mode="price"]');
  await until(() => find('#market-chart .mc-line'), 'Switching back to price chart failed');
  input('#market-search', 'key');
  await until(() => all('#market-pairs .market-pair').length === 1 && find('[data-pair="70011"]'),
    'Market name search failed');
  input('#market-search', '70000');
  await until(() => all('#market-pairs .market-pair').length === 1 && find('[data-pair="70000"]'),
    'Market numeric ID search failed');
  input('#market-search', 'no-such-market-item');
  await until(() => all('#market-pairs .market-pair').length === 0 && find('#market-pairs .field-hint'),
    'Market empty filter state failed');
  input('#market-search', '');
  await until(() => all('#market-pairs .market-pair').length === 3, 'Clearing market search failed');
  click('[data-pair="70000"]');
  checkQuote(find('#market-price').value === '12500', 'reselecting active pair erased draft');
  change('#market-currency', 'gems');
  await until(() => find('#market-best').textContent === '38' && find('#market-asks [data-ask="42"]'),
    'Switching market currency to gems did not update ASK book');
  click('#market-asks [data-ask="42"]');
  expect(find('#market-price').value === '42' && !find('[data-rule="0"]') && !find('#market-enabled').checked &&
    find('#market-chart .mc-ref-limit'),
    'Selecting an ASK level should only fill max price and draw limit line without submitting a rule');
  change('#market-qty', '5');
  click('#market-form button[type="submit"]');
  await until(() => find('[data-rule="0"]')?.checked && find('#market-rules').textContent.includes('0/5'),
    'Market rule with quantity was not saved');
  click('#market-enabled');
  await until(() => find('#market-enabled').checked, 'Market autobuy did not start');
  click('[data-edit="0"]');
  expect(find('#market-price').value === '42' && find('#market-qty').value === '5', 'Editing market rule did not load values');
  change('#market-price', '40');
  change('#market-qty', '8');
  click('#market-form button[type="submit"]');
  await until(() => find('#market-rules').textContent.includes('40') && find('#market-rules').textContent.includes('0/8'),
    'Updating market rule failed');
  click('[data-rule="0"]');
  await until(() => !find('[data-rule="0"]').checked && !find('#market-enabled').checked,
    'Disabling last active market rule did not stop autobuy');
  click('[data-rule="0"]');
  await until(() => find('[data-rule="0"]').checked, 'Re-enabling market rule failed');
  click('#market-enabled');
  await until(() => find('#market-enabled').checked, 'Re-enabling market master switch failed');
  const partialRule = { itemId: 70000, currency: 'gems', maxPrice: 40, qty: 8, bought: 3, enabled: true };
  await preview.setGameAutomation(account, 'market', { enabled: true, rules: [partialRule] });
  await until(() => find('#market-qty').min === '3', 'Confirmed units did not constrain target');
  checkQuote(find('#market-progress').textContent.includes('5 left'), 'partial progress missing remaining units');
  change('#market-qty', '2');
  expect(find('#market-qty').validity.rangeUnderflow, 'Allowed a target below the filled quantity');
  change('#market-qty', '3');
  click('#market-form button[type="submit"]');
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(find('#market-rules').textContent.includes('3/3') && !find('[data-rule="0"]').checked &&
    !find('#market-enabled').checked, 'Reducing a target to the confirmed count restarted purchases');
  checkQuote(find('#market-progress').textContent.includes('Complete') &&
    find('#market-rules').textContent.includes('Complete'), 'completion not identified');
  expect(!quoteIssues.length, 'Market review failed — ' + quoteIssues.join(', '));
  change('#market-price', '45');
  click('#market-form button[type="submit"]');
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(find('#market-rules').textContent.includes('3/3') && !find('[data-rule="0"]').checked,
    'Editing the price restarted a completed purchase');
  click('[data-rule="0"]');
  await until(() => find('#market-rules').textContent.includes('0/3'), 'Explicit restart did not reset the completed rule');
  click('#market-enabled');
  await until(() => find('#market-enabled').checked, 'Market did not resume');
  click('[data-pair="70011"]');
  change('#market-price', '14');
  click('#market-form button[type="submit"]');
  await until(() => find('[data-rule="1"]'), 'Second rule missing');
  expect(!find('[data-rule="1"]').checked && find('#market-enabled').checked, 'Saving a new rule started a second purchase');
  click('[data-remove="1"]');
  await until(() => !find('[data-rule="1"]'), 'Second rule removal failed');
  click('[data-edit="0"]');
  change('#market-account', otherAccount);
  await until(() => !find('#market-enabled').checked && !find('[data-rule="0"]') &&
    find('#market-price').value === '' && find('#market-best').textContent === '—' &&
    find('#market-asks .field-hint'), 'Market state leaked or failed to clear on account switch');
  change('#market-account', account);
  await until(() => find('#market-enabled').checked && find('[data-rule="0"]')?.checked &&
    find('#market-currency').value === 'gems' && find('#market-best').textContent === '38' &&
    all('#market-asks .market-level').length > 0, 'Market state did not restore for original account');
  click('[data-remove="0"]');
  await until(() => !find('[data-rule="0"]') && !find('#market-enabled').checked,
    'Removing last rule did not stop autobuy');

  // Use real DOM layout, a synthetic catalog, and the same market bridge as the preview.
  // Only functional and bounded-work invariants are assertions. Timings are diagnostic.
  async function benchmarkMarket() {
    const client = window.fieldStationPreview;
    const fixture = client.marketPreview;
    const id = 'farm-2';
    const size = 5000;
    const catalog = Array.from({ length: size }, (_, i) => [80000 + i, 'Stone ' + i]);
    const books = Object.fromEntries(catalog.map(([itemId], i) => [
      itemId + ':gold', [{ price: 100 + i % 100, units: 5, held: 0 }],
    ]));
    const quotes = { catalog, books, summaryRevision: 1 };
    fixture.setFixture(id, quotes);
    await client.slotAction(id, 'start');
    const list = find('#market-pairs');
    const rows = () => all('#market-pairs .market-pair');
    const last = '#market-pairs [data-pair="84999"]';
    const status = () => find('#market-asof').dataset.status;
    const stats = { items: size, maxRows: 0 };
    const elapsed = (start, end) => Number((end - start).toFixed(1));
    async function measure(action, ready, label) {
      const start = performance.now();
      action();
      await Promise.resolve();
      while (!ready()) {
        if (performance.now() - start > 5000) throw new Error('Large market failed at ' + label);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      list.getBoundingClientRect();
      const end = performance.now();
      stats[label + 'Ms'] = elapsed(start, end);
      stats.maxRows = Math.max(stats.maxRows, rows().length);
      expect(stats.maxRows <= 40, 'Market rendered an unbounded number of rows');
      return { start, end };
    }
    await measure(() => change('#market-account', id),
      () => find('#market-best').textContent === '100' && find('[data-pair="80000"]'), 'open');
    expect(list.scrollHeight > list.clientHeight && find('#market-price').value === '' &&
      find('#market-currency').value === 'gold', 'Large catalog missing or old account draft leaked');
    // Hidden Electron windows may defer native scroll events and animation frames.
    // Sample both boundaries before the list's own handler, without synthesizing events.
    let eventAt, frameAt;
    list.addEventListener('scroll', () => {
      eventAt = performance.now();
      requestAnimationFrame(() => { frameAt = performance.now(); });
    }, { capture: true, once: true });
    const scroll = await measure(() => { list.scrollTop = list.scrollHeight; },
      () => find(last + ' b')?.textContent === '199', 'scroll');
    expect(Number.isFinite(eventAt), 'The virtual list did not receive a native scroll event');
    stats.waitForScrollMs = elapsed(scroll.start, eventAt);
    stats.scrollEventToLayoutMs = elapsed(eventAt, scroll.end);
    if (frameAt != null) {
      stats.waitForFrameMs = elapsed(eventAt, frameAt);
      stats.scrollFrameToLayoutMs = elapsed(frameAt, scroll.end);
    }
    const visible = rows();
    const offset = list.scrollTop;
    const packet = fixture.lastWatch.packet;
    const draft = find('#market-price');
    input('#market-price', '525');
    input('#market-qty', '4');
    draft.focus();
    books['84999:gold'][0].price = 777;
    quotes.summaryRevision++;
    const { summary, ...detail } = packet.book;
    expect(Object.keys(summary).length === size, 'Initial summary did not contain every pair');
    const changedPrices = new Set();
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const node = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        const price = node?.closest('.market-pair b');
        if (price) changedPrices.add(price);
      }
    });
    observer.observe(list, { childList: true, characterData: true, subtree: true });
    await measure(() => fixture.publish({
      ...packet,
      book: {
        ...detail, baseSummaryRevision: 1, summaryRevision: 2,
        range: { low: 12, high: 950 },
        history: Array.from({ length: 60 }, (_, i) => ({ at: Date.now() - (60 - i) * 5000, price: 90 + i })),
        summaryPatch: { 84999: { gold: 777, gems: null } },
      },
    }), () => find(last + ' b')?.textContent === '777', 'pricePatch');
    observer.disconnect();
    expect(find('#market-range').textContent === '12–950', 'Session range lost the quotes outside the chart');
    stats.changedPrices = changedPrices.size;
    expect(stats.changedPrices === 1 && changedPrices.has(find(last + ' b')),
      'A single price delta rewrote unrelated prices');
    const afterPatch = rows();
    expect(afterPatch.length === visible.length && visible.every((row, i) => afterPatch[i] === row) &&
      list.scrollTop === offset, 'A price delta rebuilt the virtual rows or moved the list');
    const state = await client.slotAction(id, 'start');
    expect(!state.slots[id].marketBook && find(last) === visible.at(-1),
      'Unrelated state broadcasts carried quotes or rebuilt the list');

    // Simulate an older server snapshot followed by a failed refresh, then retry.
    expect(draft === document.activeElement && draft.value === '525' && find('#market-qty').value === '4' &&
      find('#market-owner').textContent === find('#market-account').selectedOptions[0].textContent,
      'Price change discarded the draft or its account');
    quotes.updatedAt = Date.now() - 15000;
    list.focus();
    const key = value => list.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true }));
    key('End');
    key('Enter');
    await until(() => status() === 'stale' && find('#market-best').textContent === '777',
      'Keyboard navigation did not open the last cached book with a stale indication');
    delete quotes.updatedAt;
    const stale = fixture.lastWatch.packet;
    fixture.publish({ ...stale, book: { ...stale.book, readFailed: true } });
    await until(() => status() === 'error' && find('[data-market-retry]')?.getClientRects().length,
      'Market did not expose a failed refresh');
    expect(find('#market-asks [data-ask="777"]'), 'A failed refresh discarded the cached book');
    click('[data-market-retry]');
    await until(() => fixture.lastWatch.force && status() === 'live', 'Retry did not refresh the book');
    const oldScroll = list.scrollTop;
    expect(oldScroll > 0, 'Selecting a virtual row jumped to the start');
    click('#topbar-nav [data-view="dashboard"]');
    await until(() => find('#market-panel').hidden, 'Market did not close');

    // Do not let a fast mock response disguise a blank panel on reopen.
    const pending = Promise.withResolvers();
    fixture.holdResponse = pending.promise;
    try {
      await measure(() => click('#topbar-nav [data-view="market"]'),
        () => !find('#market-panel').hidden && find('#market-asks [data-ask="777"]') &&
          find(last) && list.scrollTop === oldScroll, 'reopen');
      stats.catalogReads = fixture.catalogReads[id];
      expect(stats.catalogReads === 1, 'Reopening Market fetched the same catalog twice');
    } finally {
      delete fixture.holdResponse;
      pending.resolve();
    }
    await measure(() => {
      input('#market-search', 'no match');
      input('#market-search', '#80003');
    }, () => rows().length === 1 && find('[data-pair="80003"]'), 'search');
    click('[data-pair="80003"]');
    await until(() => find('#market-best').textContent === '103', 'Filtered pair did not open');
    change('#market-account', account);
    await until(() => find('#market-best').textContent === '38' && !find('#market-search').value,
      'Farm search or prices leaked into the main account');
    fixture.publish(stale);
    expect(find('#market-best').textContent === '38', 'A late farm quote overwrote the active account');
    change('#market-account', id);
    await until(() => find('#market-best').textContent === '103' && find('#market-search').value === '#80003',
      'Farm selection or search was lost');
    await client.slotAction(id, 'hibernate');
    await until(() => status() === 'offline' && !find('#market-asks .market-level'),
      'Hibernating a slot retained live quotes');
    // The catalog can arrive after navigating away, but before opening the same slot again.
    const loading = Promise.withResolvers();
    fixture.holdCatalog = loading.promise;
    await client.slotAction(id, 'start');
    await until(() => fixture.catalogReads[id] === 2, 'The catalog did not refresh for a new session');
    click('#topbar-nav [data-view="dashboard"]');
    await until(() => find('#market-panel').hidden, 'Market did not close during a catalog read');
    delete fixture.holdCatalog;
    loading.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    click('#topbar-nav [data-view="market"]');
    await until(() => status() === 'live' && find('#market-best').textContent === '100' &&
      !find('#market-search').value, 'The catalog that arrived while away did not render on reopen');
    expect(fixture.catalogReads[id] === 2, 'Repeated catalog read after navigating during refresh');
    change('#market-account', account);
    return stats;
  }
  const marketBenchmark = await benchmarkMarket();
  // Hold a save response from one account across another's reconnect.
  // Its snapshot must not replace the new book, focus or unfinished input.
  const delayed = Promise.withResolvers();
  preview.marketPreview.holdSaveReply = delayed.promise;
  input('#market-price', '45');
  click('#market-form button[type="submit"]');
  await until(() => find('[data-rule="0"]'), 'Held save did not reach the simulated store');
  change('#market-account', 'farm-2');
  await preview.slotAction('farm-2', 'hibernate');
  await preview.slotAction('farm-2', 'start');
  await until(() => find('#market-best').textContent === '100', 'Second account did not reconnect');
  click('[data-pair="80003"]');
  await until(() => find('#market-best').textContent === '103', 'Second account did not load selected pair');
  input('#market-price', '82');
  input('#market-qty', '7');
  find('#market-price').focus();
  delete preview.marketPreview.holdSaveReply;
  delayed.resolve();
  await new Promise(resolve => setTimeout(resolve, 50));
  const checkDraft = () => find('#market-price').value === '82' && find('#market-qty').value === '7' &&
    find('#market-best').textContent === '103' && !find('[data-rule="0"]') && !find('#market-enabled').checked;
  expect(checkDraft() && document.activeElement === find('#market-price'), 'Late save replaced another session or draft');
  change('#market-account', account);
  await until(() => find('[data-rule="0"]') && find('#market-price').value === '45', 'Original saved rule missing');
  click('[data-remove="0"]');
  await until(() => !find('[data-rule="0"]'), 'Saved rule not removed');
  change('#market-account', 'farm-2');
  await until(checkDraft, 'Account switch lost the pending Market draft');
  change('#market-account', account);
  click('#topbar-nav [data-view="streams"]');
  await until(() => !find('#streams-panel').hidden && all('.stream-account').length === 4, 'Streams panel did not open');
  expect(!find('[data-stream-option="liteMode"], #streams-hide-chat'), 'Legacy player settings still shown');
  const mainTwitch = '#stream-accounts [data-card-slot="main"] [data-stream-platform="twitch"]';
  const mainKick = '#stream-accounts [data-card-slot="main"] [data-stream-platform="kick"]';
  await preview.setStreamFarmOptions('main', 'twitch', { enabled: true, mode: 'browser', maxStreams: 5 });
  await preview.setStreamFarmOptions('main', 'kick', { enabled: true });
  const snapshot = await preview.getState();
  const streams = snapshot.streamFarm.accounts.main;
  expect(streams.twitch.prefs.mode === 'lite', 'Preview accepted legacy mode');
  expect(find(mainTwitch + ' .status-text').textContent === 'Earning points', 'Missing counted status');
  click(mainTwitch + ' summary');
  await until(() => find(mainTwitch + ' .stream-row'), 'Missing channel details');
  expect(find(mainTwitch + ' [data-stream-option="maxStreams"]').value === '5', 'Lost saved channel limit');
  const farmIssues = [];
  const redeem = mainTwitch + ' [data-stream-action="redeem"]';
  const replayWatcher = patch => {
    const state = structuredClone(snapshot);
    Object.assign(state.streamFarm.accounts.main.twitch, patch);
    preview.replayState(state);
  };
  replayWatcher({ prefs: { ...streams.twitch.prefs, bonuses: ['captura', 'xp'] } });
  if (!find(mainTwitch + ' .stream-affordable').textContent.includes('Capture')) farmIssues.push('wrong bonus priority');
  const waiting = streams.twitch.streams.map(s => ({ ...s, counted: null }));
  replayWatcher({ streams: waiting });
  expect(find(mainTwitch + ' .status-text').textContent === 'Watching', 'Unconfirmed earnings');
  expect(find(mainTwitch + ' .stream-counted-badge')?.textContent === 'Awaiting points',
    'Warmup missing from channel');
  replayWatcher({ status: 'paused', pauseReason: 'rate-drop' });
  if (all(redeem).some(b => !b.disabled)) farmIssues.push('paused manual redemption');
  replayWatcher({});
  const pendingReward = Promise.withResolvers();
  const originalRedeem = preview.redeemStreamBonus;
  const rewardCalls = [];
  preview.redeemStreamBonus = (...args) => { rewardCalls.push(args); return pendingReward.promise; };
  try {
    click(redeem + '[data-bonus="xp"]');
    replayWatcher({});
    find(redeem + '[data-bonus="captura"]').click();
    if (rewardCalls.length !== 1 || all(redeem).some(b => !b.disabled)) farmIssues.push('duplicate reward while waiting');
    replayWatcher({ pending: { type: 'xp', channel: 'MeadowCast' } });
    pendingReward.resolve({ status: 'sent' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(all(redeem).every(b => b.disabled) && find(mainTwitch).textContent.includes('MeadowCast'),
      'Redeem response bypassed game confirmation');
    replayWatcher({ blockedUntil: Date.now() + 30000 });
    expect(all(redeem).every(b => b.disabled), 'Cooldown permitted another redemption');
    replayWatcher({});
    expect(all(redeem).every(b => !b.disabled), 'Redeem controls stayed disabled');
  } finally {
    preview.redeemStreamBonus = originalRedeem;
  }
  const originalOptions = preview.setStreamFarmOptions;
  const earlier = Promise.withResolvers();
  const later = Promise.withResolvers();
  const replies = [earlier, later];
  const enableWatcher = mainTwitch + ' [data-stream-option="enabled"]';
  try {
    preview.setStreamFarmOptions = () => replies.shift().promise;
    click(enableWatcher);
    click(enableWatcher);
    later.resolve({ status: 'ok', options: { ...streams.twitch.prefs, enabled: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    earlier.resolve({ status: 'ok', options: { ...streams.twitch.prefs, enabled: false } });
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!find(enableWatcher).checked) farmIssues.push('late reply reversed newest switch');
  } finally {
    preview.setStreamFarmOptions = originalOptions;
    replayWatcher({});
  }
  expect(!farmIssues.length, 'Stream review failed — ' + farmIssues.join(', '));
  const reserve = find(mainTwitch + ' [data-stream-option="reservePoints"]');
  await until(() => {
    // Chromium can report layout boxes before the details transition admits focus.
    if (!reserve.checkVisibility({ opacityProperty: true }) || find('dialog[open]')) return false;
    reserve.focus();
    return document.activeElement === reserve;
  }, 'Could not focus the point reserve after opening Twitch details');
  reserve.value = '275';
  const scroll = find('#streams-panel').scrollTop;
  const kick = streams.kick;
  Object.assign(kick, { status: 'paused', pauseReason: 'rate-drop', streams: [] });
  preview.replayState(structuredClone(snapshot));
  expect(find(mainKick + ' [data-stream-action="reload"]').textContent.trim() === 'Retry', 'Missing worker retry');
  expect(document.activeElement === reserve && reserve.value === '275' && find('#streams-panel').scrollTop === scroll,
    'Unrelated platform update lost draft, focus or position ' + JSON.stringify({
      focus: document.activeElement === reserve, draft: reserve.value, scroll, after: find('#streams-panel').scrollTop,
    }));
  kick.pauseReason = 'challenge';
  preview.replayState(structuredClone(snapshot));
  expect(find(mainKick + ' [data-stream-action="reload"]').hidden, 'Challenge allowed blind retry');
  expect(find(mainKick + ' [data-stream-action="viewer"]').textContent.trim() === 'Sign in', 'Missing sign-in action');
  const streamTarget = { slotId: 'farm-3', platform: 'kick' };
  const viewer = find('[data-stream-card="farm-3"] [data-stream-platform="kick"] [data-stream-action="viewer"]');
  preview.replayState({ ...structuredClone(snapshot), notificationTarget: streamTarget });
  expect(document.activeElement === viewer && viewer.getBoundingClientRect().bottom <= innerHeight + 1 &&
    !find('#streams-panel').hidden, 'Stream alert did not reveal the affected account and platform');
  reserve.focus();
  preview.replayState(structuredClone(snapshot));
  expect(document.activeElement === reserve && reserve.value === '275', 'Stream alert discarded a draft or stole focus again');
  click(mainKick + ' [data-stream-action="viewer"]');
  await until(() => !find('#stage-view').hidden && find('#viewport-stage .preview-stage'), 'Stream viewer did not open');
  const failedViewer = await preview.getState();
  failedViewer.streamFarm.viewer.status = 'failed';
  preview.replayState(failedViewer);
  const retryViewer = '#viewport-stage [data-stream-action="viewer"]';
  expect(find(retryViewer)?.textContent === 'Retry' && find(retryViewer).dataset.platform === 'kick' &&
    find(retryViewer).dataset.slotId === 'main', 'Missing account-specific viewer retry');
  click(retryViewer);
  await until(() => find('#viewport-stage .preview-stage'), 'Viewer retry failed');
  click('[data-stream-action="close-viewer"]');
  await until(() => !find('#streams-panel').hidden, 'Stream viewer back button did not return to Streams');
  expect(document.activeElement === find(mainKick + ' [data-stream-action="viewer"]'), 'Viewer did not restore focus');
  expect(find(mainTwitch + ' details').open, 'Returning from sign-in collapsed channel details');
  // Only commit the edited field. An invalid or rejected reserve must never
  // become a zero reserve as a side effect of the next priority/cap change.
  const field = key => mainTwitch + ' [data-stream-option="' + key + '"]';
  const settleEdit = () => new Promise(resolve => setTimeout(resolve, 0));
  const farmState = async () => (await preview.getState()).streamFarm;
  const twitchPrefs = async () => (await farmState()).accounts.main.twitch.prefs;
  const limit = '#streams-max-total';
  const originalGlobal = preview.setStreamFarmGlobal;
  const changed = [];
  try {
    await preview.setStreamFarmOptions('farm-1', 'kick', { enabled: true });
    change(limit, '4');
    await settleEdit();
    expect((await farmState()).openStreams === 4, 'Global cap not shared');
    change(limit, '0');
    change(field('concurrencyCap'), '1');
    await settleEdit();
    expect((await farmState()).accounts.main.twitch.streams.length === 1, 'Lite cap ignored');
    change(field('maxStreams'), '1');
    await settleEdit();
    change(field('concurrencyCap'), '0');
    await settleEdit();
    expect((await farmState()).accounts.main.twitch.streams.length === 1, 'Account cap ignored');
    preview.setStreamFarmOptions = async (id, platform, options) => {
      changed.push({ id, platform, options });
      if (options.reservePoints === 800) throw new Error('Rejected reserve');
      return originalOptions.call(preview, id, platform, options);
    };
    change(field('reservePoints'), '400');
    await settleEdit();
    for (const invalid of ['', '-1', '2.5', '10000001', '800']) {
      find(field('reservePoints')).focus();
      change(field('reservePoints'), invalid);
      await settleEdit();
      if (find(field('reservePoints')).value !== '400') farmIssues.push('reserve rollback ' + JSON.stringify(invalid));
    }
    const up = find(mainTwitch + ' [data-bonus="captura"][data-stream-action="bonus-up"]');
    up.focus();
    up.click();
    await settleEdit();
    if (document.activeElement?.dataset.streamBonus !== 'captura') farmIssues.push('priority focus');
    if ((await twitchPrefs()).bonuses.join() !== 'captura,xp,shiny') farmIssues.push('priority save');
    const shiny = mainTwitch + ' [data-stream-bonus="shiny"]';
    find(shiny).focus();
    click(shiny);
    await settleEdit();
    if (document.activeElement !== find(shiny) || (await twitchPrefs()).bonuses.includes('shiny')) farmIssues.push('bonus checkbox');
    if ((await twitchPrefs()).reservePoints !== 400) farmIssues.push('reserve overwritten');
    if (changed.length !== 4 || changed.some(({ id, platform, options }) =>
      id !== 'main' || platform !== 'twitch' || Object.keys(options).length !== 1)) farmIssues.push('unexpected preference writes');
    const globalSave = Promise.withResolvers();
    preview.setStreamFarmGlobal = () => globalSave.promise;
    find(limit).focus();
    change(limit, '8');
    find(field('maxStreams')).focus();
    await originalOptions.call(preview, 'farm-1', 'kick', { concurrencyCap: 1 });
    if (find(limit).value !== '8') farmIssues.push('global limit lost during save');
    find(limit).focus();
    globalSave.reject(new Error('Rejected limit'));
    await settleEdit();
    if (find(limit).value !== '0') farmIssues.push('global limit rollback');
  } finally {
    preview.setStreamFarmOptions = originalOptions;
    preview.setStreamFarmGlobal = originalGlobal;
    await preview.setStreamFarmOptions('main', 'twitch', streams.twitch.prefs);
    await preview.setStreamFarmOptions('farm-1', 'kick', { enabled: false, concurrencyCap: 2 });
    await preview.setStreamFarmGlobal({ maxTotalStreams: 12 });
  }
  expect(!farmIssues.length, 'Farm edits failed — ' + farmIssues.join(', '));
  click(mainTwitch + ' summary');
  find('#open-about').focus();
  click('#open-about');
  await until(() => find('#about-dialog').open, 'About dialog failed');
  find('#about-dialog').dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 0, clientY: 0 }));
  expect(!find('#about-dialog').open && document.activeElement === find('#open-about'), 'About backdrop lost focus');
  click('#open-about');
  await until(() => find('#about-dialog').open, 'About dialog failed to reopen');
  click('#close-about');
  click('#topbar-nav [data-view="dashboard"]');
  await until(() => !find('#dashboard-panel').hidden, 'Dashboard did not reopen');
  click('#open-resource-monitor');
  await until(() => find('#resource-monitor-dialog').open, 'Resource Monitor did not open');
  await until(
    () => all('#rm-processes-body tr').length >= 4 && all('#rm-storage-body tr').length === 4,
    'Resource Monitor tables did not populate',
  );
  click('#rm-trim-btn');
  await until(() => !find('#rm-trim-btn').disabled, 'Trim RAM button stayed disabled');
  expect(!find('#rm-feedback').hidden && find('#rm-feedback').textContent.includes('MB'), 'Trim result hidden behind dialog');
  const monitor = find('#resource-monitor-dialog');
  const rect = monitor.getBoundingClientRect();
  monitor.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 5, clientY: rect.top + 10 }));
  expect(monitor.open, 'Clicking inside the dialog padding dismissed it');
  monitor.scrollTop = monitor.scrollHeight;
  expect(find('#rm-close-btn').getBoundingClientRect().top >= monitor.getBoundingClientRect().top,
    'Close button scrolled away');
  click('#rm-clear-caches-btn');
  await until(() => !find('#rm-clear-caches-btn').disabled && find('#rm-storage-total').textContent.includes('Cache: 0 B'),
    'Preview cache clear did not refresh storage');
  expect(find('#rm-feedback').textContent.includes('logins'), 'Missing cache feedback');
  click('#rm-close-btn');
  await until(() => !find('#resource-monitor-dialog').open, 'Resource Monitor did not close');
  click('#open-command-palette');
  await until(() => find('#command-palette').open, 'Command Palette did not open');
  await until(() => all('#command-palette-list .cp-item').length > 0, 'Command Palette had no commands');
  const cpInput = find('#command-palette-input');
  const commandKey = (key, isComposing = false) => cpInput.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing }));
  input('#command-palette-input', 'never-matches-9421');
  expect(!find('#command-palette-empty').hidden && !cpInput.hasAttribute('aria-activedescendant'), 'Stale palette selection');
  commandKey('Enter');
  expect(find('#command-palette').open, 'Empty query executed a command');
  input('#command-palette-input', 'settings');
  commandKey('Enter', true);
  commandKey('Escape', true);
  expect(find('#command-palette').open && document.activeElement === cpInput, 'Composition executed a command or closed the palette');
  input('#command-palette-input', '');
  commandKey('End');
  expect(find('#command-palette-list li:last-child').id === cpInput.getAttribute('aria-activedescendant'),
    'End did not select the last result');
  input('#command-palette-input', 'a');
  expect(find('#command-palette-list').scrollTop === 0, 'Search selected an offscreen command');
  input('#command-palette-input', '');
  commandKey('End');
  commandKey('Home');
  expect(find('#command-palette-list li:first-child').id === cpInput.getAttribute('aria-activedescendant'),
    'Home did not select the first result');
  cpInput.value = 'settings';
  cpInput.dispatchEvent(new Event('input', { bubbles: true }));
  await until(
    () => all('#command-palette-list .cp-item').length > 0 && find('[data-command-id="view-settings"]'),
    'Command Palette filter did not match view-settings',
  );
  click('[data-command-id="view-settings"]');
  await until(() => !find('#command-palette').open && !find('#settings-panel').hidden, 'Command Palette selection failed');
  click('#open-command-palette');
  await until(() => find('#command-palette').open, 'Command Palette did not reopen for Market');
  cpInput.value = 'market';
  cpInput.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => find('[data-command-id="view-market"]'), 'Command Palette did not match view-market');
  click('[data-command-id="view-market"]');
  await until(() => !find('#command-palette').open && !find('#market-panel').hidden, 'Command Palette Market navigation failed');
  click('#topbar-nav [data-view="dashboard"]');
  await until(() => !find('#dashboard-panel').hidden, 'Dashboard did not reopen after Command Palette');
  return marketBenchmark;
}

async function checkScout() {
  const client = window.fieldStationPreview;
  const find = selector => document.querySelector(selector);
  const click = selector => { find(selector).focus(); find(selector).click(); };
  const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const expect = (ok, message) => { if (!ok) throw new Error(message); };
  const deadline = Date.now() + 5000;
  while (!find('.account-card')) {
    expect(Date.now() < deadline, 'Scout fixture did not initialize');
    await settle();
  }
  await client.startAllSlots();
  await client.setViewMode('main');
  const { getPokemonList, evaluateScout } = client;
  let attempts = 0;
  client.getPokemonList = async id => {
    if (id === 'main' && ++attempts === 1) throw new Error('Test list offline');
    const result = await getPokemonList(id);
    result.pokemonList.push({ id: 700, name: 'Summit', level: 23 });
    return result;
  };
  click('#toggle-scout-drawer');
  await settle();
  expect(find('#scout-retry-btn') && find('#scout-results-body').textContent.includes('Test list offline'),
    'Partner list failure, attempts ' + attempts + ': ' + find('#scout-results-body').innerText.slice(0, 100));
  await client.setViewMode('main');
  expect(attempts === 1 && find('#scout-retry-btn'), 'Unrelated state retried a failed list');
  click('#scout-retry-btn');
  await settle();
  // The earlier controls test persists the Bounty Board.
  click('[data-scout-mode="xp"]');
  await settle();
  expect(attempts === 2 && find('.scout-route-card'), 'Scout retry failed');
  const select = find('#scout-pokemon-select');
  select.value = '700';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  let finish;
  client.evaluateScout = args => args.slotId === 'main'
    ? new Promise(resolve => { finish = resolve; }) : evaluateScout(args);
  click('[data-scout-mode="gold"]');
  expect(!find('.scout-route-card') && find('#scout-results-body .spinner'), 'Old routes visible after changing ranking');
  click('[data-scout-slot="farm-1"]');
  await settle();
  finish({ ready: false, reason: 'not-started' });
  await settle();
  expect(find('.scout-route-card') && select.value === '', 'Late Main reply or partner reached Farm 1');
  client.evaluateScout = evaluateScout;
  click('[data-scout-slot="main"]');
  await settle();
  expect(select.value === '700', 'Lost Main partner selection');
  click('#scout-context');
  expect(document.activeElement === select && find('#scout-drawer').scrollTop === 0, 'Lost the Scout controls');
  let filter;
  client.evaluateScout = args => { filter = args.accessibleOnly; return evaluateScout(args); };
  const accessible = find('#scout-accessible-only');
  const wasChecked = accessible.checked;
  click('#scout-accessible-only');
  await settle();
  expect(filter === !wasChecked, 'Wrong Scout accessibility filter');
  click('#scout-accessible-only');
  await settle();
  click('[data-scout-region="johto"]');
  await settle();
  expect(document.activeElement === find('[data-scout-region="johto"]'), 'Region change lost focus');
  click('[data-scout-region=""]');
  for (const reason of ['catalog-loading', 'no-pokemon', 'waiting-game', 'empty']) {
    client.evaluateScout = async () => ({ ready: reason === 'empty', reason, report: { routes: [] } });
    click('#scout-refresh');
    await settle();
    expect(find('.scout-empty h3') && !find('.scout-route-card'), 'Missing Scout state ' + reason);
  }
  click('#scout-close');
  expect(document.activeElement === find('#toggle-scout-drawer'), 'Scout lost its trigger');
}

async function checkCompactGrid() {
  const preview = window.fieldStationPreview;
  const language = document.getElementById('language');
  const original = language.value;
  const { config } = await preview.getState();
  config.accounts[1].name = 'Northern Highlands Farm';
  await preview.saveConfig({ accounts: config.accounts });
  await preview.slotAction('farm-3', 'hibernate');
  await preview.setViewMode('grid');
  const bar = document.getElementById('grid-subbar');
  for (const locale of ['en', 'es', 'it', 'pt-BR']) {
    language.value = locale;
    language.dispatchEvent(new Event('change', { bubbles: true }));
    if (innerWidth >= 1280 && innerHeight >= 800) {
      await preview.setViewMode('dashboard');
      const panel = document.getElementById('dashboard-panel');
      panel.querySelectorAll('.account-session-summary').forEach(el => { el.open = false; });
      panel.scrollTop = 0;
      await new Promise(resolve => requestAnimationFrame(resolve));
      const rows = panel.querySelectorAll('.account-card');
      if (rows.length !== 4 || rows[3].getBoundingClientRect().bottom > panel.getBoundingClientRect().bottom + 1) {
        throw new Error('Dashboard does not fit four collapsed accounts in ' + locale);
      }
      await preview.setViewMode('grid');
    }
    // These are CSS fallback regions. A real desktop is still needed for
    // window-manager decorations, native hit testing and physical dragging.
    const header = document.querySelector('.topbar');
    const state = await preview.getState();
    for (const platform of ['darwin', 'linux', 'win32']) {
      preview.replayState({ ...state, platform, update: { status: 'available', version: 'fixture' } });
      const mac = platform === 'darwin';
      const context = [platform, locale, innerWidth].join(' ');
      const style = getComputedStyle(language);
      const label = document.createElement('span');
      label.style.cssText = 'position:fixed;visibility:hidden;white-space:pre';
      label.style.font = style.font;
      label.textContent = language.selectedOptions[0].textContent;
      document.body.append(label);
      const required = label.getBoundingClientRect().width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      label.remove();
      if (language.clientWidth + 1 < required) {
        throw new Error('Clipped language name on ' + context + ' (' + language.clientWidth + ' of ' + required + ')');
      }
      const shortcut = document.getElementById('topbar-palette-kbd').textContent;
      const brand = document.getElementById('brand-home');
      if (mac && (brand.getBoundingClientRect().top < 34 || brand.contains(document.elementFromPoint(20, 20)))) {
        throw new Error('Home button overlaps the window controls on ' + context);
      }
      if (getComputedStyle(header).webkitAppRegion !== 'drag' || document.documentElement.dataset.platform !== platform ||
          !shortcut.includes(mac ? '⌘' : 'Ctrl')) {
        throw new Error('Missing drag area, brand inset or shortcut on ' + context);
      }
      const right = innerWidth - (mac ? 0 : 140);
      for (const control of header.querySelectorAll('button, select')) {
        const r = control.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (getComputedStyle(control).webkitAppRegion !== 'no-drag' || r.width < 18 || r.right > right ||
            !control.contains(hit)) throw new Error('Blocked title bar control ' + control.id + ' on ' + context);
      }
      const rail = document.getElementById('topbar-nav');
      if (rail.scrollHeight > rail.clientHeight + 1 || document.getElementById('update-pill').hidden) {
        throw new Error('Update indicator displaced account shortcuts on ' + context);
      }
    }
    preview.replayState(state);
    let firstHeight;
    for (const gridLayout of ['2x2', '1x2', 'focus']) {
      await preview.setGridLayout({ gridLayout, gridFocusSlot: 'farm-1', gridPairSlots: ['farm-1', 'farm-3'] });
      await new Promise(resolve => requestAnimationFrame(resolve));
      firstHeight ??= bar.clientHeight;
      if (document.documentElement.lang !== locale || !firstHeight || bar.clientHeight !== firstHeight ||
          bar.scrollHeight > bar.clientHeight + 1 || bar.scrollWidth > bar.clientWidth + 1) {
        throw new Error('Unstable Grid toolbar at ' + innerWidth + ' for ' + locale + ' ' + gridLayout);
      }
      const cell = document.querySelector('[data-stage-slot="farm-3"]');
      const start = cell.querySelector('[data-slot-action="start"]').getBoundingClientRect();
      const box = cell.getBoundingClientRect();
      if (!start.height || start.bottom > box.bottom + 1 || start.top < box.top - 1) {
        throw new Error('Grid Start button clipped in ' + locale + ' ' + gridLayout);
      }
      if (gridLayout === 'focus') {
        const state = await preview.getState();
        Object.assign(state.slots['farm-3'], { status: 'failed', recovering: true });
        preview.replayState(state);
        const reload = document.querySelector('[data-stage-slot="farm-3"] [data-slot-action="reload"]').getBoundingClientRect();
        if (!reload.height || reload.bottom > box.bottom + 1 || reload.top < box.top - 1) {
          throw new Error('Grid Reload button clipped in ' + locale + ' ' + innerWidth);
        }
      }
    }
  }
  language.value = original;
  language.dispatchEvent(new Event('change', { bubbles: true }));
  await preview.setViewMode('dashboard');
}

async function checkNarrowLayout(targetWidth) {
  const expires = Date.now() + 4000;
  while (Math.abs(innerWidth - targetWidth) > 2 && Date.now() < expires) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  if (Math.abs(innerWidth - targetWidth) > 2) {
    throw new Error(`Window did not resize (expected ${targetWidth}, got ${innerWidth})`);
  }
  const panel = document.querySelector('#dashboard-panel');
  const bounds = panel.getBoundingClientRect();
  const rail = document.getElementById('topbar-nav');
  if (rail.scrollWidth > rail.clientWidth + 1 || rail.scrollHeight > rail.clientHeight + 1) {
    throw new Error('Navigation clipped at ' + innerWidth);
  }
  const preview = window.fieldStationPreview;
  const current = await preview.getState();
  const language = document.getElementById('language');
  const originalLocale = language.value;
  for (const locale of ['es', 'it', 'pt-BR', 'en']) {
    language.value = locale;
    language.dispatchEvent(new Event('change', { bubbles: true }));
    const mixed = structuredClone(current);
    mixed.streamSummary.hasError = true;
    mixed.streamSummary.accounts['farm-1'].kick = { enabled: true, hasError: true, status: 'signed-out' };
    preview.replayState({ ...mixed, update: { status: 'available', version: '0.5.0' } });
    const warning = document.querySelector('#streams-nav-dot.failed');
    const tab = warning?.parentElement;
    if (!tab?.title.includes('Kick') || tab.ariaLabel !== tab.title || warning.getBoundingClientRect().width < 10 ||
        warning.getBoundingClientRect().right > tab.getBoundingClientRect().right + 1) {
      throw new Error('Missing Stream Farm warning at ' + innerWidth + ' in ' + locale);
    }
    const pill = document.getElementById('update-pill');
    if (pill.hidden || !pill.getAttribute('aria-label')?.includes('0.5.0') ||
        rail.scrollWidth > rail.clientWidth + 1 || rail.scrollHeight > rail.clientHeight + 1 ||
        pill.getBoundingClientRect().right > innerWidth + 1 || pill.getBoundingClientRect().bottom > innerHeight + 1) {
      throw new Error('Update pill clipped navigation at ' + innerWidth + ' in ' + locale +
        ' by ' + (rail.scrollWidth - rail.clientWidth) + ' × ' + (rail.scrollHeight - rail.clientHeight));
    }
  }
  language.value = originalLocale;
  language.dispatchEvent(new Event('change', { bubbles: true }));
  preview.replayState(current);
  if (document.documentElement.scrollWidth > innerWidth || panel.scrollWidth > panel.clientWidth + 1) {
    throw new Error('Horizontal overflow at ' + innerWidth);
  }
  for (const card of panel.querySelectorAll('.account-card')) {
    const box = card.getBoundingClientRect();
    if (box.left < bounds.left || box.right > bounds.right + 1) throw new Error('Roster extends beyond viewport');
  }
  const scout = document.querySelector('#scout-drawer');
  document.querySelector('#toggle-scout-drawer').click();
  const drawer = scout.getBoundingClientRect();
  if (scout.hidden || drawer.right > innerWidth + 1 || drawer.left < 0) throw new Error('Drawer clipped');
  document.querySelector('#scout-close').click();
  document.querySelector('#topbar-nav [data-view="streams"]').click();
  const streamsPanel = document.querySelector('#streams-panel');
  const streamsWait = Date.now() + 2000;
  while (streamsPanel.hidden && Date.now() < streamsWait) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (streamsPanel.hidden) throw new Error('Streams panel did not open in narrow layout');
  streamsPanel.querySelector('.stream-options').open = true;
  await new Promise(resolve => setTimeout(resolve, 50));
  const options = streamsPanel.querySelector('.stream-options-body');
  if (!options.childElementCount || options.scrollWidth > options.clientWidth + 1) {
    throw new Error('Stream options clipped at ' + innerWidth);
  }
  if (document.documentElement.scrollWidth > innerWidth || streamsPanel.scrollWidth > streamsPanel.clientWidth + 1) {
    throw new Error('Streams panel horizontal overflow at ' + innerWidth);
  }
  for (const [view, panelId] of [['market', '#market-panel'], ['automation', '#automation-panel'], ['settings', '#settings-panel']]) {
    document.querySelector(`#topbar-nav [data-view="${view}"]`).click();
    const targetPanel = document.querySelector(panelId);
    const waitUntil = Date.now() + 2000;
    while (targetPanel.hidden && Date.now() < waitUntil) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (targetPanel.hidden) throw new Error(`${view} panel did not open in narrow layout`);
    await new Promise(resolve => setTimeout(resolve, 60));
    if (document.documentElement.scrollWidth > innerWidth || targetPanel.scrollWidth > targetPanel.clientWidth + 1) {
      throw new Error(`${view} panel horizontal overflow at ` + innerWidth);
    }
  }
  document.querySelector('#topbar-nav [data-view="dashboard"]').click();
  const dashWait = Date.now() + 2000;
  while (panel.hidden && Date.now() < dashWait) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (panel.hidden) throw new Error('Dashboard did not reopen after narrow streams check');
}

app.whenReady().then(async () => {
  let server;
  try {
    const preview = await startPreview();
    server = preview.server;
    const origin = new URL(preview.url).origin;
    const unexpected = [];
    const errors = [];
    const images = new Set();
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const resource = new URL(request.url);
      const allowed = resource.origin === origin;
      if (!allowed) unexpected.push(request.url);
      if (allowed && request.resourceType === 'image') images.add(path.posix.basename(resource.pathname));
      done({ cancel: !allowed });
    });
    const win = new BrowserWindow({
      show: process.platform === 'linux',
      frame: false,
      width: 1360,
      height: 860,
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        // A hidden native window on Windows only delivers scroll events about once
        // per second. Keep an active compositor without displaying the test window.
        offscreen: process.platform === 'win32',
      },
    });
    win.webContents.on('console-message', event => {
      if (event.level === 'error') errors.push(event.message);
    });
    await win.loadURL(preview.url);
    const marketBenchmark = await win.webContents.executeJavaScript('(' + checkControls.toString() + ')()');
    for (const [width, height] of [[1280, 800], [960, 620], [960, 740], [390, 740]]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        win.setContentSize(width, height);
        win.setBounds({ width, height });
        const deadline = Date.now() + 1500;
        let resized = false;
        while (Date.now() < deadline) {
          const [innerW, innerH] = await win.webContents.executeJavaScript('[innerWidth, innerHeight]');
          if (Math.abs(innerW - width) <= 2 && Math.abs(innerH - height) <= 2) {
            resized = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        if (resized) break;
      }
      if (height === 620 || height === 800) await win.webContents.executeJavaScript('(' + checkCompactGrid.toString() + ')()');
      else await win.webContents.executeJavaScript('(' + checkNarrowLayout.toString() + ')(' + width + ')');
    }
    await win.loadURL(preview.url);
    await win.webContents.executeJavaScript('(' + checkScout.toString() + ')()');
    // Seed the keys written by the pre-rebrand dashboard and reopen the same page.
    await win.webContents.executeJavaScript(`
      localStorage.setItem('pokeidle-client-locale', 'es');
      localStorage.setItem('pokeidle-client-scout-prefs', JSON.stringify({ mode: 'gold' }));
      localStorage.setItem('pokeidle-client-automation-prefs', JSON.stringify({
        selectedSlot: 'farm-2', accounts: { 'farm-2': { refillPotions: true } }
      }));
    `);
    await win.loadURL(preview.url);
    await win.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 5000;
      while (!document.querySelector('.account-card')) {
        if (Date.now() > deadline) throw new Error('Dashboard did not reopen');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (document.documentElement.lang !== 'es') throw new Error('Lost the saved language');
      document.querySelector('[data-view="automation"]').click();
      while (document.getElementById('automation-panel').hidden) {
        if (Date.now() > deadline) throw new Error('Automation did not open');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (document.getElementById('automation-account').value !== 'farm-2' ||
          !document.querySelector('[data-automation-option="refillPotions"]').checked) {
        throw new Error('Lost the saved automation preferences');
      }
      document.getElementById('toggle-scout-drawer').click();
      if (!document.querySelector('[data-scout-mode="gold"]').classList.contains('active')) {
        throw new Error('Lost the saved Scout ranking');
      }
    })()`);
    assert.deepEqual(unexpected, [], 'The preview requested a resource outside the local preview');
    assert.deepEqual(errors, [], 'Renderer console errors');
    for (const name of ['station', 'lookout', 'field-station', 'main', 'farm-1', 'farm-2', 'farm-3']) {
      assert.ok(images.has(name + '.png'), 'Missing original artwork request: ' + name);
    }
    console.log('PREVIEW_REPORT:' + JSON.stringify({ ok: true, marketBenchmark }));
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error.message);
    app.exit(1);
  } finally {
    server?.close();
  }
});
