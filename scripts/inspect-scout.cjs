'use strict';

// Keep the full list and all the modifiers local to this inspection.
async function prepareScout() {
  const client = window.fieldStationPreview;
  const { getPokemonList, evaluateScout } = client;
  client.getPokemonList = async id => {
    const result = await getPokemonList(id);
    result.pokemonList.push({ id: 888, name: 'Ridge Explorer', level: 777 });
    return result;
  };
  client.evaluateScout = async args => {
    const result = await evaluateScout(args);
    if (!result.ready) return result;
    result.trainerLevel = 5100;
    const { report } = result;
    const base = report.routes[0];
    if (!base) return result;
    Object.assign(report, {
      bike: { label: 'Mountain', speedBonus: .25 }, dailyElement: 'fire',
      gymPodium: { rank: 1, bonusPct: 20 }, demoralized: true, hasAoeDisc: true,
      autoPotion: true, xpMultipliers: { partner: 1.5, trainer: 1.2 },
    });
    report.partner.ivs = Object.fromEntries(Object.keys(report.partner.stats).map(k => [k, 31]));
    report.routes = Array.from({ length: 28 }, (_, i) => ({
      ...base, title: i === 0 ? 'Mountain' + 'W'.repeat(30) : 'Route ' + (i + 1),
      coinsPerHour: 98000 - i, shiniesPerHour: .12, shardsPerHour: .5,
      defeatable: i !== 3, faintsPerHour: 1.2,
    }));
    if (args.includeBountyBoard) result.bountyBoard.slots.unshift({
      hasRoll: true, category: 'damage', stars: 3, bonusAmount: 20, benchmarkRoute: base,
      benchmarkScore: 1200, upgradePaths: [{ category: 'defense', stars: 4 }],
      candidates: [
        { name: 'Highland Watch', accessible: true, zone: report.routes[0], score: 1400, isSelected: true, outperformsBenchmark: true },
        { name: 'North Peak', accessible: false, zone: { title: 'Summit', level: 6000 }, score: 0 },
      ],
    });
    return result;
  };
}

async function inspectMode(mode) {
  const drawer = document.getElementById('scout-drawer');
  const find = selector => drawer.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const errors = [];
  find('[data-scout-mode="' + mode + '"]').click();
  await frame();
  const board = mode === 'bounties';
  const cards = () => drawer.querySelectorAll('.scout-route-card').length;
  if (!find('[data-scout-mode="' + mode + '"][aria-pressed=true]')) errors.push('rank');
  if (drawer.scrollWidth > drawer.clientWidth + 1) errors.push('overflow');
  if (board) {
    if (!find('.bounty-candidate.outperforms') || !find('.bounty-candidate.locked')?.textContent.includes('6000') ||
        find('.bounty-candidate-score')?.getBoundingClientRect().right > drawer.getBoundingClientRect().right) errors.push('candidates');
  } else {
    if (cards() !== 25 || !find('#scout-show-more')) errors.push('routes');
    const more = find('#scout-show-more');
    more?.focus();
    more?.click();
    await frame();
    if (cards() !== 28 || !drawer.contains(document.activeElement)) errors.push('paging focus');
  }
  drawer.scrollTop = drawer.scrollHeight;
  await frame();
  const bounds = drawer.getBoundingClientRect();
  const visible = node => {
    const r = node?.getBoundingClientRect();
    return r?.height > 0 && r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1;
  };
  if (!visible(find('.scout-context'))) errors.push('reading context');
  return { mode, errors, width: innerWidth, height: innerHeight, overflow: drawer.scrollWidth - drawer.clientWidth };
}

module.exports = async function inspectScout({ evaluate, capture }, width, report, prepareFixture) {
  await evaluate(prepareFixture);
  await evaluate(prepareScout);
  for (const [theme, locale] of [['lookout', 'en'], ['midnight', 'es'], ['pine-contrast', 'pt-BR'], ['amber-dusk', 'it']]) {
    await evaluate(async ({ theme, locale }) => {
      await window.fieldStationPreview.saveConfig({ theme });
      const language = document.getElementById('language');
      language.value = locale;
      language.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('toggle-scout-drawer').click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const select = document.getElementById('scout-pokemon-select');
      select.value = '888';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, { theme, locale });
    for (const size of width === 390 ? ['narrow'] : ['docked', 'wide']) {
      if (size === 'wide') await evaluate(() => document.getElementById('scout-expand').click());
      for (const mode of ['xp', 'gold', 'shiny', 'shards', 'bounties']) {
        const row = await evaluate(inspectMode, mode);
        report.push({ ...row, locale, theme, size });
        if (mode === 'bounties') await capture([width, locale, size, mode].join('-'));
        if (mode === 'xp') {
          await evaluate(() => { document.getElementById('scout-drawer').scrollTop = 0; });
          await capture([width, locale, size, mode].join('-'));
        }
      }
    }
    await evaluate(() => {
      if (document.getElementById('scout-drawer').classList.contains('wide')) document.getElementById('scout-expand').click();
      document.getElementById('scout-close').click();
    });
  }
};
