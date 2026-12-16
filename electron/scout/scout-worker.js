'use strict';

// Route Scout worker thread. Runs the (CPU-heavy) route/bounty simulation off the Electron
// main process so the window, game views, and automation stay responsive while it runs.
// The species catalog and per-slot world data are sent once and cached here.

const { parentPort } = require('node:worker_threads');
const { createFieldTelemetry } = require('./field-telemetry');
const { clearCombatMemo } = require('./route-evaluator');
const { evaluatePreparedSlotScout, slimScoutResultForUi } = require('./slot-evaluation');

let catalog = { revision: null, speciesMap: new Map() };
const worlds = new Map();

function handleEvaluate(id, request) {
  if (request.catalogRevision !== catalog.revision) {
    throw new Error('Route Scout worker is missing the current species catalog.');
  }
  const world = worlds.get(request.slotId);
  if (!world || world.revision !== request.worldRevision) {
    throw new Error('Route Scout worker is missing the current zone data.');
  }
  const result = evaluatePreparedSlotScout({
    slotId: request.slotId,
    catalogVersion: request.catalogVersion,
    trainerLevel: request.trainerLevel,
    partner: request.partner,
    preferences: request.preferences,
    includeBountyBoard: request.includeBountyBoard,
    context: {
      speciesCatalog: catalog.speciesMap,
      zones: world.zones,
      worldRules: world.worldRules,
      player: request.player,
      fieldTelemetry: createFieldTelemetry(request.telemetry),
    },
  });
  parentPort.postMessage({
    type: 'result',
    id,
    result: request.slimForUi ? slimScoutResultForUi(result) : result,
  });
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'catalog') {
    const speciesMap = new Map();
    for (const species of message.species ?? []) {
      if (species && Number.isFinite(Number(species.pokeId))) {
        speciesMap.set(Number(species.pokeId), species);
      }
    }
    catalog = { revision: message.revision, speciesMap };
    clearCombatMemo();
    return;
  }
  if (message.type === 'world') {
    worlds.set(message.slotId, {
      revision: message.revision,
      zones: message.zones ?? [],
      worldRules: message.worldRules ?? {},
    });
    return;
  }
  if (message.type === 'forget-world') {
    worlds.delete(message.slotId);
    return;
  }
  if (message.type === 'evaluate') {
    try {
      handleEvaluate(message.id, message.request);
    } catch (error) {
      parentPort.postMessage({ type: 'error', id: message.id, error: error?.message || String(error) });
    }
  }
});
