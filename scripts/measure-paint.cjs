'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Only installed in the offline preview renderer. Alternate between two known
// text values so an unrelated frame, or the previous value, cannot pass.
async function prepareProbe({ view, expanded, trainer = false }) {
  const client = window.fieldStationPreview;
  const state = await client.getState();
  delete state.config;
  const dash = view === 'dashboard';
  if (dash) document.querySelectorAll('.account-session-summary').forEach(el => { el.open = expanded; });
  const meter = trainer ? '.trainer-xp-percent' : '.xp-percent';
  const value = document.querySelector(dash ? '[data-card-slot="main"] ' + meter : '#streams-summary-points');
  const panel = document.getElementById(view + '-panel');
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  window.paintProbe = async high => {
    const packet = structuredClone(state);
    if (dash) {
      const slot = packet.slots.main;
      const ratio = high ? .88 : .22;
      if (trainer) slot.trainerXp = Math.round(slot.trainerXpToNextLevel * ratio);
      else slot.activePokemon.xp = Math.round(slot.activePokemon.xpToNextLevel * ratio);
      slot.sessionSummary.elapsedMs += 1000;
    } else {
      packet.streamFarm.accounts.main.twitch.totals.earned = high ? 480 : 180;
    }
    await frame();
    const start = performance.now();
    client.replayState(packet);
    panel.getBoundingClientRect();
    const layout = performance.now() - start;
    await frame();
    return { start, layout, nextFrame: performance.now() - start, value: value.textContent };
  };
  await frame();
  const r = value.getBoundingClientRect();
  if (!r.width || !r.height || r.top < 0 || r.bottom > innerHeight) throw Error('Value outside viewport');
  return { x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) };
}

// Find the midpoint offset of the fastest round trip between monotonic clocks.
async function calibrate(evaluate) {
  let best = { roundTrip: Infinity };
  for (let i = 0; i < 16; i++) {
    const before = performance.now();
    const renderer = await evaluate(() => performance.now());
    const after = performance.now();
    if (after - before < best.roundTrip) best = { roundTrip: after - before, offset: (before + after) / 2 - renderer };
  }
  return best;
}

async function measurePaint(wc, evaluate, scenario) {
  const rect = await evaluate(prepareProbe, scenario);
  const p95 = values => +values.sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1].toFixed(2);
  const send = high => evaluate(high => window.paintProbe(high), high);
  const references = [];
  for (const high of [false, true]) {
    const { value } = await send(high);
    await delay(120);
    const bytes = (await wc.capturePage(rect)).toBitmap();
    assert.ok(bytes.length);
    references.push({ value, bytes });
  }
  assert.notEqual(references[0].value, references[1].value);
  assert.ok(!references[0].bytes.equals(references[1].bytes), 'Identical reference images');
  const results = [];
  for (let run = 1; run <= 3; run++) {
    const { roundTrip, offset } = await calibrate(evaluate);
    const paints = [], layouts = [], frames = [];
    for (let i = 0; i < 110; i++) {
      const target = references[i % 2];
      let firstPaint;
      const onPaint = (_event, _dirty, image) => {
        const received = performance.now();
        if (!firstPaint && image.crop(rect).toBitmap().equals(target.bytes)) firstPaint = received;
      };
      wc.on('paint', onPaint);
      try {
        const { start, layout, nextFrame, value } = await send(Boolean(i % 2));
        assert.equal(value, target.value);
        const deadline = performance.now() + 1500;
        while (!firstPaint && performance.now() < deadline) await delay(2);
        assert.ok(firstPaint, 'No offscreen paint matched ' + value);
        const paint = firstPaint - (start + offset);
        assert.ok(paint >= -roundTrip, 'Paint preceded update');
        if (i >= 10) {
          paints.push(paint);
          layouts.push(layout);
          frames.push(nextFrame);
        }
      } finally {
        wc.removeListener('paint', onPaint);
      }
    }
    results.push({ ...scenario, run, samples: paints.length, clockRoundTripMs: +roundTrip.toFixed(3),
      layoutP95Ms: p95(layouts), nextFrameP95Ms: p95(frames), pixelPaintP95Ms: p95(paints) });
  }
  return results;
}

module.exports = { measurePaint };
