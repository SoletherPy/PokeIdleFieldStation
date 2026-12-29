'use strict';

// Keep one immutable baseline per account. The shell can ask for a new baseline
// after reload or if a patch arrives without its predecessor.
function summaryDiff(before, after) {
  const patch = {};
  for (const id of Object.keys(after)) {
    const prev = before[id];
    if (!prev || prev.gold !== after[id].gold || prev.gems !== after[id].gems) {
      patch[id] = after[id];
    }
  }
  for (const id of Object.keys(before)) {
    if (!Object.hasOwn(after, id)) patch[id] = null;
  }
  return patch;
}

function sameDetail(prev, book) {
  const last = book.history.at(-1);
  const old = prev?.history.at(-1);
  return prev && prev.itemId === book.itemId && prev.currency === book.currency &&
    prev.updatedAt === book.updatedAt && prev.readFailed === book.readFailed &&
    prev.range?.low === book.range?.low && prev.range?.high === book.range?.high &&
    prev.levels === book.levels && prev.avg7d?.avg === book.avg7d?.avg &&
    prev.avg7d?.units === book.avg7d?.units && prev.history.length === book.history.length &&
    last?.at === old?.at && last?.price === old?.price && last?.units === old?.units;
}

class MarketPublisher {
  constructor() {
    this.sequence = 0;
    this.bookRevision = 0;
    this.reset();
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = null;
    this.previous = null;
  }

  schedule(callback) {
    if (this.timer) return;
    // The summary and item frames normally arrive together.
    this.timer = setTimeout(() => {
      this.timer = null;
      callback();
    }, 40);
    this.timer.unref?.();
  }

  // An explicit subscription always gets the selected book. Pushes send only
  // changes, and never ride along with normal dashboard state broadcasts.
  message(runtime, subscribe = false, clientRevision = null) {
    const book = runtime.market.snapshot();
    if (!book) return null;
    const prev = this.previous;
    const changed = !sameDetail(prev, book);
    if (!subscribe && !changed && book.summaryRevision === prev.summaryRevision &&
        book.summaryAt === prev.summaryAt && book.paused === prev.paused) return null;
    if (changed) this.bookRevision++;
    const { summary, levels, history, ...data } = book;
    data.bookRevision = this.bookRevision;
    if (subscribe || !prev || prev.levels !== levels) data.levels = levels;
    if (changed || subscribe) data.history = history;
    const base = subscribe ? clientRevision : prev?.summaryRevision;
    if (base !== book.summaryRevision) {
      if (prev && base === prev.summaryRevision) {
        data.summaryPatch = summaryDiff(prev.summary, summary);
        data.baseSummaryRevision = base;
      } else {
        data.summary = summary;
      }
    }
    this.previous = book;
    return {
      slotId: runtime.id, welcomeRevision: runtime.welcomeRevision,
      sequence: ++this.sequence, book: data,
    };
  }
}

module.exports = { MarketPublisher };
