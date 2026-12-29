'use strict';

// Run in benchmark-shell's offline window. Badges below only change the state
// seen by the renderer. No automation settings or commands are sent.
async function loadRoster({ theme, locale }) {
  const client = window.fieldStationPreview;
  const language = document.getElementById('language');
  language.value = locale;
  language.dispatchEvent(new Event('change', { bubbles: true }));
  const state = await client.saveConfig({ theme, performanceProfile: 'ultra-eco' });
  state.config.accounts.forEach(({ id }, i) => {
    state.config.accounts[i].name = ['Summit', 'Northern Highlands', 'Brook', 'Cavern'][i] +
      ' • Expedition to the Western Ridgeline, Lake District and the High Pass';
    state.config.accounts[i].name = state.config.accounts[i].name.slice(0, 80);
    const slot = state.slots[id];
    Object.assign(slot, { trainerLevel: 123, trainerXpAtLevelStart: 1000000,
      trainerXp: 1000250, trainerXpToNextLevel: 1001000 });
    slot.currentZone = 'northern-highlands-western-ridgeline-and-lake-district';
    Object.assign(slot.activePokemon, { name: 'Mountain ' + slot.activePokemon.name + ' of the Western Ridgeline',
      level: 105, xpAtLevelStart: 900000, xp: 900120, xpToNextLevel: 900200 });
    slot.automations = { autoCapture: true, autoSwitchXp: true, autoRestock: true, autoRedeemPass: true };
    slot.autoCapture = { thrown: 1234, bodies: 1250 };
    state.streamSummary.accounts[id].twitch.enabled = true;
    Object.assign(slot.sessionSummary, {
      elapsedMs: 3599000, trainerXp: 1234567, pokemonXp: 1234512, defeats: 45678, captures: 1123,
      gold: 987654, spent: 1234567, netProfit: i === 1 ? null : -246913, spendComplete: i !== 1,
    });
    state.memory.bySlot[id] = 999;
  });
  state.memory.totalMB = 3996 + state.memory.sharedMB + state.memory.streamsMB;
  state.memory.history = Array.from({ length: 40 }, (_, i) => ({ totalMB: state.memory.totalMB - (39 - i) * 50 }));
  document.querySelectorAll('.account-session-summary').forEach(el => { el.open = false; });
  client.replayState(state);
  document.getElementById('dashboard-panel').scrollTop = 0;
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(resolve));
  return state;
}

async function inspectRoster({ state, expanded }) {
  const panel = document.getElementById('dashboard-panel');
  const cards = [...panel.querySelectorAll('.account-card')];
  const errors = [];
  const boxes = () => cards.map(card => card.getBoundingClientRect());
  const graph = document.getElementById('dashboard-ram-sparkline');
  const line = graph.querySelector('[data-spark="line"]');
  if (innerWidth > 900 && !graph.getClientRects().length) errors.push('hidden RAM history');
  if (cards.length !== 4 || cards.some((card, i) => card.dataset.cardSlot !== state.config.accounts[i].id)) {
    errors.push('roster order');
  }
  if (expanded) {
    for (const card of cards) card.querySelector('summary').click();
  }
  const client = window.fieldStationPreview;
  client.replayState(state);
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (expanded) {
    cards[2].scrollIntoView({ block: 'center' });
    cards[2].querySelector('summary').focus({ preventScroll: true });
  }
  const before = line?.getAttribute('d');
  const scroll = panel.scrollTop;
  const focus = document.activeElement;
  const rows = boxes();
  for (const [i, card] of cards.entries()) {
    if (card.querySelector('.trainer-xp-percent').textContent !== '25%' ||
        card.querySelector('.xp-percent').textContent !== '60%') errors.push('cumulative XP ' + i);
    const get = selector => card.querySelector(selector);
    const trainer = get('.trainer-xp-bar').getBoundingClientRect();
    const partner = get('.xp-bar').getBoundingClientRect();
    if (!trainer.height || !partner.height || trainer.bottom > partner.top) errors.push('XP bar order ' + i);
    if (card.querySelectorAll('.auto-badge:not([hidden])').length !== 5) errors.push('badges ' + i);
    for (const selector of ['h3', '.xp-bar-header > span', '.scout-slug-chip']) {
      const el = get(selector);
      if (el.scrollWidth > el.clientWidth + 1 && el.title !== el.textContent) errors.push('missing full ' + selector);
    }
    if (innerWidth < 500 && get('.account-progress').getBoundingClientRect().top <
        get('.account-identity').getBoundingClientRect().bottom) errors.push('overlapping identity ' + i);
    if (get('.open-slot').getBoundingClientRect().right > rows[i].right) errors.push('clipped action ' + i);
    if (expanded) {
      const metrics = [...card.querySelectorAll('.session-metric strong')];
      if (metrics.some(el => !el.textContent) || !get('.session-metric:last-child small').textContent.includes('1')) errors.push('empty metrics ' + i);
      if (innerWidth > 900 && metrics.some(el => Math.abs(el.getBoundingClientRect().top -
          metrics[0].getBoundingClientRect().top) > 1)) errors.push('misaligned numbers ' + i);
    }
  }
  const bottom = Math.round(rows.at(-1).bottom - panel.getBoundingClientRect().bottom);
  if (!expanded && innerWidth >= 1278 && bottom > 1) errors.push('fourth row below fold');
  if (panel.scrollWidth > panel.clientWidth + 1) errors.push('panel overflow');
  const next = structuredClone(state);
  delete next.config;
  for (const slot of Object.values(next.slots)) {
    slot.activePokemon.xp = slot.activePokemon.xpToNextLevel;
    slot.trainerXp = slot.trainerXpAtLevelStart;
    slot.sessionSummary.elapsedMs += 2000;
    next.memory.bySlot[slot.id]++;
  }
  next.memory.totalMB += 4;
  next.memory.history.shift();
  next.memory.history.push({ totalMB: next.memory.totalMB });
  client.replayState(next);
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (!before || line.getAttribute('d') === before || !line.isConnected) errors.push('RAM history');
  if (panel.scrollTop !== scroll || document.activeElement !== focus) errors.push('scroll or focus');
  if (boxes().some((box, i) => Math.abs(box.height - rows[i].height) > 1)) errors.push('row height changed');
  if (cards.some(card => card.querySelector('details').open !== expanded ||
      card.querySelector('.trainer-xp-percent').textContent !== '0%' ||
      card.querySelector('.xp-percent').textContent !== '100%')) errors.push('stale telemetry or disclosure');
  return { width: innerWidth, height: innerHeight, locale: document.documentElement.lang,
    theme: document.documentElement.dataset.theme, expanded, bottom, scroll, errors };
}

module.exports = async function inspectDashboard({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(() => window.fieldStationPreview.startAllSlots());
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    const state = await evaluate(loadRoster, { theme, locale });
    for (const expanded of [false, true]) {
      const result = await evaluate(inspectRoster, { state, expanded });
      if (result.locale !== locale || result.theme !== theme || Math.abs(result.width - width) > 2) throw new Error('Wrong fixture');
      report.push(result);
      await capture(width + '-' + locale + (expanded ? '-expanded' : '-roster'));
    }
  }
};
