'use strict';

function isValidHuntSlug(slug) {
  return typeof slug === 'string' &&
    slug.length > 0 &&
    slug.length <= 128 &&
    /^[a-zA-Z0-9._-]+$/.test(slug);
}

function resolveBestXpRoute(report) {
  if (!Array.isArray(report?.routes)) return null;
  return report.routes.reduce((best, route) => {
    const xpPerHour = Number(route?.partnerXpPerHour);
    if (
      !isValidHuntSlug(route?.slug) ||
      route.accessible !== true ||
      route.defeatable !== true ||
      !Number.isFinite(xpPerHour) ||
      xpPerHour <= 0
    ) {
      return best;
    }
    return !best || xpPerHour > Number(best.partnerXpPerHour) ? route : best;
  }, null);
}

function getHuntSwitchLockDelayMs(player, now = Date.now()) {
  const deadlines = [player?.centroLivreEm, player?.trocaHuntLivreEm]
    .map(Number)
    .filter(Number.isFinite);
  return Math.max(0, ...deadlines.map((deadline) => deadline - now));
}

// Match combat-sim: the first non-empty equipped list wins, so an empty `attacks`
// array cannot hide the actual moves in `moves` / `golpes`.
function resolveEquippedMoveList(active) {
  const candidates = [active?.attacks, active?.moves, active?.golpes];
  return candidates.find((list) => Array.isArray(list) && list.length > 0)
    ?? candidates.find((list) => Array.isArray(list))
    ?? null;
}

function buildAutoSwitchXpSignature(player, catalogVersion, currentZone, pokedexRevision = 0) {
  if (!player) return '';

  const active = Array.isArray(player.pokemons)
    ? player.pokemons.find((pokemon) => String(pokemon.id) === String(player.activeId))
    : null;
  const shop = player.shop ?? player.loja ?? {};
  const signature = {
    catalogVersion,
    currentZone,
    pokedexRevision,
    activeId: player.activeId,
    trainerLevel: player.level,
    partner: active && {
      id: active.id,
      speciesId: active.speciesId,
      level: active.level,
      stats: active.stats,
      types: active.types ?? active.tipos,
      moves: resolveEquippedMoveList(active),
      tmAoe: active.tmAoe,
      demoralized: active.demoralized ?? active.desmoralizado,
    },
    dailyElement: player.seasonalDay?.type ?? player.diaSazonal?.tipo,
    xpBonus: player.xpBonus ?? player.bonusXp,
    shop: {
      vipUntil: shop.vipUntil ?? shop.vipAte,
      boosts: shop.boosts,
      catchUp: shop.catchUp ?? shop.atrasados,
    },
    guildBonusPct: player.guildBonusPct,
    guildBoostUntil: player.guild?.boostUntil ?? player.guild?.boostAte,
    twitch: player.twitch,
    kick: player.kick,
    event: player.event ?? player.evento,
    bike: player.bike ?? player.bicicleta,
    bounties: player.bountyBoard ?? player.bounties ?? player.recompensas,
    automation: player.automation,
    gymPodium: player.gymPodium ?? player.ginasioPodium,
  };
  return JSON.stringify(signature);
}

/**
 * Splits the Route Scout inputs into two signatures:
 * - `major`: inputs that can change which route is best (active partner identity and
 *   moves, XP sources, bike, bounties, automation, catalog). Re-evaluate promptly.
 * - `minor`: inputs that drift continuously during normal farming (trainer and partner
 *   level/stats, bestiary kill counts via the pokedex revision). Coalesce these.
 * The current zone is deliberately excluded: Route Scout does not use it, and including it
 * caused a redundant full re-evaluation right after every successful switch.
 */
function buildAutoSwitchXpSignatures(player, catalogVersion, pokedexRevision = 0) {
  if (!player) return { major: '', minor: '' };

  const active = Array.isArray(player.pokemons)
    ? player.pokemons.find((pokemon) => String(pokemon.id) === String(player.activeId))
    : null;
  const shop = player.shop ?? player.loja ?? {};
  const major = JSON.stringify({
    catalogVersion,
    activeId: player.activeId,
    partner: active && {
      id: active.id,
      speciesId: active.speciesId,
      types: active.types ?? active.tipos,
      moves: resolveEquippedMoveList(active),
      tmAoe: active.tmAoe,
      demoralized: active.demoralized ?? active.desmoralizado,
    },
    dailyElement: player.seasonalDay?.type ?? player.diaSazonal?.tipo,
    xpBonus: player.xpBonus ?? player.bonusXp,
    shop: {
      vipUntil: shop.vipUntil ?? shop.vipAte,
      boosts: shop.boosts,
      catchUp: shop.catchUp ?? shop.atrasados,
    },
    guildBonusPct: player.guildBonusPct,
    guildBoostUntil: player.guild?.boostUntil ?? player.guild?.boostAte,
    twitch: player.twitch,
    kick: player.kick,
    event: player.event ?? player.evento,
    bike: player.bike ?? player.bicicleta,
    bounties: player.bountyBoard ?? player.bounties ?? player.recompensas,
    automation: player.automation,
    gymPodium: player.gymPodium ?? player.ginasioPodium,
  });
  const minor = JSON.stringify({
    pokedexRevision,
    trainerLevel: player.level,
    partnerLevel: active?.level,
    stats: active?.stats,
  });
  return { major, minor };
}

module.exports = {
  isValidHuntSlug,
  resolveBestXpRoute,
  getHuntSwitchLockDelayMs,
  buildAutoSwitchXpSignature,
  buildAutoSwitchXpSignatures,
};
