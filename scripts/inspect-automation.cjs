'use strict';

async function inspectState({ theme, locale, status }) {
  const client = window.fieldStationPreview;
  const find = selector => document.querySelector(selector);
  const owner = 'farm-1';
  const state = await client.getState();
  state.config.theme = theme;
  state.config.accounts[1].name = 'Northern Highlands Research Station ' + 'W'.repeat(44);
  state.config.gameAutomation ??= {};
  const done = ['complete', 'exhausted'].includes(status);
  const ready = !['waiting', 'syncing'].includes(status);
  const slot = state.slots[owner];
  const enabled = !done && status !== 'off';
  state.config.gameAutomation[owner] = {
    chase: { enabled, smartMode: enabled, target: 12, catchFirst: 'gold' },
  };
  slot.connected = status !== 'waiting';
  slot.chase = {
    status, progress: ready ? (done ? 12 : 7) : 0, weeklyCount: ready ? 211 : null,
    slug: status === 'hunting' ? 'ridge-' + 'w'.repeat(48) : null,
    origin: ready ? 'heather-ridge' : null,
    boosts: 'shiny', effectiveFirst: 'kills', tier: 20, outlandFallback: status === 'hunting',
  };
  slot.autoCapture = { bodies: 32, thrown: 27 };
  slot.automationActivity = { pass: 'pending', restock: 'insufficient-funds', xp: 'cooldown', capture: 'ready' };
  state.streamSummary.accounts[owner].kick = { enabled: true, status: 'signed-out', hasError: true };
  state.streamSummary.accounts[owner].twitch = { enabled: true, status: 'watching' };
  const language = find('#language');
  if (language.value !== locale) {
    language.value = locale;
    language.dispatchEvent(new Event('change', { bubbles: true }));
  }
  client.replayState(state);
  const panel = find('#automation-panel');
  const toggle = find('#chase-enabled');
  if (status === 'off') panel.scrollTop = 0;
  else {
    toggle.focus({ preventScroll: true });
    find('#pokedex-chase').scrollIntoView({ block: 'start' });
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const errors = [];
  const visible = el => {
    const r = el.getBoundingClientRect();
    const b = panel.getBoundingClientRect();
    return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1 &&
      r.left >= b.left && r.right <= b.right + 1;
  };
  if (panel.scrollWidth > panel.clientWidth ||
      [...panel.querySelectorAll('.automation-group, .option-copy, .field-label')].some(el =>
        el.scrollWidth > el.clientWidth + 1)) errors.push('horizontal overflow');
  if (find('#chase-owner').textContent !== state.config.accounts[1].name ||
      find('#automation-account').title !== state.config.accounts[1].name) errors.push('account');
  for (const control of panel.querySelectorAll('[data-automation-option]')) {
    const key = control.dataset.automationOption;
    const note = find('#activity-' + key);
    if (!control.checked || !note?.textContent || note.hidden) errors.push('missing activity ' + key);
    if (control.disabled !== (enabled && ['autoCapture', 'autoSwitchXp'].includes(key))) errors.push('suspension ' + key);
    if (!control.ariaLabel?.includes(state.config.accounts[1].name)) errors.push('unnamed switch ' + key);
  }
  if (status === 'off' && !find('#activity-autoCapture')?.textContent.includes('27/32')) errors.push('coverage');
  if (status === 'hunting' && !find('#chase-smart-status').textContent.includes('Outland')) errors.push('fallback');
  if (toggle.checked !== enabled || toggle.disabled) errors.push('switch');
  if (enabled && (!visible(toggle) || !visible(find('#chase-owner')) || !visible(find('#chase-status')))) {
    errors.push('owner, stop and objective separated');
  }
  if (status !== 'off' && document.activeElement !== toggle) errors.push('focus');
  if (document.documentElement.lang !== locale || document.documentElement.dataset.theme !== theme) errors.push('locale/theme');
  const message = find('#chase-status').textContent;
  if (ready && enabled && (!message.includes('7/12') || !message.includes('211'))) errors.push('progress');
  if (done && (!message.includes('12/12') || !message.includes('211'))) errors.push('completion');
  if (!ready && message.includes('0/12')) errors.push('missing shown as zero');
  if (/\b(chase|automation|streams)\./.test(panel.innerText)) errors.push('translation');
  return { width: innerWidth, height: innerHeight, locale, theme, status, message, errors };
}

module.exports = async function inspectAutomation({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    await client.setViewMode('automation');
    const account = document.getElementById('automation-account');
    account.value = 'farm-1';
    account.dispatchEvent(new Event('change', { bubbles: true }));
    for (const input of document.querySelectorAll('#automation-panel [data-automation-option]')) {
      if (!input.checked && !input.dataset.automationOption.startsWith('stream')) input.click();
    }
    const deadline = performance.now() + 5000;
    while (document.querySelector('#toast.show')) {
      if (performance.now() > deadline) throw new Error('Pending option toast');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    for (const status of ['off', 'waiting', 'syncing', 'hunting', 'cooldown', 'failed', 'noBalls', 'manual', 'returning', 'complete']) {
      report.push(await evaluate(inspectState, { theme, locale, status }));
      if (['off', 'hunting', 'failed', 'complete'].includes(status)) await capture([width, locale, status].join('-'));
    }
  }
};
