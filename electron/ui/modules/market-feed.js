(() => {
  'use strict';

  // Only the visible pair's book and the slot's shared quote table live in the
  // renderer. The main process owns the bounded cache of other pairs.
  function create(client, onChange) {
    const sessions = new Map();
    let active = null;

    function sync(state) {
      for (const [id, session] of sessions) {
        const slot = state.slots?.[id];
        if (!slot?.connected || slot.welcomeRevision !== session.revision) sessions.delete(id);
      }
      if (state.viewMode !== 'market' || (active && !sessions.has(active.id))) active = null;
      if (state.viewMode !== 'market') return;
      for (const [id, slot] of Object.entries(state.slots)) {
        if (slot.connected && !sessions.has(id)) {
          sessions.set(id, { revision: slot.welcomeRevision, sequence: 0, book: null, catalog: null });
        }
      }
    }

    function getMarketItems(id) {
      const session = sessions.get(id);
      if (!session) return Promise.resolve([]);
      // Share a single request even across a quick exit and re-entry.
      session.catalog ??= client.getMarketItems(id, session.revision).catch(error => {
        session.catalog = null;
        throw error;
      });
      return session.catalog;
    }

    function accept(message, request) {
      if (!request || request !== active || !message?.book) return;
      const { slotId, welcomeRevision, sequence, book } = message;
      const session = sessions.get(slotId);
      if (!session || session.revision !== welcomeRevision || slotId !== request.id ||
          book.itemId !== request.itemId || book.currency !== request.currency ||
          (sequence != null && sequence <= session.sequence)) return;
      const previous = session.book;
      const samePair = previous?.itemId === book.itemId && previous.currency === book.currency;
      const { summary, summaryPatch, baseSummaryRevision, ...detail } = book;
      // A missed patch or an out-of-order subscription reply can leave us without
      // the correct baseline. Re-subscribe locally, without forcing a game read.
      const needsBase = !summary && (!previous || previous.summaryRevision !==
        (summaryPatch ? baseSummaryRevision : book.summaryRevision));
      if (needsBase || (!samePair && !Object.hasOwn(book, 'levels'))) {
        if (!request.recovering) {
          request.recovering = true;
          client.watchMarket(slotId, book.itemId, book.currency, false, null, welcomeRevision)
            .then(next => accept(next, request))
            .catch(error => console.warn('[Market] Refresh failed', error))
            .finally(() => { request.recovering = false; });
        }
        return;
      }

      // Patch the local table in place. UI consumers use revision numbers so a
      // single price change never needs to clone the entire catalog.
      const table = summary ? Object.assign(Object.create(null), summary) : previous.summary;
      if (summaryPatch && !summary) {
        for (const [id, value] of Object.entries(summaryPatch)) {
          if (value == null) delete table[id];
          else table[id] = value;
        }
      }
      if (sequence != null) session.sequence = sequence;
      session.book = {
        ...(samePair ? previous : {}), ...detail, summary: table,
        bookRevision: book.bookRevision ?? (previous?.bookRevision || 0) + 1,
      };
      onChange(slotId);
    }

    async function watchMarket(id, itemId, currency, force = false) {
      const session = sessions.get(id);
      const request = session && itemId ? { id, itemId, currency } : null;
      active = request;
      const message = await client.watchMarket(id, request ? itemId : null, currency,
        force, session?.book?.summaryRevision, session?.revision);
      accept(message, request);
    }

    client.onMarketChanged(message => accept(message, active));
    return {
      sync, getMarketItems, watchMarket,
      bookFor: id => sessions.get(id)?.book ?? null,
    };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') {
    window.FieldStation = window.FieldStation || {};
    window.FieldStation.marketFeed = api;
  }
})();
