'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, startSlot, sendPacket } = require('./session-harness.cjs');

const { invoke, notices } = harness;

test('capture alerts follow the selected language and use the exact account and species', async () => {
  await new Promise(resolve => setImmediate(resolve));
  const { names, bundles } = await invoke('client:get-locales');
  const { accounts } = (await invoke('client:get-state')).config;
  accounts[1].name = 'South $& Ridge';
  await invoke('client:save-config', { accounts, notifications: { enabled: true, shinyCatch: true } });
  for (const [i, code] of Object.keys(names).entries()) {
    const { id } = accounts[i];
    const bundle = bundles[code];
    const account = i === 1 ? accounts[i].name : i ? bundle['account.defaultFarm'].replace('{number}', i)
      : bundle['account.defaultMain'];
    await invoke('client:set-locale', code);
    const wc = await startSlot(id);
    sendPacket(wc, id, { t: 'welcome', estado: { level: 8, xp: 0, pokemons: [] } });
    const count = notices.length;
    const species = i % 2 ? 'Cobalt' : '#7';
    const event = { k: 'capturado', shiny: true, speciesId: 7, name: i % 2 ? species : null };
    for (let j = 0; j < 2; j++) sendPacket(wc, id, { t: 'batalha', ev: [event] });
    assert.equal(notices.length, count + 1);
    const notice = notices.at(-1);
    assert.equal(notice.options.title, bundle['notification.captureTitle'].replace('{species}', species));
    assert.equal(notice.options.body, bundle['notification.captureBody'].replace('{account}', () => account)
      .replace('{species}', species));
    notice.click();
    assert.equal((await invoke('client:get-state')).viewMode, id);
    await invoke('client:slot-action', { slotId: id, action: 'hibernate' });
  }
});

test('a repeated crash alert identifies the failed account and targets it even over the same tab', async () => {
  await new Promise(resolve => setImmediate(resolve));
  await invoke('client:get-state');
  const { bundles: { es } } = await invoke('client:get-locales');
  await invoke('client:set-locale', 'es');
  await invoke('client:save-config', { notifications: { enabled: true, slotCrash: true } });
  const wc = await startSlot('main');
  await invoke('client:set-view-mode', 'main');
  const count = notices.length;
  for (let attempt = 0; attempt < 4; attempt++) {
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: wc.getURL() });
    wc.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 });
  }
  assert.equal(notices.length, count + 1);
  const notice = notices.at(-1);
  const win = harness.windows[0];
  const start = win.webContents.sent.length;
  win.hide();
  notice.click();
  const message = win.webContents.sent.slice(start).find(m => m.channel === 'client:state-changed');
  assert.ok(win.isVisible() && win.isFocused());
  assert.deepEqual(message?.payload.notificationTarget, { slotId: 'main' });
  assert.equal(message.payload.slots.main.status, 'crashed');
  assert.equal((await invoke('client:get-state')).notificationTarget, undefined);
  assert.equal(notice.options.title, es['notification.crashTitle'].replace('{account}', es['account.defaultMain']));
  assert.equal(notice.options.body, es['notification.crashBody'].replace('{reload}', es['stage.restartBtn']));
});

test('RAM Guard alerts use the shell language, measured MB and saved threshold', async t => {
  await new Promise(resolve => setImmediate(resolve));
  const { bundles: { it } } = await invoke('client:get-locales');
  await invoke('client:set-locale', 'it');
  t.mock.method(harness.app, 'getAppMetrics', () => [{ pid: 32, type: 'Browser', memory: { privateBytes: 723 * 1024 } }]);
  const count = notices.length;
  await invoke('client:save-config', { ramGuard: { enabled: true, action: 'notify', thresholdMB: 600 } });
  await invoke('client:get-diagnostics');
  assert.equal(notices.length, count + 1);
  const notice = notices.at(-1);
  assert.equal(notice.options.title, it['notification.memoryTitle']);
  assert.equal(notice.options.body, it['notification.memoryBody'].replace('{total}', '723').replace('{threshold}', '600'));
  notice.click();
  assert.equal((await invoke('client:get-state')).viewMode, 'dashboard');
});

test('downloaded update notice uses the Settings labels and opens Settings', async () => {
  await new Promise(resolve => setImmediate(resolve));
  const { bundles } = await invoke('client:get-locales');
  const pt = bundles['pt-BR'];
  await invoke('client:set-locale', 'pt-BR');
  await invoke('client:save-config', { notifications: { enabled: true, updateReady: true } });
  harness.fakeUpdater.emit('update-downloaded', { version: 'fixture' });
  const notice = notices.at(-1);
  assert.equal(notice.options.title, pt['settings.notifUpdateReady']);
  assert.equal(notice.options.body, pt['update.ready'].replace('{version}', 'fixture'));
  notice.click();
  assert.equal((await invoke('client:get-state')).viewMode, 'settings');
});

test('tray navigation refocuses the selected destination once, including over a dialog', async () => {
  await new Promise(resolve => setImmediate(resolve));
  const win = harness.windows.at(-1);
  const tray = harness.trays[0];
  for (const [index, view] of [[2, 'dashboard'], [3, 'grid']]) {
    await invoke('client:set-view-mode', view);
    await invoke('client:set-overlay-open', true);
    win.hide();
    const start = win.webContents.sent.length;
    tray.menu[index].click();
    assert.ok(win.isVisible() && win.isFocused());
    const messages = win.webContents.sent.slice(start).filter(m => m.channel === 'client:state-changed');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.viewMode, view);
    assert.equal(messages[0].payload.trayNavigation, true);
    assert.equal(messages[0].payload.notificationTarget, undefined);
    await invoke('client:set-overlay-open', false);
    assert.equal((await invoke('client:get-state')).trayNavigation, undefined);
  }
});

test('alerts during window creation restore the latest target once, including after app activation', async () => {
  await new Promise(resolve => setImmediate(resolve));
  await invoke('client:save-config', { notifications: { enabled: true, streamAlert: true } });
  harness.streamAlert('farm-2', 'kick');
  const notice = notices.at(-1);
  const first = harness.windows.at(-1);
  first.destroy();
  notice.click();
  const next = harness.windows.at(-1);
  assert.notEqual(next, first, 'Alert did not recreate the window');
  const read = win => harness.ipc.handle.get('client:get-state')({
    sender: win.webContents, senderFrame: win.webContents.mainFrame,
  });
  const state = await read(next);
  assert.equal(state.viewMode, 'streams');
  assert.deepEqual(state.notificationTarget, { slotId: 'farm-2', platform: 'kick' });
  assert.equal((await read(next)).notificationTarget, undefined);

  next.destroy();
  harness.appEvents.get('activate')();
  const activating = harness.windows.at(-1);
  assert.notEqual(activating, next);
  notice.click();
  harness.streamAlert('farm-3', 'twitch');
  notices.at(-1).click();
  assert.equal(harness.windows.at(-1), activating);
  assert.deepEqual((await read(activating)).notificationTarget, { slotId: 'farm-3', platform: 'twitch' });
  assert.equal((await read(activating)).notificationTarget, undefined);

  activating.destroy();
  notice.click();
  const fromTray = harness.windows.at(-1);
  harness.trays[0].menu[2].click();
  const destination = await read(fromTray);
  assert.equal(destination.viewMode, 'dashboard');
  assert.equal(destination.trayNavigation, true);
  assert.equal(destination.notificationTarget, undefined);
  assert.equal((await read(fromTray)).trayNavigation, undefined);
});
