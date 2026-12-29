'use strict';

const {
  REGION_CATALOG,
  NATIONAL_DEX_GENERATIONS,
  RANKING_METRICS,
} = require('./constants');
const { dexKey } = require('../weekly-top-catch');

function normalizeRankingMode(mode) {
  return typeof mode === 'string' && Object.hasOwn(RANKING_METRICS, mode) ? mode : 'xp';
}

function readZoneLevel(zone) {
  return Number(zone?.level ?? zone?.nivel) || 1;
}

function readZoneTitle(zone) {
  return zone?.name ?? zone?.nome ?? zone?.slug ?? '';
}

function readZoneSpawns(zone) {
  const entries = zone?.spawns ?? zone?.species ?? zone?.especies ?? [];
  return Array.isArray(entries) ? entries : [];
}

function readSpawnWeight(entry) {
  return Number(entry?.weight ?? entry?.points ?? entry?.pontos) || 0;
}

function lookupSpecies(catalog, speciesId) {
  if (!catalog || speciesId == null) {
    return null;
  }
  const numericId = Number(speciesId);
  if (typeof catalog.get === 'function') {
    return (
      catalog.get(numericId) ??
      catalog.get(speciesId) ??
      catalog.get(String(speciesId)) ??
      null
    );
  }
  if (typeof catalog === 'object') {
    return catalog[numericId] ?? catalog[speciesId] ?? null;
  }
  return null;
}

function extractSpeciesTypes(species) {
  return [species?.type1, species?.type2]
    .filter(Boolean)
    .map((typeName) => String(typeName).toUpperCase());
}

function inferGenerationFromDexId(pokeId) {
  const numericId = Number(pokeId);
  if (!Number.isFinite(numericId) || numericId <= 0) {
    return null;
  }
  const nationalDex = numericId <= 1025 ? numericId : numericId % 1000;
  if (nationalDex <= 0) {
    return null;
  }
  for (const [maxDex, generationId] of NATIONAL_DEX_GENERATIONS) {
    if (nationalDex <= maxDex) {
      return generationId;
    }
  }
  return null;
}

function isOutlandHunt(zone) {
  const region = zone?.region ?? zone?.regiao;
  if (zone?.area === 'outland' || region === 'outland') return true;
  if (zone?.area || region) return false;
  // For hunts missing map metadata, follow shared/outland.mjs after the
  // legacy ID remap. A single variant on a mixed route is not sufficient.
  const spawns = readZoneSpawns(zone).filter(spawn => readSpawnWeight(spawn) > 0);
  return spawns.length > 0 && spawns.every(spawn => {
    const key = dexKey(Number(spawn.pokeId));
    return key >= 2001 && key < 2059;
  });
}

function resolveZoneRegion(zone) {
  if (!zone || typeof zone !== 'object') {
    return null;
  }
  if (isOutlandHunt(zone)) return 'outland';
  const explicit = zone.region ?? zone.regiao;
  if (explicit) {
    return explicit;
  }

  const generationWeights = new Map();
  for (const spawn of readZoneSpawns(zone)) {
    const weight = readSpawnWeight(spawn);
    if (weight <= 0) continue;
    const gen = inferGenerationFromDexId(spawn?.pokeId);
    if (gen) {
      const current = generationWeights.get(gen) ?? 0;
      generationWeights.set(gen, current + weight);
    }
  }

  const dominantGen = [...generationWeights.entries()]
    .sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;

  const matched = REGION_CATALOG.find(
    (entry) => entry.area === zone.area && (entry.generation == null || entry.generation === dominantGen),
  );
  return matched?.id ?? zone.area ?? null;
}

/**
 * Maintains an immutable-snapshot player state from full server snapshots
 * and incremental WebSocket delta frames.
 */
function createPlayerStateStore() {
  let baseFields = null;
  let partyById = new Map();
  let partySnapshot = [];
  let partyDirty = true;

  function snapshot() {
    if (partyDirty) {
      partySnapshot = [...partyById.values()];
      partyDirty = false;
    }
    return {
      ...baseFields,
      pokemons: partySnapshot,
    };
  }

  function normalizeScalarFields(fields) {
    if (fields && fields.activeId != null) {
      return { ...fields, activeId: String(fields.activeId) };
    }
    return fields;
  }

  function buildPartyMap(members) {
    const map = new Map();
    for (const member of (members ?? [])) {
      if (member && member.id !== undefined) {
        map.set(String(member.id), member);
      }
    }
    return map;
  }

  function applyUpdate(frame) {
    if (!frame || typeof frame !== 'object') {
      return baseFields ? snapshot() : null;
    }

    const {
      full,
      cheio,
      pokemons: fullParty,
      updatedPokemons,
      pkMud,
      removedPokemonIds,
      pkFora,
      updatedPokedex,
      dexMud,
      removedPokedexKeys,
      dexFora,
      ...rawScalarFields
    } = frame;
    const scalarFields = normalizeScalarFields(rawScalarFields);

    if (full || cheio || !baseFields) {
      baseFields = { ...scalarFields };
      partyById = buildPartyMap(fullParty);
      partyDirty = true;
      return snapshot();
    }

    Object.assign(baseFields, scalarFields);

    if (Array.isArray(fullParty)) {
      partyById = buildPartyMap(fullParty);
      partyDirty = true;
    }
    for (const updated of (updatedPokemons ?? pkMud ?? [])) {
      if (updated && updated.id !== undefined) {
        const id = String(updated.id);
        const previous = partyById.get(id);
        if (previous !== updated) {
          // A delta can carry just current HP or XP. Only a snapshot replaces
          // the party. Explicit null and zero still overwrite prior readings.
          partyById.set(id, previous ? { ...previous, ...updated } : updated);
          partyDirty = true;
        }
      }
    }
    for (const removedId of (removedPokemonIds ?? pkFora ?? [])) {
      if (partyById.delete(String(removedId))) partyDirty = true;
    }

    const pokedexAdditions = updatedPokedex ?? dexMud;
    const pokedexRemovals = removedPokedexKeys ?? dexFora;
    if (pokedexAdditions || pokedexRemovals) {
      baseFields.pokedex = {
        ...(baseFields.pokedex ?? {}),
        ...(pokedexAdditions ?? {}),
      };
      for (const dexKey of (pokedexRemovals ?? [])) {
        delete baseFields.pokedex[dexKey];
      }
    }

    return snapshot();
  }

  applyUpdate.merge = applyUpdate;
  applyUpdate.getState = () => (baseFields ? snapshot() : null);
  applyUpdate.reset = () => {
    baseFields = null;
    partyById = new Map();
    partySnapshot = [];
    partyDirty = true;
  };

  return applyUpdate;
}

module.exports = {
  normalizeRankingMode,
  readZoneLevel,
  readZoneTitle,
  readZoneSpawns,
  readSpawnWeight,
  lookupSpecies,
  extractSpeciesTypes,
  inferGenerationFromDexId,
  isOutlandHunt,
  resolveZoneRegion,
  createPlayerStateStore,
};
