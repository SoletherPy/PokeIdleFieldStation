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
  click(mainCard + ' [data-slot-action="toggle-mute"]');
  await until(() => find(mainCard + ' [data-slot-action="toggle-mute"]').title.startsWith('Unmute'), 'Mute failed');
  expect(find(mainCard + ' details').open, 'Live render closed the summary');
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
  click('#hibernate-farms-btn');
  await until(() => find('#summary-active-sessions').textContent === '1 / 4', 'Hibernate farms failed');
  click('#topbar-nav [data-view="grid"]');
  await until(() => all('[data-stage-slot]').length === 4, 'Grid did not open');
  click('[data-grid-layout="focus"]');
  await until(() => find('#viewport-stage.layout-focus') && all('[data-stage-slot]').length === 4, 'Focus grid layout failed');
  click('[data-grid-layout="1x2"]');
  await until(() => find('#viewport-stage.layout-1x2') && all('[data-stage-slot]').length === 2, '1x2 grid layout failed');
  click('[data-grid-layout="2x2"]');
  await until(() => find('#viewport-stage.layout-2x2') && all('[data-stage-slot]').length === 4, '2x2 grid restore failed');
  click('[data-grid-focus="farm-2"]');
  await until(() => find('#quick-hibernate').textContent.includes('Farm 2'), 'Grid focus failed');
  click('#quick-hibernate');
  await until(() => find('[data-stage-slot="farm-2"].preview-stage'), 'Could not start the focused farm');
  click('#topbar-nav [data-view="settings"]');
  await until(() => !find('#settings-panel').hidden, 'Settings did not open');
  const nameField = 'input[data-account-name="farm-1"]';
  change(nameField, 'North plot');
  click('#save-settings');
  await until(() => find('[data-slot-label="farm-1"]').textContent === 'North plot', 'Account rename failed');
  click('#reset-settings');
  await until(() => find('#reset-confirm-dialog').open, 'Reset dialog failed');
  click('#cancel-reset-btn');
  expect(find(nameField).value === 'North plot', 'Cancel changed settings');
  click('#reset-settings');
  await until(() => find('#reset-confirm-dialog').open, 'Second reset dialog failed');
  click('#confirm-reset-btn');
  await until(() => find(nameField).value === 'Farm 1', 'Reset did not restore the default account');
  for (const theme of ['midnight', 'pine-contrast', 'amber-dusk', 'lookout']) {
    change('#setting-theme', theme);
    await until(() => document.documentElement.dataset.theme === theme, 'Theme did not switch to ' + theme);
  }
  for (const motion of ['subtle', 'off', 'full']) {
    change('#setting-motion-mode', motion);
    await until(() => document.documentElement.dataset.motion === motion, 'Motion mode did not switch to ' + motion);
  }
  click('#save-settings');
  await until(() => !find('#save-settings').classList.contains('dirty'), 'Settings save after theme/motion restore failed');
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
    await until(() => find(sel).checked === !prev, `Automation toggle ${opt} reverted`);
    click(sel);
    await until(() => find(sel).checked === prev, `Automation reset ${opt} failed`);
  }
  click('#topbar-nav [data-view="streams"]');
  await until(() => !find('#streams-panel').hidden && all('.stream-account').length === 4, 'Streams panel did not open');
  click('[data-stream-action="viewer"]:not([disabled])');
  await until(() => !find('#stage-view').hidden && find('#viewport-stage .preview-stage'), 'Stream viewer did not open');
  click('[data-stream-action="close-viewer"]');
  await until(() => !find('#streams-panel').hidden, 'Stream viewer back button did not return to Streams');
  click('#open-about');
  await until(() => find('#about-dialog').open, 'About dialog failed');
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
  click('#rm-close-btn');
  await until(() => !find('#resource-monitor-dialog').open, 'Resource Monitor did not close');
  click('#open-command-palette');
  await until(() => find('#command-palette').open, 'Command Palette did not open');
  await until(() => all('#command-palette-list .cp-item').length > 0, 'Command Palette had no commands');
  const cpInput = find('#command-palette-input');
  cpInput.value = 'settings';
  cpInput.dispatchEvent(new Event('input', { bubbles: true }));
  await until(
    () => all('#command-palette-list .cp-item').length > 0 && find('[data-command-id="view-settings"]'),
    'Command Palette filter did not match view-settings',
  );
  click('[data-command-id="view-settings"]');
  await until(() => !find('#command-palette').open && !find('#settings-panel').hidden, 'Command Palette selection failed');
  click('#topbar-nav [data-view="dashboard"]');
  await until(() => !find('#dashboard-panel').hidden, 'Dashboard did not reopen after Command Palette');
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
  if (document.documentElement.scrollWidth > innerWidth || streamsPanel.scrollWidth > streamsPanel.clientWidth + 1) {
    throw new Error('Streams panel horizontal overflow at ' + innerWidth);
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
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    win.webContents.on('console-message', event => {
      if (event.level === 'error') errors.push(event.message);
    });
    await win.loadURL(preview.url);
    await win.webContents.executeJavaScript('(' + checkControls.toString() + ')()');
    for (const width of [960, 390]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        win.setContentSize(width, 740);
        win.setBounds({ width, height: 740 });
        const deadline = Date.now() + 1500;
        let resized = false;
        while (Date.now() < deadline) {
          const innerW = await win.webContents.executeJavaScript('window.innerWidth');
          if (Math.abs(innerW - width) <= 2) {
            resized = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        if (resized) break;
      }
      await win.webContents.executeJavaScript('(' + checkNarrowLayout.toString() + ')(' + width + ')');
    }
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
    console.log('PREVIEW_REPORT:' + JSON.stringify({ ok: true }));
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error.message);
    app.exit(1);
  } finally {
    server?.close();
  }
});
