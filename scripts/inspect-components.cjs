'use strict';

// Electron's offscreen preview only. Force mouse states on the real controls
// without moving the system pointer or changing the desktop's motion preference.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

function luminance(r, g, b) {
  const linear = value => value <= 10 ? value / 3294.6 : ((value / 255 + .055) / 1.055) ** 2.4;
  return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
}

function contrast(a, b) {
  return +((Math.max(a, b) + .05) / (Math.min(a, b) + .05)).toFixed(2);
}

// The wordmark is pixel artwork. Compare the bright strokes against a second
// frame with the image and its shadow hidden. Ignore edges blended by scaling.
async function measureWordmark(wc, evaluate) {
  const frame = async hidden => {
    const rect = await evaluate(async hide => {
      const img = document.querySelector('#dashboard-heading img');
      img.style.visibility = hide ? 'hidden' : '';
      await img.decode();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const { x, y, width, height } = img.getBoundingClientRect();
      return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) };
    }, hidden);
    // The first compositor surface can still be unavailable after a resize.
    const image = await wc.capturePage().catch(async error => {
      if (!String(error).includes('UnknownVizError')) throw error;
      await new Promise(resolve => setTimeout(resolve, 300));
      return wc.capturePage();
    });
    return image.crop(rect).toBitmap();
  };
  const backdrop = await frame(true);
  const ink = await frame(false);
  assert.equal(ink.length, backdrop.length);
  const light = (buf, i) => luminance(buf[i + 2], buf[i + 1], buf[i]);
  let samples = 0, minimum = Infinity;
  for (let i = 0; i < ink.length; i += 4) {
    if (ink[i + 2] < 240 || ink[i + 1] < 230 || ink[i] < 180 || ink[i + 2] === backdrop[i + 2]) continue;
    samples++;
    minimum = Math.min(minimum, contrast(light(ink, i), light(backdrop, i)));
  }
  assert.ok(samples > 300, 'Missing wordmark strokes');
  return { samples, minimum };
}

async function inspectComponents(win, { evaluate, capture }, prepareFixture, output) {
  const wc = win.webContents;
  const probe = wc.debugger;
  probe.attach();
  const send = (method, args) => probe.sendCommand(method, args);
  const media = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const force = async (selector, ...forcedPseudoClasses) => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
  };
  const read = selector => evaluate(sel => {
    const el = document.querySelector(sel);
    const s = getComputedStyle(el);
    return {
      background: s.backgroundColor, color: s.color, opacity: s.opacity, transform: s.transform,
      outline: s.outline, disabled: el.disabled, busy: el.getAttribute('aria-busy'),
    };
  }, selector);
  const report = [];
  try {
    await send('DOM.enable');
    await send('CSS.enable');
    await evaluate(prepareFixture);
    const themes = ['lookout', 'midnight', 'pine-contrast', 'amber-dusk'];
    for (const [width, height] of [[1280, 800], [960, 620], [390, 844]]) {
      win.setContentSize(width, height);
      for (const [index, theme] of themes.entries()) {
        const name = width + '-' + theme;
        const row = { width, theme, issues: [] };
        report.push(row);
        const check = (condition, label) => { if (!condition) row.issues.push(label); };
        await evaluate(async options => {
          const client = window.fieldStationPreview;
          await client.setViewMode('dashboard');
          await client.saveConfig(options);
          document.querySelector('#dashboard-panel').scrollTop = 0;
        }, { theme, motionMode: 'off', heroCycle: 'day' });
        row.wordmark = await measureWordmark(wc, evaluate);
        check(row.wordmark.minimum >= 3, 'wordmark');
        const account = '[data-slot-tab="farm-1"]';
        await force(account, 'focus', 'focus-visible');
        row.rail = await evaluate(selector => {
          const button = document.querySelector(selector);
          const label = button.querySelector('.nav-label');
          const r = label.getBoundingClientRect();
          const rail = document.getElementById('topbar-nav');
          return {
            caption: Boolean(label.textContent && r.width && r.left >= 0 && r.right <= innerWidth &&
              r.top >= 0 && r.bottom <= innerHeight),
            overflow: Math.max(rail.scrollWidth - rail.clientWidth, rail.scrollHeight - rail.clientHeight),
            outline: getComputedStyle(button).outlineStyle,
          };
        }, account);
        check(row.rail.caption && row.rail.overflow <= 1 && row.rail.outline === 'solid', 'rail keyboard label');
        await capture(name + '-rail');
        await force(account);
        const primary = '#start-all-btn';
        row.normal = await read(primary);
        await force(primary, 'hover');
        row.hover = await read(primary);
        await force(primary, 'hover', 'active', 'focus', 'focus-visible');
        row.press = await read(primary);
        check(row.hover.background !== row.normal.background, 'hover');
        check(row.hover.background !== row.press.background, 'pressed color');
        check(row.press.transform === 'none', 'off button motion');
        check(row.press.outline.includes('solid'), 'primary focus');
        await capture(name + '-pressed');
        await force(primary);

        await evaluate(async () => {
          document.getElementById('open-command-palette').click();
          for (let i = 0; i < 50 && !document.getElementById('command-palette').open; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        });
        await force('#command-palette-input', 'focus', 'focus-visible');
        row.command = await read('#command-palette-input');
        check(row.command.outline.includes('solid'), 'palette focus');
        await capture(name + '-commands');
        await force('#command-palette-input');
        await evaluate(() => document.getElementById('command-palette-close').click());
        await evaluate(async () => {
          const client = window.fieldStationPreview;
          const trim = client.trimMemory;
          client.trimMemory = () => new Promise(resolve => {
            window.finishTrim = () => { client.trimMemory = trim; resolve(trim()); };
          });
          document.getElementById('open-resource-monitor').click();
          const btn = document.getElementById('rm-trim-btn');
          for (let i = 0; i < 50 && !document.querySelector('#resource-monitor-dialog[open] tbody tr'); i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        });
        row.trim = await read('#rm-trim-btn');
        check(row.trim.disabled && row.trim.busy === 'true' && row.trim.opacity === '1', 'busy action');
        await capture(name + '-busy');
        await evaluate(async () => {
          window.finishTrim();
          delete window.finishTrim;
          await new Promise(resolve => setTimeout(resolve, 30));
          document.getElementById('rm-close-btn').click();
        });
        await evaluate(async () => {
          const client = window.fieldStationPreview;
          await client.setViewMode('market');
          const price = document.getElementById('market-price');
          price.value = '0';
          price.focus();
          price.dispatchEvent(new Event('input', { bubbles: true }));
          price.scrollIntoView({ block: 'center' });
          price.reportValidity();
        });
        await force('#market-price', 'focus', 'focus-visible', 'user-invalid');
        row.invalid = await read('#market-price');
        row.disabled = await read('#market-enabled');
        check(row.disabled.disabled && row.disabled.opacity === '1', 'disabled switch');
        check(row.invalid.outline.includes('solid'), 'invalid focus');
        await capture(name + '-field');
        await force('#market-price');

        await media('reduce');
        await evaluate(async sky => {
          const client = window.fieldStationPreview;
          await client.saveConfig({ heroCycle: sky, motionMode: 'full' });
          await client.setViewMode('dashboard');
        }, ['dawn', 'day', 'dusk', 'night'][index]);
        await force('.account-card', 'hover');
        row.reduced = await evaluate(() => ({
          card: getComputedStyle(document.querySelector('.account-card')).transform,
          portrait: getComputedStyle(document.querySelector('.portrait img')).transform,
          cloud: getComputedStyle(document.querySelector('.hero-cloud')).animationPlayState,
          reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        }));
        check(row.reduced.reduced && row.reduced.cloud === 'paused' && row.reduced.card === 'none' &&
          row.reduced.portrait === 'none', 'system motion');
        await capture(name + '-reduced');
        await force('.account-card');
        await media('no-preference');
      }
    }
  } finally {
    probe.detach();
    fs.writeFileSync(path.join(output, 'components.json'), JSON.stringify(report, null, 2));
  }
  for (const r of report) console.log(r.width, r.theme, r.wordmark.minimum, r.issues.join(', ') || 'PASS');
  assert.ok(report.every(r => !r.issues.length), 'Component regressions, see components.json');
}

module.exports = { inspectComponents };
