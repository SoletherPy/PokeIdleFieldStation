'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain, session } = require('electron');
const { ACCOUNT_IDS } = require('../electron/config-store');

// Instrument the test child before main.js registers its production handlers.
// Count requests without retaining their payloads or changing the replies.
function install() {
  const reads = { 'client:get-diagnostics': 0, 'client:get-storage-usage': 0 };
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (name, fn) => register(name, !Object.hasOwn(reads, name) ? fn : (...args) => {
    reads[name]++;
    return fn(...args);
  });
  return async ({ win, evaluate, until, click, switchView, xp, count }) => {
    ipcMain.handle = register;
    const shell = win.webContents;
    const slots = () => evaluate('pokeidleClient.getState().then(state => state.slots)');
    const action = (id, name) => evaluate('pokeidleClient.slotAction(' + JSON.stringify(id) + ',' +
      JSON.stringify(name) + ').then(() => true)');
    const listeners = () => [win, shell, ipcMain].map(emitter =>
      Object.fromEntries(emitter.eventNames().filter(name => typeof name === 'string').map(name => [name, emitter.listenerCount(name)])));
    await switchView('main');
    await until(() => win.contentView.children.length === 1, 'attached Main');
    const game = win.contentView.children[0].webContents;
    assert.equal(game.session, session.fromPartition('persist:pokeidle-main'));
    const first = await slots();
    const navigation = game.navigationHistory;
    const original = game.getURL();
    assert.match(original, /^http:\/\/127\.0\.0\.1:\d+\/app$/);
    await game.executeJavaScript("history.pushState({}, '', '#map')");
    assert.ok(navigation.canGoBack());
    navigation.goBack();
    await until(() => game.getURL() === original, 'same-document back');
    navigation.goForward();
    await until(() => game.getURL() === original + '#map', 'same-document forward');
    const same = (await slots()).main;
    assert.equal(same.welcomeRevision, first.main.welcomeRevision);
    assert.equal(same.sessionSummary.startedAt, first.main.sessionSummary.startedAt);
    let revision = same.welcomeRevision;
    for (const [step, url] of [['load', original + '?second'], ['back', original + '#map'], ['forward', original + '?second']]) {
      if (step === 'load') await game.loadURL(url);
      else if (step === 'back') navigation.goBack();
      else navigation.goForward();
      await until(async () => {
        if (game.getURL() !== url || game.isLoading()) return false;
        const main = (await slots()).main;
        return main.connected && main.welcomeRevision > revision && main.trainerXp > 0;
      }, 'new document ' + step);
      revision = (await slots()).main.welcomeRevision;
    }
    const after = await slots();
    for (const id of ACCOUNT_IDS.slice(1)) {
      assert.equal(after[id].welcomeRevision, first[id].welcomeRevision);
      assert.ok(after[id].trainerXp > first[id].trainerXp);
    }
    console.log('PASS  Back and forward within and across game documents kept three peers running');
    await switchView('dashboard');
    const open = async () => {
      await click('#open-resource-monitor');
      await until(() => evaluate('!!document.querySelector("dialog[open] #rm-processes-body tr") && !!document.querySelector("#rm-storage-body tr")'),
        'monitor loaded');
    };
    const diagnostics = () => reads['client:get-diagnostics'];
    const disk = () => reads['client:get-storage-usage'];
    const baseline = listeners();
    for (let round = 1; round <= 3; round++) {
      const start = await xp();
      const before = diagnostics();
      const storage = disk();
      await open();
      assert.equal(diagnostics(), before + 1);
      assert.equal(disk(), storage + 1);
      shell.setBackgroundThrottling(true);
      win.minimize();
      await until(() => win.isMinimized() && evaluate('document.hidden'), 'hidden monitor');
      await delay(3300);
      assert.equal(diagnostics(), before + 1, 'polled diagnostics during minimize');
      assert.equal(disk(), storage + 1);
      win.restore();
      shell.setBackgroundThrottling(false);
      await until(() => !win.isMinimized() && diagnostics() > before + 1, 'fresh sample after restore');
      await delay(3300);
      assert.equal(diagnostics(), before + 3, 'expected one immediate and one periodic reading after restore');
      assert.equal(disk(), storage + 1, 'unrequested storage scan');
      await click('#rm-close-btn');
      await until(() => evaluate('!document.querySelector("dialog[open]")'), 'closed monitor');
      await delay(3200);
      assert.equal(diagnostics(), before + 3, 'diagnostics kept polling after close');
      const ticks = (await xp()).map((value, i) => value - start[i]);
      assert.ok(ticks.every(n => n > 0));
      assert.equal(count(), 5);
      const id = ACCOUNT_IDS[round];
      await action(id, 'hibernate');
      await until(() => count() === 4, 'one renderer retired');
      await action(id, 'start');
      await until(async () => count() === 5 && (await xp()).every(Number.isFinite), 'four connected again');
      assert.deepEqual(listeners(), baseline, 'native listeners after cycle ' + round);
      console.log('BACKGROUND:' + JSON.stringify({ round, ticks, reads, restarted: id }));
    }
    await open();
    shell.setBackgroundThrottling(true);
    win.minimize();
    await until(() => win.isMinimized() && evaluate('document.hidden'), 'minimized before quit');
    assert.equal(count(), 5);
    console.log('PASS  Quitting with an open monitor and four active games');
  };
}

module.exports = { install };
