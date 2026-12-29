'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createNotificationManager } = require('../electron/notifications');

function setup(pending) {
  const calls = [];
  class Toast extends EventEmitter {
    static isSupported() { return true; }
    static handleActivation(callback) {
      this.receive = callback;
      if (pending) callback(pending);
    }
    constructor(options) {
      super();
      this.options = options;
    }
    show() { Toast.latest = this; }
  }
  const manager = createNotificationManager({
    Notification: Toast,
    configGetter: () => ({ notifications: { enabled: true, streamAlert: true, shinyCatch: true } }),
    onActivate: target => calls.push(target),
  });
  manager.registerWindowsActivation(['main', 'farm-1', 'farm-2', 'farm-3']);
  return { manager, Toast, calls };
}

function delivered(toast) {
  const launch = toast.options.toastXml.match(/launch="([^"]+)"/)[1].replaceAll('&amp;', '&');
  assert.equal(new URLSearchParams(launch).get('tag'), toast.options.id);
  return { type: 'click', arguments: launch };
}

test('Windows capture notification routes from history once after the banner closes', () => {
  const { manager, Toast, calls } = setup();
  assert.ok(manager.notify({
    category: 'shinyCatch', slotId: 'farm-1', title: 'Shiny <Cobalt> & friends',
    body: 'Farm "One"\x00</text> 🦊', silent: true,
  }));
  const toast = Toast.latest;
  assert.match(toast.options.toastXml, /Shiny &lt;Cobalt&gt; &amp; friends/);
  assert.match(toast.options.toastXml, /Farm &quot;One&quot;&lt;\/text&gt; 🦊/);
  assert.match(toast.options.toastXml, /<audio silent="true"\/>/);
  toast.emit('close');
  assert.deepEqual(calls, []);
  Toast.receive(delivered(toast));
  toast.emit('click');
  assert.deepEqual(calls, [{ viewMode: 'farm-1', slotId: 'farm-1' }]);
});

test('Windows activation can restore a stream on launch without a live notification', () => {
  const { manager, Toast, calls } = setup();
  const destination = { viewMode: 'streams', slotId: 'farm-3', platform: 'kick' };
  manager.notify({ ...destination, category: 'streamAlert', title: 'Stream' });
  const click = delivered(Toast.latest);
  Toast.latest.emit('click');
  Toast.receive(click);
  assert.deepEqual(calls, [destination]);
  assert.deepEqual(setup(click).calls, [destination]);
});

test('Windows startup ignores empty activations between two distinct saved alerts', () => {
  const { manager } = setup();
  const stream = { viewMode: 'streams', slotId: 'farm-3', platform: 'twitch' };
  const restock = { viewMode: 'automation', slotId: 'farm-2' };
  const first = delivered(manager.createNotice({ title: 'Stream' }, stream));
  const second = delivered(manager.createNotice({ title: 'Restock' }, restock));
  for (const [a, b, expected] of [[first, second, [stream, restock]], [second, first, [restock, stream]]]) {
    const { Toast, calls } = setup(a);
    Toast.receive({ type: 'click', arguments: '' });
    Toast.receive(b);
    Toast.receive(a);
    assert.deepEqual(calls, expected);
  }
});

test('Windows notifications allow only defined destinations and ignore unrelated activations', () => {
  const { manager, Toast, calls } = setup();
  for (const target of [
    { viewMode: 'dashboard', slotId: null }, { viewMode: 'settings', slotId: null },
    { viewMode: 'main', slotId: 'main' }, { viewMode: 'automation', slotId: 'farm-2' },
    { viewMode: 'streams', slotId: 'farm-1', platform: 'twitch' },
  ]) {
    const click = delivered(manager.createNotice({ title: 'Test' }, target));
    const before = calls.length;
    Toast.receive({ ...click, type: 'reply' });
    Toast.receive({ type: 'click', arguments: 'type=click&tag=other&station=settings' });
    for (const bad of ['station=install', 'station=farm-2&slot=farm-3', 'station=automation&slot=x',
      'station=streams&slot=main&platform=unknown', 'station=settings&slot=main']) {
      Toast.receive({ type: 'click', arguments: click.arguments.split('&station=')[0] + '&' + bad });
    }
    assert.equal(calls.length, before);
    Toast.receive(click);
    assert.deepEqual(calls.at(-1), target);
  }
});
