'use strict';

// Exercise the real renderer with a long account, a full history and a delayed viewer.
async function inspectState({ theme, locale, step }) {
  const client = window.fieldStationPreview;
  const find = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const errors = [];
  const check = (ok, issue) => { if (!ok) errors.push(issue); };
  const fits = el => el.scrollWidth <= el.clientWidth + 1;
  const visible = el => {
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight + 1 &&
      rect.left >= 0 && rect.right <= innerWidth + 1;
  };
  const panel = find('#streams-panel');
  const account = 'Northern Highlands ' + 'W'.repeat(30);
  const owner = '[data-stream-card="farm-1"] [data-stream-platform="kick"] ';
  const viewer = find(owner + '[data-stream-action="viewer"]');
  const back = '[data-stream-action="close-viewer"]';
  const details = find(owner + 'details');
  if (step === 'overview') {
    details.open = false;
    const language = find('#language');
    language.value = locale;
    language.dispatchEvent(new Event('change', { bubbles: true }));
    await client.saveConfig({ theme });
    await client.setViewMode('streams');
    panel.scrollTop = 0;
  }
  if (step === 'loading') {
    viewer.focus();
    viewer.click();
  }
  if (step === 'return') {
    const retry = find('#viewport-stage [data-stream-action="viewer"]');
    retry.focus();
    retry.click();
    await frame();
    const restored = (await client.getState()).streamFarm.viewer;
    check(restored?.slotId === 'farm-1' && restored.platform === 'kick', 'retry target');
    check(document.activeElement === find(back), 'focus after retry');
    find(back).click();
    await frame();
    check(!panel.hidden && details.open && document.activeElement === viewer && visible(viewer), 'return target');
  } else if (['loading', 'failed'].includes(step)) {
    await frame();
    const state = await client.getState();
    state.streamFarm.viewer.status = step;
    client.replayState(state);
    await frame();
    const bar = find('#grid-subbar');
    check(document.activeElement === find(back), 'back focus');
    check(bar.innerText.includes(account) && bar.innerText.includes('Kick'), 'viewer identity');
    check(fits(bar) && fits(find('#viewport-stage')) && visible(find(back)), 'viewer overflow');
    if (step === 'failed') {
      const card = find('#viewport-stage .placeholder-card');
      check(card.innerText.includes(account) && card.innerText.includes('Kick') &&
        fits(card) && visible(card.querySelector('button')), 'failure recovery');
    }
  } else {
    const state = await client.getState();
    const farm = state.streamFarm;
    const main = farm.accounts.main;
    Object.assign(main.kick, { status: 'signed-out', streams: [] });
    const kick = farm.accounts['farm-1'].kick;
    Object.assign(kick, { status: 'paused', pauseReason: 'challenge', streams: [] });
    for (const watcher of [main.kick, kick]) watcher.liveChannels.forEach(channel => { channel.watched = false; });
    farm.openStreams = farm.watching = main.twitch.streams.length;
    farm.log = Array.from({ length: 40 }, (_, i) => ({
      at: Date.now() - 60000 * i, slotId: 'farm-1', platform: 'kick', level: i % 2 ? 'info' : 'warn',
      code: i % 2 ? 'chest' : 'redeemed', params: { channel: 'Channel' + i, type: 'xp', cost: 1000 },
    }));
    client.replayState(state);
    await frame();
    if (step === 'overview') {
      check(find('#streams-summary-watching').textContent === '2', 'watch count');
      check(find('[data-stream-card="main"] [data-stream-platform="kick"] .primary-btn') &&
        viewer.classList.contains('primary-btn') && viewer.ariaLabel.includes(account) &&
        find(owner + '[data-stream-action="reload"]').hidden, 'sign-in actions');
    }
    if (step === 'verification') viewer.scrollIntoView({ block: 'center' });
    if (step === 'limits') {
      details.open = true;
      await frame();
      const reserve = find(owner + '[data-stream-option="reservePoints"]');
      reserve.focus();
      reserve.value = '375';
      reserve.scrollIntoView({ block: 'center' });
      const y = panel.scrollTop;
      main.twitch.totals.earned += 10;
      main.twitch.streams[0].balance += 10;
      client.replayState(structuredClone(state));
      check(find(owner + '.stream-editor-target')?.textContent.includes(account) &&
        visible(find(owner + '.stream-editor-target')) && visible(reserve), 'editor identity');
      check(reserve === document.activeElement && reserve.value === '375' && panel.scrollTop === y, 'reserve draft');
      check(find(owner + '[data-stream-option="concurrencyCap"]').value === '2' &&
        find(owner + '[data-stream-option="maxStreams"]').value === '5', 'saved limits');
    }
    if (step === 'activity') {
      const log = find('#stream-log');
      log.scrollIntoView({ block: 'end' });
      log.scrollTop = log.scrollHeight / 3;
      await frame(); // Allow content-visibility:auto rows to acquire their measured heights.
      const anchor = () => [...log.children].find(row => row.getBoundingClientRect().top >= log.getBoundingClientRect().top);
      const old = anchor().textContent;
      farm.log.pop();
      farm.log.unshift({ ...farm.log[0], params: { channel: 'New', type: 'xp', cost: 1000 } });
      client.replayState(structuredClone(state));
      await frame();
      check(anchor().textContent === old, 'activity jumped');
      check(log.firstElementChild.textContent.includes('New'), 'missing activity');
      check(anchor().innerText.includes('Kick') && anchor().innerText.includes(account), 'activity identity');
    }
    check(fits(panel) && [...panel.querySelectorAll('.stream-options-body, .stream-account, .stream-log, .stream-platform')].every(fits),
      'farm overflow');
  }
  await frame();
  check(document.documentElement.lang === locale && document.documentElement.dataset.theme === theme, 'locale/theme');
  check(!/\bstreams\./.test(document.body.innerText), 'translation');
  return { width: innerWidth, height: innerHeight, locale, theme, step, errors };
}

module.exports = async function inspectStreams({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    const { config } = await client.getState();
    config.accounts[1].name = 'Northern Highlands ' + 'W'.repeat(30);
    await client.saveConfig({ accounts: config.accounts });
    await client.setStreamFarmOptions('farm-1', 'kick', { enabled: true, maxStreams: 5, reservePoints: 250 });
    await client.setViewMode('streams');
  });
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    for (const step of ['overview', 'verification', 'limits', 'activity', 'loading', 'failed', 'return']) {
      report.push(await evaluate(inspectState, { theme, locale, step }));
      if (locale === 'en' || locale === 'pt-BR') await capture([width, locale, step].join('-'));
    }
  }
};
