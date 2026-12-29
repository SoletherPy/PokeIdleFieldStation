'use strict';

const { getHuntSwitchLockDelayMs, isValidHuntSlug } = require('./auto-switch-xp');
const { readZoneSpawns, readSpawnWeight, readZoneLevel, lookupSpecies, isOutlandHunt } = require('./scout/state-store');
const { captureTiers } = require('./scout/hunt-timing-data.json');
const { WeeklyTopCatch, isWeek, dexKey } = require('./weekly-top-catch');

const ROTATE_MS = 600_000;
const MAX_STALL_MS = 1_800_000;
const ARRIVAL_MS = 15_000;
const LATE_ARRIVAL_MS = 60_000;
const ECONOMY_ARRIVAL_MS = 2_000;
const RETRY_MS = 5_000;
const FAILED_ZONE_MS = 60_000;
const CATCH_CONFIRM_WAIT_MS = 3_000;
const FAINT_STATE_GRACE_MS = 5_000;
const CENTER_MANUAL_GRACE_MS = 2_500;
const METRICS = { kills: 'clearsPerHour', xp: 'partnerXpPerHour', gold: 'coinsPerHour' };
const positive = value => Number.isSafeInteger(value) && value > 0;

function normalizeChase(raw) {
  // A legacy repeat-catch rule must not start a new, unrelated run on upgrade.
  const enabled = raw?.enabled === true && positive(raw.target) && Object.hasOwn(METRICS, raw.catchFirst);
  const options = {
    enabled, target: positive(raw?.target) ? raw.target : 1,
    catchFirst: Object.hasOwn(METRICS, raw?.catchFirst) ? raw.catchFirst : 'kills',
    smartMode: raw?.smartMode === true,
  };
  if (enabled && Number.isSafeInteger(raw.run?.baseline) && raw.run.baseline >= 0) {
    options.run = {
      ...(isWeek(raw.run.week) ? { week: raw.run.week } : {}),
      ...(positive(raw.run.completed) && raw.run.completed >= options.target
        ? { completed: raw.run.completed } : {}),
      baseline: raw.run.baseline,
      origin: isValidHuntSlug(raw.run.origin) ? raw.run.origin : null,
    };
  }
  return options;
}

// Use the same timed boosts as the trainer panel. A milestone can have expired
// already, and Safari can pause one XP timer independently of the other.
function activeBoosts(player, serverNow) {
  const shop = player.shop ?? player.loja;
  const paused = shop?.pausedBoosts ?? shop?.boostsPausados;
  const active = key => {
    const until = Number(shop?.boosts?.[key]);
    return Number.isFinite(until) && until > serverNow && !(Number(paused?.[key]) > 0);
  };
  const xp = active('xp') || active('pokexp');
  const shiny = active('shiny');
  if (xp && shiny) return 'both';
  return xp ? 'xp' : shiny ? 'shiny' : 'none';
}

function captureTier(catalog, id, key, fallback) {
  // The game computes these from the full evolution graph, including branches.
  // Route Scout's bundled route tier is safe only for a single-species hunt.
  const species = lookupSpecies(catalog, id) ?? lookupSpecies(catalog, key);
  const tier = Number(species?.catchTier ?? species?.tetoCaptura ?? fallback);
  return [20, 40, 70, 100].includes(tier) ? tier : 100;
}

function buildChasePlan(zones, level, caught, tierCatalog = null) {
  const routes = [];
  for (const zone of Array.isArray(zones) ? zones : []) {
    if (!isValidHuntSlug(zone?.slug) || readZoneLevel(zone) > level) continue;
    const spawns = readZoneSpawns(zone).filter(spawn =>
      positive(spawn?.pokeId) && readSpawnWeight(spawn) > 0);
    const keys = new Set();
    let tier = null;
    const fallback = tierCatalog && spawns.length === 1 ? captureTiers[zone.slug] : null;
    for (const { pokeId } of spawns) {
      const key = dexKey(pokeId);
      if (!positive(key) || caught.has(key)) continue;
      if (tierCatalog) {
        const candidate = captureTier(tierCatalog.speciesMap, pokeId, key, fallback);
        if (tier != null && candidate > tier) continue;
        if (tier !== candidate) keys.clear();
        tier = candidate;
      }
      keys.add(key);
    }
    // Keep every spawn for unambiguous identification, but only target the
    // easiest remaining group on a mixed route until the next weekly catch.
    if (keys.size) routes.push({ slug: zone.slug, spawns, keys, tier });
  }
  return { caught, routes };
}

const cleanName = name => String(name || '').trim().toLowerCase().replace(/^(?:[✨★]\s*)?(?:shiny\s+)?/, '');

function identifyMob(mob, route, catalog) {
  if (positive(mob.pokeId)) return dexKey(mob.pokeId);
  const names = new Set();
  const looks = new Set();
  const mobLook = mob.looktype != null && Number.isFinite(Number(mob.looktype)) ? Number(mob.looktype) : null;
  for (const { pokeId } of route.spawns) {
    const key = dexKey(pokeId);
    const species = catalog.get(pokeId) ?? (positive(key) ? catalog.get(key) : null);
    if (!species) continue;
    if (mob.name && cleanName(species.name) === cleanName(mob.name)) names.add(key);
    if (mobLook != null && species.looktype != null && Number(species.looktype) === mobLook) looks.add(key);
  }
  const matches = names.size ? names : looks;
  return matches.size === 1 ? [...matches][0] : null;
}

class PokedexChase {
  constructor(options) {
    this.options = options;
    this.reset();
  }

  reset() {
    this.plan = this.weekly = this.zones = this.rates = null;
    this.outlandSlugs = new Set();
    this.outlandFallback = false;
    this.weekEndsAt = 0;
    this.hardRankKey = this.rankKey = null;
    this.pending = this.active = this.lastSlug = this.origin = null;
    this.committedSlug = this.committedPriority = this.economyConfirmedSlug = null;
    this.boosts = this.tierRevision = null;
    this.fainted = this.sawFaintedState = this.manual = this.done = false;
    this.failures = new Map();
    this.requested = new Map();
    this.pendingCaught = new Map();
    this.retryAt = this.rotateAt = this.progress = this.awaitingCatchUntil = 0;
    this.arrivedAt = this.faintedAt = this.centerUnexplainedAt = null;
    this.status = 'waiting';
    this.scouting = false;
    this.scoutEpoch = (this.scoutEpoch || 0) + 1;
    this.refreshAt = 0;
  }

  setRoutes(routes) {
    this.rates = new Map(routes.filter(route => route.accessible && route.defeatable)
      .map(route => [route.slug, route]));
  }

  allowTransition(slug, now = Date.now()) {
    if (isValidHuntSlug(slug)) this.requested.set(slug, now + LATE_ARRIVAL_MS);
  }

  isRequested(slug, now) {
    const until = this.requested.get(slug);
    if (until == null) return false;
    if (until > now) return true;
    this.requested.delete(slug);
    return false;
  }

  noteTargetAttempt(now = Date.now()) {
    if (!this.active) return;
    if (this.arrivedAt == null) this.arrivedAt = now;
    const cap = this.arrivedAt + MAX_STALL_MS;
    this.rotateAt = Math.min(cap, Math.max(this.rotateAt, now + ROTATE_MS));
  }

  syncWeek(serverNow, now, summary) {
    if (!this.weekly || serverNow >= this.weekly.endsAt ||
        (!this.weekly.hasList && serverNow < this.weekly.startsAt)) {
      this.weekly = new WeeklyTopCatch(serverNow);
      const saved = this.options.run;
      if (saved?.week === this.weekly.week) this.weekly.expectCount(saved.baseline);
      this.plan = this.active = this.committedSlug = this.committedPriority = null;
      // A trip already sent must settle, but its targets belonged to last week.
      if (this.pending) this.pending.priority = null;
      this.progress = this.awaitingCatchUntil = this.retryAt = 0;
      this.pendingCaught.clear();
      this.failures.clear();
    }
    this.weekly.observe(summary);
    // Queued throws can be rechecked between the last tick and the week boundary.
    this.weekEndsAt = now + (this.weekly.endsAt - serverNow);
    return this.weekly;
  }

  reconcileCatches(now) {
    const weekly = this.weekly;
    if (this.plan && this.plan.caught !== weekly.keys) this.awaitingCatchUntil = 0;
    for (const [key, until] of this.pendingCaught) {
      if (weekly.keys.has(key)) this.pendingCaught.delete(key);
      else if (until <= now) {
        this.pendingCaught.delete(key);
        weekly.hasList = false;
      }
    }
    if (this.awaitingCatchUntil && now >= this.awaitingCatchUntil) {
      this.awaitingCatchUntil = 0;
      weekly.hasList = false;
    }
  }

  remainingSpecies(now = Date.now()) {
    if (!this.active || !this.weekly?.ready || now >= this.weekEndsAt || this.awaitingCatchUntil) return 0;
    return Math.max(0, this.options.target - this.progress - this.pendingCaught.size);
  }

  fail(now, { rejected = false } = {}) {
    if (!this.pending) return;
    const { slug } = this.pending;
    if (rejected) {
      this.requested.delete(slug);
    } else {
      this.requested.set(slug, now + LATE_ARRIVAL_MS);
    }
    const attempts = (this.failures.get(slug)?.attempts || 0) + 1;
    this.failures.set(slug, attempts < 3 ? { attempts } : { attempts: 0, until: now + FAILED_ZONE_MS });
    this.pending = null;
    this.retryAt = now + RETRY_MS;
    this.status = 'failed';
  }

  onEvent(event, now = Date.now(), serverNow = now, summary) {
    if (event?.k === 'topCatchNova') {
      this.syncWeek(serverNow, now, summary).add(event, summary?.s);
      return;
    }
    if (event?.k === 'morte' && event.quem === 'jogador') {
      this.fainted = true;
      this.faintedAt = now;
      this.sawFaintedState = false;
      this.centerUnexplainedAt = null;
      this.active = null;
      this.status = 'healing';
    }
    if (event?.k === 'centro') {
      if (event.motivo === 'morte' || event.motivo === 'vitoria') {
        this.fainted = true;
        this.faintedAt = now;
        this.sawFaintedState = true;
        this.lastSlug = null;
        this.centerUnexplainedAt = null;
        this.active = null;
        this.status = 'healing';
      } else if (event.motivo === 'desistencia' && this.lastSlug) {
        this.manual = true;
        this.pending = null;
        this.active = null;
        this.status = 'manual';
      }
    }
    if (event?.k === 'revive') {
      this.fainted = false;
      this.sawFaintedState = false;
      this.faintedAt = null;
      this.centerUnexplainedAt = null;
    }
    if (event?.k === 'curado' && (this.fainted || this.centerUnexplainedAt != null)) {
      this.lastSlug = null;
      this.fainted = false;
      this.sawFaintedState = false;
      this.faintedAt = null;
      this.centerUnexplainedAt = null;
    }
    // Reserve the catch until the weekly event or a refreshed list confirms it.
    if (event?.k === 'capturado') {
      const caughtKey = dexKey(Number(event.pokemon?.speciesId ?? event.speciesId ?? event.pokeId));
      if (this.weekly?.keys.has(caughtKey)) return;
      if (positive(caughtKey) && this.active?.keys?.has(caughtKey)) {
        this.pendingCaught.set(caughtKey, now + CATCH_CONFIRM_WAIT_MS);
      } else {
        this.awaitingCatchUntil = now + CATCH_CONFIRM_WAIT_MS;
      }
    }
  }

  throwKey(mob, catalog, now = Date.now()) {
    if (mob.finished || this.remainingSpecies(now) <= 0) return null;
    const key = identifyMob(mob, this.active, catalog);
    if (!positive(key) || !this.active.keys.has(key) || this.pendingCaught.has(key) ||
        this.weekly.keys.has(key)) return null;
    return key;
  }

  canThrow(mob, catalog, now = Date.now()) {
    return this.throwKey(mob, catalog, now) !== null;
  }

  get effectiveFirst() {
    if (this.boosts === 'xp') return 'xp';
    if (this.boosts === 'shiny') return 'kills';
    return this.options.catchFirst;
  }

  snapshot() {
    return {
      status: this.status, slug: this.active?.slug ?? this.pending?.slug,
      progress: this.progress, origin: this.options.run?.origin ?? this.origin,
      weeklyCount: this.weekly?.ready ? this.weekly.keys.size : null,
      outlandFallback: this.outlandFallback,
      boosts: this.boosts, effectiveFirst: this.effectiveFirst, tier: this.active?.tier,
    };
  }

  prepareHunt(weekly, player, zones, catalog, now, startingRoute) {
    // Include the return route even after its targets have been caught, or
    // when reconnecting with a completed quota before Scout has run.
    if (this.zones !== zones) {
      this.zones = zones;
      this.outlandSlugs = new Set((Array.isArray(zones) ? zones : []).filter(isOutlandHunt).map(zone => zone.slug));
      this.plan = null;
    }
    const saved = this.options.run;
    // Completion may precede the trip home by a combat lock, a reconnect or
    // the Sunday rollover. Never start a new quota while finishing that trip.
    if (saved?.completed >= this.options.target) {
      this.progress = saved.completed;
      return true;
    }
    this.reconcileCatches(now);
    if (!weekly.ready) return false;
    const tierRevision = catalog ? catalog.revision ?? 0 : null;
    if (this.plan?.caught !== weekly.keys || this.level !== player.level || this.tierRevision !== tierRevision) {
      if (this.plan?.caught !== weekly.keys) {
        this.arrivedAt = now;
        this.rotateAt = now + ROTATE_MS;
      }
      this.plan = buildChasePlan(zones, player.level, weekly.keys, catalog);
      this.tierRevision = tierRevision;
      this.level = player.level;
    }
    if (saved?.week !== weekly.week) {
      // Old clients stored a lifetime baseline. Keep their return route only.
      // A continuing weekly run starts the new week at Sunday's zero count.
      this.options.run = {
        week: weekly.week,
        baseline: saved?.week && saved.week < weekly.week ? 0 : weekly.keys.size,
        origin: saved ? saved.origin : startingRoute,
      };
    }
    this.progress = Math.max(0, weekly.keys.size - this.options.run.baseline);
    if (this.progress >= this.options.target) {
      this.options.run = { ...this.options.run, completed: this.progress };
    }
    return true;
  }

  update(runtime, now, serverNow, select, catalog = {}) {
    const { player, welcome, currentZone, autoSwitchXp } = runtime;
    this.active = null;
    this.outlandFallback = false;
    if (this.done || !this.options.enabled) return;
    this.boosts = player && this.options.smartMode ? activeBoosts(player, serverNow) : null;
    if (!Number.isFinite(player?.level) || !welcome || !Number.isFinite(serverNow)) {
      this.status = 'waiting';
      return;
    }
    const weekly = this.syncWeek(serverNow, now, player.topCatch);
    const slug = player.huntSlug || null;
    const center = Boolean(player.noCentro || currentZone === 'Pokemon Center');
    const active = player.pokemons?.find(pk => String(pk.id) === player.activeId);
    if (active && active.hp != null && Number(active.hp) <= 0) {
      this.fainted = true;
      this.sawFaintedState = true;
      this.centerUnexplainedAt = null;
    }
    if (player.safari?.dentro || player.torre || player.boss?.arena || player.mistico ||
        player.casa?.dentro || currentZone === 'PvP' || currentZone === 'House') {
      this.status = 'protected';
      this.pending = null;
      this.lastSlug = null;
      this.centerUnexplainedAt = null;
      return;
    }
    if (!center) this.centerUnexplainedAt = null;
    if (this.lastSlug && !this.fainted) {
      if (slug && slug !== this.lastSlug && slug !== this.pending?.slug) {
        if (this.isRequested(slug, now)) {
          this.lastSlug = slug;
          this.requested.delete(slug);
          this.arrivedAt = now;
          this.rotateAt = now + ROTATE_MS;
        } else {
          this.manual = true;
        }
      } else if (center && !this.pending) {
        if (this.centerUnexplainedAt == null) this.centerUnexplainedAt = now;
        if (now - this.centerUnexplainedAt >= CENTER_MANUAL_GRACE_MS) {
          this.manual = true;
        } else {
          this.status = 'waiting';
          return;
        }
      }
    }
    if (this.manual) {
      this.pending = null;
      this.status = 'manual';
      return;
    }
    // A move inherited from Auto Switch XP can already be in flight on the
    // first update. Remember where it started so a third route is manual.
    if (!this.lastSlug && !center && slug && slug !== this.pending?.slug) this.lastSlug = slug;
    if (this.fainted) {
      if (center) {
        this.sawFaintedState = true;
        this.lastSlug = null;
      }
      const healed = Boolean(active && Number(active.hp) > 0 &&
        (this.sawFaintedState || (this.faintedAt != null && now - this.faintedAt >= FAINT_STATE_GRACE_MS)));
      if (!healed) { this.status = 'healing'; return; }
      this.fainted = false;
      this.sawFaintedState = false;
      this.faintedAt = null;
      this.arrivedAt = now;
      this.rotateAt = now + ROTATE_MS;
    }
    // Boosts choose the hourly metric within a stage. Smart Mode keeps the
    // same stage filter when both boosts are active or when neither is active.
    const tiered = this.options.smartMode === true;
    const startingRoute = isValidHuntSlug(slug) ? slug : (!center && isValidHuntSlug(currentZone) ? currentZone : null);
    // The weekly list may arrive after an in-flight switch has landed.
    this.origin ??= startingRoute;
    if (!this.prepareHunt(weekly, player, welcome.zones, tiered ? catalog : null, now, this.origin)) {
      this.status = 'syncing';
      return;
    }
    const { origin } = this.options.run;
    this.origin = origin;
    const reached = this.progress >= this.options.target;
    if (!reached && !welcome.zones?.length) { this.status = 'waiting'; return; }
    const returning = reached || !this.plan.routes.length;

    // Always settle the outbound trip first, including if the last catch arrived in transit.
    if (this.pending) {
      if (!center && slug === this.pending.slug) {
        this.lastSlug = slug;
        if (this.pending.slugMatchedAt == null) this.pending.slugMatchedAt = now;
      }
      const economySettled = currentZone == null && this.pending.slugMatchedAt != null &&
        now - this.pending.slugMatchedAt >= ECONOMY_ARRIVAL_MS;
      if (!center && slug === this.pending.slug && (currentZone === slug || economySettled)) {
        if (economySettled) this.economyConfirmedSlug = slug;
        else this.economyConfirmedSlug = null;
        this.failures.delete(slug);
        this.requested.delete(slug);
        this.lastSlug = slug;
        this.committedSlug = returning || !this.pending.priority ? null : slug;
        // A boost may change in transit. Settle this trip, then re-rank below.
        this.committedPriority = returning ? null : this.pending.priority;
        this.pending = null;
        this.arrivedAt = now;
        this.rotateAt = now + ROTATE_MS;
      } else {
        this.status = returning ? 'returning' : 'switching';
        if (now >= this.pending.until) this.fail(now);
        return;
      }
    }
    const zoneMatches = target => !center && slug === target &&
      (currentZone === target || (currentZone == null && this.economyConfirmedSlug === target));
    if (returning && (!origin || zoneMatches(origin))) {
      this.status = reached ? 'complete' : 'exhausted';
      this.done = true;
      return;
    }
    if (now < this.retryAt) { this.status = 'failed'; return; }
    const available = name => !(this.failures.get(name)?.until > now);
    let next = origin;
    let rotating = false;
    let priority = null;
    if (returning) {
      if (!available(origin)) { this.status = 'failed'; return; }
    } else {
      if (!welcome.worldRules?.ballCatalog?.length) { this.status = 'waiting'; return; }
      if (!welcome.worldRules.ballCatalog.some(ball => Number(player.balls?.[ball.id]) > 0)) {
        this.status = 'noBalls';
        this.arrivedAt = now;
        this.rotateAt = now + ROTATE_MS;
        return;
      }
      if (!this.rates) { this.status = 'scouting'; return; }
      const metric = METRICS[this.effectiveFirst];
      const candidates = this.plan.routes.filter(route => this.rates.has(route.slug));
      if (!candidates.length) { this.status = 'locked'; return; }
      let routes = candidates.filter(route => available(route.slug));
      if (!routes.length) { this.status = 'failed'; return; }
      // Outland has no Shiny rolls. Prefer any usable alternative before
      // comparing tiers or hourly rates, including on arrival and rotation.
      if (this.boosts === 'shiny' || this.boosts === 'both') {
        const preferred = routes.filter(({ slug }) =>
          !this.outlandSlugs.has(slug) && this.rates.get(slug).region !== 'outland');
        if (preferred.length) routes = preferred;
        else this.outlandFallback = true;
      }
      routes.sort((a, b) => a.tier === b.tier
        ? this.rates.get(b.slug)[metric] - this.rates.get(a.slug)[metric]
        : a.tier - b.tier);
      const best = routes[0];
      priority = tiered ? this.effectiveFirst + '/' + best.tier : this.effectiveFirst;
      const current = routes.find(route => route.slug === slug && route.tier === best.tier);
      const priorityChanged = this.committedPriority != null && this.committedPriority !== priority;
      const committedHere = Boolean(current && this.committedSlug === slug && !priorityChanged);
      if (current && !priorityChanged && routes.length > 1 && now >= this.rotateAt) {
        rotating = true;
        next = routes.find(route => route.slug !== slug).slug;
      } else if (committedHere) {
        // Stay on the current route until its uncaught species are finished or a genuine stall occurs.
        next = current.slug;
      } else {
        next = best.slug;
      }
      if (current && zoneMatches(slug)) this.active = current;
      if (!center && next === slug) {
        if (this.active && (this.committedSlug !== slug || priorityChanged)) {
          this.committedSlug = slug;
          this.committedPriority = priority;
          if (this.arrivedAt == null || priorityChanged) {
            this.arrivedAt = now;
            this.rotateAt = now + ROTATE_MS;
          }
        }
        this.status = this.active ? 'hunting' : 'waiting';
        return;
      }
    }
    if (getHuntSwitchLockDelayMs(player, serverNow, [autoSwitchXp.combatFreeAt, autoSwitchXp.huntSwitchFreeAt]) > 0) {
      this.status = returning ? 'returning' : 'cooldown';
      return;
    }
    this.active = null;
    this.status = returning ? 'returning' : 'switching';
    const requestId = select(next);
    this.pending = { slug: next, until: now + ARRIVAL_MS, requestId, slugMatchedAt: null, priority };
    if (requestId == null) {
      this.fail(now, { rejected: true });
      return;
    }
    this.requested.set(next, now + LATE_ARRIVAL_MS);
    if (rotating) {
      this.committedSlug = null;
      this.failures.set(slug, { attempts: 0, until: now + ROTATE_MS });
    }
  }
}

module.exports = { ROTATE_MS, MAX_STALL_MS, CENTER_MANUAL_GRACE_MS, normalizeChase, dexKey, buildChasePlan, identifyMob, PokedexChase };
