'use strict';

// Runs in the offline preview. Exercise focus changes while the same account
// fails and recovers, and while Settings disables its controls during a write.
async function inspectFeedback({ locale, theme, step }) {
  const client = window.fieldStationPreview;
  const find = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const errors = [];
  const check = (ok, message) => { if (!ok) errors.push(message); };
  const change = (el, value) => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const field = () => find('[data-account-name="farm-2"]');
  const toast = find('#toast');
  const reset = find('#reset-settings');
  const save = find('#save-settings');
  const palette = find('#command-palette');
  const input = find('#command-palette-input');
  const opener = find('#open-command-palette');
  const key = key => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  if (step === 'recovery') {
    await client.setViewMode('dashboard');
    change(find('#language'), locale);
    await client.saveConfig({ theme });
    const card = find('[data-card-slot="farm-1"]');
    const reload = card.querySelector('.card-tools [data-slot-action="reload"]');
    const retry = card.querySelector('.recovery-action');
    const state = await client.getState();
    reload.focus();
    Object.assign(state.slots['farm-1'], { connected: false, status: 'failed', recovering: true });
    client.replayState(state);
    await frame();
    check(document.activeElement === retry, 'lost focus on failure');
    retry.focus();
    state.slots.main.trainerXp++;
    client.replayState(state);
    check(document.activeElement === retry && retry.ariaLabel.includes('Northern Highlands'), 'wrong retry target');
  } else if (step === 'reloaded') {
    find('[data-card-slot="farm-1"] .recovery-action').click();
    await frame();
    check(document.activeElement === find('[data-card-slot="farm-1"] .card-tools [data-slot-action="reload"]'),
      'lost focus after reload');
    check(toast.textContent.includes('Northern Highlands') && !toast.classList.contains('error'), 'reload feedback');
  } else if (step === 'save-error') {
    await client.setViewMode('settings');
    change(field(), 'Ridge orchard');
    save.focus();
    const failure = 'Rejected settings ' + 'FieldStation'.repeat(16);
    const saveConfig = client.saveConfig;
    try {
      client.saveConfig = async () => { await frame(); throw new Error(failure); };
      save.click();
      await frame();
      await frame();
      check(toast.textContent === failure && toast.classList.contains('error'), 'missing save error');
      check(!save.disabled && document.activeElement === save, 'lost save retry focus');
    } finally {
      client.saveConfig = saveConfig;
    }
  } else if (step === 'reset') {
    reset.focus();
    reset.click();
    await frame();
    check(document.activeElement === find('#cancel-reset-btn'), 'unsafe reset focus');
    check(find('#reset-confirm-dialog').open, 'reset missing');
  } else if (step === 'reset-error') {
    const resetConfig = client.resetConfig;
    try {
      client.resetConfig = async () => { await frame(); throw new Error('Rejected reset'); };
      find('#confirm-reset-btn').click();
      await frame();
      await frame();
      check(toast.textContent === 'Rejected reset' && toast.classList.contains('error'), 'missing reset error');
      check(!reset.disabled && document.activeElement === reset, 'lost reset retry focus');
    } finally {
      client.resetConfig = resetConfig;
    }
  } else if (step === 'filter') {
    opener.focus();
    opener.click();
    await frame();
    key('End');
    input.value = 'a';
    input.dispatchEvent(new Event('input'));
    await frame();
    const list = find('#command-palette-list');
    const selected = find('.cp-item.active');
    check(palette.open && document.activeElement === input && selected === list.firstElementChild, 'search selection');
    check(selected.getBoundingClientRect().top >= list.getBoundingClientRect().top, 'selection above visible list');
  } else if (step === 'no-matches') {
    input.value = 'zzzz-missing-9421';
    input.dispatchEvent(new Event('input'));
    key('Enter');
    check(palette.open && !find('#command-palette-empty').hidden && !input.hasAttribute('aria-activedescendant'), 'empty search');
  } else if (step === 'about') {
    key('Escape');
    check(document.activeElement === opener, 'palette return');
    find('#open-about').focus();
    find('#open-about').click();
    await frame();
    check(document.activeElement === find('#close-about'), 'about focus');
  } else if (step === 'cancel') {
    find('#close-about').click();
    check(document.activeElement === find('#open-about'), 'about return');
    find('#discard-settings').click();
    check(field().value !== 'Ridge orchard' && document.activeElement === save, 'cancel');
  }
  await frame();
  if (step !== 'recovery' && step !== 'reloaded' && step !== 'cancel') {
    check(field().value === 'Ridge orchard' && !find('#discard-settings').hidden, 'draft lost');
  }
  if (step.endsWith('-error') || step === 'reloaded') {
    const box = toast.getBoundingClientRect();
    const target = (step === 'reset-error' ? reset : step === 'save-error' ? save :
      find('[data-card-slot="farm-1"] .card-tools [data-slot-action="reload"]')).getBoundingClientRect();
    check(target.bottom <= box.top || target.top >= box.bottom || target.right <= box.left || target.left >= box.right,
      'toast covers retry');
    check(toast.classList.contains('show') && toast.scrollWidth <= toast.clientWidth &&
      box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, 'toast fit');
  }
  const dialog = find('dialog[open]');
  if (dialog) check(dialog.scrollWidth <= dialog.clientWidth + 1, 'dialog overflow');
  check(document.documentElement.lang === locale && document.documentElement.dataset.theme === theme, 'locale/theme');
  return { width: innerWidth, height: innerHeight, locale, theme, step,
    focus: document.activeElement.id || document.activeElement.className || document.activeElement.tagName, errors };
}

module.exports = async function inspect({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    for (const step of ['recovery', 'reloaded', 'save-error', 'reset', 'reset-error', 'filter', 'no-matches', 'about', 'cancel']) {
      report.push(await evaluate(inspectFeedback, { locale, theme, step }));
      if (step !== 'cancel' && ['en', 'pt-BR'].includes(locale)) await capture([width, locale, step].join('-'));
    }
  }
};
