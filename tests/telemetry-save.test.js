'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Use a separate test process. Automation fixtures replace the clock while
// the shared app may have a debounced telemetry save outstanding.
const { harness, quitMockApp, startSlot, sendPacket } = require('./session-harness.cjs');

test('a routine telemetry write finishing after quit cannot overwrite the final snapshot', async (t) => {
  const wc = await startSlot('farm-1');
  const file = path.join(harness.appPaths.get('userData'), 'field-telemetry.json');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const deadline = setTimeout(() => started.reject(new Error('No telemetry write started')), 6000);
  t.after(() => { clearTimeout(deadline); resume.resolve(); });
  const write = fs.promises.writeFile.bind(fs.promises);
  t.mock.method(fs.promises, 'writeFile', async (name, ...args) => {
    await write(name, ...args);
    if (name === file + '.async.tmp') {
      started.resolve();
      await resume.promise;
    }
  });
  const renames = [];
  const rename = fs.promises.rename.bind(fs.promises);
  t.mock.method(fs.promises, 'rename', (...args) => {
    const operation = rename(...args);
    renames.push(operation);
    return operation;
  });
  sendPacket(wc, 'farm-1', { t: 'welcome', estado: { level: 40, pokemons: [] } });
  sendPacket(wc, 'farm-1', { t: 'campo.init', slug: 'first', layout: 'early' });
  await started.promise;
  sendPacket(wc, 'farm-1', { t: 'campo.init', slug: 'last', layout: 'final' });
  quitMockApp();
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all(renames);
  const zones = JSON.parse(fs.readFileSync(file, 'utf8'))['farm-1'].zones;
  assert.equal(zones.first.layout, 'early');
  assert.equal(zones.last?.layout, 'final');
});
