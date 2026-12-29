'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ROTATE_MS,
  MAX_STALL_MS,
  CENTER_MANUAL_GRACE_MS,
  buildChasePlan,
  normalizeChase,
  PokedexChase,
  dexKey,
  identifyMob,
} = require('../electron/pokedex-chase');
const { createPlayerStateStore } = require('../electron/scout/state-store');
const capture = require('../electron/auto-capture');
const { WeeklyTopCatch } = require('../electron/weekly-top-catch');

const WEEK = '1969-12-28'; // Week containing the fake server clock at t = 0.
function weeklyFrame(ids, s = WEEK) {
  return { t: 'topCatch', s, n: ids.length, m: ids.length, e: ids.map((id, i) => [String(id), i]) };
}

const zones = [
  { slug: 'origin', level: 1, spawns: [{ pokeId: 10, weight: 5 }] },
  { slug: 'first', level: 1, spawns: [{ pokeId: 25, weight: 5 }, { pokeId: 41, weight: 0 }] },
  { slug: 'second', level: 10, spawns: [{ pokeId: 133, weight: 1 }, { pokeId: 13025, weight: 3 }] },
  { slug: 'third', level: 10, spawns: [{ pokeId: 7, weight: 4 }] },
  { slug: 'locked-zone', level: 11, spawns: [{ pokeId: 1, weight: 10 }] },
];

const defaultScoutRoutes = [
  { slug: 'origin', accessible: true, defeatable: true, clearsPerHour: 20, partnerXpPerHour: 1000, coinsPerHour: 500 },
  { slug: 'first', accessible: true, defeatable: true, clearsPerHour: 120, partnerXpPerHour: 2000, coinsPerHour: 800 },
  { slug: 'second', accessible: true, defeatable: true, clearsPerHour: 80, partnerXpPerHour: 5000, coinsPerHour: 900 },
  { slug: 'third', accessible: true, defeatable: true, clearsPerHour: 60, partnerXpPerHour: 3000, coinsPerHour: 2400 },
  { slug: 'locked-zone', accessible: false, defeatable: true, clearsPerHour: 999, partnerXpPerHour: 9999, coinsPerHour: 9999 },
];

function setup({
  chaseOptions = { enabled: true, target: 2, catchFirst: 'kills' },
  weekly = [10],
  pokedex = { 25: { c: 1 }, 133: { c: 4 } },
  huntSlug = 'origin',
  currentZone = 'origin',
  routes = defaultScoutRoutes,
  balls = { 1: 5 },
  catalog,
} = {}) {
  const chase = new PokedexChase(structuredClone(chaseOptions));
  if (routes) chase.setRoutes(routes);
  const state = createPlayerStateStore();
  const runtime = {
    player: state({
      full: true, level: 10, balls, pokedex, huntSlug,
      topCatch: { s: WEEK, n: weekly?.length ?? 0, m: weekly?.length ?? 0 },
      activeId: '1', pokemons: [{ id: 1, hp: 50, maxHp: 50 }],
    }),
    welcome: { zones, worldRules: { ballCatalog: [{ id: 1, catchRate: 1 }] } },
    autoSwitchXp: {},
    currentZone,
  };
  const sent = [];
  if (weekly) chase.syncWeek(0, 0, runtime.player.topCatch).receive(weeklyFrame(weekly));
  function update(now, delta = {}, serverNow = now) {
    runtime.player = state(delta);
    chase.update(runtime, now, serverNow, slug => sent.push(slug), catalog);
    return chase.status;
  }
  function caught(now, id, delta) {
    chase.onEvent({ k: 'topCatchNova', chave: String(id), s: WEEK, m: 500, pontua: true }, now);
    return update(now, delta);
  }
  return { chase, runtime, update, sent, caught };
}

test('missing route and ball catalogs do not exhaust Chase or indicate empty stock', () => {
  const { chase, runtime, update, sent } = setup();
  runtime.welcome.zones = [];
  assert.equal(update(1), 'waiting');
  assert.equal(chase.done, false);
  runtime.welcome.zones = zones;
  runtime.welcome.worldRules.ballCatalog = undefined;
  assert.equal(update(2), 'waiting');
  assert.deepEqual(sent, []);
  runtime.welcome.worldRules.ballCatalog = [{ id: 1, catchRate: 1 }];
  assert.equal(update(3), 'switching');
  assert.deepEqual(sent, ['first']);
});

test('Chase targets only missing weekly keys, ignores historical counts and normalizes legacy settings', () => {
  const { chase, update } = setup({ weekly: [10, 25], pokedex: { 133: { c: 99 }, 7: { c: 1 } } });
  update(1);
  const plan = chase.plan;
  assert.equal(plan.caught.size, 2);
  // 'origin' (10) and 'first' (25 caught, 41 weight 0) and 'locked-zone' (lv 11) are excluded.
  assert.deepEqual(plan.routes.map(r => r.slug), ['second', 'third']);
  assert.deepEqual([...plan.routes[0].keys], [133]);
  assert.deepEqual([...plan.routes[1].keys], [7]);

  assert.equal(dexKey(10501), 2001);
  assert.equal(dexKey(10547), 2047);
  assert.equal(dexKey(2001), 2001);
  assert.equal(dexKey(13025), 25);
  assert.equal(dexKey(1025), 1025);
  assert.equal(dexKey(0), null);
  assert.equal(dexKey(13000), null);

  assert.equal(normalizeChase({ enabled: true, target: 0, catchFirst: 'kills' }).enabled, false);
  assert.equal(normalizeChase({ enabled: true, target: 3, speciesIds: [25] }).enabled, false);
  assert.equal(normalizeChase({ enabled: true, target: 3, catchFirst: 'invalid' }).enabled, false);
  assert.deepEqual(
    normalizeChase({ enabled: true, target: 3, catchFirst: 'gold', run: { baseline: 4, origin: 'origin' } }),
    { enabled: true, target: 3, catchFirst: 'gold', smartMode: false, run: { baseline: 4, origin: 'origin' } },
  );
  assert.equal(normalizeChase({ smartMode: 'true' }).smartMode, false);
});

test('Weekly Top Catch requires a complete current list and reconciles gaps without polling on each tick', () => {
  const { chase, update, sent } = setup({ weekly: null, pokedex: null });
  assert.equal(update(0, { topCatch: { s: WEEK, n: 2, m: 2 } }), 'syncing');
  const list = chase.weekly;
  assert.equal(list.needsRead(0), true);
  assert.equal(list.needsRead(3999), false);
  assert.equal(list.receive(weeklyFrame([10, 25], '1969-12-21')), false);
  assert.equal(list.receive({ ...weeklyFrame([10, 25]), parcial: true }), false);
  assert.equal(list.receive({ s: WEEK, e: [[null, 0]] }), false);
  assert.equal(list.receive({ s: WEEK, e: { 25: 0 } }), false);
  list.receive(weeklyFrame([10]));
  assert.equal(update(4000), 'syncing');
  assert.equal(list.needsRead(4000), true);
  assert.equal(list.needsRead(8000), false);
  assert.equal(chase.options.run, undefined);
  assert.deepEqual(sent, []);
  chase.onEvent({ k: 'topCatchNova', chave: '133', n: 3, m: 600 }, 8001, 8001, { s: WEEK });
  assert.equal(update(8001), 'syncing');
  list.receive(weeklyFrame([10, 25]));
  assert.equal(update(8002), 'switching');
  assert.deepEqual(sent, ['third']);
  assert.equal(chase.options.run.baseline, 3);
  assert.equal(list.needsRead(50000), false);
  assert.equal(list.keys.has(133), true);
  assert.equal(list.keys.has(10), true); // minute 0
});

test('A missed weekly event forces a refresh and a Dex delta cannot release pending throws', () => {
  const { chase, update } = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(update(1), 'hunting');
  chase.onEvent({ k: 'capturado', pokemon: { speciesId: 25 } }, 2);
  assert.equal(update(3, { dexMud: { 25: { c: 2 } } }), 'hunting');
  assert.equal(chase.canThrow({ pokeId: 25 }, new Map(), 3), false);
  assert.equal(update(3002), 'syncing');
  assert.equal(chase.progress, 0);
  assert.equal(chase.weekly.needsRead(3002), true);
  chase.weekly.receive(weeklyFrame([10, 25]));
  assert.equal(update(3003), 'switching');
  assert.equal(chase.progress, 1);
  assert.equal(update(3004, { topCatch: { s: WEEK, n: 3, m: 3 } }), 'syncing');
  assert.equal(chase.weekly.needsRead(7002), true);
  chase.weekly.receive(weeklyFrame([10, 25, 133]));
  assert.equal(update(7003), 'returning');
  assert.equal(chase.progress, 2);
});

test('Sunday 00:00 Brasília clears weekly progress, stale events, pending catches and exclusions across New Year', () => {
  const reset = Date.parse('2027-01-03T03:00:00Z');
  const old = '2026-12-27';
  const fresh = '2027-01-03';
  const { chase, update, sent, runtime } = setup({ weekly: null });
  const previous = chase.syncWeek(reset - 100, 0);
  assert.equal(previous.week, old);
  previous.receive(weeklyFrame([10, 25], old));
  assert.equal(update(0, { topCatch: { s: old, n: 2 } }, reset - 100), 'switching');
  assert.deepEqual(sent, ['second']);
  runtime.currentZone = 'second';
  assert.equal(update(10, { huntSlug: 'second' }, reset - 90), 'hunting');
  chase.onEvent({ k: 'topCatchNova', s: old, chave: 11, n: 3, m: 10079 }, 99, reset - 1);
  assert.equal(update(99, {}, reset - 1), 'hunting');
  assert.equal(chase.progress, 1);
  assert.equal(chase.canThrow({ pokeId: 133 }, new Map(), 99), true);
  assert.equal(chase.canThrow({ pokeId: 133 }, new Map(), 100), false);
  chase.onEvent({ k: 'capturado', pokemon: { speciesId: 133 } }, 99);
  assert.equal(update(100, {}, reset), 'syncing');
  assert.equal(chase.progress, 0);
  assert.equal(chase.pendingCaught.size, 0);
  assert.equal(chase.weekly.week, fresh);
  assert.equal(chase.weekly.receive(weeklyFrame([10, 25, 133], old)), false);
  chase.onEvent({ k: 'topCatchNova', s: old, chave: 25, n: 4 }, 101, reset + 1);
  assert.equal(update(101, {}, reset + 1), 'syncing');
  chase.weekly.receive(weeklyFrame([], fresh));
  assert.equal(update(102, {}, reset + 2), 'switching');
  assert.deepEqual(chase.options.run, { origin: 'origin', baseline: 0, week: fresh });
  assert.deepEqual(sent, ['second', 'first']);
  runtime.currentZone = 'first';
  assert.equal(update(103, { huntSlug: 'first' }, reset + 3), 'hunting');
  assert.equal(chase.canThrow({ pokeId: 25 }, new Map(), 103), true);
  chase.onEvent({ k: 'topCatchNova', s: fresh, chave: '25', m: 0, n: 1 }, 104, reset + 4);
  assert.equal(update(104, {}, reset + 4), 'switching');
  assert.equal(chase.progress, 1);
});

test('Reconnection after Sunday and upgrade from a lifetime baseline keep the return route', () => {
  for (const [week, baseline, progress] of [['1969-12-21', 0, 1], [undefined, 1, 0]]) {
    const { chase, update } = setup({
      chaseOptions: normalizeChase({ enabled: true, target: 3, catchFirst: 'kills',
        run: { origin: 'third', baseline: 496, week } }),
    });
    update(0);
    assert.deepEqual(chase.options.run, { week: WEEK, baseline, origin: 'third' });
    assert.equal(chase.progress, progress);
  }
});

test('A reconnect waits for at least the saved weekly baseline even if the player summary is missing', () => {
  const { chase, update, sent } = setup({
    weekly: null, chaseOptions: { enabled: true, target: 3, catchFirst: 'kills',
      run: { origin: 'origin', baseline: 2, week: WEEK } },
  });
  assert.equal(update(0, { topCatch: null }), 'syncing');
  chase.weekly.receive(weeklyFrame([10]));
  assert.equal(update(1), 'syncing');
  assert.deepEqual(sent, []);
  chase.weekly.receive(weeklyFrame([10, 25, 133]));
  assert.equal(update(2), 'switching');
  assert.equal(chase.progress, 1);
  assert.deepEqual(sent, ['third']);
});

test('A goal reached before Sunday still finishes the return trip after reset or reconnect', () => {
  for (const reconnect of [false, true]) {
    const { chase, update, sent, runtime, caught } = setup({
      chaseOptions: { enabled: true, target: 1, catchFirst: 'kills' },
    });
    update(0);
    runtime.currentZone = 'first';
    update(1, { huntSlug: 'first' });
    assert.equal(caught(2, 25), 'returning');
    assert.deepEqual(sent, ['first', 'origin']);
    if (reconnect) {
      chase.options = normalizeChase(chase.options);
      chase.reset();
    }
    runtime.currentZone = 'origin';
    assert.equal(update(3, { huntSlug: 'origin' }, Date.parse('1970-01-04T03:00:00Z')), 'complete');
    assert.equal(chase.progress, 1);
    assert.equal(chase.done, true);
    assert.deepEqual(sent, ['first', 'origin']);
  }
});

test('Weekly data stays isolated per account, including launch-week historical scoring', () => {
  const a = new WeeklyTopCatch(1);
  const b = new WeeklyTopCatch(1);
  a.receive({ ...weeklyFrame([10501]), ini: true, n: 400 });
  b.receive(weeklyFrame([]));
  a.add({ s: WEEK, chave: 2001, n: 400, pontua: false });
  assert.equal(a.ready, true);
  assert.deepEqual([...a.keys], [2001]);
  assert.equal(b.ready, true);
  assert.equal(b.keys.size, 0);
});

test('Chase ranks routes by Kills/hour, XP/hour, and Gold/hour via Scout and excludes undefeatable routes', () => {
  for (const [catchFirst, expected] of [['kills', 'first'], ['xp', 'second'], ['gold', 'third']]) {
    const { update, sent } = setup({ chaseOptions: { enabled: true, target: 1, catchFirst } });
    assert.equal(update(1), 'switching');
    assert.deepEqual(sent, [expected]);
  }
  const undefeatable = defaultScoutRoutes.map(route => ({ ...route, defeatable: false }));
  const { update, sent } = setup({ routes: undefeatable });
  assert.equal(update(1), 'locked');
  assert.deepEqual(sent, []);
});

function smartSetup(overrides = {}) {
  const catalog = {
    revision: 1,
    speciesMap: new Map([
      [1, { catchTier: 20 }], [4, { tetoCaptura: 20 }], [7, { catchTier: 20 }],
      [2, { catchTier: 40 }], [133, { catchTier: 40 }], [3, { catchTier: 100 }],
    ]),
  };
  const routes = defaultScoutRoutes.map(route => route.slug === 'third'
    ? { ...route, clearsPerHour: 900, partnerXpPerHour: 9000 }
    : route);
  const run = setup({
    chaseOptions: { enabled: true, smartMode: true, target: 6, catchFirst: 'gold' },
    routes, catalog, ...overrides,
  });
  const zone = (slug, ...ids) => ({ slug, level: 1, spawns: ids.map(pokeId => ({ pokeId, weight: 1 })) });
  run.runtime.welcome.zones = [
    zone('first', 3, 1, 2), zone('second', 4, 133), zone('third', 3), zone('locked-zone', 7),
  ];
  function arrive(now, slug, delta) {
    run.runtime.currentZone = slug;
    return run.update(now, { huntSlug: slug, ...delta });
  }
  return { ...run, catalog, arrive };
}

test('Smart Mode groups Trainer and Pokémon XP and sorts by hourly rate within each capture tier', () => {
  for (const [boosts, first, second, metric] of [
    [{ xp: 1000 }, 'second', 'first', 'xp'],
    [{ pokexp: 1000 }, 'second', 'first', 'xp'],
    [{ xp: 2000, pokexp: 1000 }, 'second', 'first', 'xp'],
    [{ shiny: 1000 }, 'first', 'second', 'kills'],
  ]) {
    const { chase, update, sent, arrive, caught } = smartSetup();
    assert.equal(update(1, { loja: { boosts } }), 'switching');
    assert.deepEqual(sent, [first]);
    assert.equal(arrive(2, first), 'hunting');
    assert.equal(chase.snapshot().effectiveFirst, metric);
    assert.equal(chase.snapshot().tier, 20);
    assert.equal(chase.options.catchFirst, 'gold');
    const base = first === 'first' ? 1 : 4;
    const middle = first === 'first' ? 2 : 133;
    const otherBase = base === 1 ? 4 : 1;
    const otherMiddle = middle === 2 ? 133 : 2;
    assert.equal(chase.canThrow({ pokeId: base }, new Map(), 2), true);
    assert.equal(chase.canThrow({ pokeId: middle }, new Map(), 2), false);
    assert.equal(chase.canThrow({ pokeId: 3 }, new Map(), 2), false);
    assert.equal(caught(3, base), 'switching');
    assert.equal(sent.at(-1), second);
    assert.equal(arrive(4, second), 'hunting');
    // Both routes now have a middle tier left. Re-rank before committing to one.
    assert.equal(caught(5, otherBase), 'switching');
    assert.equal(sent.at(-1), first);
    assert.equal(arrive(6, first), 'hunting');
    assert.equal(chase.snapshot().tier, 40);
    assert.equal(chase.canThrow({ pokeId: middle }, new Map(), 6), true);
    assert.equal(caught(7, middle), 'switching');
    assert.equal(sent.at(-1), second);
    assert.equal(arrive(8, second), 'hunting');
    assert.equal(caught(9, otherMiddle), 'switching');
    assert.equal(sent.at(-1), 'third');
    assert.equal(arrive(10, 'third'), 'hunting');
    assert.equal(chase.snapshot().tier, 100);
    assert.equal(chase.progress, 4);
    assert.equal(chase.options.run.origin, 'origin');
  }
});

test('Smart Mode uses Catch First within the easiest weekly tier with both boost categories or neither', () => {
  for (const [catchFirst, expected] of [['kills', 'first'], ['xp', 'second'], ['gold', 'second']]) {
    for (const [boosts, state] of [
      [{ xp: 50, shiny: 50 }, 'both'],
      [{ pokexp: 50, shiny: 50 }, 'both'],
      [{ xp: 50, pokexp: 50, shiny: 50 }, 'both'],
      [{ loot: 50, captura: 50, shiny: 1 }, 'none'],
      [{}, 'none'],
    ]) {
      // 'third' beats both mixed routes on every metric, but only has a final evolution.
      const { chase, update, sent, arrive } = smartSetup({
        chaseOptions: { enabled: true, target: 2, catchFirst, smartMode: true },
      });
      assert.equal(update(1, { shop: { boosts } }), 'switching');
      assert.deepEqual(sent, [expected]);
      assert.equal(arrive(2, expected), 'hunting');
      assert.equal(chase.snapshot().boosts, state);
      assert.equal(chase.snapshot().effectiveFirst, catchFirst);
      assert.equal(chase.snapshot().tier, 20);
      assert.equal(chase.canThrow({ pokeId: expected === 'first' ? 1 : 4 }, new Map(), 2), true);
      assert.equal(chase.canThrow({ pokeId: expected === 'first' ? 2 : 133 }, new Map(), 2), false);
      assert.equal(chase.canThrow({ pokeId: 3 }, new Map(), 2), false);
    }
  }
});

test('Smart Mode skips a faster Typhlosion until Cyndaquil and Quilava are in Weekly Top Catch', () => {
  const chain = [['cyndaquil', 155], ['quilava', 156], ['typhlosion', 157]];
  const { chase, runtime, update, caught, sent } = setup({
    chaseOptions: { enabled: true, target: 3, catchFirst: 'kills', smartMode: true },
    huntSlug: 'typhlosion', currentZone: 'typhlosion', weekly: [],
    routes: chain.map(([slug], i) => ({ slug, accessible: true, defeatable: true, clearsPerHour: 100 + i })),
  });
  runtime.welcome.zones = chain.map(([slug, pokeId]) => ({ slug, spawns: [{ pokeId, weight: 1 }] }));
  runtime.autoSwitchXp.combatFreeAt = 10;
  assert.equal(update(1), 'cooldown');
  assert.equal(chase.canThrow({ pokeId: 157 }, new Map(), 1), false);
  assert.equal(update(10), 'switching');
  assert.deepEqual(sent, ['cyndaquil']);
  runtime.currentZone = 'cyndaquil';
  assert.equal(update(11, { huntSlug: 'cyndaquil', loja: { boosts: { xp: 100, shiny: 100 } } }), 'hunting');
  assert.equal(chase.canThrow({ pokeId: 155 }, new Map(), 11), true);
  assert.equal(caught(12, 155), 'switching');
  assert.equal(sent.at(-1), 'quilava');
  runtime.currentZone = 'quilava';
  assert.equal(update(13, { huntSlug: 'quilava' }), 'hunting');
  assert.equal(chase.canThrow({ pokeId: 156 }, new Map(), 13), true);
  assert.equal(caught(14, 156), 'switching');
  assert.equal(sent.at(-1), 'typhlosion');
  runtime.currentZone = 'typhlosion';
  assert.equal(update(15, { huntSlug: 'typhlosion' }), 'hunting');
  assert.equal(chase.canThrow({ pokeId: 157 }, new Map(), 15), true);
  assert.equal(caught(16, 157), 'complete');
});

test('With Smart Mode off, Catch First still ranks all stages regardless of boosts', () => {
  for (const [catchFirst, expected] of [['kills', 'first'], ['xp', 'second'], ['gold', 'third']]) {
    const { chase, update, sent } = setup({ chaseOptions: { enabled: true, target: 2, catchFirst, smartMode: false } });
    assert.equal(update(1, { shop: { boosts: { shiny: 50 } } }), 'switching');
    assert.deepEqual(sent, [expected]);
    assert.equal(chase.snapshot().boosts, null);
    assert.equal(chase.snapshot().effectiveFirst, catchFirst);
  }
});

function outlandSetup({ marker = { area: 'outland' }, id = 2001, tier = 100, smartMode = true, target = 2,
  start = 'origin', weekly = [10], catchFirst = 'gold' } = {}) {
  const run = setup({
    chaseOptions: { enabled: true, smartMode, target, catchFirst },
    huntSlug: start, currentZone: start, weekly,
    catalog: { speciesMap: new Map([[id, { catchTier: tier }], [157, { catchTier: 100 }]]) },
    routes: [
      { slug: 'enraged', accessible: true, defeatable: true, clearsPerHour: 900, partnerXpPerHour: 900, coinsPerHour: 900 },
      { slug: 'normal', accessible: true, defeatable: true, clearsPerHour: 100, partnerXpPerHour: 100, coinsPerHour: 100 },
    ],
  });
  run.runtime.welcome.zones = [
    { slug: 'enraged', ...marker, spawns: [{ pokeId: id, weight: 1 }] },
    { slug: 'normal', region: 'johto', spawns: [{ pokeId: 157, weight: 1 }] },
  ];
  const arrive = (now, slug) => {
    run.runtime.currentZone = slug;
    return run.update(now, { huntSlug: slug });
  };
  return { ...run, arrive };
}

test('Smart Mode prefers non-Outland routes before ranking and rotation for Shiny alone or with XP', () => {
  for (const [marker, id] of [
    [{ area: 'outland' }, 99], [{ region: 'outland' }, 99], [{ regiao: 'outland' }, 99],
    [{}, 2001], [{}, 10501],
  ]) {
    for (const boosts of [{ shiny: 1e6 }, { xp: 1e6, shiny: 1e6 }, { pokexp: 1e6, shiny: 1e6 }]) {
      const { chase, update, sent, arrive } = outlandSetup({ marker, id });
      assert.equal(update(1, { loja: { boosts } }), 'switching');
      assert.deepEqual(sent, ['normal']);
      assert.equal(arrive(2, 'normal'), 'hunting');
      assert.equal(chase.canThrow({ pokeId: 157 }, new Map(), 3), true);
      assert.equal(update(3 + ROTATE_MS), 'hunting');
      assert.deepEqual(sent, ['normal']);
    }
  }
});

test('Shiny prefers a harder regular stage but ignores inaccessible and undefeatable alternatives', () => {
  for (const [accessible, defeatable] of [[true, true], [false, true], [true, false]]) {
    const { chase, update, sent } = outlandSetup({ tier: 20 });
    const normal = { ...chase.rates.get('normal'), accessible, defeatable };
    chase.setRoutes([{ ...chase.rates.get('enraged') }, normal]);
    assert.equal(update(1, { shop: { boosts: { shiny: 100 } } }), 'switching');
    assert.deepEqual(sent, [accessible && defeatable ? 'normal' : 'enraged']);
  }
});

test('Outland remains available for XP only, paused or expired Shiny and ordinary Chase', () => {
  for (const [smartMode, shop] of [
    [true, { boosts: { xp: 100 } }], [true, { boosts: { shiny: 1 } }],
    [true, { boosts: { shiny: 100 }, pausedBoosts: { shiny: 40 } }],
    [false, { boosts: { shiny: 100 } }],
  ]) {
    const { update, sent } = outlandSetup({ smartMode });
    assert.equal(update(1, { shop }), 'switching');
    assert.deepEqual(sent, ['enraged']);
  }
});

test('Shiny blocks Outland throws during combat locks and rechecks trips even when the metric stays kills', () => {
  for (const inTransit of [true, false]) {
    const { chase, runtime, update, arrive, sent } = outlandSetup({ catchFirst: 'kills' });
    assert.equal(update(1), 'switching');
    if (!inTransit) {
      assert.equal(arrive(2, 'enraged'), 'hunting');
      assert.equal(chase.canThrow({ pokeId: 2001 }, new Map(), 2), true);
    }
    runtime.autoSwitchXp.combatFreeAt = 30;
    assert.equal(update(3, { loja: { boosts: { shiny: 100 } } }), inTransit ? 'switching' : 'cooldown');
    if (inTransit) assert.equal(arrive(4, 'enraged'), 'cooldown');
    assert.equal(chase.canThrow({ pokeId: 2001 }, new Map(), 5), false);
    assert.deepEqual(sent, ['enraged']);
    assert.equal(update(30), 'switching');
    assert.deepEqual(sent, ['enraged', 'normal']);
    assert.equal(arrive(31, 'normal'), 'hunting');
  }
});

test('Shiny falls back to Outland when only those targets remain, then returns once', () => {
  for (const boosts of [{ shiny: 100 }, { shiny: 100, xp: 200 }]) {
    const { chase, update, arrive, caught, sent } = outlandSetup();
    assert.equal(update(1, { loja: { boosts } }), 'switching');
    assert.equal(arrive(2, 'normal'), 'hunting');
    assert.equal(caught(3, 157), 'switching');
    assert.equal(chase.progress, 1);
    assert.equal(update(4), 'switching');
    assert.equal(arrive(5, 'enraged'), 'hunting');
    assert.equal(chase.snapshot().outlandFallback, true);
    assert.equal(chase.canThrow({ pokeId: 2001 }, new Map(), 6), true);
    assert.equal(caught(7, 2001), 'returning');
    assert.equal(arrive(8, 'origin'), 'complete');
    assert.deepEqual(sent, ['normal', 'enraged', 'origin']);
  }
});

test('Shiny respects route failures and rechecks Outland when another route becomes available', () => {
  const { chase, update, arrive, sent } = outlandSetup({ marker: { region: 'unknown' } });
  chase.rates.get('enraged').region = 'outland';
  chase.failures.set('normal', { until: 30 });
  chase.failures.set('enraged', { until: 10 });
  assert.equal(update(1, { shop: { boosts: { shiny: 100 } } }), 'failed');
  assert.equal(update(10), 'switching');
  assert.equal(arrive(11, 'enraged'), 'hunting');
  assert.equal(update(30), 'switching');
  assert.equal(chase.canThrow({ pokeId: 2001 }, new Map(), 31), false);
  assert.deepEqual(sent, ['enraged', 'normal']);
});

test('An Outland origin is restored after completion even during Shiny', () => {
  const { chase, runtime, update, arrive, caught, sent } = outlandSetup({ start: 'enraged', target: 1 });
  assert.equal(update(1, { loja: { boosts: { shiny: 100 } } }), 'switching');
  assert.equal(arrive(2, 'normal'), 'hunting');
  runtime.autoSwitchXp.combatFreeAt = 20;
  assert.equal(caught(3, 157), 'returning');
  assert.equal(chase.options.run.completed, 1);
  chase.reset();
  assert.equal(update(4), 'returning');
  assert.deepEqual(sent, ['normal']);
  assert.equal(update(20), 'returning');
  assert.equal(arrive(21, 'enraged'), 'complete');
  assert.deepEqual(sent, ['normal', 'enraged']);
});

test('A boost change mid-trip settles once and re-ranks on arrival, including server-time expiry and paused XP', () => {
  const { chase, update, arrive, sent } = smartSetup();
  const boosts = { xp: 500, pokexp: 600, shiny: 700 };
  assert.equal(update(1, { loja: { boosts: { xp: 500 } } }), 'switching');
  assert.equal(update(2, { loja: { boosts, boostsPausados: { xp: 12, pokexp: 10 } } }), 'switching');
  assert.deepEqual(sent, ['second']);
  assert.equal(arrive(3, 'second'), 'switching');
  assert.equal(arrive(4, 'first'), 'hunting');
  assert.equal(chase.snapshot().boosts, 'shiny');
  assert.equal(update(5, { loja: { boosts } }), 'switching');
  assert.equal(arrive(6, 'second'), 'hunting');
  assert.equal(chase.snapshot().boosts, 'both');
  assert.equal(update(7, {}, 500), 'hunting');
  assert.equal(update(8, {}, 600), 'switching');
  assert.equal(chase.snapshot().boosts, 'shiny');
  assert.equal(arrive(601, 'first'), 'hunting');
  assert.equal(update(700), 'switching');
  assert.equal(chase.snapshot().boosts, 'none');
  assert.deepEqual(sent, ['second', 'first', 'second', 'first', 'second']);
  assert.deepEqual(chase.options.run, { origin: 'origin', baseline: 1, week: WEEK });
});

test('Smart Mode toggles on a running hunt without resetting its goal, overriding travel locks or changing the origin', () => {
  const { chase, update, arrive, sent, runtime, caught } = smartSetup({
    chaseOptions: { enabled: true, smartMode: false, target: 2, catchFirst: 'gold' },
  });
  assert.equal(update(1, { loja: { boosts: { xp: 1000 } } }), 'switching');
  assert.equal(arrive(2, 'third'), 'hunting');
  chase.options = normalizeChase({ ...chase.options, smartMode: true });
  runtime.autoSwitchXp.combatFreeAt = 50;
  assert.equal(update(3), 'cooldown');
  assert.equal(chase.canThrow({ pokeId: 3 }, new Map(), 3), false);
  assert.deepEqual(sent, ['third']);
  assert.equal(update(50), 'switching');
  assert.equal(arrive(51, 'second'), 'hunting');
  assert.equal(caught(52, 4), 'switching');
  assert.equal(arrive(53, 'first'), 'hunting');
  chase.options = normalizeChase({ ...chase.options, smartMode: false });
  assert.equal(update(54), 'switching');
  assert.equal(chase.progress, 1);
  assert.equal(arrive(55, 'third'), 'hunting');
  assert.equal(caught(56, 3), 'returning');
  assert.equal(arrive(57, 'origin'), 'complete');
  assert.deepEqual(sent, ['third', 'second', 'first', 'third', 'origin']);
});

test('Smart Mode uses live species tiers, including four-stage chains, with a single-species Scout fallback', () => {
  const catalog = { speciesMap: new Map([[2, { catchTier: 70 }], [2001, { catchTier: 100 }]]) };
  const zone = (slug, ...ids) => ({ slug, spawns: ids.map(pokeId => ({ pokeId, weight: 1 })) });
  const plan = buildChasePlan([
    zone('bulbasaur', 1), zone('ivysaur', 2), zone('extra', 10501), zone('unknown', 9),
    zone('weedle', 10, 11),
  ], 10, new Set(), catalog);
  assert.deepEqual(plan.routes.map(r => r.tier), [20, 70, 100, 100, 100]);
  const { update, arrive, sent, catalog: live } = smartSetup();
  assert.equal(update(1, { loja: { boosts: { xp: 1000 } } }), 'switching');
  assert.equal(arrive(2, 'second'), 'hunting');
  live.speciesMap.set(4, { catchTier: 40 });
  live.revision++;
  assert.equal(update(3), 'switching');
  assert.deepEqual(sent, ['second', 'first']);
});

test('Chase counts unique species once from baseline, ignores repeat catches, returns to origin with confirmed arrival, and works when balls run out on final catch', () => {
  const { chase, update, sent, runtime, caught } = setup({
    chaseOptions: { enabled: true, target: 2, catchFirst: 'kills' },
    balls: { 1: 2 },
  });
  // Starts at 'origin' (baseline caught = 1). Best kills route is 'first'.
  assert.equal(update(0), 'switching');
  assert.deepEqual(sent, ['first']);
  assert.deepEqual(chase.options.run, { baseline: 1, origin: 'origin', week: WEEK });

  // Arrival needs both player.huntSlug and field currentZone.
  assert.equal(update(5, { huntSlug: 'first' }), 'switching');
  runtime.currentZone = 'first';
  assert.equal(update(10), 'hunting');

  // Catch Pikachu (25) -> progress becomes 1. Repeat catch (c: 2) and variant (13025) must NOT advance progress.
  assert.equal(caught(20, 25), 'switching');
  assert.equal(chase.progress, 1);
  assert.deepEqual(sent, ['first', 'second']);

  runtime.currentZone = 'second';
  assert.equal(update(25, { huntSlug: 'second' }), 'hunting');
  assert.equal(caught(30, 13025, { dexMud: { 25: { c: 2 }, 13025: { c: 1 } } }), 'hunting');
  assert.equal(chase.progress, 1);

  // Final catch (133) reaches quota AND the last Poké Ball just ran out!
  // Chase must STILL return to 'origin' instead of pausing at 'noBalls'.
  assert.equal(caught(40, 133, { balls: {} }), 'returning');
  assert.equal(chase.progress, 2);
  assert.equal(chase.done, false);
  assert.deepEqual(sent, ['first', 'second', 'origin']);

  // Must wait for BOTH player.huntSlug and currentZone to confirm 'origin' before completing.
  assert.equal(update(50, { huntSlug: 'origin' }), 'returning');
  assert.equal(chase.done, false);
  runtime.currentZone = 'origin';
  assert.equal(update(60), 'complete');
  assert.equal(chase.done, true);
  assert.equal(chase.snapshot().origin, 'origin');
});

test('Chase persists progress and origin across reconnects and live target/priority edits', () => {
  const { chase, update, runtime, sent, caught } = setup({
    chaseOptions: { enabled: true, target: 2, catchFirst: 'kills' },
    huntSlug: 'first',
    currentZone: 'first',
  });
  assert.equal(update(0), 'hunting');
  assert.equal(caught(10, 25), 'switching');
  assert.equal(chase.progress, 1);
  assert.deepEqual(chase.options.run, { baseline: 1, origin: 'first', week: WEEK });

  // Simulate reconnect: reset clears runtime state while keeping persisted options.run.
  chase.reset();
  chase.setRoutes(defaultScoutRoutes);
  chase.syncWeek(15, 15).receive(weeklyFrame([10, 25]));
  runtime.currentZone = 'second';
  // Live edit changes priority to gold and raises target to 3 while preserving run progress.
  chase.options = normalizeChase({ ...chase.options, target: 3, catchFirst: 'gold' });
  assert.equal(update(20, { huntSlug: 'second' }), 'switching');
  assert.equal(chase.progress, 1);
  assert.equal(chase.options.run.origin, 'first');
  assert.equal(sent.at(-1), 'third');
});

test('Chase returns to origin when no weekly targets remain in unlocked routes', () => {
  const { chase, update, runtime, sent, caught } = setup({
    chaseOptions: { enabled: true, target: 5, catchFirst: 'kills' },
    weekly: [10, 25, 133],
    huntSlug: 'origin',
    currentZone: 'origin',
  });
  // Only 'third' (pokeId 7) has an uncaught species; 'locked-zone' is above level 10.
  assert.equal(update(0), 'switching');
  assert.deepEqual(sent, ['third']);
  runtime.currentZone = 'third';
  assert.equal(update(10, { huntSlug: 'third' }), 'hunting');
  // Catch species 7 with 0 balls left -> genuine exhaustion -> return to 'origin'.
  assert.equal(caught(20, 7, { balls: {} }), 'returning');
  assert.deepEqual(sent, ['third', 'origin']);
  runtime.currentZone = 'origin';
  assert.equal(update(30, { huntSlug: 'origin' }), 'exhausted');
  assert.equal(chase.done, true);
});

test('combat lock blocks rotation without blacklisting the stalled route before travel can actually begin', () => {
  const { chase, runtime, update, sent } = setup({
    huntSlug: 'first',
    currentZone: 'first',
  });
  assert.equal(update(1), 'hunting');
  const stallAt = 1 + ROTATE_MS;
  runtime.autoSwitchXp.combatFreeAt = stallAt + 10_000;
  // Stall timer expired, but combat blocks switch -> must stay active on 'first' and NOT blacklist it!
  assert.equal(update(stallAt + 2), 'cooldown');
  assert.equal(chase.canThrow({ pokeId: 25 }, new Map(), stallAt + 2), true);
  assert.equal(chase.failures.has('first'), false);
  // Even on a subsequent tick while combat still blocks travel, 'first' remains active and throwable.
  assert.equal(update(stallAt + 5_000), 'cooldown');
  assert.equal(chase.canThrow({ pokeId: 25 }, new Map(), stallAt + 5_000), true);
  assert.deepEqual(sent, []);
  // Once combat clears, travel actually begins and 'first' is rotated out.
  assert.equal(update(stallAt + 10_000), 'switching');
  assert.deepEqual(sent, ['second']);
  assert.ok(chase.failures.get('first')?.until > stallAt + 10_000);
});

test('Chase respects protected scenes, ball stock, fainting/healing, and manual override during hunting and return', () => {
  const { update, sent, runtime, chase } = setup({
    huntSlug: 'first',
    currentZone: 'first',
  });
  assert.equal(update(0, { safari: { dentro: true } }), 'protected');
  assert.equal(update(1, { safari: null, balls: {} }), 'noBalls');
  assert.equal(update(2, { balls: { 1: 4 } }), 'hunting');
  chase.onEvent({ k: 'morte', quem: 'jogador' }, 3);
  assert.equal(update(3, { pkMud: [{ id: 1, hp: 0, maxHp: 50 }] }), 'healing');
  chase.onEvent({ k: 'revive' }, 4);
  assert.equal(update(4, { pkMud: [{ id: 1, hp: 50, maxHp: 50 }] }), 'hunting');
  // Manual route change overrides Chase immediately.
  runtime.currentZone = 'second';
  assert.equal(update(5, { huntSlug: 'second' }), 'manual');
  assert.equal(update(180000), 'manual');
  assert.deepEqual(sent, []);

  // Manual route change also takes precedence during return to origin.
  const returningRun = setup({
    chaseOptions: { enabled: true, target: 1, catchFirst: 'kills' },
    huntSlug: 'origin',
    currentZone: 'origin',
  });
  returningRun.update(0);
  returningRun.runtime.currentZone = 'first';
  returningRun.update(10, { huntSlug: 'first' });
  assert.equal(returningRun.caught(20, 25), 'returning');
  returningRun.runtime.currentZone = 'third';
  assert.equal(returningRun.update(25, { huntSlug: 'third' }), 'manual');
  assert.equal(returningRun.chase.done, false);
});

test('stalled hunts rotate, failed switches back off, and repeated failures temporarily skip the route', () => {
  const { update, sent, chase } = setup({
    huntSlug: 'first',
    currentZone: 'first',
  });
  assert.equal(update(0), 'hunting');
  assert.equal(update(ROTATE_MS), 'switching');
  assert.equal(sent.at(-1), 'second');
  assert.equal(update(ROTATE_MS + 15_000), 'failed');
  assert.equal(update(ROTATE_MS + 19_999), 'failed');
  assert.equal(update(ROTATE_MS + 20_000), 'switching');
  chase.fail(ROTATE_MS + 20_001);
  assert.equal(update(ROTATE_MS + 25_001), 'switching');
  chase.fail(ROTATE_MS + 25_002);
  // After 3 failures on 'second', Chase falls through to 'third'.
  assert.equal(update(ROTATE_MS + 31_000), 'switching');
  assert.deepEqual(sent, ['second', 'second', 'second', 'third']);
});

test('Chase avoids false manual pauses from fainting races, protected scenes, timed-out switches, null slugs, and in-flight XP transitions', () => {
  // 1) Faint event followed by a tick BEFORE hp=0/center arrives must NOT clear fainted or trigger manual.
  const faintRace = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(faintRace.update(1000), 'hunting');
  faintRace.chase.onEvent({ k: 'morte', quem: 'jogador' }, 2000);
  // Intermediate 1s tick while old hp=50 is still in state: stays healing, does NOT clear fainted.
  assert.equal(faintRace.update(2500), 'healing');
  // Now Pokemon Center arrives (before or alongside hp=0): still healing, NEVER manual.
  faintRace.runtime.currentZone = 'Pokemon Center';
  assert.equal(faintRace.update(3000, { noCentro: true, pkMud: [{ id: 1, hp: 0, maxHp: 50 }] }), 'healing');
  // Joy heals and Chase resumes traveling back out of Center.
  faintRace.chase.onEvent({ k: 'curado' }, 4000);
  assert.equal(faintRace.update(4500, { noCentro: true, pkMud: [{ id: 1, hp: 50, maxHp: 50 }] }), 'switching');
  assert.equal(faintRace.chase.manual, false);

  // 2) Pokemon Center arriving BEFORE morte/centro(morte) waits for grace period instead of instantly pausing manual.
  const centerFirst = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(centerFirst.update(1000), 'hunting');
  centerFirst.runtime.currentZone = 'Pokemon Center';
  assert.equal(centerFirst.update(2000, { noCentro: true }), 'waiting');
  assert.equal(centerFirst.chase.manual, false);
  centerFirst.chase.onEvent({ k: 'centro', motivo: 'morte' }, 2200);
  assert.equal(centerFirst.update(2300, { noCentro: true, pkMud: [{ id: 1, hp: 0, maxHp: 50 }] }), 'healing');
  assert.equal(centerFirst.chase.manual, false);

  // Genuine voluntary stay in Center with full HP pauses as manual after grace period (or immediately on desistencia).
  const manualCenter = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(manualCenter.update(1000), 'hunting');
  manualCenter.runtime.currentZone = 'Pokemon Center';
  assert.equal(manualCenter.update(2000, { noCentro: true }), 'waiting');
  assert.equal(manualCenter.update(2000 + CENTER_MANUAL_GRACE_MS, { noCentro: true }), 'manual');

  const desistencia = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(desistencia.update(1000), 'hunting');
  desistencia.chase.onEvent({ k: 'centro', motivo: 'desistencia' }, 1500);
  assert.equal(desistencia.update(1600), 'manual');

  // 3) Exiting a protected scene into Pokemon Center must NOT trigger manual.
  const fromProtected = setup({ huntSlug: 'first', currentZone: 'first' });
  assert.equal(fromProtected.update(1000), 'hunting');
  assert.equal(fromProtected.update(2000, { boss: { arena: { key: 'mewtwo' } } }), 'protected');
  fromProtected.runtime.currentZone = 'Pokemon Center';
  assert.equal(fromProtected.update(3000, { boss: null, noCentro: true }), 'switching');
  assert.equal(fromProtected.chase.manual, false);

  // 4) Chase's own hunt.select arriving after pending timeout (and transitional huntSlug: null) must NOT trigger manual.
  const lateArrival = setup({ huntSlug: 'origin', currentZone: 'origin' });
  assert.equal(lateArrival.update(1000), 'switching');
  assert.deepEqual(lateArrival.sent, ['first']);
  // Transitional null huntSlug while switching must not trigger manual.
  assert.equal(lateArrival.update(2000, { huntSlug: null }), 'switching');
  assert.equal(lateArrival.chase.manual, false);
  // Pending times out at 15s -> fails, then server completes our own switch to 'first' 1s later.
  assert.equal(lateArrival.update(16_500, { huntSlug: 'origin' }), 'failed');
  lateArrival.runtime.currentZone = 'first';
  assert.equal(lateArrival.update(22_000, { huntSlug: 'first' }), 'hunting');
  assert.equal(lateArrival.chase.manual, false);

  // 5) In-flight Auto Switch XP transition registered via allowTransition must NOT trigger manual.
  const fromXp = setup({ huntSlug: 'origin', currentZone: 'origin' });
  fromXp.chase.allowTransition('second', 1000);
  assert.equal(fromXp.update(1000), 'switching');
  fromXp.runtime.currentZone = 'second';
  assert.equal(fromXp.update(1500, { huntSlug: 'second' }), 'switching');
  assert.equal(fromXp.chase.manual, false);
});

test('Chase stays committed to current route until its uncaught species are caught, even when Scout rates shift, and extends timer on active throws', () => {
  const { chase, update, sent } = setup({
    chaseOptions: { enabled: true, target: 3, catchFirst: 'kills' },
    huntSlug: 'first',
    currentZone: 'first',
  });
  assert.equal(update(1000), 'hunting');
  assert.deepEqual(sent, []);

  // Route Scout refreshes and now ranks 'second' higher than 'first' (e.g. telemetry drift / level-up).
  // Because 'first' still has uncaught species (25), Chase MUST stay on 'first'.
  chase.setRoutes([
    { slug: 'first', accessible: true, defeatable: true, clearsPerHour: 100, partnerXpPerHour: 2000, coinsPerHour: 800 },
    { slug: 'second', accessible: true, defeatable: true, clearsPerHour: 250, partnerXpPerHour: 5000, coinsPerHour: 900 },
    { slug: 'third', accessible: true, defeatable: true, clearsPerHour: 60, partnerXpPerHour: 3000, coinsPerHour: 2400 },
  ]);
  assert.equal(update(61_000), 'hunting');
  assert.deepEqual(sent, []);

  // Actively throwing at uncaught species on 'first' extends the stall timer past ROTATE_MS.
  chase.noteTargetAttempt(1000 + ROTATE_MS - 10_000);
  assert.equal(update(1000 + ROTATE_MS + 5_000), 'hunting');
  assert.deepEqual(sent, []);

  // Safety cap (MAX_STALL_MS) still rotates eventually if nothing is ever caught.
  assert.equal(update(1000 + MAX_STALL_MS + 1), 'switching');
  assert.deepEqual(sent, ['second']);
});

test('Auto Capture throws concurrently at same-species bodies and up to remaining distinct species budget without overshooting', () => {
  const multiZones = [
    { slug: 'multi', level: 1, spawns: [{ pokeId: 133, weight: 5 }, { pokeId: 7, weight: 5 }, { pokeId: 25, weight: 5 }] },
  ];
  const chase = new PokedexChase({ enabled: true, target: 1, catchFirst: 'kills' });
  chase.setRoutes([{ slug: 'multi', accessible: true, defeatable: true, clearsPerHour: 100, partnerXpPerHour: 1000, coinsPerHour: 500 }]);
  const stateStore = createPlayerStateStore();
  const runtime = {
    player: stateStore({
      full: true, level: 10, balls: { 1: 10 }, pokedex: { 25: { c: 1 } }, huntSlug: 'multi',
      activeId: '1', pokemons: [{ id: 1, hp: 50, maxHp: 50 }],
    }),
    welcome: { zones: multiZones, worldRules: { ballCatalog: [{ id: 1, catchRate: 1 }] } },
    autoSwitchXp: {},
    currentZone: 'multi',
  };
  chase.syncWeek(100, 100).receive(weeklyFrame([25]));
  chase.update(runtime, 100, 100, () => 1);
  assert.equal(chase.status, 'hunting');

  const catalog = new Map([
    [133, { name: 'Eevee', looktype: 99 }],
    [7, { name: 'Squirtle', looktype: 7 }],
    [25, { name: 'Pikachu', looktype: 25 }],
  ]);
  const ac = capture.createAutoCaptureState();
  ac.enabled = true;
  ac.shouldThrow = mob => chase.canThrow(mob, catalog, 105);
  ac.getThrowKey = mob => chase.throwKey(mob, catalog, 105);
  ac.getMaxDistinctKeys = () => chase.remainingSpecies(105);
  capture.updateAutoCapturePlayer(ac, runtime.player, runtime.welcome.worldRules.ballCatalog);
  capture.updateAutoCaptureField(ac, {
    mobs: [
      { s: 1, n: 'Eevee', x: true, xr: 10_000 },
      { s: 2, n: 'Squirtle', x: true, xr: 15_000 },
      { s: 3, n: 'Shiny Eevee', x: true, xr: 20_000 },
      { s: 4, n: 'Pikachu', x: true, xr: 5_000 },
    ],
  }, { now: 100 });

  // Target remaining = 1: throws at BOTH Eevee bodies (slots 1 and 3) concurrently,
  // skips Squirtle (slot 2) to prevent overshooting distinct-species goal, and skips caught Pikachu (slot 4).
  const batch1 = capture.collectAutoCaptureThrows(ac, 105);
  assert.deepEqual(batch1.map(r => r.slot), [1, 3]);

  // Raise target to 2 -> remaining = 2 -> Squirtle (slot 2) is ALSO eligible concurrently!
  chase.options.target = 2;
  const batch2 = capture.collectAutoCaptureThrows(ac, 105);
  assert.deepEqual(batch2.map(r => r.slot), [2]);

  // Capturing Eevee with speciesId stops further Eevee throws immediately while Squirtle stays eligible (remaining = 1).
  chase.onEvent({ k: 'capturado', slot: 1, pokemon: { speciesId: 133 } }, 105);
  assert.equal(chase.canThrow({ pokeId: 133 }, catalog, 105), false);
  assert.equal(chase.canThrow({ pokeId: 7 }, catalog, 105), true);
  // Capturing Squirtle too blocks all throws until Weekly Top Catch confirms.
  chase.onEvent({ k: 'capturado', slot: 2, pokemon: { speciesId: 7 } }, 105);
  assert.equal(chase.canThrow({ pokeId: 7 }, catalog, 105), false);
});

test('Auto Capture serializes Chase throws, waits for weekly confirmation and retries encounters after misses', () => {
  const { chase, runtime, update, caught } = setup({
    chaseOptions: { enabled: true, target: 1, catchFirst: 'xp' },
    huntSlug: 'second',
    currentZone: 'second',
  });
  assert.equal(update(0), 'hunting');
  const catalog = new Map([
    [133, { name: 'Eevee', looktype: 99 }],
    [13025, { name: 'Pikachu', looktype: 50 }],
  ]);
  const state = capture.createAutoCaptureState();
  state.enabled = true;
  state.shouldThrow = mob => chase.canThrow(mob, catalog, 5);
  capture.updateAutoCapturePlayer(state, runtime.player, runtime.welcome.worldRules.ballCatalog);
  capture.updateAutoCaptureField(state, {
    mobs: [
      { s: 1, n: 'Shiny Eevee', x: true },
      { s: 2, lt: 99, x: true },
      { s: 3, n: 'UnknownMob', x: true },
      { s: 4, n: 'Eevee', ch: true, x: true },
    ],
  }, { now: 0 });
  // Serialized: only ONE throw is queued even though slots 1 and 2 are both eligible.
  const firstQueue = capture.collectAutoCaptureThrows(state, 1);
  assert.deepEqual(firstQueue.map(q => q.slot), [1]);
  assert.equal(capture.isAutoCaptureThrowCurrent(state, firstQueue[0], 2), true);
  assert.deepEqual(capture.collectAutoCaptureThrows(state, 2), []);

  // Miss/flee finishes slot 1 without advancing Dex; Chase pursues the next eligible encounter (slot 2).
  capture.markAutoCaptureThrowSent(state, firstQueue[0].requestId, 2);
  capture.reportAutoCaptureSendResult(state, firstQueue[0].requestId, true, { now: 2 });
  state.mobs.get(1).finished = true;
  assert.equal(capture.isAutoCaptureThrowCurrent(state, firstQueue[0], 3), false);
  capture.confirmAutoCaptureThrow(state, firstQueue[0].requestId, { now: 3 });
  capture.updateAutoCaptureField(state, { fora: [1] }, { now: 4 });

  const secondQueue = capture.collectAutoCaptureThrows(state, 5);
  assert.deepEqual(secondQueue.map(q => q.slot), [2]);

  // Catch event holds follow-up throws until weekly confirmation.
  chase.onEvent({ k: 'capturado', slot: 2 }, 5);
  assert.equal(chase.canThrow({ pokeId: 133 }, catalog, 5), false);
  assert.equal(identifyMob({ name: 'Shiny Eevee' }, chase.active, catalog), 133);
  assert.equal(identifyMob({ name: 'UnknownMob' }, chase.active, catalog), null);

  // Historical Dex changes alone cannot confirm a weekly catch.
  update(6, { dexMud: { 133: { c: 1 } } });
  assert.equal(chase.progress, 0);
  assert.equal(caught(7, 133), 'complete');
  assert.equal(capture.isAutoCaptureThrowCurrent(state, secondQueue[0], 7), false);
});
