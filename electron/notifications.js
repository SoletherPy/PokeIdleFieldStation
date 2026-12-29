'use strict';

const { randomUUID } = require('node:crypto');

function toastText(value) {
  return String(value).toWellFormed().replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// Windows can deliver a click from Notification Center after the banner's
// close event, even after the original Notification object is gone.
function windowsToast(options, target, id) {
  const launch = new URLSearchParams({
    type: 'click', tag: id, station: target.viewMode,
    slot: target.slotId || '', platform: target.platform || '',
  });
  return '<toast launch="' + toastText(launch) + '"><visual><binding template="ToastGeneric">' +
    '<text>' + toastText(options.title) + '</text><text>' + toastText(options.body || '') + '</text>' +
    '</binding></visual>' + (options.silent ? '<audio silent="true"/>' : '') + '</toast>';
}

const NOTIFICATION_CATEGORIES = Object.freeze([
  'slotCrash',
  'popupBlocker',
  'streamAlert',
  'restockWarning',
  'updateReady',
  'shinyCatch',
]);

const DEFAULT_COOLDOWN_MS = 60_000;

function detectShinyCaptureEvent(events) {
  if (!Array.isArray(events) || events.length === 0) return null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const kind = ev.k ?? ev.t;
    if (kind !== 'capturado' && kind !== 'captured') continue;

    const pokemon = ev.pokemon && typeof ev.pokemon === 'object' ? ev.pokemon : null;
    const isShiny = Boolean(
      pokemon?.shiny
      || pokemon?.brilhante
      || ev.shiny === true
      || ev.brilhante === true,
    );
    if (!isShiny) continue;

    const rawSpeciesId = pokemon?.speciesId
      ?? pokemon?.pokeId
      ?? pokemon?.id
      ?? ev.speciesId
      ?? ev.pokeId
      ?? null;
    const parsedId = rawSpeciesId === null || rawSpeciesId === undefined || rawSpeciesId === ''
      ? null
      : (Number.isSafeInteger(Number(rawSpeciesId)) ? Number(rawSpeciesId) : rawSpeciesId);

    const rawName = pokemon?.name ?? pokemon?.nome ?? ev.name ?? ev.nome ?? null;
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;

    return {
      speciesId: parsedId,
      name,
    };
  }

  return null;
}

function createNotificationManager({
  Notification,
  configGetter,
  onActivate,
  nowFn = Date.now,
  cooldownMs = DEFAULT_COOLDOWN_MS,
} = {}) {
  const lastSentAt = new Map();
  const handled = new Set();
  let windowsActivation = false;

  function activate(id, target) {
    // Both Electron's activation callback and the live click event can fire.
    if (id) {
      if (handled.has(id)) return;
      handled.add(id);
      if (handled.size > 64) handled.delete(handled.values().next().value);
    }
    onActivate?.(target);
  }

  function registerWindowsActivation(accountIds) {
    if (windowsActivation || typeof Notification?.handleActivation !== 'function') return;
    if (!Notification.isSupported?.()) return;
    Notification.handleActivation(details => {
      if (details?.type !== 'click' || typeof details.arguments !== 'string') return;
      const args = new URLSearchParams(details.arguments);
      const id = args.get('tag');
      if (args.get('type') !== 'click' || !/^fs-[0-9a-f]{12}$/.test(id)) return;
      const viewMode = args.get('station');
      const slotId = args.get('slot') || null;
      const platform = args.get('platform');
      // Reconstruct navigation only. Never accept an action or an arbitrary URL.
      if (viewMode === 'dashboard' || viewMode === 'settings') {
        if (slotId || platform) return;
      } else {
        if (!accountIds.includes(slotId)) return;
        if (viewMode === 'streams') {
          if (!['twitch', 'kick'].includes(platform)) return;
        } else if (platform || (viewMode !== slotId && viewMode !== 'automation')) return;
      }
      activate(id, { viewMode, slotId, ...(platform ? { platform } : {}) });
    });
    windowsActivation = true;
  }

  function createNotice(options, target) {
    const id = windowsActivation ? 'fs-' + randomUUID().replaceAll('-', '').slice(0, 12) : null;
    const instance = new Notification(id
      ? { ...options, id, toastXml: windowsToast(options, target, id) }
      : options);
    instance.on?.('click', () => activate(id, target));
    return instance;
  }
  const parsedCooldown = cooldownMs === null || typeof cooldownMs === 'boolean' || (typeof cooldownMs === 'string' && !cooldownMs.trim())
    ? NaN
    : Number(cooldownMs);
  const safeCooldownMs = Number.isFinite(parsedCooldown)
    ? Math.max(0, parsedCooldown)
    : DEFAULT_COOLDOWN_MS;

  function isCategoryEnabled(category) {
    if (!NOTIFICATION_CATEGORIES.includes(category)) return false;
    let cfg = null;
    try {
      cfg = typeof configGetter === 'function' ? configGetter() : null;
    } catch {
      return false;
    }
    const prefs = cfg?.notifications;
    if (!prefs || prefs.enabled !== true) return false;
    return prefs[category] === true;
  }

  function notify({
    category,
    slotId = null,
    platform = null,
    title,
    body = '',
    viewMode = null,
    icon = undefined,
    silent = false,
  } = {}) {
    if (typeof Notification !== 'function' || !Notification?.isSupported?.()) {
      return false;
    }
    if (!isCategoryEnabled(category)) {
      return false;
    }
    if (typeof title !== 'string' || !title.trim()) {
      return false;
    }

    const now = Number(nowFn());
    const key = `${category}:${slotId ?? 'global'}:${platform ?? ''}`;
    const prev = lastSentAt.get(key);
    if (prev !== undefined && Number.isFinite(now) && (now - prev) < safeCooldownMs) {
      return false;
    }

    let instance;
    try {
      const options = {
        title: title.trim(),
        body: typeof body === 'string' ? body : String(body ?? ''),
        silent: Boolean(silent),
      };
      if (icon) options.icon = icon;
      instance = createNotice(options, {
        viewMode: viewMode ?? (slotId || 'dashboard'),
        slotId: slotId ?? null,
        ...(platform ? { platform } : {}),
      });
    } catch {
      return false;
    }

    if (Number.isFinite(now)) {
      lastSentAt.set(key, now);
    }

    try {
      instance?.show?.();
    } catch {
      return false;
    }

    return true;
  }

  function clearCooldowns() {
    lastSentAt.clear();
  }

  return {
    notify,
    createNotice,
    registerWindowsActivation,
    clearCooldowns,
    isCategoryEnabled,
  };
}

module.exports = {
  NOTIFICATION_CATEGORIES,
  DEFAULT_COOLDOWN_MS,
  detectShinyCaptureEvent,
  createNotificationManager,
};
