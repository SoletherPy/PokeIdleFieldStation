'use strict';

function firstTeamPokemon(player) {
  if (!Array.isArray(player?.pokemons)) return null;
  let first = null;
  for (const pokemon of player.pokemons) {
    if (
      pokemon?.slot === null ||
      pokemon?.slot === undefined ||
      pokemon?.slot === '' ||
      typeof pokemon?.slot === 'boolean'
    ) continue;
    const slot = Number(pokemon.slot);
    if (Number.isSafeInteger(slot) && slot >= 0 && (!first || slot < Number(first.slot))) {
      first = pokemon;
    }
  }
  return first;
}

module.exports = { firstTeamPokemon };
