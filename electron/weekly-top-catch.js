'use strict';

// shared/pvp-rank.mjs uses the Sunday date in Brasília, with a fixed UTC−3 offset.
const BRASILIA_MS = 3 * 60 * 60_000;
const DAY_MS = 86_400_000;
const MAX_SPECIES = 3000;
const READ_DELAY_MS = 4000;

function dexKey(id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (id >= 10501 && id < 10548) return id - 8500;
  return id >= 13000 ? (id % 1000 || null) : id;
}

function weeklyKey(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return /^[1-9]\d{0,6}$/.test(String(value)) ? dexKey(Number(value)) : null;
}

function isWeek(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return date.getUTCDay() === 0 && date.toISOString().slice(0, 10) === value;
}

// One instance per account and week. Only the complete topCatch reply supplies
// the initial set. Neither the player's totals nor live events prove completeness.
class WeeklyTopCatch {
  constructor(serverNow) {
    const date = new Date(serverNow - BRASILIA_MS);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - date.getUTCDay());
    this.week = date.toISOString().slice(0, 10);
    this.startsAt = date.getTime() + BRASILIA_MS;
    this.endsAt = this.startsAt + 7 * DAY_MS;
    this.keys = new Set();
    this.expected = 0;
    this.initial = false;
    this.hasList = false;
    this.retryAt = 0;
    this.delay = READ_DELAY_MS;
  }

  get ready() {
    return this.hasList && this.keys.size >= this.expected;
  }

  expectCount(value) {
    const count = Number(value);
    if (Number.isSafeInteger(count) && count > this.expected && count <= MAX_SPECIES) {
      this.expected = count;
    }
  }

  observe(summary) {
    if (summary?.s !== this.week) return;
    // In the game's launch week n can include historical credit. m tracks
    // actual weekly entries, matching the game's "missing this week" filter.
    if (summary.ini) this.initial = true;
    this.expectCount(summary.m);
    if (!this.initial) this.expectCount(summary.n);
  }

  receive(frame) {
    if (frame?.s !== this.week || frame.parcial || !Array.isArray(frame.e) ||
        frame.e.length > MAX_SPECIES) return false;
    const keys = new Set();
    // The second element is the minute of the week. Zero is a valid catch.
    for (const pair of frame.e) {
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      const key = weeklyKey(pair[0]);
      if (!key) return false;
      keys.add(key);
    }
    this.observe(frame);
    // A reply in flight can predate a topCatchNova already delivered to us.
    for (const key of this.keys) keys.add(key);
    if (keys.size > MAX_SPECIES) return false;
    if (keys.size > this.keys.size) this.keys = keys;
    this.hasList = true;
    if (this.ready) this.delay = READ_DELAY_MS;
    return true;
  }

  add(event, snapshotWeek) {
    if ((event.s ?? snapshotWeek) !== this.week) return;
    const key = weeklyKey(event.chave);
    // topCatchNova.m is the minute, not a count as in the state summary.
    if (!this.initial) this.expectCount(event.n);
    if (!key || this.keys.has(key) || this.keys.size >= MAX_SPECIES) return;
    this.keys = new Set(this.keys).add(key);
  }

  needsRead(now) {
    if (this.ready || now < this.retryAt) return false;
    this.retryAt = now + this.delay;
    this.delay = Math.min(30_000, this.delay * 2);
    return true;
  }
}

module.exports = { WeeklyTopCatch, isWeek, dexKey };
