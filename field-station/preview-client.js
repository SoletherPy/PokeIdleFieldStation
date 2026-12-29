'use strict';

// The standalone page has no Electron bridge. Its sessions and Scout figures are fixtures.
function createPreviewClient() {
  const ids = ['main', 'farm-1', 'farm-2', 'farm-3'];
  const partners = ['Mossback', 'Cinderhorn', 'Brookbill', 'Cavern Snail'];
  const listeners = new Set();
  const marketListeners = new Set();
  const shortcutListeners = new Set();
  const updateListeners = new Set();
  const defaults = {
    gameUrl: 'https://pokeidle.io/app',
    autoStartAll: false,
    lowRamMode: true,
    performanceProfile: 'balanced',
    unfocusedFpsCap: 5,
    hardwareAcceleration: true,
    farmFpsCap: 15,
    muteFarmsByDefault: true,
    mutedBySlot: {},
    theme: 'lookout',
    motionMode: 'full',
    heroCycle: 'auto',
    gridLayout: '2x2',
    gridFocusSlot: 'main',
    gridPairSlots: ['main', 'farm-1'],
    minimizeToTray: false,
    closeToTray: false,
    ramGuard: { enabled: false, thresholdMB: 2500, action: 'notify', cooldownSec: 300 },
    watchdog: { enabled: false, maxSlotMB: 1000, sustainedSec: 300, cooldownMin: 60 },
    notifications: {
      enabled: false, slotCrash: true, streamAlert: true,
      restockWarning: true, updateReady: true, shinyCatch: false,
    },
    windowBounds: { width: 1440, height: 900 },
    accounts: ids.map((id, i) => ({ id, name: i ? `Farm ${i}` : 'Main', role: i ? 'Farm account' : 'Main account' })),
  };
  let config = structuredClone(defaults);
  let configRevision = 1;
  let stateRevision = 0;
  let viewMode = 'dashboard';
  let activeSlot = 'main';
  let viewer = null;
  const memoryHistory = [];
  const cacheBytesBySlot = Object.fromEntries(ids.map((id, i) => [id, i === 0 ? 1_240_000 : 620_000]));
  const updateState = { status: 'idle', version: null, percent: null, error: null, manualOnly: true };
  const slots = Object.fromEntries(ids.map((id, i) => [id, {
    id, status: 'hibernated', muted: i !== 0, connected: false, pokemonListRevision: 0,
    welcomeRevision: 0,
    marketActivity: [],
    chase: { status: 'waiting', slug: null, progress: 0, origin: null },
    autoCapture: { enabled: false, status: 'disabled', stats: { thrown: 0, captured: 0 } },
    automations: {
      autoCapture: false,
      autoSwitchXp: false,
      autoRedeemPass: false,
      autoRestock: { refillPotions: false, refillPokeballs: false, refillRevives: false },
    },
  }]));
  const marketFixtures = {
    main: {
      catalog: [[70000, 'Boss Token'], [70011, 'Key Fragment'], [70024, 'Shiny Stone Fragment']],
      books: {
        '70000:gold': [
          { price: 12000, units: 5, held: 2 },
          { price: 12500, units: 8, held: 0 },
          { price: 13200, units: 12, held: 0 },
        ],
        '70000:gems': [
          { price: 38, units: 4, held: 1 },
          { price: 42, units: 6, held: 0 },
          { price: 45, units: 10, held: 0 },
        ],
        '70011:gold': [
          { price: 4500, units: 10, held: 0 },
          { price: 4800, units: 15, held: 3 },
        ],
        '70011:gems': [
          { price: 14, units: 3, held: 0 },
          { price: 16, units: 9, held: 2 },
        ],
        '70024:gold': [],
        '70024:gems': [{ price: 28, units: 2, held: 0 }],
      },
      history: {
        '70000:gold': [12900, 12750, 12800, 12600, 12450, 12500, 12250, 12300, 12150, 12000],
        '70000:gems': [43, 42, 44, 41, 40, 41, 39, 40, 39, 38],
        '70011:gold': [4300, 4350, 4400, 4550, 4600, 4500, 4450, 4500],
        '70011:gems': [16, 15, 15, 16, 15, 14, 15, 14],
        '70024:gold': [],
        '70024:gems': [31, 30, 29, 30, 29, 28],
      },
      avg7d: {
        '70000:gold': { avg: 12480, units: 342 },
        '70000:gems': { avg: 41, units: 128 },
        '70011:gold': { avg: 4460, units: 615 },
        '70011:gems': { avg: 15, units: 94 },
        '70024:gold': null,
        '70024:gems': { avg: 30, units: 41 },
      },
    },
    'farm-1': {
      catalog: [[70000, 'Boss Token'], [70011, 'Key Fragment']],
      books: {
        '70000:gold': [{ price: 11800, units: 3, held: 1 }, { price: 12400, units: 7, held: 0 }],
        '70000:gems': [{ price: 36, units: 2, held: 0 }, { price: 41, units: 5, held: 1 }],
        '70011:gold': [{ price: 4400, units: 6, held: 0 }],
        '70011:gems': [{ price: 13, units: 4, held: 0 }],
      },
      history: {
        '70000:gold': [12400, 12300, 12100, 12200, 12000, 11900, 11800],
        '70000:gems': [40, 39, 38, 39, 37, 36],
        '70011:gold': [4550, 4500, 4450, 4400],
        '70011:gems': [15, 14, 14, 13],
      },
      avg7d: {
        '70000:gold': { avg: 12150, units: 210 },
        '70000:gems': { avg: 38, units: 86 },
        '70011:gold': { avg: 4480, units: 310 },
        '70011:gems': { avg: 14, units: 52 },
      },
    },
    'farm-2': {
      catalog: [[70000, 'Boss Token'], [70011, 'Key Fragment']],
      books: {
        '70000:gold': [{ price: 12100, units: 4, held: 0 }],
        '70000:gems': [{ price: 39, units: 5, held: 2 }],
        '70011:gold': [{ price: 4600, units: 8, held: 1 }],
        '70011:gems': [{ price: 15, units: 6, held: 0 }],
      },
      history: {
        '70000:gold': [12300, 12250, 12200, 12150, 12100],
        '70000:gems': [41, 40, 40, 39],
        '70011:gold': [4500, 4550, 4600],
        '70011:gems': [16, 15, 15],
      },
      avg7d: {
        '70000:gold': { avg: 12200, units: 180 },
        '70000:gems': { avg: 40, units: 70 },
        '70011:gold': { avg: 4550, units: 240 },
        '70011:gems': { avg: 15, units: 44 },
      },
    },
    'farm-3': {
      catalog: [[70000, 'Boss Token'], [70011, 'Key Fragment']],
      books: {
        '70000:gold': [{ price: 12300, units: 6, held: 0 }],
        '70000:gems': [{ price: 40, units: 3, held: 1 }],
        '70011:gold': [{ price: 4700, units: 9, held: 0 }],
        '70011:gems': [{ price: 17, units: 5, held: 0 }],
      },
      history: {
        '70000:gold': [12100, 12150, 12200, 12250, 12300],
        '70000:gems': [38, 39, 39, 40],
        '70011:gold': [4600, 4650, 4700],
        '70011:gems': [16, 16, 17],
      },
      avg7d: {
        '70000:gold': { avg: 12210, units: 155 },
        '70000:gems': { avg: 39, units: 62 },
        '70011:gold': { avg: 4620, units: 195 },
        '70011:gems': { avg: 16, units: 38 },
      },
    },
  };
  function buildMarketSummary(slotId) {
    const fixture = marketFixtures[slotId];
    if (!fixture) return {};
    const summary = {};
    for (const [itemId] of fixture.catalog) {
      const gold = fixture.books[`${itemId}:gold`] || [];
      const gems = fixture.books[`${itemId}:gems`] || [];
      summary[itemId] = {
        gold: gold.length ? gold[0].price : null,
        gems: gems.length ? gems[0].price : null,
      };
    }
    return summary;
  }
  // Only the offline preview exposes these controls. The desktop bridge never accepts fixtures.
  const marketPreview = {
    catalogReads: {},
    setFixture(id, fixture) { marketFixtures[id] = fixture; },
    publish(packet) {
      for (const listener of marketListeners) listener(structuredClone(packet));
    },
  };
  const sampleRoutes = [
    { title: 'Heather Ridge', region: 'kanto', level: 18, partnerXpPerHour: 4100, coinsPerHour: 760, shiniesPerHour: 0.03, shardsPerHour: 0.2 },
    { title: 'Brook Pass', region: 'johto', level: 12, partnerXpPerHour: 3200, coinsPerHour: 930, shiniesPerHour: 0.05, shardsPerHour: 0.1 },
    { title: 'Fogbank Trail', region: 'kanto', level: 26, partnerXpPerHour: 4600, coinsPerHour: 580, shiniesPerHour: 0.02, shardsPerHour: 0.3 },
  ];

  function computeMemory() {
    const bySlot = Object.fromEntries(ids.map((id, i) => [id, slots[id].connected ? 114 + 8 * i : 0]));
    const sharedMB = 72;
    const sf = streamFarmState();
    let streamsMB = 0;
    for (const account of Object.values(sf.accounts)) {
      for (const platformData of Object.values(account)) {
        if (!platformData.streams.length) {
          continue;
        }
        streamsMB += 24;
      }
    }
    const slotsMB = Object.values(bySlot).reduce((sum, n) => sum + n, 0);
    const totalMB = slotsMB + sharedMB + streamsMB;
    const now = Date.now();
    const last = memoryHistory[memoryHistory.length - 1];
    if (!last || now - last.t >= 5000 || last.totalMB !== totalMB) {
      memoryHistory.push({ t: now, at: now, totalMB, sharedMB, slotsMB, streamsMB });
      if (memoryHistory.length > 40) memoryHistory.shift();
    }
    return {
      sf,
      memory: { sharedMB, bySlot, slotsMB, streamsMB, totalMB, history: memoryHistory },
    };
  }

  function buildStreamSummary(sf) {
    let hasError = false;
    const accounts = Object.fromEntries(ids.map(id => [id, Object.fromEntries(['twitch', 'kick'].map(platform => {
      const entry = sf.accounts[id][platform];
      const entryError = Boolean(entry.lastFailure || entry.blockedUntil);
      if (entryError) hasError = true;
      return [platform, {
        enabled: Boolean(entry.prefs?.enabled),
        mode: entry.mode,
        status: entry.status,
        hasError: entryError,
      }];
    }))]));
    return {
      maxTotalStreams: sf.maxTotalStreams,
      openStreams: sf.openStreams,
      watching: sf.watching,
      enabledCount: sf.enabledCount,
      hasError,
      viewer: sf.viewer,
      accounts,
    };
  }

  function state() {
    const { sf, memory } = computeMemory();
    const streamMode = (viewMode === 'streams' || viewMode === 'stream') ? 'full' : 'summary';
    return structuredClone({
      version: 'preview',
      dataDirectory: '—',
      platform: 'preview',
      stateRevision: ++stateRevision,
      configRevision,
      viewMode,
      activeSlot,
      streamMode,
      streamSummary: buildStreamSummary(sf),
      config,
      slots,
      catalogLoaded: true,
      memory,
      update: updateState,
      streamFarm: streamMode === 'full' ? sf : null,
    });
  }
  function emit(next = state()) {
    for (const listener of listeners) listener(next);
    return next;
  }
  function setRunning(id, running) {
    const slot = slots[id];
    if (running === slot.connected) return;
    const name = partners[ids.indexOf(id)];
    Object.assign(slot, {
      status: running ? 'running' : 'hibernated', connected: running, url: config.gameUrl,
      welcomeRevision: slot.welcomeRevision + 1,
      trainerLevel: running ? 24 : null, trainerXp: 700, trainerXpToNextLevel: 1800,
      currentZone: running ? 'Heather Ridge' : '', pokemonListRevision: slot.pokemonListRevision + 1,
      automationActivity: running
        ? { capture: 'ready', xp: 'onRoute', route: 'Heather Ridge', restock: 'ready', pass: 'claimed' } : null,
      activePokemon: running ? { id: 1, name, level: 18, xp: 250, xpToNextLevel: 560 } : null,
      sessionSummary: running ? {
        elapsedMs: 720000, trainerXp: 340, pokemonXp: 820, netProfit: 123, gold: 152, spent: 29,
        spendComplete: true, defeats: 12, captures: 2,
        rates: { trainerXp: 1700, pokemonXp: 4100, defeats: 60, captures: 10 },
      } : null,
    });
  }
  // Stream farm fixture: Main watches a Twitch channel in Lite mode, everything else is off.
  const streamPrefs = () => ({
    enabled: false, mode: 'lite', concurrencyCap: 2, autoRedeem: true,
    bonuses: ['xp', 'captura', 'shiny'], redeemMode: 'keep-active',
    topUpMinutes: 10, maxStackHours: 6, reservePoints: 0, saveForPriority: true, preferredChannels: [], maxStreams: 0,
  });
  const streamFarm = { maxTotalStreams: 12, prefs: Object.fromEntries(ids.map(id => [id, { twitch: streamPrefs(), kick: streamPrefs() }])) };
  streamFarm.prefs.main.twitch.enabled = true;
  function streamFarmState() {
    const now = Date.now();
    const rewards = [{ type: 'xp', cost: 1000 }, { type: 'captura', cost: 1500 }, { type: 'shiny', cost: 3000 }];
    const accounts = Object.fromEntries(ids.map(id => [id, Object.fromEntries(['twitch', 'kick'].map(platform => {
      const prefs = streamFarm.prefs[id][platform];
      const linked = id === 'main' || (id === 'farm-1' && platform === 'kick');
      const watching = prefs.enabled && linked && slots[id].connected;
      const manualCap = prefs.maxStreams > 0 ? prefs.maxStreams : Infinity;
      const liteCap = prefs.concurrencyCap > 0 ? prefs.concurrencyCap : Infinity;
      const streamCap = Math.min(manualCap, liteCap);
      const fixtureStreams = [{
        id: 1, login: 'meadowcast', name: 'MeadowCast', status: 'watching', playing: true,
        mode: 'lite',
        ptsPerHour: 180, counted: true, heartbeats: 64,
        loggedIn: true, balance: 2140, earned: 380, chests: 3, watchingSince: now - 64 * 60_000,
        affordable: { xp: 2, captura: 1, shiny: 0 },
      }, {
        id: 2, login: 'tidepooltv', name: 'TidepoolTV', status: 'watching', playing: true,
        mode: 'lite',
        ptsPerHour: 120, counted: true, heartbeats: 38,
        loggedIn: true, balance: 640, earned: 220, chests: 2, watchingSince: now - 38 * 60_000,
        affordable: { xp: 0, captura: 0, shiny: 0 },
      }];
      const streams = watching ? fixtureStreams.slice(0, streamCap) : [];
      const watchedLogins = new Set(streams.map(s => s.login));
      return [platform, {
        prefs, mode: 'lite', pauseReason: null, brokerBusy: false,
        status: !prefs.enabled ? 'disabled' : !slots[id].connected ? 'waiting-game' : linked ? 'watching' : 'not-linked',
        gameConnected: slots[id].connected, available: true, linked, login: linked ? `${partners[ids.indexOf(id)].toLowerCase()}_tv` : null,
        pct: 25, minutes: 60, rewards, bonusUntil: { xp: watching ? now + 42 * 60_000 : 0, captura: 0, shiny: 0 },
        liveChannels: linked ? [
          { login: 'meadowcast', name: 'MeadowCast', viewers: 412, watched: watchedLogins.has('meadowcast') },
          { login: 'tidepooltv', name: 'TidepoolTV', viewers: 133, watched: watchedLogins.has('tidepooltv') },
          { login: 'emberfield', name: 'Emberfield', viewers: 58, watched: false },
        ] : [],
        channelCount: 6, limited: false, wanted: streams.length,
        streams,
        pending: null, busy: false, blockedUntil: null, lastFailure: null, redemptions: [],
        totals: { earned: watching ? 380 : 0, chests: watching ? 3 : 0, redemptions: watching ? 1 : 0, watchMs: watching ? 64 * 60_000 : 0 },
        knownBalances: [],
      }];
    }))]));
    // Share the global limit in rounds, as the desktop watcher planner does.
    const active = Object.values(accounts).flatMap(account => Object.values(account)).filter(entry => entry.wanted);
    if (streamFarm.maxTotalStreams > 0) {
      let remaining = streamFarm.maxTotalStreams;
      const allocations = new Map(active.map(entry => [entry, 0]));
      for (let round = 0; remaining && active.some(entry => entry.wanted > round); round++) {
        for (const entry of active) {
          if (remaining && entry.wanted > round) {
            allocations.set(entry, round + 1);
            remaining--;
          }
        }
      }
      for (const [entry, count] of allocations) {
        entry.streams.length = count;
        entry.limited = count < entry.wanted;
        if (!count) entry.status = 'limited';
        for (const channel of entry.liveChannels) channel.watched = entry.streams.some(s => s.login === channel.login);
      }
    }
    const watching = Object.values(accounts).reduce((sum, a) => sum + a.twitch.streams.length + a.kick.streams.length, 0);
    const enabledCount = Object.values(streamFarm.prefs).reduce((sum, p) => sum + (p.twitch.enabled ? 1 : 0) + (p.kick.enabled ? 1 : 0), 0);
    return {
      maxTotalStreams: streamFarm.maxTotalStreams, openStreams: watching, watching, enabledCount, viewer: viewer ? { ...viewer } : null, accounts,
      log: watching ? [
        { at: now - 5 * 60_000, slotId: 'main', platform: 'twitch', level: 'info', code: 'chest', params: { channel: 'MeadowCast' } },
        { at: now - 40 * 60_000, slotId: 'main', platform: 'twitch', level: 'info', code: 'redeemed', params: { type: 'xp', channel: 'MeadowCast', cost: 1000 } },
        { at: now - 64 * 60_000, slotId: 'main', platform: 'twitch', level: 'info', code: 'watch-start', params: { channel: 'MeadowCast' } },
      ] : [],
    };
  }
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
    replayState: emit,
    onStateChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async setViewMode(mode) {
      viewMode = mode;
      if (mode !== 'stream') viewer = null;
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
      if (action === 'hibernate') {
        setRunning(id, false);
        if (viewer?.slotId === id) return this.closeStreamViewer();
      }
      if (action === 'toggle-mute') slots[id].muted = !slots[id].muted;
      return emit();
    },
    async startAllSlots() { ids.forEach(id => setRunning(id, true)); return emit(); },
    async hibernateFarmSlots() { ids.slice(1).forEach(id => setRunning(id, false)); return emit(); },
    async saveConfig(partial = {}) {
      const patch = partial && typeof partial === 'object' ? partial : {};
      const next = {
        ...config,
        ...patch,
        windowBounds: { ...config.windowBounds, ...(patch.windowBounds || {}) },
        ramGuard: { ...config.ramGuard, ...(patch.ramGuard || {}) },
        watchdog: { ...config.watchdog, ...(patch.watchdog || {}) },
        notifications: { ...config.notifications, ...(patch.notifications || {}) },
      };
      if (patch.performanceProfile !== undefined && patch.lowRamMode === undefined) {
        next.lowRamMode = next.performanceProfile !== 'performance';
        if (patch.unfocusedFpsCap === undefined) {
          next.unfocusedFpsCap = next.performanceProfile === 'performance' ? 0 : next.performanceProfile === 'ultra-eco' ? 1 : 5;
        }
      } else if (patch.lowRamMode !== undefined && patch.performanceProfile === undefined) {
        next.performanceProfile = next.lowRamMode ? 'balanced' : 'performance';
        if (patch.unfocusedFpsCap === undefined) {
          next.unfocusedFpsCap = next.lowRamMode ? 5 : 0;
        }
      }
      config = next;
      configRevision += 1;
      return emit();
    },
    async resetConfig() {
      const savedAutomation = config.gameAutomation ? structuredClone(config.gameAutomation) : undefined;
      config = structuredClone(defaults);
      if (savedAutomation) config.gameAutomation = savedAutomation;
      configRevision += 1;
      return emit();
    },
    marketPreview,
    onMarketChanged(fn) {
      marketListeners.add(fn);
      return () => marketListeners.delete(fn);
    },
    getMarketItems: async (id, welcomeRevision) => {
      if (!ids.includes(id) || !slots[id]?.connected ||
          (welcomeRevision != null && welcomeRevision !== slots[id].welcomeRevision)) return [];
      marketPreview.catalogReads[id] = (marketPreview.catalogReads[id] || 0) + 1;
      if (marketPreview.holdCatalog) await marketPreview.holdCatalog;
      return (marketFixtures[id]?.catalog || []).map(entry => [...entry]);
    },
    watchMarket: async (id, itemId, currency, force = false, previousRevision, welcomeRevision) => {
      if (viewMode !== 'market' || !ids.includes(id)) return null;
      const slot = slots[id];
      if (welcomeRevision != null && welcomeRevision !== slot.welcomeRevision) return null;
      const fixture = marketFixtures[id];
      const hasItem = Boolean(slot?.connected && fixture?.catalog.some(([entryId]) => entryId === itemId));
      const validCurrency = currency === 'gold' || currency === 'gems';
      if (!hasItem || !validCurrency) return null;
      const pairKey = `${itemId}:${currency}`;
      const now = fixture.updatedAt ?? Date.now();
      const summaryRevision = fixture.summaryRevision ?? 1;
      const rawPrices = fixture.history?.[pairKey] || [];
      const book = {
        itemId, currency, summaryRevision, summaryAt: now, updatedAt: now,
        levels: fixture.books[pairKey] || [],
        history: rawPrices.map((price, idx) => ({ at: now - (rawPrices.length - 1 - idx) * 60_000, price })),
        avg7d: fixture.avg7d?.[pairKey] ?? null,
        readFailed: false, paused: false,
      };
      if (previousRevision !== summaryRevision) book.summary = buildMarketSummary(id);
      const packet = { slotId: id, welcomeRevision: slot.welcomeRevision, book };
      marketPreview.lastWatch = { packet, force };
      if (marketPreview.holdResponse) await marketPreview.holdResponse;
      return structuredClone(packet);
    },
    setGameAutomation: async (id, kind, options) => {
      config.gameAutomation ??= {};
      config.gameAutomation[id] ??= {};
      if (kind === 'market') {
        const current = config.gameAutomation[id].market ?? { enabled: false, rules: [] };
        if (options?.stop) options = { ...current, enabled: false };
        else if (options?.expected && (options.welcomeRevision !== slots[id].welcomeRevision ||
            options.connected !== slots[id].connected || JSON.stringify(options.expected) !== JSON.stringify(current))) {
          return { ...state(), marketConflict: true };
        }
        const rules = (Array.isArray(options?.rules) ? options.rules : []).map(rule => {
          const qty = Number.isSafeInteger(rule?.qty) && rule.qty > 0 ? rule.qty : 1;
          const bought = Number.isSafeInteger(rule?.bought) && rule.bought >= 0 ? Math.min(rule.bought, qty) : 0;
          return {
            itemId: rule.itemId,
            currency: rule.currency,
            maxPrice: rule.maxPrice,
            qty,
            bought,
            enabled: rule.enabled === true && bought < qty,
          };
        });
        config.gameAutomation[id].market = {
          enabled: options?.enabled === true && rules.some(rule => rule.enabled),
          rules,
        };
      } else if (kind === 'chase') {
        const current = config.gameAutomation[id].chase ?? {
          enabled: false, target: 1, catchFirst: 'kills', smartMode: false,
        };
        if (options?.stop) options = { ...current, enabled: false };
        else if (options?.expected && (options.welcomeRevision !== slots[id].welcomeRevision ||
            options.connected !== slots[id].connected || JSON.stringify(options.expected) !== JSON.stringify(current))) {
          return { ...state(), chaseConflict: true };
        }
        const enabled = options?.enabled === true;
        const target = Number.isSafeInteger(options?.target) && options.target > 0 ? options.target : 1;
        const catchFirst = ['kills', 'xp', 'gold'].includes(options?.catchFirst) ? options.catchFirst : 'kills';
        const smartMode = options?.smartMode === true;
        config.gameAutomation[id].chase = { enabled, target, catchFirst, smartMode };
        const connected = Boolean(slots[id]?.connected);
        slots[id].chase = enabled
          ? {
            status: connected ? 'hunting' : 'waiting', slug: connected ? 'heather-ridge' : null,
            progress: 0, weeklyCount: connected ? 211 : null, origin: connected ? 'heather-ridge' : null,
            boosts: connected && smartMode ? 'shiny' : null, effectiveFirst: smartMode ? 'kills' : catchFirst,
            tier: connected && smartMode ? 20 : null,
          }
          : { status: 'waiting', slug: null, progress: 0, origin: null };
      }
      configRevision += 1;
      const saved = emit();
      if (kind === 'market' && marketPreview.holdSaveReply) await marketPreview.holdSaveReply;
      return saved;
    },
    setAutoCapture: async (id, enabled) => {
      const next = Boolean(enabled);
      slots[id].autoCapture = { ...(slots[id].autoCapture || {}), enabled: next, status: next ? 'enabled' : 'disabled' };
      if (slots[id].automations) slots[id].automations.autoCapture = next;
      emit();
      return { status: next ? 'enabled' : 'disabled', enabled: next };
    },
    setAutoRedeemPass: async (id, enabled) => {
      const next = Boolean(enabled);
      if (slots[id]?.automations) slots[id].automations.autoRedeemPass = next;
      emit();
      return { status: next ? (slots[id]?.connected ? 'up-to-date' : 'queued') : 'disabled', enabled: next };
    },
    setAutoSwitchXp: async (id, enabled) => {
      const next = Boolean(enabled);
      if (slots[id]?.automations) slots[id].automations.autoSwitchXp = next;
      emit();
      return { status: next ? 'already-best' : 'disabled', enabled: next };
    },
    setAutoRestock: async (id, kind, enabled) => {
      const next = Boolean(enabled);
      if (slots[id]?.automations?.autoRestock && kind in slots[id].automations.autoRestock) {
        slots[id].automations.autoRestock[kind] = next;
      }
      emit();
      return { status: next ? (slots[id]?.connected ? 'up-to-date' : 'queued') : 'disabled', enabled: next };
    },
    setAutoRestockOptions: async (id, options) => {
      const next = Object.values(options || {}).some(Boolean);
      if (slots[id]?.automations && options && typeof options === 'object') {
        slots[id].automations.autoRestock = {
          refillPotions: Boolean(options.refillPotions),
          refillPokeballs: Boolean(options.refillPokeballs),
          refillRevives: Boolean(options.refillRevives),
        };
      }
      emit();
      return { status: next ? (slots[id]?.connected ? 'up-to-date' : 'queued') : 'disabled', options };
    },
    openPath: async () => true,
    getDiagnostics: async () => {
      const { sf, memory } = computeMemory();
      const processes = [
        { pid: 4001, type: 'Browser', role: 'shell', slotId: null, platform: null, memoryMB: 42, cpuPct: 0.4, cpuPercent: 0.4 },
        { pid: 4002, type: 'GPU', role: 'gpu', slotId: null, platform: null, memoryMB: 30, cpuPct: 0.8, cpuPercent: 0.8 },
      ];
      ids.forEach((id, i) => {
        if (slots[id].connected) {
          processes.push({
            pid: 4100 + i,
            type: 'Tab',
            role: 'slot',
            slotId: id,
            platform: null,
            memoryMB: memory.bySlot[id],
            cpuPct: Number((1.2 + i * 0.4).toFixed(1)),
            cpuPercent: Number((1.2 + i * 0.4).toFixed(1)),
          });
        }
        for (const platform of ['twitch', 'kick']) {
          const entry = sf.accounts[id][platform];
          if (entry.streams.length) {
            const mem = 24;
            processes.push({
              pid: 4200 + i * 2 + (platform === 'kick' ? 1 : 0),
              type: 'Worker',
              role: 'stream',
              slotId: id,
              platform,
              mode: entry.mode,
              memoryMB: mem,
              cpuPct: 0.3,
              cpuPercent: 0.3,
            });
          }
        }
      });
      return structuredClone({
        version: 'preview',
        platform: 'preview',
        arch: 'web',
        collectedAt: Date.now(),
        totalMB: memory.totalMB,
        sharedMB: memory.sharedMB,
        slotsMB: memory.slotsMB,
        streamsMB: memory.streamsMB,
        processes,
        history: memory.history,
        memory,
        slots: Object.fromEntries(ids.map((id, i) => [id, {
          status: slots[id].status,
          connected: slots[id].connected,
          pid: slots[id].connected ? 4100 + i : null,
          memoryMB: memory.bySlot[id],
        }])),
      });
    },
    getStorageUsage: async () => {
      const bySlot = Object.fromEntries(ids.map((id, i) => {
        const baseBytes = i === 0 ? 2_960_000 : 1_880_000;
        const cacheBytes = cacheBytesBySlot[id] || 0;
        return [id, { totalBytes: baseBytes + cacheBytes, cacheBytes }];
      }));
      const logsBytes = 420_000;
      const telemetryBytes = 720_000;
      const totalBytes = Object.values(bySlot).reduce((sum, entry) => sum + entry.totalBytes, logsBytes + telemetryBytes);
      return {
        dataDir: '—',
        totalBytes,
        bySlot,
        logsBytes,
        telemetryBytes,
      };
    },
    trimMemory: async () => {
      const { memory } = computeMemory();
      const beforeMB = memory.totalMB;
      const trimmed = ids.filter(id => slots[id].connected);
      const freedMB = trimmed.length * 8;
      const afterMB = Math.max(0, beforeMB - freedMB);
      return { ok: true, trimmed, beforeMB, afterMB, freedMB };
    },
    clearAllCaches: async () => {
      for (const id of ids) cacheBytesBySlot[id] = 0;
      return { ok: true, cleared: [...ids], clearedSlots: [...ids] };
    },
    captureStageFrame: async () => null,
    async setGridLayout(payload = {}) {
      if (payload && typeof payload === 'object') {
        if (['2x2', 'focus', '1x2'].includes(payload.gridLayout)) {
          config.gridLayout = payload.gridLayout;
        }
        if (ids.includes(payload.gridFocusSlot)) {
          config.gridFocusSlot = payload.gridFocusSlot;
        }
        if (Array.isArray(payload.gridPairSlots)) {
          const valid = [];
          for (const id of payload.gridPairSlots) {
            if (ids.includes(id) && !valid.includes(id)) valid.push(id);
          }
          if (valid.length === 2) config.gridPairSlots = valid;
        }
      }
      configRevision += 1;
      return emit();
    },
    async setThemeOverlay(theme) {
      const resolvedTheme = ['lookout', 'midnight', 'pine-contrast', 'amber-dusk'].includes(theme)
        ? theme
        : config.theme;
      return { ok: true, theme: resolvedTheme };
    },
    async checkForUpdates() {
      const result = { ...updateState };
      for (const listener of updateListeners) listener(structuredClone(result));
      return result;
    },
    installUpdate: async () => ({ ok: false, reason: 'preview' }),
    onShortcut(fn) {
      if (typeof fn !== 'function') return () => {};
      shortcutListeners.add(fn);
      return () => shortcutListeners.delete(fn);
    },
    onUpdateStatus(fn) {
      if (typeof fn !== 'function') return () => {};
      updateListeners.add(fn);
      return () => updateListeners.delete(fn);
    },
    async setStreamFarmOptions(id, platform, options) {
      Object.assign(streamFarm.prefs[id][platform], options, { mode: 'lite' });
      emit();
      return { status: 'ok', options: streamFarm.prefs[id][platform] };
    },
    async setStreamFarmGlobal(options) {
      if (options?.maxTotalStreams !== undefined) streamFarm.maxTotalStreams = Number(options.maxTotalStreams);
      emit();
      return { status: 'ok' };
    },
    redeemStreamBonus: async () => ({ status: 'sent' }),
    reloadStreamFarm: async () => ({ status: 'ok' }),
    async openStreamViewer(slotId, platform, streamIndex = 0) {
      const idx = Number(streamIndex) || 0;
      const stream = streamFarmState().accounts[slotId]?.[platform]?.streams?.[idx] || {};
      const login = stream.login || 'meadowcast';
      viewer = {
        slotId,
        platform,
        index: idx,
        login,
        name: stream.name || login,
        url: platform === 'kick' ? `https://kick.com/${login}` : `https://www.twitch.tv/${login}`,
      };
      viewMode = 'stream';
      return emit();
    },
    async closeStreamViewer() {
      viewer = null;
      if (viewMode === 'stream') viewMode = 'streams';
      return emit();
    },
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
