'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidHuntSlug,
  resolveBestXpRoute,
  getHuntSwitchLockDelayMs,
  buildAutoSwitchXpSignatures,
} = require('../electron/auto-switch-xp');

test('Auto Switch XP chooses the highest-XP accessible and defeatable route', () => {
  const report = {
    routes: [
      { slug: 'locked', accessible: false, defeatable: true, partnerXpPerHour: 500 },
      { slug: 'too-hard', accessible: true, defeatable: false, partnerXpPerHour: 400 },
      { slug: 'safe-route', accessible: true, defeatable: true, partnerXpPerHour: 100 },
      { slug: 'best-route', accessible: true, defeatable: true, partnerXpPerHour: 250 },
    ],
  };

  assert.equal(resolveBestXpRoute(report).slug, 'best-route');
  assert.equal(resolveBestXpRoute({ routes: [] }), null);
});

test('Auto Switch XP only accepts safe official hunt slugs', () => {
  assert.equal(isValidHuntSlug('kanto-route-1'), true);
  assert.equal(isValidHuntSlug('outland.zone_2'), true);
  assert.equal(isValidHuntSlug(''), false);
  assert.equal(isValidHuntSlug('route/1'), false);
  assert.equal(isValidHuntSlug('x'.repeat(129)), false);
});

test('Auto Switch XP observes combat, hunt-switch, and extra deadlines', () => {
  const now = 1_000_000;
  assert.equal(getHuntSwitchLockDelayMs({}, now), 0);
  assert.equal(getHuntSwitchLockDelayMs({ centroLivreEm: now + 2500 }, now), 2500);
  assert.equal(getHuntSwitchLockDelayMs({ trocaHuntLivreEm: now + 4000 }, now), 4000);
  assert.equal(
    getHuntSwitchLockDelayMs({ centroLivreEm: now + 2500, trocaHuntLivreEm: now + 4000 }, now),
    4000,
  );
  assert.equal(
    getHuntSwitchLockDelayMs({ centroLivreEm: now + 2000 }, now, [now + 5500]),
    5500,
  );
  assert.equal(getHuntSwitchLockDelayMs({ trocaHuntLivreEm: now - 1 }, now), 0);
});

test('Auto Switch XP splits major/minor signatures, includes ginasiosPodio and effectiveAutoPotion, and ignores stream viewer churn', () => {
  const player = {
    activeId: 7,
    level: 20,
    pokemons: [{ id: 7, speciesId: 25, level: 20, maxHp: 120, ivs: { hp: 31 }, stats: { attack: 90 } }],
    seasonalDay: { type: 'FIRE' },
    ginasiosPodio: { kanto: 1 },
    twitch: { pct: 25, bonus: { xp: 999999 }, oficiais: [{ login: 'alpha', espectadores: 10 }] },
  };
  const initial = buildAutoSwitchXpSignatures(player, 'catalog-1', 1, { effectiveAutoPotion: true });

  assert.deepEqual(
    buildAutoSwitchXpSignatures(
      { ...player, twitch: { ...player.twitch, oficiais: [{ login: 'alpha', espectadores: 999 }] } },
      'catalog-1',
      1,
      { effectiveAutoPotion: true },
    ),
    initial,
  );

  // Level / stats change only moves the minor signature.
  const drift = buildAutoSwitchXpSignatures(
    { ...player, pokemons: [{ ...player.pokemons[0], level: 21 }] },
    'catalog-1',
    1,
    { effectiveAutoPotion: true },
  );
  assert.equal(drift.major, initial.major);
  assert.notEqual(drift.minor, initial.minor);

  // Catalog, ginasiosPodio, and effectiveAutoPotion move the major signature.
  assert.notEqual(buildAutoSwitchXpSignatures(player, 'catalog-2', 1, { effectiveAutoPotion: true }).major, initial.major);
  assert.notEqual(
    buildAutoSwitchXpSignatures({ ...player, ginasiosPodio: { kanto: 2 } }, 'catalog-1', 1, { effectiveAutoPotion: true }).major,
    initial.major,
  );
  assert.notEqual(buildAutoSwitchXpSignatures(player, 'catalog-1', 1, { effectiveAutoPotion: false }).major, initial.major);
});
