'use strict';

// All changes stay inside the offline preview. Never start, download or install an update.
async function inspectSettings({ locale, theme, step, name }) {
  const client = window.fieldStationPreview;
  const find = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const errors = [];
  const check = (ok, message) => { if (!ok) errors.push(message); };
  const change = (el, value) => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const panel = find('#settings-panel');
  const dialog = find('#resource-monitor-dialog');
  if (step === 'draft') {
    change(find('#language'), locale);
    const { config } = await client.getState();
    config.accounts[1].name = name;
    await client.saveConfig({ theme, accounts: config.accounts, farmFpsCap: 17, unfocusedFpsCap: 3 });
    panel.scrollTop = 0;
    const field = find('[data-account-name="farm-2"]');
    field.focus();
    change(field, 'Ridge orchard');
    const next = await client.getState();
    next.slots.main.trainerXp++;
    client.replayState(next);
    check(field === document.activeElement && field.value === 'Ridge orchard' && !find('#discard-settings').hidden, 'draft focus');
    check(find('#farm-fps-cap').value === '17' && find('#setting-unfocused-fps').value === '3', 'custom FPS');
  } else if (step === 'monitor') {
    find('#settings-open-monitor').click();
    const deadline = performance.now() + 4000;
    while (!dialog.open || !find('#rm-storage-body tr') || !find('#rm-processes-body tr')) {
      if (performance.now() > deadline) throw new Error('Monitor did not open');
      await frame();
    }
    const processes = find('#rm-processes-body');
    const wrap = processes.closest('.rm-table-wrap');
    check(processes.innerText.includes(name) && find('#rm-storage-body').innerText.includes(name), 'partition name');
    check(find('#rm-total-ram').innerText.includes('MB') && find('#rm-ram-sparkline path') &&
      find('#rm-ram-legend').children.length && find('#rm-streams-body').innerText.includes('Twitch'), 'memory display');
    processes.scrollIntoView({ block: 'center' });
    wrap.scrollLeft = 36;
    const scroll = [dialog.scrollTop, wrap.scrollLeft];
    find('#rm-refresh-btn').click();
    await frame();
    check(!find('#rm-refresh-btn').disabled && dialog.scrollTop === scroll[0] && wrap.scrollLeft === scroll[1], 'monitor scroll');
    check(dialog.scrollWidth <= dialog.clientWidth + 1, 'dialog overflow');
  } else if (step === 'cancel') {
    find('#rm-close-btn').click();
    await frame();
    check(find('[data-account-name="farm-2"]').value === 'Ridge orchard', 'monitor lost draft');
    find('#discard-settings').click();
    check(find('#discard-settings').hidden && document.activeElement === find('#save-settings') &&
      find('[data-account-name="farm-2"]').value !== 'Ridge orchard', 'cancel');
  } else if (step === 'partitions' || step === 'guard' || step === 'desktop') {
    const element = find({ partitions: '#settings-partitions', guard: '.settings-block--ram-guard',
      desktop: '.settings-block--desktop' }[step]);
    element.scrollIntoView({ block: 'center' });
    if (step === 'partitions') {
      const partition = find('#settings-partitions [data-slot-id="farm-1"]');
      check(partition.ariaLabel?.includes(name) && partition.closest('.partition-item').innerText.includes(name), 'cache target');
      check([...document.querySelectorAll('.partition-name')].every(el => el.scrollWidth <= el.clientWidth + 1), 'partition overflow');
    }
    if (step === 'guard') {
      check(!find('#setting-watchdog-enabled').checked && !find('#setting-ram-guard-enabled').checked, 'unexpected opt-in');
      const guard = find('#setting-ram-guard-threshold');
      check(guard.value === '2500' && guard.required && guard.min === '512' && guard.max === '32768', 'threshold');
    }
  } else {
    const state = await client.getState();
    state.update = { status: step, version: '0.5.0', manualOnly: step === 'manual', percent: 47,
      error: step === 'error' ? 'Offline ' + 'E'.repeat(90) : null };
    if (step === 'manual') state.platform = 'darwin';
    client.replayState(state);
    const label = find('#settings-update-status');
    label.scrollIntoView({ block: 'center' });
    const pill = find('#update-pill');
    const active = ['available', 'downloading', 'downloaded', 'error'].includes(step);
    check(active === !pill.hidden && (!active || pill.ariaLabel?.length), 'update indicator');
    check(label.textContent && !label.textContent.includes('update.'), 'update label');
    if (step === 'downloading') check(label.textContent.includes('47'), 'percentage');
    if (step === 'error') check(label.textContent.includes('Offline'), 'failure detail');
    if (step === 'manual') check(label.textContent.includes('macOS') && find('#settings-check-updates').disabled, 'manual update');
    if (step === 'downloaded') check(pill.title && label.textContent.includes('0.5.0'), 'restart hint');
    check(find('[data-account-name="farm-2"]').value === 'Ridge orchard', 'update lost draft');
  }
  await frame();
  check(panel.scrollWidth <= panel.clientWidth + 1, 'settings overflow');
  check(document.documentElement.lang === locale && document.documentElement.dataset.theme === theme, 'locale/theme');
  return { width: innerWidth, height: innerHeight, locale, theme, step, errors };
}

module.exports = async function inspect({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(() => window.fieldStationPreview.setViewMode('settings'));
  const name = 'Northern Highlands ' + 'W'.repeat(52);
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    for (const step of ['draft', 'desktop', 'guard', 'partitions', 'checking', 'up-to-date', 'available', 'downloading',
      'downloaded', 'error', 'manual', 'monitor', 'cancel']) {
      report.push(await evaluate(inspectSettings, { locale, theme, step, name }));
      if (locale === 'pt-BR' || (locale === 'en' && ['draft', 'partitions', 'monitor'].includes(step))) {
        await capture([width, locale, step].join('-'));
      }
    }
  }
};
