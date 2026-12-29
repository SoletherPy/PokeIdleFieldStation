'use strict';

// Extra states for visual review. Only run inside benchmark-shell's isolated preview.
async function inspectScreens({ evaluate, capture }, width, report, prepareFixture) {
  const snap = async name => {
    const reading = await evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => setTimeout(resolve, 150));
      const visible = node => node.getClientRects().length > 0;
      const overflow = [...document.querySelectorAll(
        'dialog[open], .topbar, .scroll-panel, .account-card, .market-stat strong, .market-rule, .market-level, ' +
        '.market-chart-head, .market-chart-legend, #market-form, #market-progress, .grid-subbar, .placeholder-card, .stream-options-body',
      )].filter(el => visible(el) && el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.id || el.className || el.textContent, el.scrollWidth - el.clientWidth]);
      const errors = [];
      const chart = document.getElementById('market-chart');
      const tag = chart.querySelector('.mc-tag');
      const curve = chart.querySelector('.mc-line, .mc-depth-line');
      if (tag && curve && visible(chart)) {
        const box = tag.getBBox();
        const length = curve.getTotalLength();
        for (let i = 0; i <= length; i += 2) {
          const point = curve.getPointAtLength(i);
          if (point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height) {
            errors.push(tag.textContent + ' crosses ' + curve.getAttribute('class'));
            break;
          }
        }
        if (curve.matches('.mc-depth-line') && getComputedStyle(chart.querySelector('.mc-ref-limit')).pointerEvents !== 'none') {
          errors.push('limit intercepts ASK input');
        }
      }
      return {
        width: innerWidth, height: innerHeight, scale: devicePixelRatio,
        locale: document.documentElement.lang, theme: document.documentElement.dataset.theme,
        focus: document.activeElement.id, overflow, errors,
      };
    });
    if (Math.abs(reading.width - width) > 2) throw new Error('Unexpected width ' + reading.width);
    report.push({ name, ...reading });
    await capture(width + '-' + name);
  };
  const view = mode => evaluate(mode => window.fieldStationPreview.setViewMode(mode), mode);
  const click = selector => evaluate(selector => document.querySelector(selector).click(), selector);
  const close = () => evaluate(() => document.querySelector('dialog[open]').close());
  const mixed = () => evaluate(async () => {
    const client = window.fieldStationPreview;
    const state = await client.getState();
    for (const [id, status] of [['main', 'loading'], ['farm-1', 'failed'], ['farm-2', 'crashed']]) {
      Object.assign(state.slots[id], {
        status, recovering: status === 'failed', connected: false, trainerLevel: null,
        activePokemon: null, sessionSummary: null,
      });
    }
    client.replayState(state);
  });
  await snap('first-launch');
  await evaluate(prepareFixture);
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    for (const id of ['main', 'farm-1', 'farm-2']) await client.slotAction(id, 'hibernate');
    await client.setStreamFarmOptions('main', 'kick', { enabled: false });
    await client.setStreamFarmOptions('main', 'twitch', { enabled: false });
  });
  await snap('empty');
  await evaluate(() => window.fieldStationPreview.startAllSlots());
  await snap('dashboard');
  await evaluate(() => document.querySelectorAll('.account-session-summary').forEach(el => { el.open = true; }));
  await snap('summaries');
  await evaluate(() => window.fieldStationPreview.slotAction('farm-3', 'hibernate'));
  await mixed();
  await snap('recovery');
  await view('farm-1');
  await mixed();
  await snap('failed');
  if (width > 390) {
    await view('grid');
    await evaluate(() => window.fieldStationPreview.setGridLayout({ gridLayout: 'focus' }));
    await mixed();
    await snap('focus');
    await evaluate(() => window.fieldStationPreview.setGridLayout({ gridLayout: '1x2' }));
    await snap('pair');
  }
  await view('dashboard');
  await click('[data-open-scout]');
  await click('[data-scout-mode="bounties"]');
  await snap('bounties');
  await click('#scout-close');
  await click('#open-command-palette');
  await snap('commands');
  await evaluate(() => {
    const input = document.getElementById('command-palette-input');
    input.value = 'no-results-here';
    input.dispatchEvent(new Event('input'));
  });
  await snap('no-commands');
  await close();
  await click('#open-about');
  await snap('about');
  await close();
  await click('#open-resource-monitor');
  await snap('monitor');
  await evaluate(() => {
    const dialog = document.querySelector('dialog[open]');
    dialog.scrollTop = dialog.scrollHeight;
  });
  await snap('storage');
  await close();
  await view('automation');
  await evaluate(() => window.fieldStationPreview.setGameAutomation('main', 'chase',
    { enabled: true, target: 12, smartMode: true, catchFirst: 'xp' }));
  await evaluate(() => document.getElementById('pokedex-chase').scrollIntoView({ block: 'center' }));
  await snap('chase');
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    const catalog = Array.from({ length: 5000 }, (_, i) => [70000 + i, i ? 'Mountain shard ' + i : 'Boss Token']);
    const levels = Array.from({ length: 12 }, (_, i) => ({ price: 1234500 + i * 100, units: 340 + i, held: i % 2 ? 0 : 14 }));
    client.marketPreview.setFixture('main', {
      catalog, books: { '70000:gold': levels }, avg7d: { '70000:gold': { avg: 1299500 } },
      history: { '70000:gold': [1325000, 1300000, 1330000, 1260000, 1240000, 1280000, 1234500] },
    });
    await client.setGameAutomation('main', 'market', { enabled: false, rules: [
      { itemId: 70000, currency: 'gold', maxPrice: 1240000, qty: 15, bought: 7, enabled: true },
      { itemId: 70001, currency: 'gems', maxPrice: 20, qty: 2, bought: 2, enabled: false },
    ] });
    await client.setViewMode('market');
  });
  await snap('market');
  const inspectDepth = async theme => {
    await click('[data-chart-mode="depth"]');
    await evaluate(() => {
      const svg = document.querySelector('#market-chart');
      svg.closest('.market-chart-box').scrollIntoView({ block: 'center' });
      const column = svg.querySelector('[data-depth-idx="0"]');
      const top = svg.getBoundingClientRect().top;
      column.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      const text = document.getElementById('market-chart-readout').textContent;
      if (!text.includes('340') || !text.includes('14') || top !== svg.getBoundingClientRect().top ||
          !document.querySelector('.mc-legend-avg').hidden || document.querySelector('.mc-legend-held').hidden) {
        throw Error('Incorrect or unstable depth readout: ' + text);
      }
    });
    await snap('depth-' + theme);
    await click('[data-chart-mode="price"]');
    await evaluate(() => {
      document.getElementById('market-sniping').scrollIntoView({ block: 'start' });
      if (document.getElementById('market-enabled').checked || document.querySelectorAll('.market-pair').length > 40 ||
          !document.getElementById('market-rules').textContent.includes('2/2')) throw Error('Unexpected rules');
    });
    await evaluate(async () => {
      const client = window.fieldStationPreview;
      const state = await client.getState();
      state.slots.main.marketActivity = ['error', 'bought', 'price'].map((code, index) => ({
        at: Date.now() - index * 60000, code, itemId: 70000, id: 3300 + index,
        currency: 'gold', price: 1234500, qty: 7,
      }));
      client.replayState(state);
      if (document.querySelectorAll('#market-activity li').length !== 3) throw Error('Missing market activity');
    });
    await snap('rules-' + theme);
    await evaluate(width => {
      document.querySelector(width === 390 ? '.market-book' : '#market-panel').scrollIntoView({ block: 'start' });
      if (width !== 390) document.getElementById('market-panel').scrollTop = 0;
    }, width);
  };
  await inspectDepth('lookout');
  if (width === 390) {
    await evaluate(() => document.querySelector('.market-book').scrollIntoView({ block: 'start' }));
    await snap('book');
  }
  for (const [theme, language] of [['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    await evaluate(async ({ theme, language }) => {
      await window.fieldStationPreview.saveConfig({ theme });
      const picker = document.getElementById('language');
      picker.value = language;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      if (document.documentElement.lang !== language || document.documentElement.dataset.theme !== theme) {
        throw Error('Theme or language did not change');
      }
    }, { theme, language });
    await snap('market-' + theme);
    await inspectDepth(theme);
    await view('dashboard');
    await snap('dashboard-' + theme);
    await click('#open-resource-monitor');
    await snap('monitor-' + theme);
    await close();
    await view('market');
  }
  await evaluate(async () => {
    await window.fieldStationPreview.saveConfig({ theme: 'lookout' });
    const picker = document.getElementById('language');
    picker.value = 'en';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('[data-chart-mode="depth"]');
  await evaluate(() => {
    document.getElementById('market-price').focus();
    document.getElementById('market-price').value = '1234600';
    document.getElementById('market-price').dispatchEvent(new Event('input'));
  });
  await snap('depth');
  await evaluate(() => {
    const fixture = window.fieldStationPreview.marketPreview;
    const packet = structuredClone(fixture.lastWatch.packet);
    packet.book.readFailed = true;
    fixture.publish(packet);
    document.querySelector('.market-book').scrollIntoView({ block: 'start' });
  });
  await snap('quote-error');
  await view('streams');
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    await client.setStreamFarmOptions('main', 'twitch', { enabled: true });
    await client.setStreamFarmOptions('main', 'kick', { enabled: true });
    const state = await client.getState();
    Object.assign(state.streamFarm.accounts.main.kick, { status: 'paused', pauseReason: 'challenge', streams: [] });
    client.replayState(state);
    document.querySelector('.stream-options').open = true;
  });
  await snap('channels');
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    const state = await client.getState();
    const twitch = state.streamFarm.accounts.main.twitch;
    twitch.prefs.bonuses = ['captura', 'xp'];
    twitch.pending = { type: 'captura', channel: 'MeadowCast' };
    twitch.streams[0].counted = null;
    twitch.streams[1].counted = false;
    client.replayState(state);
    const channels = document.querySelector('.stream-rows');
    channels.scrollIntoView({ block: 'center' });
    if (channels.querySelectorAll('.stream-counted-badge').length !== 2 ||
        channels.querySelector('.counted') || !channels.querySelector('.uncounted')) {
      throw Error('Unconfirmed points shown as earned');
    }
  });
  await snap('channels-pending');
  await evaluate(() => window.fieldStationPreview.openStreamViewer('main', 'kick'));
  await snap('viewer');
  for (const status of ['loading', 'failed']) {
    await evaluate(async status => {
      const client = window.fieldStationPreview;
      const state = await client.getState();
      state.streamFarm.viewer.status = status;
      client.replayState(state);
    }, status);
    await snap('viewer-' + status);
  }
  await view('settings');
  await click('#reset-settings');
  await snap('reset');
  await close();
  for (const status of ['checking', 'up-to-date', 'available', 'downloading', 'downloaded', 'error', 'manual']) {
    await evaluate(async status => {
      const client = window.fieldStationPreview;
      const state = await client.getState();
      state.update = { status, manualOnly: status === 'manual', version: '0.5.0', percent: 47,
        error: status === 'error' ? 'Cannot contact the update server.' : null };
      client.replayState(state);
      document.getElementById('settings-update-status').scrollIntoView({ block: 'center' });
    }, status);
    await snap('update-' + status);
  }
}

async function inspectStages({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(async () => {
    const client = window.fieldStationPreview;
    const { config } = await client.getState();
    config.accounts[1].name = 'Northern Highlands Expedition ' + 'W'.repeat(50);
    config.accounts[3].name = 'Eastern Mountain Outpost • Camp in the Valley of Lakes';
    await client.saveConfig({ accounts: config.accounts });
    await client.setViewMode('grid');
  });
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    await evaluate(async ({ theme, locale }) => {
      await window.fieldStationPreview.saveConfig({ theme });
      const language = document.getElementById('language');
      language.value = locale;
      language.dispatchEvent(new Event('change', { bubbles: true }));
    }, { theme, locale });
    for (const drawer of width > 390 ? ['closed', 'wide'] : ['closed']) {
      let barHeight;
      if (drawer === 'wide') {
        await evaluate(() => {
          document.getElementById('toggle-scout-drawer').click();
          if (!document.getElementById('scout-drawer').classList.contains('wide')) document.getElementById('scout-expand').click();
        });
      }
      for (const layout of ['2x2', '1x2', 'focus']) {
        const result = await evaluate(async gridLayout => {
          const client = window.fieldStationPreview;
          const state = await client.setGridLayout({ gridLayout, gridFocusSlot: 'main', gridPairSlots: ['farm-1', 'farm-3'] });
          for (const [id, status] of [['farm-1', 'failed'], ['farm-2', 'crashed']]) {
            Object.assign(state.slots[id], { status, recovering: true, connected: false });
          }
          client.replayState(state);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const bar = document.getElementById('grid-subbar');
          const errors = [];
          const cells = [...document.querySelectorAll('#viewport-stage [data-stage-slot]')];
          if (cells.length !== (gridLayout === '1x2' ? 2 : 4)) errors.push('cell count');
          if (bar.scrollWidth > bar.clientWidth + 1 || bar.scrollHeight > bar.clientHeight + 1) errors.push('toolbar');
          for (const cell of cells) {
            const id = cell.dataset.stageSlot;
            const action = cell.querySelector('[data-slot-action]');
            const r = cell.getBoundingClientRect();
            if (id !== 'main') {
              const b = action?.getBoundingClientRect();
              if (!b?.height || !action.getAttribute('aria-label')?.includes(cell.querySelector('h3').textContent) ||
                  b.top < r.top || b.bottom > r.bottom || b.left < r.left || b.right > r.right ||
                  !action.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))) errors.push('action ' + id);
            }
            if (cell.scrollWidth > cell.clientWidth + 1) errors.push('overflow ' + id);
          }
          return { width: innerWidth, height: innerHeight, bar: bar.clientHeight, errors };
        }, layout);
        barHeight ??= result.bar;
        if (result.bar !== barHeight) result.errors.push('toolbar height');
        report.push({ ...result, theme, locale, layout, drawer });
        await capture([width, locale, drawer, layout].join('-'));
      }
      if (drawer === 'wide') await evaluate(() => document.getElementById('scout-close').click());
    }
  }
}

module.exports = { inspectScreens, inspectStages };
