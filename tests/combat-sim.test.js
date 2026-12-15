'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildPartnerMoveSet,
  simulateCombatSecondsPerDefeat,
} = require('../electron/scout/combat-sim');

test('Combat simulation prefers the partner equipped moves over the species learnset', () => {
  const species = {
    pokeId: 6,
    baseHp: 78,
    baseAtk: 84,
    baseDef: 78,
    baseSpAtk: 109,
    baseSpDef: 85,
    baseSpeed: 100,
    attacks: [
      { name: 'Scratch', type: 'NORMAL', category: 'PHYSICAL', power: 40, cooldownMs: 4000, learnLevel: 1 },
      { name: 'Flamethrower', type: 'FIRE', category: 'SPECIAL', power: 90, cooldownMs: 12000, learnLevel: 1 },
      { name: 'Fire Blast', type: 'FIRE', category: 'SPECIAL', power: 110, cooldownMs: 16000, learnLevel: 1 },
    ],
  };
  const partner = {
    speciesId: 6,
    level: 50,
    attacks: [{ name: 'flamethrower' }],
  };

  const moves = buildPartnerMoveSet(partner, species);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].name, 'Flamethrower');
  assert.equal(moves[0].power, 90);
  assert.equal(moves[0].type, 'FIRE');

  // The species learnset still supplies moves when the partner snapshot has no move list.
  assert.equal(buildPartnerMoveSet({ speciesId: 6, level: 50 }, species).length, 3);
  // An equipped move missing from the compact catalog with its own power is retained.
  const custom = buildPartnerMoveSet({
    speciesId: 6,
    level: 50,
    attacks: [{ name: 'Custom Beam', type: 'PSYCHIC', power: 80, cooldownMs: 9000 }],
  }, species);
  assert.equal(custom.length, 1);
  assert.equal(custom[0].name, 'Custom Beam');
  assert.equal(custom[0].power, 80);

  // An empty attacks array must not hide a non-empty moves/golpes list.
  const movesFallback = buildPartnerMoveSet({
    speciesId: 6,
    level: 50,
    attacks: [],
    moves: [{ name: 'Scratch' }],
  }, species);
  assert.deepEqual(movesFallback.map((move) => move.name), ['Scratch']);
  const golpesFallback = buildPartnerMoveSet({
    speciesId: 6,
    level: 50,
    attacks: [],
    golpes: [{ name: 'Fire Blast' }],
  }, species);
  assert.deepEqual(golpesFallback.map((move) => move.name), ['Fire Blast']);
});
