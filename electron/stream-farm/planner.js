'use strict';

// Pure decision logic for the Twitch / Kick stream farm: reading the game's stream-bonus
// state, choosing which official channels to watch, and deciding when to redeem channel
// points for PokeIdle bonuses. Nothing here touches Electron, so it is unit-tested directly.

const PLATFORMS = Object.freeze(['twitch', 'kick']);
const BONUS_TYPES = Object.freeze(['xp', 'captura', 'shiny']);
const REDEEM_MODES = Object.freeze(['keep-active', 'stack']);
const FARM_MODES = Object.freeze(['browser', 'lite']);
const DEFAULT_LITE_CONCURRENCY = Object.freeze({ twitch: 2, kick: 2 });
const BALANCE_RANK_MAX_AGE_MS = 60 * 60_000;
const DEFAULT_REDEMPTION_MINUTES = 60;
const MAX_STREAMS_PER_PLATFORM = 24;
const MAX_TOTAL_STREAMS = 48;
const DEFAULT_MAX_TOTAL_STREAMS = 12;

const BONUS_KEYWORDS = Object.freeze({
  xp: /\b(xp|exp|experi[eê]ncia|experiencia|experience)\b/i,
  captura: /captur|catch/i,
  shiny: /shiny|brilhante|variocolor|varicolor/i,
});

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function cleanLogin(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeChannelInput(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  raw = raw.replace(/^@+/, '');
  const urlMatch = /^(?:https?:\/\/)?(?:www\.)?(?:twitch\.tv|kick\.com)\/([^/?#]+)/i.exec(raw);
  if (urlMatch) raw = urlMatch[1];
  return cleanLogin(raw);
}

function sameChannelSlug(left, right, platform) {
  if (!left || !right) return false;
  if (left === right) return true;
  if (platform === 'kick') {
    return left.replace(/_/g, '-') === right.replace(/_/g, '-');
  }
  return false;
}

function channelUrl(platform, login) {
  const slug = encodeURIComponent(cleanLogin(login));
  return platform === 'kick' ? `https://kick.com/${slug}` : `https://www.twitch.tv/${slug}`;
}

/**
 * Normalizes `player.twitch` / `player.kick` from the game state (Portuguese field names)
 * into the shape the farm works with.
 */
function readPlatformInfo(player, platform) {
  const raw = player && typeof player === 'object' ? player[platform] : null;
  if (!raw || typeof raw !== 'object') {
    return {
      available: false,
      linked: false,
      login: null,
      pct: 0,
      minutes: DEFAULT_REDEMPTION_MINUTES,
      rewards: [],
      packs: [],
      bonusUntil: Object.fromEntries(BONUS_TYPES.map((type) => [type, 0])),
      channels: [],
      ownChannel: null,
    };
  }
  const login = typeof raw.login === 'string' && raw.login.trim() ? raw.login.trim() : null;
  const rewards = (Array.isArray(raw.recompensas) ? raw.recompensas : [])
    .map((reward) => ({
      type: String(reward?.tipo ?? reward?.type ?? ''),
      cost: Math.round(toFiniteNumber(reward?.custo ?? reward?.cost, 0)),
      title: typeof (reward?.titulo ?? reward?.title) === 'string' ? (reward.titulo ?? reward.title) : null,
    }))
    .filter((reward) => BONUS_TYPES.includes(reward.type) && reward.cost > 0);
  const channelMap = new Map();
  for (const rawChannel of Array.isArray(raw.oficiais) ? raw.oficiais : []) {
    const login = cleanLogin(rawChannel?.login ?? rawChannel?.slug);
    if (!login) continue;
    const normalized = {
      login,
      name: String(rawChannel?.nome ?? rawChannel?.name ?? rawChannel?.login ?? rawChannel?.slug ?? '').trim(),
      live: Boolean(rawChannel?.aoVivo ?? rawChannel?.live),
      active: Boolean(rawChannel?.ativo ?? rawChannel?.active),
      viewers: Math.max(0, Math.round(toFiniteNumber(rawChannel?.espectadores ?? rawChannel?.viewers, 0))),
    };
    const prev = channelMap.get(login);
    if (!prev || ((normalized.live && normalized.active) && !(prev.live && prev.active))) {
      channelMap.set(login, normalized);
    }
  }
  const channels = [...channelMap.values()];
  const streamer = raw.streamer && typeof raw.streamer === 'object' ? raw.streamer : null;
  return {
    available: true,
    linked: Boolean(raw.vinculado ?? login),
    login,
    pct: toFiniteNumber(raw.pct, 0),
    minutes: toFiniteNumber(raw.minutos, DEFAULT_REDEMPTION_MINUTES) || DEFAULT_REDEMPTION_MINUTES,
    rewards,
    packs: (Array.isArray(raw.pacotes) ? raw.pacotes : []).map((hours) => toFiniteNumber(hours, 0)).filter((hours) => hours > 1),
    bonusUntil: Object.fromEntries(BONUS_TYPES.map((type) => [type, toFiniteNumber(raw.bonus?.[type], 0)])),
    channels,
    ownChannel: streamer ? cleanLogin(streamer.login ?? streamer.slug) || null : null,
  };
}

function defaultPlatformPreferences(platform = null) {
  return {
    enabled: false,
    mode: 'lite',
    concurrencyCap: DEFAULT_LITE_CONCURRENCY[platform] ?? 2,
    autoRedeem: true,
    bonuses: [...BONUS_TYPES],
    redeemMode: 'keep-active',
    topUpMinutes: 10,
    maxStackHours: 6,
    reservePoints: 0,
    saveForPriority: true,
    preferredChannels: [],
    maxStreams: 0,
  };
}

function normalizePlatformPreferences(raw, platform = null) {
  const defaults = defaultPlatformPreferences(platform);
  const source = raw && typeof raw === 'object' ? raw : {};
  const clamp = (value, min, max, fallback) => {
    if (value == null || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
      return fallback;
    }
    const number = Math.round(Number(value));
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
  };
  const bonuses = Array.isArray(source.bonuses)
    ? [...new Set(source.bonuses.filter((type) => BONUS_TYPES.includes(type)))]
    : defaults.bonuses;
  const preferredChannels = Array.isArray(source.preferredChannels)
    ? [...new Set(source.preferredChannels.map(normalizeChannelInput).filter((login) => /^[a-z0-9_-]{1,40}$/.test(login)))].slice(0, 20)
    : [];
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : defaults.enabled,
    mode: FARM_MODES.includes(source.mode) ? source.mode : defaults.mode,
    concurrencyCap: clamp(source.concurrencyCap, 0, MAX_STREAMS_PER_PLATFORM, defaults.concurrencyCap),
    autoRedeem: typeof source.autoRedeem === 'boolean' ? source.autoRedeem : defaults.autoRedeem,
    bonuses,
    redeemMode: REDEEM_MODES.includes(source.redeemMode) ? source.redeemMode : defaults.redeemMode,
    topUpMinutes: clamp(source.topUpMinutes, 1, 240, defaults.topUpMinutes),
    maxStackHours: clamp(source.maxStackHours, 1, 168, defaults.maxStackHours),
    reservePoints: clamp(source.reservePoints, 0, 10_000_000, defaults.reservePoints),
    saveForPriority: typeof source.saveForPriority === 'boolean' ? source.saveForPriority : defaults.saveForPriority,
    preferredChannels,
    // 0 = every live partner channel (still bounded by the farm-wide stream limit).
    maxStreams: clamp(source.maxStreams, 0, MAX_STREAMS_PER_PLATFORM, defaults.maxStreams),
  };
}

function normalizeStreamFarmConfig(raw, accountIds) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const accountsSource = source.accounts && typeof source.accounts === 'object' ? source.accounts : {};
  const accounts = {};
  for (const slotId of accountIds) {
    const entry = accountsSource[slotId] && typeof accountsSource[slotId] === 'object' ? accountsSource[slotId] : {};
    accounts[slotId] = Object.fromEntries(
      PLATFORMS.map((platform) => [platform, normalizePlatformPreferences(entry[platform], platform)]),
    );
  }
  return {
    accounts,
    hideChat: typeof source.hideChat === 'boolean' ? source.hideChat : true,
    // Farm-wide cap on open players across all accounts and platforms (0 = no limit).
    maxTotalStreams: (() => {
      const number = Math.round(Number(source.maxTotalStreams));
      return Number.isFinite(number) ? Math.min(MAX_TOTAL_STREAMS, Math.max(0, number)) : DEFAULT_MAX_TOTAL_STREAMS;
    })(),
  };
}

/**
 * Per-account × platform stream budget combining the manual `maxStreams` cap and Lite mode's
 * `concurrencyCap` (`0` = unlimited / all live channels).
 */
function effectiveChannelBudget(prefs, platform = 'twitch') {
  const manualCap = prefs?.maxStreams > 0 ? prefs.maxStreams : Infinity;
  const concurrencyCap = prefs?.concurrencyCap ?? DEFAULT_LITE_CONCURRENCY[platform] ?? 0;
  const liteCap = prefs?.mode === 'lite' && concurrencyCap > 0 ? concurrencyCap : Infinity;
  return Math.min(manualCap, liteCap);
}

/**
 * Filters stored channel balances down to fresh entries (`<= maxAgeMs` old, or plain numeric
 * maps) so stale offline balances do not bias channel ranking.
 */
function filterFreshBalances(storedBalances, { now = Date.now(), maxAgeMs = BALANCE_RANK_MAX_AGE_MS } = {}) {
  if (!storedBalances || typeof storedBalances !== 'object' || Array.isArray(storedBalances)) return {};
  const fresh = {};
  const seenAt = new Map();
  for (const [rawLogin, entry] of Object.entries(storedBalances)) {
    const login = cleanLogin(rawLogin);
    if (!login) continue;
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) continue;
      if (!seenAt.has(login)) {
        fresh[login] = entry;
        seenAt.set(login, Infinity);
      }
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const at = Number(entry.at);
    if (!Number.isFinite(at) || !(at > 0) || (now - at) > maxAgeMs) continue;
    if (entry.balance == null || typeof entry.balance === 'boolean') continue;
    const balance = Number(entry.balance);
    if (!Number.isFinite(balance)) continue;
    const prevAt = seenAt.get(login);
    if (prevAt === undefined || at >= prevAt) {
      fresh[login] = balance;
      seenAt.set(login, at);
    }
  }
  return fresh;
}

/** Channels that can earn redeemable points right now. */
function eligibleChannels(info, { offlineUntil = {}, now = Date.now(), platform = null } = {}) {
  const viewerLogin = cleanLogin(info.login);
  return info.channels.filter((channel) => (
    channel.live &&
    channel.active &&
    !sameChannelSlug(channel.login, info.ownChannel, platform || 'kick') &&
    !sameChannelSlug(channel.login, viewerLogin, platform || 'kick') &&
    !(toFiniteNumber(offlineUntil[channel.login], 0) > now)
  ));
}

/**
 * Picks the channels to watch, up to `count` (Infinity = every eligible channel). Channels
 * already being watched stay; free places go to preferred channels, then to the channel with
 * the largest known balance, then to the busiest stream.
 */
function pickChannels(info, {
  count = 1,
  current = [],
  preferred = [],
  balances = {},
  offlineUntil = {},
  now = Date.now(),
  platform = null,
} = {}) {
  const wanted = count === Infinity ? Infinity : Math.max(0, Math.round(Number(count)) || 0);
  if (!wanted) return [];
  const eligible = eligibleChannels(info, { offlineUntil, now, platform });
  const eligibleLogins = new Set(eligible.map((channel) => channel.login));
  const preferredOrder = preferred.map(normalizeChannelInput).filter(Boolean);
  const ranked = [...eligible].sort((left, right) => {
    const leftPreferred = preferredOrder.indexOf(left.login);
    const rightPreferred = preferredOrder.indexOf(right.login);
    if (leftPreferred !== rightPreferred) {
      if (leftPreferred === -1) return 1;
      if (rightPreferred === -1) return -1;
      return leftPreferred - rightPreferred;
    }
    const balanceDelta = toFiniteNumber(balances[right.login], 0) - toFiniteNumber(balances[left.login], 0);
    if (balanceDelta) return balanceDelta;
    return right.viewers - left.viewers;
  });
  const rankIndex = new Map(ranked.map((channel, index) => [channel.login, index]));
  const currentEligible = [...new Set(current.map(cleanLogin).filter((login) => eligibleLogins.has(login)))];
  if (currentEligible.length > wanted) {
    currentEligible.sort((left, right) => (rankIndex.get(left) ?? Infinity) - (rankIndex.get(right) ?? Infinity));
  }
  const picked = [];
  for (const login of currentEligible) {
    if (picked.length >= wanted) break;
    picked.push(login);
  }
  for (const channel of ranked) {
    if (picked.length >= wanted) break;
    if (!picked.includes(channel.login)) picked.push(channel.login);
  }
  return picked;
}

function isRewardMarkedUnavailable(unavailable, type, cost) {
  if (!unavailable) return false;
  const key = `${type}:${Math.round(cost)}`;
  if (unavailable instanceof Set) {
    return unavailable.has(key) || unavailable.has(type);
  }
  if (Array.isArray(unavailable)) {
    return unavailable.includes(key) || unavailable.includes(type);
  }
  if (typeof unavailable === 'object') {
    return Boolean(unavailable[key] || unavailable[type]);
  }
  return false;
}

/**
 * Checks whether a watched stream can offer a specific PokeIdle reward `(type, cost)`.
 * When `stream.rewards` is known (from Kick's enabled-rewards API or an observed rewards
 * panel), the item must match `matchRewardItem`. Multi-hour packs require explicit presence
 * (`requireExplicit: true`) so they are only redeemed on channels known to offer them.
 */
function streamSupportsReward(stream, { type, cost }, { requireExplicit = false } = {}) {
  if (!stream || !type || !(cost > 0)) return false;
  if (isRewardMarkedUnavailable(stream.unavailable, type, cost)) return false;
  if (Array.isArray(stream.rewards)) {
    return matchRewardItem(stream.rewards, { type, cost }) !== -1;
  }
  return !requireExplicit;
}

/**
 * Decides the next redemption, if any.
 * `streams` are the watched channels with their last read balance (and optional `rewards` /
 * `unavailable` metadata). Prefers the base 1h reward on any eligible watched channel, and
 * falls back to the smallest explicitly-enabled pack from `info.packs` when no watched
 * channel can pay for the base reward.
 * Returns { type, login, cost, reason } (plus `hours` / `minutes` for pack redemptions) or null.
 */
function planRedemption(info, prefs, streams, { now = Date.now(), pending = null, blockedUntil = 0 } = {}) {
  if (!prefs?.autoRedeem || pending || blockedUntil > now) return null;
  if (!info?.available || !info.linked) return null;
  const minutesPerRedeem = info.minutes || DEFAULT_REDEMPTION_MINUTES;
  const reserve = Math.max(0, toFiniteNumber(prefs.reservePoints, 0));
  const usable = (streams || [])
    .filter((stream) => stream && stream.login && Number.isFinite(stream.balance) && stream.redeemable !== false)
    .map((stream) => ({
      login: cleanLogin(stream.login),
      spendable: stream.balance - reserve,
      rewards: Array.isArray(stream.rewards) ? stream.rewards : null,
      unavailable: stream.unavailable ?? null,
    }))
    .sort((left, right) => right.spendable - left.spendable);
  if (!usable.length) return null;

  const packHoursList = Array.isArray(info.packs)
    ? [...new Set(info.packs.map((hours) => Math.round(toFiniteNumber(hours, 0))).filter((hours) => hours > 1))].sort((a, b) => a - b)
    : [];

  for (const type of prefs.bonuses || []) {
    const reward = info.rewards.find((entry) => entry.type === type);
    if (!reward) continue;
    const remainingMs = Math.max(0, toFiniteNumber(info.bonusUntil?.[type], 0) - now);
    const needed = prefs.redeemMode === 'stack'
      ? remainingMs + minutesPerRedeem * 60_000 <= prefs.maxStackHours * 3_600_000
      : remainingMs < prefs.topUpMinutes * 60_000;
    if (!needed) continue;
    const reason = remainingMs > 0 ? 'top-up' : 'start';

    const basePayer = usable.find((stream) => (
      stream.spendable >= reward.cost &&
      streamSupportsReward(stream, { type, cost: reward.cost })
    ));
    if (basePayer) {
      return {
        type,
        login: basePayer.login,
        cost: reward.cost,
        reason,
      };
    }

    for (const packHours of packHoursList) {
      const packMinutes = minutesPerRedeem * packHours;
      if (prefs.redeemMode === 'stack' && remainingMs + packMinutes * 60_000 > prefs.maxStackHours * 3_600_000) {
        continue;
      }
      const packCost = Math.round(reward.cost * packHours);
      const packPayer = usable.find((stream) => (
        stream.spendable >= packCost &&
        streamSupportsReward(stream, { type, cost: packCost }, { requireExplicit: true })
      ));
      if (packPayer) {
        return {
          type,
          login: packPayer.login,
          cost: packCost,
          hours: packHours,
          minutes: packMinutes,
          reason,
        };
      }
    }

    // The highest-priority bonus that needs points and is offered by at least one watched
    // channel keeps the balance for itself instead of letting a lower-priority bonus spend it.
    if (prefs.saveForPriority) {
      const anyEligibleOffer = usable.some((stream) => (
        streamSupportsReward(stream, { type, cost: reward.cost }) ||
        packHoursList.some((packHours) => streamSupportsReward(
          stream,
          { type, cost: Math.round(reward.cost * packHours) },
          { requireExplicit: true },
        ))
      ));
      if (anyEligibleOffer) return null;
    }
  }
  return null;
}

/** Hours of bonus a balance can still buy (for the dashboard). */
function affordableRedemptions(balance, cost, reserve = 0) {
  if (!(cost > 0) || !Number.isFinite(balance)) return 0;
  return Math.max(0, Math.floor((balance - Math.max(0, reserve)) / cost));
}

/**
 * Parses the compact balances that Twitch and Kick display: "1,234", "1.2K", "12,5 mil",
 * "3.4M", "1 234" (narrow no-break spaces), "1.234" (pt-BR thousands).
 */
function parseCompactNumber(text) {
  if (text == null) return null;
  const raw = String(text).replace(/[\u00a0\u202f\u2009\s]+/g, ' ').trim().toLowerCase();
  const match = /(-?\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})+|-?\d+(?:[.,]\d+)?)\s*(mill\.?|mil|mi|mln|k|m|b)?(?![a-z])/i.exec(raw);
  if (!match) return null;
  let digits = match[1].replace(/[' ]/g, '').replace(/[.,]$/, '');
  const suffix = (match[2] || '').replace(/\.$/, '');
  const multiplier = suffix === 'k' || suffix === 'mil'
    ? 1_000
    : (suffix === 'm' || suffix === 'mi' || suffix === 'mln' || suffix === 'mill')
      ? 1_000_000
      : suffix === 'b' ? 1_000_000_000 : 1;
  const lastDot = digits.lastIndexOf('.');
  const lastComma = digits.lastIndexOf(',');
  const lastSeparator = Math.max(lastDot, lastComma);
  if (lastSeparator !== -1) {
    const decimals = digits.length - lastSeparator - 1;
    const separatorCount = (digits.match(/[.,]/g) || []).length;
    const isDecimal = multiplier > 1
      ? decimals > 0 && (separatorCount === 1 ? decimals <= 3 : decimals <= 2)
      : (decimals > 0 && decimals !== 3) || (separatorCount === 1 && decimals !== 3);
    if (isDecimal) {
      digits = `${digits.slice(0, lastSeparator).replace(/[.,]/g, '')}.${digits.slice(lastSeparator + 1)}`;
    } else {
      digits = digits.replace(/[.,]/g, '');
    }
  }
  const value = Number(digits);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * multiplier);
}

/**
 * Finds the reward to click among the rewards read from the channel page.
 * `items` are { title, cost }. The PokeIdle reward for a bonus costs exactly the price the
 * game reports; its title is matched by keyword so a pack with the same price is not taken
 * for another bonus. Returns the item index, or -1.
 */
function matchRewardItem(items, { type, cost }) {
  if (!Array.isArray(items) || !(cost > 0)) return -1;
  const keyword = BONUS_KEYWORDS[type];
  const sameCost = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => Math.round(toFiniteNumber(item?.cost, -1)) === Math.round(cost));
  const byKeyword = sameCost.filter(({ item }) => keyword && keyword.test(String(item?.title ?? '')));
  if (byKeyword.length) {
    const pokeIdle = byKeyword.find(({ item }) => /poke\s*idle/i.test(String(item?.title ?? '')));
    return (pokeIdle ?? byKeyword[0]).index;
  }
  const otherBonusMatches = sameCost.filter(({ item }) => (
    Object.entries(BONUS_KEYWORDS).some(([otherType, pattern]) => otherType !== type && pattern.test(String(item?.title ?? '')))
  ));
  const neutral = sameCost.filter((entry) => !otherBonusMatches.includes(entry));
  return neutral.length === 1 ? neutral[0].index : -1;
}

module.exports = {
  PLATFORMS,
  BONUS_TYPES,
  REDEEM_MODES,
  FARM_MODES,
  DEFAULT_LITE_CONCURRENCY,
  BALANCE_RANK_MAX_AGE_MS,
  BONUS_KEYWORDS,
  DEFAULT_REDEMPTION_MINUTES,
  MAX_STREAMS_PER_PLATFORM,
  MAX_TOTAL_STREAMS,
  DEFAULT_MAX_TOTAL_STREAMS,
  channelUrl,
  cleanLogin,
  normalizeChannelInput,
  sameChannelSlug,
  readPlatformInfo,
  defaultPlatformPreferences,
  normalizePlatformPreferences,
  normalizeStreamFarmConfig,
  effectiveChannelBudget,
  filterFreshBalances,
  eligibleChannels,
  pickChannels,
  streamSupportsReward,
  planRedemption,
  affordableRedemptions,
  parseCompactNumber,
  matchRewardItem,
};
