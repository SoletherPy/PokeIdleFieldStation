'use strict';

// The standalone page has no Electron bridge. Its sessions and Scout figures are fixtures.
function createPreviewClient() {
  const ids = ['main', 'farm-1', 'farm-2', 'farm-3'];
  const partners = ['Mossback', 'Cinderhorn', 'Brookbill', 'Cavern Snail'];
  const listeners = new Set();
  const defaults = {
    gameUrl: 'https://pokeidle.io/app', autoStartAll: false, lowRamMode: true,
    farmFpsCap: 15, muteFarmsByDefault: true,
    accounts: ids.map((id, i) => ({ id, name: i ? `Farm ${i}` : 'Main', role: i ? 'Farm account' : 'Main account' })),
  };
  let config = structuredClone(defaults);
  let viewMode = 'dashboard';
  let activeSlot = 'main';
  const slots = Object.fromEntries(ids.map((id, i) => [id, {
    id, status: 'hibernated', muted: i !== 0, connected: false, pokemonListRevision: 0,
  }]));
  const sampleRoutes = [
    { title: 'Heather Ridge', region: 'kanto', level: 18, partnerXpPerHour: 4100, coinsPerHour: 760, shiniesPerHour: 0.03, shardsPerHour: 0.2 },
    { title: 'Brook Pass', region: 'johto', level: 12, partnerXpPerHour: 3200, coinsPerHour: 930, shiniesPerHour: 0.05, shardsPerHour: 0.1 },
    { title: 'Fogbank Trail', region: 'kanto', level: 26, partnerXpPerHour: 4600, coinsPerHour: 580, shiniesPerHour: 0.02, shardsPerHour: 0.3 },
  ];

  function state() {
    const bySlot = Object.fromEntries(ids.map((id, i) => [id, slots[id].connected ? 114 + 8 * i : 0]));
    const sharedMB = 72;
    return structuredClone({
      version: 'preview', dataDirectory: '—', viewMode, activeSlot, config, slots, catalogLoaded: true,
      memory: { sharedMB, bySlot, totalMB: Object.values(bySlot).reduce((sum, n) => sum + n, sharedMB) },
    });
  }
  function emit() {
    const next = state();
    for (const listener of listeners) listener(next);
    return next;
  }
  function setRunning(id, running) {
    const slot = slots[id];
    if (running === slot.connected) return;
    const name = partners[ids.indexOf(id)];
    Object.assign(slot, {
      status: running ? 'running' : 'hibernated', connected: running, url: config.gameUrl,
      trainerLevel: running ? 24 : null, trainerXp: 700, trainerXpToNextLevel: 1800,
      currentZone: running ? 'Heather Ridge' : '', pokemonListRevision: slot.pokemonListRevision + 1,
      activePokemon: running ? { id: 1, name, level: 18, xp: 250, xpToNextLevel: 560 } : null,
      sessionSummary: running ? {
        elapsedMs: 720000, trainerXp: 340, pokemonXp: 820, netProfit: 123, gold: 152, spent: 29,
        spendComplete: true, defeats: 12, captures: 2,
        rates: { trainerXp: 1700, pokemonXp: 4100, defeats: 60, captures: 10 },
      } : null,
    });
  }
  const preference = async (_id, enabled) => ({ status: enabled ? 'enabled' : 'disabled', enabled });
  return {
    async getLocales() {
      const load = async code => {
        const response = await fetch(`locales/${encodeURIComponent(code)}.json`);
        if (!response.ok) throw new Error(`Could not load the ${code} locale file.`);
        return response.json();
      };
      const names = await load('index');
      const entries = await Promise.all(Object.keys(names).map(async code => [code, await load(code)]));
      return { names, bundles: Object.fromEntries(entries) };
    },
    getState: async () => state(),
    onStateChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async setViewMode(mode) {
      viewMode = mode;
      if (ids.includes(mode)) {
        activeSlot = mode;
        setRunning(mode, true);
      } else if (mode === 'grid' && !ids.some(id => slots[id].connected)) {
        setRunning('main', true);
      }
      return emit();
    },
    setViewportBounds: async () => {}, setOverlayOpen: async () => {},
    async slotAction(id, action) {
      if (action === 'start' || action === 'reload') setRunning(id, true);
      if (action === 'hibernate') setRunning(id, false);
      if (action === 'toggle-mute') slots[id].muted = !slots[id].muted;
      return emit();
    },
    async startAllSlots() { ids.forEach(id => setRunning(id, true)); return emit(); },
    async hibernateFarmSlots() { ids.slice(1).forEach(id => setRunning(id, false)); return emit(); },
    async saveConfig(partial) { config = { ...config, ...partial }; return emit(); },
    async resetConfig() { config = structuredClone(defaults); return emit(); },
    setAutoCapture: preference, setAutoHeal: preference, setAutoRedeemPass: preference,
    setAutoPotion: preference,
    setAutoSwitchXp: async (_id, enabled) => ({ status: enabled ? 'already-best' : 'disabled', enabled }),
    setAutoRestock: async (_id, _kind, enabled) => preference(_id, enabled),
    setAutoRestockOptions: async (_id, options) => preference(_id, Object.values(options).some(Boolean)),
    async getPokemonList(id) {
      const slot = slots[id];
      return {
        slotId: id, revision: slot.pokemonListRevision,
        pokemonList: slot.connected ? [{ ...slot.activePokemon, active: true }] : [],
      };
    },
    async evaluateScout({ slotId, rankingMode, region, accessibleOnly, includeBountyBoard }) {
      const slot = slots[slotId];
      if (!slot.connected) return { ready: false, reason: 'not-started', slotId };
      const metric = { xp: 'partnerXpPerHour', gold: 'coinsPerHour', shiny: 'shiniesPerHour', shards: 'shardsPerHour' }[rankingMode];
      const routes = sampleRoutes.filter(r => (!region || r.region === region) && (!accessibleOnly || r.level <= slot.trainerLevel))
        .map(r => ({ ...r, accessible: r.level <= slot.trainerLevel, defeatable: true, clearsPerHour: 60, clearDurationSec: 60 }))
        .sort((a, b) => b[metric] - a[metric]);
      return {
        ready: true, slotId, trainerLevel: slot.trainerLevel,
        report: { routes, availableRegions: [{ id: 'kanto' }, { id: 'johto' }], computeTimeMs: 0,
          partner: { stats: { hp: 86, atk: 44, def: 52, spAtk: 40, spDef: 31, speed: 28 } } },
        bountyBoard: includeBountyBoard ? { slots: [{ hasRoll: false }, { isLocked: true }] } : undefined,
      };
    },
  };
}

window.fieldStationPreview = createPreviewClient();
