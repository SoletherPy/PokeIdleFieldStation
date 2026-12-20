'use strict';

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
    const key = `${category}:${slotId ?? 'global'}`;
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
      instance = new Notification(options);
    } catch {
      return false;
    }

    if (Number.isFinite(now)) {
      lastSentAt.set(key, now);
    }

    if (typeof instance?.on === 'function') {
      instance.on('click', () => {
        onActivate?.({
          viewMode: viewMode ?? (slotId || 'dashboard'),
          slotId: slotId ?? null,
        });
      });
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
