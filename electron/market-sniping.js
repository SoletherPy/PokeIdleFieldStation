'use strict';

const REFRESH_MS = 5_000;
const SUMMARY_REFRESH_MS = 30_000;
const MAX_CACHED_BOOKS = 20;
const RULE_COOLDOWN_MS = 15_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BUY_QTY = 9999;
const MAX_HISTORY_POINTS = 60;
const MAX_HISTORY_PAIRS = 200;
const positive = value => Number.isSafeInteger(value) && value > 0;
const wireCurrency = rule => rule.currency === 'gems' ? 'orb' : 'gold';
const balanceField = rule => rule.currency === 'gems' ? 'orbs' : 'gold';
const ruleKey = rule => rule.itemId + ':' + rule.currency;

function itemCount(items, itemId) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) return null;
  const count = items[itemId] ?? 0;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function normalizeMarket(raw) {
  const rules = new Map();
  for (const rule of Array.isArray(raw?.rules) ? raw.rules : []) {
    if (!positive(rule?.itemId) || !positive(rule.maxPrice) ||
        !['gold', 'gems'].includes(rule.currency)) continue;
    // Legacy reserve-based rules without a target quantity are kept disabled on upgrade.
    if (rule.qty === undefined && Number.isSafeInteger(rule.reserve) && rule.reserve >= 0) {
      rules.set(ruleKey(rule), {
        itemId: rule.itemId, currency: rule.currency, maxPrice: rule.maxPrice,
        qty: 1, bought: 0, enabled: false,
      });
      continue;
    }
    if (!positive(rule.qty)) continue;
    const rawBought = rule.bought === undefined ? 0 : rule.bought;
    if (!Number.isSafeInteger(rawBought) || rawBought < 0) continue;
    const bought = Math.min(rawBought, rule.qty);
    rules.set(ruleKey(rule), {
      itemId: rule.itemId, currency: rule.currency, maxPrice: rule.maxPrice,
      qty: rule.qty, bought, enabled: rule.enabled === true && bought < rule.qty,
    });
  }
  const list = [...rules.values()];
  return { enabled: raw?.enabled === true && list.some(rule => rule.enabled), rules: list };
}

// The buyer pays unit price * quantity. Both commissions are deducted from the seller.
function matchListing(rule, frame, player, submitted, serverNow) {
  const bought = rule?.bought === undefined ? 0 : rule.bought;
  if (rule?.enabled !== true || !positive(rule.itemId) || !positive(rule.maxPrice) ||
      !positive(rule.qty) || !Number.isSafeInteger(bought) || bought < 0 || bought >= rule.qty ||
      !['gold', 'gems'].includes(rule.currency) ||
      !Number.isFinite(serverNow) || frame?.aba !== 'item' || frame.itemId !== rule.itemId ||
      frame.moeda !== wireCurrency(rule) || !Array.isArray(frame.linhas)) return { code: 'invalid' };
  const remaining = rule.qty - bought;
  let best = null;
  let code = 'empty';
  for (const row of frame.linhas) {
    if (!positive(row?.id) || !positive(row.qtd) || !positive(row.preco) ||
        row.itemId !== rule.itemId || row.tipo !== 'item' || row.moeda !== frame.moeda ||
        (row.estado != null && row.estado !== 'aberto') || row.vendedorId == null ||
        player?.id == null || String(row.vendedorId) === String(player.id) ||
        (row.expiraEm != null && row.expiraEm !== 0 &&
          (!positive(row.expiraEm) || row.expiraEm <= serverNow))) continue;
    if (submitted.has(row.id)) { code = 'duplicate'; continue; }
    if (row.preco > rule.maxPrice) { if (code === 'empty') code = 'price'; continue; }
    if (row.compravelEm != null && (!Number.isSafeInteger(row.compravelEm) ||
        row.compravelEm < 0 || row.compravelEm > serverNow)) { code = 'held'; continue; }
    // One ASK can contain several sellers. Prefer fewer orders at the same unit price.
    if (!best || row.preco < best.preco || (row.preco === best.preco && row.qtd > best.qtd)) best = row;
  }
  if (!best) return { code };
  const balance = player[balanceField(rule)];
  const wholeBalance = Number.isFinite(balance) ? Math.floor(balance) : NaN;
  if (!Number.isSafeInteger(wholeBalance) || wholeBalance < best.preco) {
    return { code: 'funds', listing: best };
  }
  const affordable = Math.floor(wholeBalance / best.preco);
  let qty = Math.min(remaining, best.qtd, affordable, MAX_BUY_QTY);
  if (!positive(qty) || !Number.isSafeInteger(qty * best.preco) || wholeBalance < qty * best.preco) {
    qty = 1;
  }
  return { code: 'buy', listing: best, qty };
}

// An ask is the advertised unit price. Group equal prices while keeping held units visible.
function askLevels(frame, serverNow) {
  if (!Array.isArray(frame?.linhas) || !Number.isFinite(serverNow)) return [];
  const levels = new Map();
  for (const row of frame.linhas) {
    if (!positive(row?.id) || !positive(row.preco) || !positive(row.qtd) ||
        row.tipo !== 'item' || row.itemId !== frame.itemId || row.moeda !== frame.moeda ||
        (row.estado != null && row.estado !== 'aberto') ||
        (row.expiraEm != null && row.expiraEm !== 0 &&
          (!positive(row.expiraEm) || row.expiraEm <= serverNow))) continue;
    const level = levels.get(row.preco) || { price: row.preco, units: 0, held: 0 };
    level.units += row.qtd;
    if (row.compravelEm != null && (!Number.isSafeInteger(row.compravelEm) ||
        row.compravelEm < 0 || row.compravelEm > serverNow)) level.held += row.qtd;
    levels.set(row.preco, level);
  }
  return [...levels.values()].sort((a, b) => a.price - b.price);
}

function sameLevels(previous, next) {
  return previous?.length === next.length && previous.every((level, i) =>
    level.price === next[i].price && level.units === next[i].units && level.held === next[i].held);
}

function readAverage(raw) {
  const avg = Number(raw?.media);
  const units = Number(raw?.unidades);
  if (!Number.isFinite(avg) || avg <= 0) return null;
  return { avg: Math.round(avg), units: Number.isFinite(units) && units >= 0 ? Math.round(units) : 0 };
}

class MarketSniper {
  constructor({ send, forget, remember, activity, onRulesChanged, submitted = [], lastBuy = 0 }) {
    this.send = send;
    this.forget = forget;
    this.remember = remember;
    this.activity = activity;
    this.onRulesChanged = onRulesChanged;
    this.submitted = new Set(submitted);
    this.options = { enabled: false, rules: [] };
    this.nextRead = 0;
    this.nextBuy = lastBuy ? lastBuy + RULE_COOLDOWN_MS : 0;
    this.cooldowns = new Map();
    this.cursor = 0;
    this.pending = null;
    this.unreflectedCost = { gold: 0, orbs: 0 };
    this.lastWallet = {};
    this.paused = false;
    this.catalog = new Map();
    // Display data only. Books never contain listing IDs or raw rows usable by matchListing.
    this.books = new Map();
    this.watch = null;
    this.levels = null;
    this.updatedAt = null;
    this.readFailed = false;
    this.summary = {};
    this.summaryAt = null;
    this.summaryRevision = 0;
    this.averages = {};
    this.history = new Map();
    this.ranges = new Map();
    this.forceWatch = false;
    this.scanTurn = false;
    this.discardedReads = new Map();
  }

  recordPoint(itemId, currency, price, at, units = null) {
    if (!positive(itemId) || !['gold', 'gems'].includes(currency) || !positive(price) || !Number.isFinite(at)) return;
    const key = itemId + ':' + currency;
    // Keep only two prices per visited catalog pair for the session. The
    // rolling chart can discard samples and even evict an entire series.
    const range = this.ranges.get(key);
    if (!range) this.ranges.set(key, { low: price, high: price });
    else if (price < range.low || price > range.high) {
      this.ranges.set(key, { low: Math.min(range.low, price), high: Math.max(range.high, price) });
    }
    let series = this.history.get(key);
    if (!series) {
      if (this.history.size >= MAX_HISTORY_PAIRS) {
        const oldestKey = this.history.keys().next().value;
        if (oldestKey !== undefined) this.history.delete(oldestKey);
      }
      series = [];
      this.history.set(key, series);
    }
    const point = units != null && Number.isFinite(units) ? { at, price, units } : { at, price };
    const last = series[series.length - 1];
    if (last && last.at === at) {
      series[series.length - 1] = point;
    } else {
      series.push(point);
      if (series.length > MAX_HISTORY_POINTS) series.shift();
    }
  }

  discardRead() {
    if (!this.pending || this.pending.listing) return;
    // Item replies identify the pair but don't echo the request ID. Drain canceled
    // reads before issuing another request for that pair, especially a rule scan.
    this.discardedReads.set(ruleKey(this.pending.rule), this.pending.deadline);
    this.finish();
  }

  watchPair(pair, { force = false } = {}) {
    if (pair && this.watch && ruleKey(pair) === ruleKey(this.watch)) {
      if (force && !this.pending?.preview) this.forceWatch = true;
      return;
    }
    if (this.pending?.preview) this.discardRead();
    this.watch = pair;
    this.forceWatch = Boolean(pair && force);
    const key = pair && ruleKey(pair);
    const cached = this.books.get(key);
    if (cached) {
      this.books.delete(key);
      this.books.set(key, cached);
    }
    this.levels = cached?.levels ?? null;
    this.updatedAt = cached?.updatedAt ?? null;
    this.readFailed = false;
  }

  snapshot() {
    if (!this.watch) return null;
    const key = ruleKey(this.watch);
    const series = this.history.get(key);
    return {
      ...this.watch,
      summary: this.summary,
      summaryAt: this.summaryAt,
      summaryRevision: this.summaryRevision,
      levels: this.levels,
      history: series ? series.map(point => ({ ...point })) : [],
      range: this.ranges.get(key) ?? null,
      avg7d: this.averages[this.watch.itemId]?.[this.watch.currency] ?? null,
      updatedAt: this.updatedAt,
      readFailed: this.readFailed,
      paused: this.paused,
    };
  }

  observeSummary(frame, sampleAt) {
    const { resumo, medias } = frame;
    if (!resumo || typeof resumo !== 'object' || Array.isArray(resumo)) return;
    const summary = {};
    const averages = medias && typeof medias === 'object' && !Array.isArray(medias) ? {} : null;
    let changed = false;
    let size = 0;
    for (const id of this.catalog.keys()) {
      const entry = resumo[id];
      if (entry && typeof entry === 'object') {
        const gold = positive(entry.minGold) ? entry.minGold : null;
        const gems = positive(entry.minOrb) ? entry.minOrb : null;
        const old = this.summary[id];
        if (old && old.gold === gold && old.gems === gems) summary[id] = old;
        else {
          summary[id] = { gold, gems };
          changed = true;
        }
        size++;
      }
      const avg = averages && medias[id];
      if (avg && typeof avg === 'object') {
        averages[id] = { gold: readAverage(avg.gold), gems: readAverage(avg.orb) };
      }
    }
    if (changed || size !== Object.keys(this.summary).length) {
      this.summary = summary;
      this.summaryRevision++;
    }
    this.summaryAt = sampleAt;
    if (averages) this.averages = averages;
    // Adding the whole catalog to the bounded history would evict the watched pair.
    const { itemId, currency } = this.watch;
    this.recordPoint(itemId, currency, summary[itemId]?.[currency], sampleAt);
  }

  observe(frame, serverNow, now) {
    if (!this.watch) return;
    const sampleAt = Number.isFinite(now) ? now : Date.now();
    if (frame.aba === 'itens') {
      this.observeSummary(frame, sampleAt);
    } else if (frame.aba === 'item' && frame.itemId === this.watch.itemId &&
               frame.moeda === wireCurrency(this.watch)) {
      if (!Array.isArray(frame.linhas) || !Number.isFinite(serverNow)) {
        this.readFailed = true;
        return;
      }
      const { itemId, currency } = this.watch;
      const levels = askLevels(frame, serverNow);
      if (!sameLevels(this.levels, levels)) this.levels = levels;
      this.updatedAt = sampleAt;
      this.readFailed = false;
      const key = ruleKey(this.watch);
      this.books.delete(key);
      this.books.set(key, { levels: this.levels, updatedAt: sampleAt });
      if (this.books.size > MAX_CACHED_BOOKS) this.books.delete(this.books.keys().next().value);
      if (levels.length) {
        const totalUnits = levels.reduce((sum, level) => sum + level.units, 0);
        this.recordPoint(itemId, currency, levels[0].price, sampleAt, totalUnits);
      }
      const best = levels[0]?.price ?? null;
      const existing = this.summary[itemId] ?? { gold: null, gems: null };
      if (best !== existing[currency]) {
        this.summary = { ...this.summary, [itemId]: { ...existing, [currency]: best } };
        this.summaryRevision++;
      }
    }
  }

  finish(code, qty) {
    const pending = this.pending;
    if (!pending) return;
    this.forget(pending.requestId);
    this.pending = null;
    if (pending.preview) {
      if (code) this.readFailed = true;
    } else if (code) this.activity(code, pending.rule, pending.listing, qty ?? pending.buyQty);
    if (code === 'unknown' || code === 'verify') {
      // Keep ambiguous purchases paused across a restart, with all rule progress intact.
      this.paused = true;
      if (this.options.enabled) {
        this.options = { ...this.options, enabled: false };
        this.onRulesChanged?.(this.options);
      }
    }
  }

  settlePurchase(flushReceipt = false) {
    const pending = this.pending;
    if (!pending?.listing) return;
    const { receipt, buyQty, gained, paidQty } = pending;
    const deliveredAndPaid = gained && gained === paidQty;
    let filled;
    if (receipt?.matchedId) {
      // Allow the adjacent state frame and a draw's final quantity to arrive first.
      if (!flushReceipt && !pending.debit && !gained) return;
      if (!receipt.qty && receipt.draw && buyQty > 1 && !deliveredAndPaid) return;
      filled = receipt.qty ?? (deliveredAndPaid ? gained : buyQty);
    } else if (deliveredAndPaid && (receipt?.qty == null || gained === receipt.qty)) {
      // No usable receipt: require BOTH item delivery and the exact locked charge.
      filled = gained;
    } else if (receipt) {
      // Regular marketComprado notifications may only carry a description. Combat
      // income can change the net gold debit, so correlate the actual item instead.
      const expected = receipt.qty ?? buyQty;
      const exactCharge = paidQty === expected && (receipt.matchedItem || !pending.inventoryUpdated);
      if (gained !== expected && !exactCharge) return;
      filled = expected;
    } else return;

    // An authoritative receipt can precede the wallet delta. Do not spend that
    // balance a second time while waiting for the server to refresh it.
    const remaining = Math.max(0, filled * pending.listing.preco - pending.debit);
    this.unreflectedCost[balanceField(pending.rule)] += remaining;
    const key = ruleKey(pending.rule);
    let changed = false;
    const nextRules = this.options.rules.map(rule => {
      if (ruleKey(rule) !== key) return rule;
      const bought = Math.min(rule.qty, (rule.bought || 0) + filled);
      const enabled = rule.enabled && bought < rule.qty;
      changed = true;
      return { ...rule, bought, enabled };
    });
    if (changed) {
      this.options = {
        enabled: this.options.enabled && nextRules.some(rule => rule.enabled),
        rules: nextRules,
      };
    }
    this.finish('bought', filled);
    if (changed) this.onRulesChanged?.(this.options);
  }

  disconnect() {
    this.settlePurchase(true);
    this.finish(this.pending?.listing ? 'unknown' : null);
    this.unreflectedCost = { gold: 0, orbs: 0 };
    this.lastWallet = {};
    this.catalog.clear();
    this.books.clear();
    this.history.clear();
    this.ranges.clear();
    this.averages = {};
    if (Object.keys(this.summary).length) {
      this.summary = {};
      this.summaryRevision++;
    }
    this.summaryAt = null;
    this.scanTurn = false;
    this.discardedReads.clear();
    this.watchPair(null);
  }

  configure(options) {
    if (!options.enabled || !this.options?.enabled) this.paused = false;
    this.options = options;
    // Invalidate rule scans on edits. Previews never spend and sent buys still need settlement.
    if (!this.pending?.preview) this.discardRead();
  }

  poll(now, allowPreview = true) {
    this.settlePurchase(true);
    const pending = this.pending;
    if (pending && now >= pending.deadline) {
      if (!pending.listing) this.discardedReads.set(ruleKey(pending.rule), now + REFRESH_MS);
      this.finish(pending.listing ? 'unknown' : 'error');
    }
    if (this.pending || now < this.nextRead) return;
    for (const [key, deadline] of this.discardedReads) {
      if (now >= deadline) this.discardedReads.delete(key);
    }
    const ready = rule => rule.enabled && (rule.bought || 0) < rule.qty &&
      !this.discardedReads.has(ruleKey(rule)) && now >= (this.cooldowns.get(ruleKey(rule)) || 0);
    const canScan = !this.paused && this.options.enabled && now >= this.nextBuy && this.options.rules.some(ready);
    const needSummary = this.summaryAt == null || now - this.summaryAt >= SUMMARY_REFRESH_MS;
    const needDetail = this.updatedAt == null || now - this.updatedAt >= REFRESH_MS;
    // Prefer a ready scan after every preview, even if a slow preview took multiple ticks.
    if (allowPreview && this.watch && !this.discardedReads.has(ruleKey(this.watch)) &&
        (needSummary || needDetail || this.forceWatch || this.readFailed) && (!this.scanTurn || !canScan)) {
      const rule = this.watch;
      this.nextRead = now + REFRESH_MS;
      this.scanTurn = true;
      this.forceWatch = false;
      const detail = { t: 'market.item', itemId: rule.itemId, moeda: wireCurrency(rule) };
      const requestId = this.send(needSummary
        ? { t: 'market.atualizar', pedidos: [{ t: 'market.itens' }, detail] }
        : detail);
      if (requestId == null) this.readFailed = true;
      else this.pending = { rule, requestId, preview: true, deadline: now + REQUEST_TIMEOUT_MS };
      return;
    }
    if (!canScan) return;
    this.scanTurn = false;
    const rules = this.options.rules;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[this.cursor++ % rules.length];
      if (!ready(rule)) continue;
      this.nextRead = now + REFRESH_MS;
      if (!this.catalog.has(rule.itemId)) {
        this.activity('invalid', rule);
        return;
      }
      const request = { t: 'market.item', itemId: rule.itemId, moeda: wireCurrency(rule) };
      const requestId = this.send(request);
      if (requestId == null) this.activity('error', rule);
      else this.pending = { rule, requestId, deadline: now + REQUEST_TIMEOUT_MS };
      return;
    }
  }

  receive(frame, player, serverNow, now, shopBusy = false) {
    if (frame.aba === 'item' && (frame.moeda === 'gold' || frame.moeda === 'orb')) {
      const key = frame.itemId + ':' + (frame.moeda === 'orb' ? 'gems' : 'gold');
      if (this.discardedReads.delete(key)) return;
    }
    const pending = this.pending;
    const matchingRead = pending && !pending.listing && frame.aba === 'item' &&
      frame.itemId === pending.rule.itemId && frame.moeda === wireCurrency(pending.rule);
    // Polling runs once per second. A response can cross its deadline
    // between ticks, before the next poll has marked the read as failed.
    if (matchingRead && now >= pending.deadline) {
      this.finish('error');
      return;
    }
    this.observe(frame, serverNow, now);
    if (!matchingRead) return;
    const { rule } = pending;
    this.finish();
    if (pending.preview || !this.options.enabled || this.paused) return;
    if (now < Math.max(this.nextBuy, this.cooldowns.get(ruleKey(rule)) || 0)) {
      this.activity('error', rule);
      return;
    }
    const field = balanceField(rule);
    // Retry from a fresh scan after the shop has settled. Quotes and gem
    // purchases are independent of a pending gold debit.
    if (field === 'gold' && shopBusy) return;
    const reserved = this.unreflectedCost[field];
    const available = reserved && Number.isFinite(player?.[field])
      ? { ...player, [field]: player[field] - reserved } : player;
    const { code, listing, qty } = matchListing(rule, frame, available, this.submitted, serverNow);
    if (code !== 'buy') {
      this.activity(code, rule, listing);
      return;
    }
    // Persist before dispatch. A crash or lost send result must not cause another purchase.
    this.nextBuy = now + REFRESH_MS;
    this.cooldowns.set(ruleKey(rule), now + RULE_COOLDOWN_MS);
    try {
      this.remember(listing.id, now);
    } catch {
      this.paused = true;
      this.activity('unknown', rule, listing, qty);
      return;
    }
    this.submitted.add(listing.id);
    const requestId = this.send({
      t: 'market.comprar', id: listing.id, qtd: qty, preco: listing.preco, moeda: listing.moeda, sorteioUi: 1,
    });
    if (requestId == null) {
      this.activity('error', rule, listing, qty);
      return;
    }
    this.lastWallet[field] = player[field];
    this.pending = {
      rule, listing, buyQty: qty, requestId, deadline: now + REQUEST_TIMEOUT_MS,
      balance: available[field], debit: 0, beforeCount: itemCount(player.items, rule.itemId),
    };
    this.activity('sent', rule, listing, qty);
  }

  report({ requestId, sent }) {
    if (this.pending?.requestId === requestId && !sent) this.finish('error');
  }

  reserveDeliveredShopOrder(balance, expectedGold, cost) {
    // Both buyers share this wallet. A single observed drop can cover only
    // one cost. Hold just the missing part of the delivered shop order.
    if (![balance, expectedGold, cost].every(Number.isFinite)) return;
    const outstanding = Math.floor(balance) - this.unreflectedCost.gold - expectedGold;
    this.unreflectedCost.gold += Math.min(cost, Math.max(0, outstanding));
    this.lastWallet.gold = balance;
  }

  onError(key) {
    if (typeof key === 'string' && key.startsWith('market.') &&
        key !== 'market.sorteio' && key !== 'market.sorteioEspera') this.finish('error');
  }

  onEvent(event) {
    const pending = this.pending;
    if (!pending?.listing) return;
    const kind = event?.k ?? event?.t;
    if (kind === 'tfaPedir' && event.acao === 'compra') {
      this.finish('verify');
      return;
    }
    const draw = kind === 'mktSorteio' && event.fase === 'fim';
    if (!draw && kind !== 'marketComprado') return;
    const id = event.id ?? event.anuncioId;
    const matchedId = String(id) === String(pending.listing.id);
    if ((draw || id != null) && !matchedId) return;
    if ((event.itemId != null && String(event.itemId) !== String(pending.rule.itemId)) ||
        (event.moeda != null && event.moeda !== pending.listing.moeda) ||
        (event.tipo != null && event.tipo !== 'item')) return;
    if (draw && event.ok !== true && event.ok !== 1) {
      this.finish('error');
      return;
    }
    if (event.ok === false || event.ok === 0) {
      if (matchedId) this.finish('error');
      return;
    }
    if (event.qtd != null && (!positive(event.qtd) || event.qtd > pending.buyQty)) return;
    if (pending.receipt?.matchedId && !matchedId) return;
    pending.receipt = {
      matchedId, matchedItem: event.itemId != null, draw: draw || Boolean(event.sorteio),
      qty: event.qtd ?? (pending.receipt?.matchedId === matchedId ? pending.receipt.qty : null),
    };
    this.settlePurchase();
  }

  onState(delta, player = delta) {
    if (!this.pending?.listing && !this.unreflectedCost.gold && !this.unreflectedCost.orbs) return;
    // Unchanged frames and combat income cannot clear an earlier receipt.
    // Allocate wallet drops to confirmed orders before testing the next one.
    for (const field of ['gold', 'orbs']) {
      if (!this.unreflectedCost[field] && !this.pending?.listing) continue;
      // Restock also supports older player snapshots. Follow the same field
      // precedence without letting an unrelated coins delta clear gold.
      const key = field === 'gold' && player?.gold == null
        ? (player?.coins != null ? 'coins' : 'ouro') : field;
      const current = delta?.[key];
      if (!Number.isFinite(current) || current < 0) continue;
      const drop = Math.max(0, Math.floor(this.lastWallet[field] ?? current) - Math.floor(current));
      this.unreflectedCost[field] = Math.max(0, this.unreflectedCost[field] - drop);
      this.lastWallet[field] = current;
    }
    const pending = this.pending;
    if (!pending?.listing) return;
    const field = balanceField(pending.rule);
    if (delta && Object.hasOwn(delta, field)) {
      const balance = delta[field];
      pending.debit = Number.isFinite(balance) && balance >= 0
        ? Math.max(0, Math.floor(pending.balance) - Math.floor(balance)) : 0;
      const paidQty = pending.debit / pending.listing.preco;
      pending.paidQty = positive(paidQty) && paidQty <= pending.buyQty ? paidQty : null;
    }
    if (delta && Object.hasOwn(delta, 'items') && pending.beforeCount != null) {
      const count = itemCount(delta.items, pending.rule.itemId);
      pending.inventoryUpdated = true;
      const gained = count == null ? 0 : count - pending.beforeCount;
      pending.gained = positive(gained) && gained <= pending.buyQty ? gained : null;
    }
    this.settlePurchase();
  }
}

module.exports = { MAX_BUY_QTY, normalizeMarket, matchListing, askLevels, MarketSniper };
