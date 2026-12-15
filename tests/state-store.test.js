'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPlayerStateStore } = require('../electron/scout/state-store');

test('player state store preserves the party array until its membership or a member changes', () => {
  const store = createPlayerStateStore();
  const firstPokemon = { id: 1, level: 10 };
  const secondPokemon = { id: 2, level: 8 };
  const initial = store({
    full: true,
    level: 20,
    pokemons: [firstPokemon, secondPokemon],
  });

  const scalarUpdate = store({ level: 21 });
  assert.strictEqual(scalarUpdate.pokemons, initial.pokemons);

  const memberUpdate = store({ updatedPokemons: [{ id: 2, level: 9 }] });
  assert.notStrictEqual(memberUpdate.pokemons, scalarUpdate.pokemons);
  assert.equal(memberUpdate.pokemons[1].level, 9);

  const removal = store({ removedPokemonIds: [1] });
  assert.notStrictEqual(removal.pokemons, memberUpdate.pokemons);
  assert.deepEqual(removal.pokemons.map((pokemon) => pokemon.id), [2]);
});

test('player state store keys party ids by string across full snapshots and deltas', () => {
  const store = createPlayerStateStore();
  const initial = store({
    full: true,
    level: 20,
    activeId: 15,
    pokemons: [{ id: 15, level: 10 }, { id: 25, level: 8 }],
  });
  assert.equal(initial.activeId, '15');

  // An update can repeat the same numeric id as a string; the map must not grow a duplicate row.
  const updated = store({ activeId: '15', updatedPokemons: [{ id: '15', level: 11 }] });
  assert.equal(updated.pokemons.length, 2);
  assert.equal(updated.pokemons.find((pokemon) => String(pokemon.id) === '15').level, 11);

  const removal = store({ activeId: '15', removedPokemonIds: ['15'] });
  assert.deepEqual(removal.pokemons.map((pokemon) => pokemon.id), [25]);
  assert.equal(removal.activeId, '15');
});
