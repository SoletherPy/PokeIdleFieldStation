'use strict';

const { ipcRenderer, webFrame } = require('electron');

function readArg(prefix) {
  const entry = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : '';
}

const slotId = readArg('--pokeidle-slot=') || 'main';
const expectedOrigin = readArg('--pokeidle-origin=') || 'https://pokeidle.io';

function shouldObserveCurrentOrigin() {
  try {
    return window.top === window && window.location.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function createChannelSecret() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `pifm_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {
    // Fall back below.
  }
  return `pifm_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

const channelSecret = createChannelSecret();

function buildGameSocketObserverScript(secret) {
  return `(function () {
    'use strict';
    const SECRET = ${JSON.stringify(secret)};
    const OriginalWebSocket = window.WebSocket;
    if (typeof OriginalWebSocket !== 'function') return;
    let opened = 0;
    let welcomed = 0;
    let revisionNumber = 0;
    let activeSocket = null;
    let socketRevision = null;
    // Packets go through a private MessageChannel once the preload acknowledges it, so the
    // page's own window 'message' listeners are not woken for every game packet. Until
    // then (or if ports are unavailable) window.postMessage is used, as before.
    let bridgePort = null;

    function emit(message) {
      const envelope = { __pifmSecret: SECRET, ...message };
      if (bridgePort) {
        try {
          bridgePort.postMessage(envelope);
          return;
        } catch {
          bridgePort = null;
        }
      }
      window.postMessage(envelope, window.location.origin);
    }

    function sendPacketRequest(requestId, packet, fallbackType, revision) {
      let sent = false;
      // Do not redirect a queued command to a replacement connection or fall
      // back to a retired socket when the active one closes.
      const socket = activeSocket;
      if (packet && socket?.readyState === 1 && revision === socketRevision) {
        try {
          socket.send(JSON.stringify(packet));
          sent = true;
        } catch {
          sent = false;
        }
      }
      emit({
        kind: 'game-send-result',
        requestId,
        packetType: packet?.t ?? fallbackType ?? null,
        sent,
      });
    }

    function detectPacketType(raw) {
      if (typeof raw !== 'string') return null;
      const head = raw.slice(0, 48);
      if (head.includes('"t":"welcome"')) return 'welcome';
      if (head.includes('"t":"estado"')) return 'estado';
      if (head.includes('"t":"batalha"')) return 'batalha';
      if (head.includes('"t":"topCatch"')) return 'topCatch';
      if (head.includes('"t":"market"')) return 'market';
      if (head.includes('"t":"erro"')) return 'erro';
      if (head.includes('"t":"campo.init"')) return 'campo.init';
      if (head.includes('"t":"campo"')) return 'campo';
      return null;
    }

    function onSocketMessage(ws, order, event) {
      if (order < welcomed) return;
      const packetType = detectPacketType(event.data);
      if (!packetType) return;
      if (packetType === 'welcome') {
        welcomed = order;
        activeSocket = ws;
        socketRevision = globalThis.crypto?.randomUUID?.() || String(++revisionNumber);
      } else if (ws !== activeSocket) {
        return;
      }
      emit({ kind: 'ws-packet', packetType, rawPayload: event.data, socketRevision });
    }

    function handleSendRequest(data) {
      if (!data || data.__pifmSecret !== SECRET || data.kind !== 'send-game-packet') return;
      const packet = data.packet;
      if (!Number.isSafeInteger(data.requestId)) return;
      const validBallThrow = packet?.t === 'ball.throw' &&
        Number.isSafeInteger(packet.ballId) && packet.ballId > 0 &&
        Number.isSafeInteger(packet.slot);
      const validHuntSelect = packet?.t === 'hunt.select' &&
        typeof packet.slug === 'string' &&
        packet.slug.length > 0 &&
        packet.slug.length <= 128 &&
        /^[a-zA-Z0-9._-]+$/.test(packet.slug);
      const validPassRedeem = packet?.t === 'passe.resgatar' &&
        Object.keys(packet).length === 1;
      const marketCurrency = packet?.moeda === 'gold' || packet?.moeda === 'orb';
      const isPlainObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
      const validTopCatchRead = isPlainObj(packet) && packet.t === 'topcatch.pedir' &&
        Object.keys(packet).length === 1;
      const isItemRequest = p => isPlainObj(p) && p.t === 'market.item' &&
        (p.moeda === 'gold' || p.moeda === 'orb') &&
        Number.isSafeInteger(p.itemId) && p.itemId > 0 && Object.keys(p).length === 3;
      const validMarketRead = isItemRequest(packet) || (
        isPlainObj(packet) && packet.t === 'market.atualizar' && Object.keys(packet).length === 2 &&
        Array.isArray(packet.pedidos) && packet.pedidos.length === 2 &&
        isPlainObj(packet.pedidos[0]) && packet.pedidos[0].t === 'market.itens' &&
        Object.keys(packet.pedidos[0]).length === 1 && isItemRequest(packet.pedidos[1])
      );
      const validMarketBuy = isPlainObj(packet) && packet.t === 'market.comprar' && marketCurrency &&
        Number.isSafeInteger(packet.id) && packet.id > 0 &&
        Number.isSafeInteger(packet.qtd) && packet.qtd > 0 && packet.qtd <= 9999 &&
        Number.isSafeInteger(packet.preco) && packet.preco > 0 &&
        packet.sorteioUi === 1 && Object.keys(packet).length === 6;
      const validShopBuy = packet?.t === 'shop.buy' &&
        ['item', 'ball'].includes(packet.kind) &&
        Number.isSafeInteger(packet.id) && packet.id > 0 &&
        Number.isSafeInteger(packet.qty) && packet.qty > 0 && packet.qty <= 9999 &&
        Object.keys(packet).every((key) => ['t', 'kind', 'id', 'qty'].includes(key));
      const validAutoSet = (() => {
        if (packet?.t !== 'auto.set') return false;
        const booleans = new Set([
          'autoBallAteCapturar', 'autoBallSemParar', 'autoBall',
          'autoRevive', 'autoPotion', 'autoVoltarHunt', 'pvpAutoFila',
        ]);
        const idLists = new Set(['ballIds', 'reviveIds', 'potionIds']);
        return Object.entries(packet).every(([key, value]) => {
          if (key === 't') return true;
          if (booleans.has(key)) return typeof value === 'boolean';
          if (idLists.has(key)) {
            return Array.isArray(value) &&
              value.length <= 100 &&
              value.every((id) => Number.isSafeInteger(id) && id > 0);
          }
          return key === 'hpLimiar' &&
            typeof value === 'number' &&
            Number.isFinite(value) &&
            value >= 0 && value <= 1;
        });
      })();
      sendPacketRequest(
        data.requestId,
        validBallThrow || validHuntSelect || validTopCatchRead ||
        validPassRedeem || validShopBuy || validAutoSet || validMarketRead || validMarketBuy ? packet : null,
        typeof packet?.t === 'string' ? packet.t : null,
        data.socketRevision,
      );
    }

    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      handleSendRequest(event.data);
    });

    let ObservedWebSocket;
    ObservedWebSocket = new Proxy(OriginalWebSocket, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget === ObservedWebSocket ? target : newTarget);
        try {
          const targetUrl = new URL(String(args[0]), window.location.href);
          if (targetUrl.host === window.location.host) {
            const order = ++opened;
            ws.addEventListener('message', event => onSocketMessage(ws, order, event));
            ws.addEventListener('close', () => {
              if (ws !== activeSocket) return;
              activeSocket = null;
              emit({ kind: 'game-disconnected', socketRevision });
            });
          }
        } catch {
          // Ignore malformed or non-standard URLs.
        }
        return ws;
      },
    });

    OriginalWebSocket.prototype.constructor = ObservedWebSocket;
    window.WebSocket = ObservedWebSocket;

    let announcedWithPort = false;
    if (typeof MessageChannel === 'function') {
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          const data = event.data;
          if (data && data.__pifmSecret === SECRET && data.kind === 'bridge-ack') {
            bridgePort = channel.port1;
            bridgePort.postMessage({ __pifmSecret: SECRET, kind: 'bridge-acknowledged' });
            return;
          }
          handleSendRequest(data);
        };
        window.postMessage({
          __pifmSecret: SECRET,
          kind: 'game-socket-bridge-ready',
          transport: 'port',
        }, window.location.origin, [channel.port2]);
        announcedWithPort = true;
      } catch {
        announcedWithPort = false;
      }
    }
    if (!announcedWithPort) {
      window.postMessage({
        __pifmSecret: SECRET,
        kind: 'game-socket-bridge-ready',
      }, window.location.origin);
    }
  })();`;
}

function buildCatalogExtractorScript() {
  return `(async function () {
    'use strict';
    const origin = window.location.origin;
    const fetchJson = async (relPath, optional = false) => {
      try {
        const res = await fetch(origin + '/' + relPath, { cache: 'no-cache' });
        if (!res.ok) {
          if (optional) return null;
          throw new Error(relPath + ': HTTP ' + res.status);
        }
        return await res.json();
      } catch (err) {
        if (optional) return null;
        throw err;
      }
    };

    const safeImport = async (relPath) => {
      try {
        return await import(origin + '/' + relPath);
      } catch {
        return null;
      }
    };

    const versionLink = document.querySelector('link[href*="estilo.css?v="]');
    const version = versionLink?.getAttribute('href')?.split('v=')[1] || 'live';

    const [cr, novos, outlandNovos, formas, spritesLab, overrides] = await Promise.all([
      fetchJson('assets/creatures.json', false),
      fetchJson('assets/creatures-novos.json', true),
      fetchJson('assets/creatures-outland-novos.json', true),
      fetchJson('assets/creatures-formas.json', true),
      fetchJson('assets/creatures-sprites-lab.json', true),
      fetchJson('assets/creatures-audit-overrides.json', true),
    ]);

    const list = [...(cr?.creatures ?? [])];
    if (novos?.creatures?.length) list.push(...novos.creatures);
    if (outlandNovos?.creatures?.length) list.push(...outlandNovos.creatures);
    if (formas?.creatures?.length) list.push(...formas.creatures);

    const [outland, ajustes, planilhas, baseOutland, evolucoes, especiais, golpesOrre, megas, teto, sellValue] = await Promise.all([
      safeImport('shared/outland.mjs'),
      safeImport('shared/ajustes-especie-espelho.mjs'),
      safeImport('shared/golpes-planilhas.mjs'),
      safeImport('shared/herdar-base-outland.mjs'),
      safeImport('shared/evolucoes-cruzadas.mjs'),
      safeImport('shared/golpes-especiais.mjs'),
      safeImport('shared/herdar-golpes-orre.mjs'),
      safeImport('shared/megas.mjs'),
      safeImport('shared/teto-captura.mjs'),
      safeImport('shared/sell-value.mjs'),
    ]);

    try { outland?.aplicarRemapOutlandLista?.(list); } catch {}

    const listById = new Map();
    const listGroupById = new Map();
    for (const item of list) {
      if (!listById.has(item.pokeId)) listById.set(item.pokeId, item);
      let group = listGroupById.get(item.pokeId);
      if (!group) {
        group = [];
        listGroupById.set(item.pokeId, group);
      }
      group.push(item);
    }

    for (const patch of spritesLab?.patches ?? []) {
      const target = listById.get(patch.pokeId);
      if (target && patch.looktype) target.looktype = patch.looktype;
    }

    for (const ov of overrides?.overrides ?? []) {
      const target = listById.get(ov.pokeId);
      if (!target) continue;
      for (const statKey of ['baseHp', 'baseAtk', 'baseDef', 'baseSpAtk', 'baseSpDef', 'baseSpeed']) {
        if (typeof ov[statKey] === 'number') target[statKey] = ov[statKey];
      }
      if (Array.isArray(ov.attacks)) {
        target.attacks = ov.attacks.map((atk) => ({ ...atk }));
      }
    }

    try { ajustes?.aplicarAjustesTipos?.((id) => listGroupById.get(id) ?? []); } catch {}
    try { planilhas?.aplicarGolpesDasPlanilhas?.((id) => listGroupById.get(id) ?? []); } catch {}
    try { baseOutland?.herdarBaseOutland?.(list); } catch {}
    try { evolucoes?.aplicarCadeiasTruncadas?.(list); } catch {}
    try { evolucoes?.normalizarEvolveLevel600?.(list); } catch {}
    try { ajustes?.aplicarAjustesHuntLevel?.((id) => listById.get(id)); } catch {}

    const speciesMap = new Map();
    for (const creature of list) {
      if (outland?.isEspelhoFantasmaPokeId?.(creature.pokeId)) continue;
      try { especiais?.injetarGolpesEspeciais?.(creature); } catch {}
      try { sellValue?.normalizarSellValue?.(creature); } catch {}
      if (outland?.isOutlandPokeId?.(creature.pokeId)) {
        creature.evolvesToId = 0;
        creature.evolveLevel = 0;
      }
      speciesMap.set(creature.pokeId, creature);
    }
    try { golpesOrre?.herdarGolpesOrre?.(list); } catch {}
    try { evolucoes?.aplicarEvolucoesEntreGeracoes?.(list); } catch {}
    try { evolucoes?.alinharNivelPadraoRamificado?.(list); } catch {}
    try { evolucoes?.corrigirNiveisDeEvolucao?.(list); } catch {}
    try { teto?.aplicarTetoDeCaptura?.(list, (id) => speciesMap.get(id)); } catch {}
    try {
      for (const mega of megas?.criarEspeciesMega?.(list) ?? []) {
        speciesMap.set(mega.pokeId, mega);
      }
    } catch {}

    const compactSpecies = [];
    for (const sp of speciesMap.values()) {
      compactSpecies.push({
        pokeId: sp.pokeId,
        name: sp.name,
        looktype: sp.looktype ?? null,
        type1: sp.type1 ?? null,
        type2: sp.type2 ?? null,
        baseHp: sp.baseHp ?? 0,
        baseAtk: sp.baseAtk ?? 0,
        baseDef: sp.baseDef ?? 0,
        baseSpAtk: sp.baseSpAtk ?? 0,
        baseSpDef: sp.baseSpDef ?? 0,
        baseSpeed: sp.baseSpeed ?? 0,
        priceNpc: sp.priceNpc ?? 0,
        huntLevel: sp.huntLevel ?? 1,
        evolveLevel: sp.evolveLevel ?? null,
        evolvesToId: sp.evolvesToId ?? 0,
        evolvesTo: sp.evolvesTo ?? null,
        catchTier: sp.tetoCaptura ?? sp.catchTier ?? null,
        attacks: Array.isArray(sp.attacks)
          ? sp.attacks.map((a) => ({
              name: a.name,
              type: a.type,
              category: a.category,
              power: a.power,
              cooldownMs: a.cooldownMs,
              learnLevel: a.learnLevel ?? 1,
            }))
          : [],
      });
    }

    return { version, species: compactSpecies };
  })();`;
}

// The welcome packet only carries the game's own extra items (`itensNossos`). The base
// catalog with the regular potions and the basic Revive is loaded by the game client from
// /assets/items.json and cleaned up by its shared modules; mirror that here. Only the item
// categories automation and session pricing use are kept, to keep the IPC payload small.
function buildItemCatalogExtractorScript() {
  return `(async function () {
    'use strict';
    const origin = window.location.origin;
    const safeImport = async (relPath) => {
      try {
        return await import(origin + '/' + relPath);
      } catch {
        return null;
      }
    };
    const res = await fetch(origin + '/assets/items.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('assets/items.json: HTTP ' + res.status);
    const data = await res.json();
    const [venda, espelho, alias] = await Promise.all([
      safeImport('shared/venda-npc-item.mjs'),
      safeImport('shared/ajuste-item-espelho.mjs'),
      safeImport('shared/alias-item.mjs'),
    ]);
    const duplicates = alias?.IDS_ITEM_DUPLICADO instanceof Set ? alias.IDS_ITEM_DUPLICADO : new Set();
    const KEPT_CATEGORIES = new Set(['heal', 'revive']);
    const items = [];
    for (const raw of (Array.isArray(data?.items) ? data.items : [])) {
      if (!raw || typeof raw !== 'object' || duplicates.has(raw.id)) continue;
      try { if (venda?.itemMortoDoJogo?.(raw)) continue; } catch {}
      let item = raw;
      try { item = venda?.normalizarNpcPriceItem?.(item) ?? item; } catch {}
      try { item = espelho?.ajustarItemEspelho?.(item) ?? item; } catch {}
      if (!KEPT_CATEGORIES.has(item.category)) continue;
      items.push({
        id: item.id,
        name: item.name ?? null,
        category: item.category,
        npcPrice: item.npcPrice ?? 0,
        healAmount: item.healAmount ?? null,
        healPct: item.healPct ?? null,
        revivePct: item.revivePct ?? null,
      });
    }
    return { items };
  })();`;
}

let catalogSyncInFlight = false;
let catalogRetryCount = 0;
let catalogRetryTimer = null;

function catalogRetryDelayMs() {
  if (catalogRetryCount <= 1) return 2000;
  if (catalogRetryCount === 2) return 4000;
  if (catalogRetryCount === 3) return 8000;
  return 30_000;
}

async function ensureCatalogSynced() {
  if (catalogSyncInFlight || !shouldObserveCurrentOrigin()) return;
  clearTimeout(catalogRetryTimer);
  catalogRetryTimer = null;
  catalogSyncInFlight = true;
  let synced = false;
  try {
    const pageVersion = (typeof document !== 'undefined' && typeof document?.querySelector === 'function'
      ? document.querySelector('link[href*="estilo.css?v="]')?.getAttribute('href')?.split('v=')[1]
      : null) || 'live';
    const needed = await ipcRenderer.invoke('game:needs-catalog', pageVersion);
    const needSpecies = needed === true || needed?.species === true;
    const needItems = needed?.items === true;
    let speciesOk = !needSpecies;
    let itemsOk = !needItems;
    if (needSpecies) {
      try {
        const extracted = await webFrame.executeJavaScript(buildCatalogExtractorScript(), true);
        if (extracted && Array.isArray(extracted.species) && extracted.species.length > 0) {
          ipcRenderer.send('game:catalog', extracted);
          speciesOk = true;
        }
      } catch {
        // Retried below.
      }
    }
    if (needItems) {
      try {
        const extracted = await webFrame.executeJavaScript(buildItemCatalogExtractorScript(), true);
        if (extracted && Array.isArray(extracted.items) && extracted.items.length > 0) {
          ipcRenderer.send('game:item-catalog', extracted);
          itemsOk = true;
        }
      } catch {
        // Retried below.
      }
    }
    synced = speciesOk && itemsOk;
    if (synced) catalogRetryCount = 0;
  } catch {
    // Will retry below or on next welcome packet if page wasn't ready yet.
  } finally {
    catalogSyncInFlight = false;
    if (!synced) {
      // Keep retrying with a capped backoff until both catalogs are stored or the page
      // unloads. The extractor may run before assets/creatures.json is served.
      catalogRetryCount += 1;
      catalogRetryTimer = setTimeout(() => {
        ensureCatalogSynced();
      }, catalogRetryDelayMs());
    }
  }
}

const RESULT_CHANNEL_BY_PACKET_TYPE = Object.freeze({
  'ball.throw': 'game:ball-throw-result',
  'hunt.select': 'game:hunt-select-result',
  'passe.resgatar': 'game:automation-packet-result',
  'topcatch.pedir': 'game:automation-packet-result',
  'shop.buy': 'game:automation-packet-result',
  'market.item': 'game:automation-packet-result',
  'market.atualizar': 'game:automation-packet-result',
  'market.comprar': 'game:automation-packet-result',
  'auto.set': 'game:automation-packet-result',
});

let bridgePort = null;

function handleBridgeMessage(data) {
  if (!data || data.__pifmSecret !== channelSecret) return;
  if (data.kind === 'game-disconnected') {
    ipcRenderer.send('game:disconnected', { slotId, socketRevision: data.socketRevision });
    return;
  }
  if (data.kind === 'game-send-result') {
    const resultChannel = RESULT_CHANNEL_BY_PACKET_TYPE[data.packetType] ?? null;
    if (!resultChannel) return;
    ipcRenderer.send(resultChannel, {
      slotId,
      requestId: data.requestId,
      packetType: data.packetType ?? null,
      sent: data.sent === true,
    });
    return;
  }
  if (data.kind !== 'ws-packet' || typeof data.rawPayload !== 'string') return;
  // Forward the raw frame: a string crosses IPC far more cheaply than a cloned object
  // graph, and the main process parses it exactly once (decodeGamePacket).
  ipcRenderer.send('game:packet', {
    slotId,
    packetType: data.packetType,
    rawPayload: data.rawPayload,
    socketRevision: data.socketRevision,
  });
  if (data.packetType === 'welcome') {
    catalogRetryCount = 0;
    ensureCatalogSynced();
  }
}

function acceptBridgePort(port) {
  if (bridgePort || !port) return;
  bridgePort = port;
  port.onmessage = (event) => handleBridgeMessage(event.data);
  port.postMessage({ __pifmSecret: channelSecret, kind: 'bridge-ack' });
}

function postBridgeRequest(bridgeMessage, onFailure) {
  if (bridgePort) {
    try {
      bridgePort.postMessage(bridgeMessage);
      return;
    } catch {
      bridgePort = null;
      // Fall back to the page message bridge below.
    }
  }
  const script = `window.postMessage(${JSON.stringify(bridgeMessage)}, window.location.origin);`;
  webFrame.executeJavaScript(script, true).catch(onFailure);
}

function registerGameCommand(channel, resultChannel, isValid, buildPacket) {
  ipcRenderer.on(channel, (_event, request) => {
    const reportFailure = () => {
      ipcRenderer.send(resultChannel, {
        slotId,
        requestId: request?.requestId,
        packetType: request?.packet?.t ?? null,
        sent: false,
      });
    };
    if (!request || !isValid(request) || !shouldObserveCurrentOrigin()) {
      if (Number.isSafeInteger(request?.requestId)) reportFailure();
      return;
    }
    postBridgeRequest({
      __pifmSecret: channelSecret,
      kind: 'send-game-packet',
      requestId: request.requestId,
      socketRevision: request.socketRevision,
      packet: buildPacket(request),
    }, reportFailure);
  });
}

if (shouldObserveCurrentOrigin()) {
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__pifmSecret !== channelSecret) return;
    if (data.kind === 'game-socket-bridge-ready') {
      if (event.ports && event.ports.length > 0) acceptBridgePort(event.ports[0]);
      return;
    }
    handleBridgeMessage(data);
  });

  ipcRenderer.on('client:performance-policy', (_event, policy) => {
    if (!shouldObserveCurrentOrigin()) return;
    if (!policy || typeof policy.script !== 'string') return;
    webFrame.executeJavaScript(policy.script, true).catch((error) => {
      console.warn(`[Performance] Failed to apply the profile policy for ${slotId}:`, error);
    });
  });

  const HIDDEN_TRIM_STYLE_ID = '__pifm_hidden_trim';
  function setHiddenTrimState(hidden) {
    if (typeof document === 'undefined' || !document) return;
    const existing = typeof document.getElementById === 'function'
      ? document.getElementById(HIDDEN_TRIM_STYLE_ID)
      : null;
    if (hidden === true) {
      if (existing) return;
      const parent = document.documentElement || document.head;
      if (!parent || typeof document.createElement !== 'function') return;
      const style = document.createElement('style');
      style.id = HIDDEN_TRIM_STYLE_ID;
      style.textContent = '* { animation-play-state: paused !important; transition-duration: 0s !important; } body { content-visibility: hidden !important; }';
      parent.appendChild(style);
    } else if (existing && typeof existing.remove === 'function') {
      existing.remove();
    }
  }

  if (typeof ipcRenderer?.on === 'function') {
    ipcRenderer.on('client:trim-memory', () => {
      if (!shouldObserveCurrentOrigin()) return;
      if (typeof webFrame?.clearCache === 'function') {
        try {
          webFrame.clearCache();
        } catch {}
      }
    });

    ipcRenderer.on('client:hidden-state', (_event, hidden) => {
      if (!shouldObserveCurrentOrigin()) return;
      setHiddenTrimState(hidden === true);
    });
  }

  // The main process asks for a fresh extraction when Route Scout or Auto Restock reports a
  // missing catalog. Reset the backoff so the request runs immediately.
  ipcRenderer.on('game:request-catalog', () => {
    if (!shouldObserveCurrentOrigin()) return;
    catalogRetryCount = 0;
    ensureCatalogSynced();
  });

  window.addEventListener('DOMContentLoaded', () => {
    if (!shouldObserveCurrentOrigin()) return;
    catalogRetryCount = 0;
    ensureCatalogSynced();
  });

  registerGameCommand(
    'game:ball-throw',
    'game:ball-throw-result',
    (request) => (
      Number.isSafeInteger(request.requestId) &&
      Number.isSafeInteger(request.ballId) && request.ballId > 0 &&
      Number.isSafeInteger(request.slot)
    ),
    (request) => ({ t: 'ball.throw', ballId: request.ballId, slot: request.slot }),
  );

  registerGameCommand(
    'game:hunt-select',
    'game:hunt-select-result',
    (request) => (
      Number.isSafeInteger(request.requestId) &&
      typeof request.slug === 'string' &&
      request.slug.length > 0 &&
      request.slug.length <= 128 &&
      /^[a-zA-Z0-9._-]+$/.test(request.slug)
    ),
    (request) => ({ t: 'hunt.select', slug: request.slug }),
  );

  registerGameCommand(
    'game:automation-packet',
    'game:automation-packet-result',
    (request) => (
      Number.isSafeInteger(request.requestId) &&
      Boolean(request.packet) &&
      typeof request.packet === 'object'
    ),
    (request) => request.packet,
  );

  webFrame.executeJavaScript(buildGameSocketObserverScript(channelSecret), true).catch(() => {});
}
