(() => {
  'use strict';

  window.FieldStation = window.FieldStation || {};

  const ROW_HEIGHT = 52;
  const WINDOW_ROWS = 30;
  const LIVE_MS = 5000;

  // SVG presentation attributes provide arbitrary spacer heights under style-src 'self'.
  function spacer() {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.setAttribute('width', '1');
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function indexedItem(id, name) {
    return { id, name, searchKey: id + ' ' + name.toLowerCase() };
  }

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function init({ client, t, escapeHtml, formatInt, showToast, applyIncomingState }) {
    const byId = id => document.getElementById(id);
    const marketForm = byId('market-form');
    const chaseForm = byId('chase-form');
    const marketToggle = byId('market-enabled');
    const chaseToggle = byId('chase-enabled');
    const smartToggle = byId('chase-smart');
    const smartStatus = byId('chase-smart-status');
    const search = byId('market-search');
    const pairs = byId('market-pairs');
    const asks = byId('market-asks');
    const currency = byId('market-currency');
    const price = byId('market-price');
    const qty = byId('market-qty');
    const target = byId('chase-target');
    const first = byId('chase-first');
    const drafts = new Map();
    const draftHint = byId('chase-draft');
    const rules = byId('market-rules');
    const activity = byId('market-activity');
    const symbolEl = byId('market-symbol');
    const ticketEl = byId('market-ticket');
    const nameEl = byId('market-name');
    const asofEl = byId('market-asof');
    const retry = document.querySelector('[data-market-retry]');
    const bestEl = byId('market-best');
    const changeEl = byId('market-change');
    const rangeEl = byId('market-range');
    const avgEl = byId('market-avg');
    const depthEl = byId('market-total-depth');
    const chartSvg = byId('market-chart');
    const chartEmpty = byId('market-chart-empty');
    const chartReadout = byId('market-chart-readout');
    const legend = document.querySelector('.market-chart-legend');
    const chartTabs = [...document.querySelectorAll('[data-chart-mode]')];
    const submitBtn = marketForm.querySelector('button[type="submit"]') || marketForm.querySelector('button');
    const sessions = new Map();
    const mounted = new Map();
    const before = spacer();
    const after = spacer();
    let slotId, slot, market, chase, lastWatch, session;
    let asksKey, rulesKey, activityKey, chartKey, detailsKey, filterKey;
    let visible = false;
    let generation = 0;
    let searchTimer, freshnessTimer;
    let windowStart = -1;
    let matches = [];
    let cursor = 0;
    let activeRules = new Set();
    let restoreScroll = false;
    let chartMode = 'price';
    let chartPoints = [];
    let chartSteps = [];
    let itemId = null;
    let catalog = new Map();

    function empty(message) {
      return '<p class="field-hint">' + escapeHtml(message) + '</p>';
    }

    function clearBookDisplay() {
      symbolEl.textContent = '—';
      ticketEl.textContent = '—';
      nameEl.textContent = '';
      asofEl.textContent = '';
      retry.hidden = true;
      bestEl.textContent = '—';
      if (changeEl) { changeEl.textContent = ''; changeEl.className = 'market-delta'; }
      if (rangeEl) rangeEl.textContent = '—';
      if (avgEl) avgEl.textContent = '—';
      if (depthEl) depthEl.textContent = '—';
      if (chartReadout) chartReadout.textContent = '';
      legend.hidden = true;
      if (chartSvg) chartSvg.innerHTML = '';
      if (chartEmpty) { chartEmpty.textContent = ''; chartEmpty.hidden = true; }
      chartKey = detailsKey = asksKey = null;
      chartPoints = [];
      chartSteps = [];
      submitBtn.disabled = true;
    }

    function activeLimitPrice() {
      const typed = price.valueAsNumber;
      if (Number.isSafeInteger(typed) && typed > 0) return typed;
      const saved = market?.rules?.find(row => row.itemId === itemId && row.currency === currency.value);
      return saved?.maxPrice ?? null;
    }

    function ruleProgress(rule) {
      const bought = rule.bought || 0;
      const progress = t('market.ruleProgress', { bought: formatInt(bought), qty: formatInt(rule.qty) });
      if (bought >= rule.qty) return progress + ' · ' + t('market.complete');
      const remaining = bought ? ' · ' + t('market.remaining', { count: formatInt(rule.qty - bought) }) : '';
      return progress + remaining;
    }

    function renderRules() {
      const signature = JSON.stringify([document.documentElement.lang, market.rules]);
      updateTarget();
      if (rulesKey === signature) return;
      rulesKey = signature;
      activeRules = new Set(market.rules.filter(r => r.enabled).map(r => r.itemId + ':' + r.currency));
      const html = market.rules.map((rule, index) => {
        const name = catalog.get(rule.itemId);
        const title = '#' + rule.itemId + (name ? ' · ' + name : '');
        const cost = '≤ ' + formatInt(rule.maxPrice) + ' ' + t(`market.${rule.currency}`);
        const progress = ruleProgress(rule);
        return `<div class="market-rule">
          <label><input type="checkbox" class="switch" data-rule="${index}" ${rule.enabled ? 'checked' : ''}>
            <span class="option-copy"><strong>${escapeHtml(title)}</strong>
            <small>${escapeHtml(cost)} · ${escapeHtml(progress)}</small></span>
          </label>
          <button type="button" class="compact-btn" data-edit="${index}">${escapeHtml(t('market.edit'))}</button>
          <button type="button" class="compact-btn" data-remove="${index}">${escapeHtml(t('market.remove'))}</button>
        </div>`;
      }).join('') || empty(t('market.noRules'));
      rules.innerHTML = html;
      filterPairs(true);
    }

    function updateTarget() {
      const rule = market.rules.find(row => row.itemId === itemId && row.currency === currency.value);
      const minimum = String(Math.max(1, rule?.bought || 0));
      if (qty.min !== minimum) qty.min = minimum;
      const progress = byId('market-progress');
      let note = '';
      if (rule) {
        note = ruleProgress(rule);
        if (rule.enabled && market.enabled) note += ' · ' + t('market.liveEdit');
      } else if (itemId) {
        note = t(market.enabled ? 'market.newDisabled' : 'market.newPaused');
      }
      setText(progress, note);
    }

    function leaveMarket() {
      if (!visible) return;
      visible = false;
      generation++;
      lastWatch = null;
      clearTimeout(searchTimer);
      clearTimeout(freshnessTimer);
      Object.assign(session, { itemId, quote: currency.value, chartMode, search: search.value });
      session.draft = itemId ? { price: price.value, qty: qty.value } : null;
    }

    function selectPair(id, quote, draft) {
      itemId = id;
      currency.value = quote;
      const rule = market.rules.find(row => row.itemId === id && row.currency === quote);
      price.value = draft?.price ?? rule?.maxPrice ?? '';
      qty.value = draft?.qty ?? rule?.qty ?? 1;
      updateTarget();
      detailsKey = null;
      if (chartReadout) chartReadout.textContent = '';
      renderBook();
    }

    function searchTerm() {
      return search.value.toLowerCase().trim().replace(/^#/, '');
    }

    function filterPairs(keepScroll = false) {
      if (!session?.index) return;
      const term = searchTerm();
      const extras = new Set(market.rules.map(r => r.itemId).filter(id => !catalog.has(id)));
      // Changing rule progress or toggling autobuy does not change catalog membership.
      const nextFilter = JSON.stringify([term, ...extras]);
      if (keepScroll && filterKey === nextFilter) return;
      filterKey = nextFilter;
      const all = extras.size
        ? [...session.index, ...Array.from(extras, id => indexedItem(id, ''))]
        : session.index;
      matches = term ? all.filter(item => item.searchKey.includes(term)) : all;
      if (!keepScroll) session.scrollTop = 0;
      restoreScroll = true;
      cursor = Math.max(0, matches.findIndex(item => item.id === itemId));
    }

    function createRow(item) {
      const row = document.createElement('button');
      row.type = 'button';
      row.tabIndex = -1;
      row.id = 'market-pair-' + item.id;
      row.className = 'market-pair';
      row.dataset.pair = String(item.id);
      row.setAttribute('role', 'option');
      row.innerHTML = '<span><strong><i class="market-pair-dot" aria-hidden="true"></i></strong><small></small></span><b></b>';
      row.querySelector('strong').append(item.name || '#' + item.id);
      return {
        row, dot: row.querySelector('i'), label: row.querySelector('small'), ask: row.querySelector('b'),
      };
    }

    function currentBook() {
      const book = slot?.marketBook;
      return book?.itemId === itemId && book.currency === currency.value ? book : null;
    }

    function firstMountedIndex() {
      const offset = Math.floor(session.scrollTop / ROW_HEIGHT);
      return Math.max(0, Math.min(offset - 10, matches.length - WINDOW_ROWS));
    }

    function renderPairs() {
      const size = matches.length;
      if (!size) {
        windowStart = -1;
        mounted.clear();
        pairs.removeAttribute('aria-activedescendant');
        const text = t(catalog.size || market.rules.length ? 'market.noMatch' : 'market.offline');
        if (pairs.textContent !== text) pairs.innerHTML = empty(text);
        return;
      }

      // Keep the nodes for the overlap between windows so a one-row scroll only
      // mounts one new button. Price updates never change the window or its order.
      const start = firstMountedIndex();
      windowStart = start;
      const end = Math.min(start + WINDOW_ROWS, size);
      if (cursor < start || cursor >= end) cursor = Math.min(Math.floor(session.scrollTop / ROW_HEIGHT), end - 1);
      const ids = new Set(matches.slice(start, end).map(item => item.id));
      for (const [id, entry] of mounted) {
        if (!ids.has(id)) {
          entry.row.remove();
          mounted.delete(id);
        }
      }
      if (!before.parentNode) pairs.replaceChildren(before, after);
      const topHeight = String(start * ROW_HEIGHT);
      const bottomHeight = String((size - end) * ROW_HEIGHT);
      if (before.getAttribute('height') !== topHeight) before.setAttribute('height', topHeight);
      if (after.getAttribute('height') !== bottomHeight) after.setAttribute('height', bottomHeight);

      const quote = currency.value;
      const label = t(`market.${quote}`);
      const levels = currentBook()?.levels;
      const summary = slot?.marketBook?.summary;
      let previous = before;
      for (let i = start; i < end; i++) {
        const item = matches[i];
        const id = item.id;
        let entry = mounted.get(id);
        if (!entry) {
          entry = createRow(item);
          mounted.set(id, entry);
        }
        const { row, dot, ask } = entry;
        if (previous.nextSibling !== row) pairs.insertBefore(row, previous.nextSibling);
        previous = row;
        if (entry.index !== i || entry.size !== size) {
          row.setAttribute('aria-posinset', String(i + 1));
          row.setAttribute('aria-setsize', String(size));
          entry.index = i;
          entry.size = size;
        }
        const selected = id === itemId;
        if (selected !== entry.selected) {
          row.setAttribute('aria-selected', String(selected));
          entry.selected = selected;
        }
        row.classList.toggle('cursor', cursor === i);
        const hidden = !activeRules.has(id + ':' + quote);
        if (dot.hidden !== hidden) dot.hidden = hidden;
        setText(entry.label, '#' + id + ' / ' + label);
        const best = selected && levels ? levels[0]?.price : summary?.[id]?.[quote];
        if (entry.best !== best || entry.locale !== label) {
          setText(ask, best ? formatInt(best) : '—');
          entry.best = best;
          entry.locale = label;
        }
      }
      const activeId = 'market-pair-' + matches[cursor].id;
      if (pairs.getAttribute('aria-activedescendant') !== activeId) {
        pairs.setAttribute('aria-activedescendant', activeId);
      }
      if (restoreScroll) {
        restoreScroll = false;
        pairs.scrollTop = session.scrollTop;
      }
    }

    pairs.onscroll = () => {
      if (!visible || !session) return;
      session.scrollTop = pairs.scrollTop;
      if (matches.length && firstMountedIndex() !== windowStart) renderPairs();
    };
    pairs.onkeydown = event => {
      if (!matches.length || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (matches[cursor].id !== itemId) selectPair(matches[cursor].id, currency.value);
        return;
      }
      const height = pairs.clientHeight;
      const page = Math.max(1, Math.floor(height / ROW_HEIGHT));
      const next = {
        ArrowUp: cursor - 1, ArrowDown: cursor + 1, PageUp: cursor - page, PageDown: cursor + page,
        Home: 0, End: matches.length - 1,
      }[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      cursor = Math.max(0, Math.min(next, matches.length - 1));
      const top = cursor * ROW_HEIGHT;
      session.scrollTop = Math.max(top + ROW_HEIGHT - height, Math.min(top, pairs.scrollTop));
      restoreScroll = true;
      renderPairs();
    };

    function renderChart(current, levels) {
      if (!chartSvg) return;
      const chartApi = window.FieldStation?.marketChart;
      if (!chartApi) return;

      const limitPrice = activeLimitPrice();
      const history = current?.history || [];
      const avg7d = current?.avg7d || null;
      const bestAsk = levels?.length ? levels[0].price : null;
      const offline = !slot?.connected || !catalog.has(itemId);

      // Update ticker metrics (range, 7d avg, depth, price delta)
      const totalUnits = levels?.reduce((sum, l) => sum + l.units, 0) ?? null;
      const totalHeld = levels?.reduce((sum, l) => sum + (l.held || 0), 0) ?? 0;
      const depthText = totalUnits == null
        ? '—'
        : totalHeld > 0
          ? `${formatInt(totalUnits)} (${t('market.held', { count: formatInt(totalHeld) })})`
          : formatInt(totalUnits);
      if (depthEl && depthEl.textContent !== depthText) depthEl.textContent = depthText;

      const avgText = avg7d?.avg ? formatInt(avg7d.avg) : '—';
      if (avgEl && avgEl.textContent !== avgText) avgEl.textContent = avgText;

      const prices = history.map(p => Number(p.price)).filter(v => Number.isFinite(v) && v > 0);
      if (!prices.length && bestAsk) prices.push(bestAsk);
      const range = current?.range ?? (prices.length ? { low: Math.min(...prices), high: Math.max(...prices) } : null);
      const rangeText = range ? `${formatInt(range.low)}–${formatInt(range.high)}` : '—';
      if (rangeEl && rangeEl.textContent !== rangeText) rangeEl.textContent = rangeText;

      if (changeEl) {
        if (prices.length >= 2 && prices[0] > 0) {
          const pct = ((prices[prices.length - 1] - prices[0]) / prices[0]) * 100;
          const sign = pct > 0.05 ? '+' : pct < -0.05 ? '−' : '';
          const nextDelta = `${sign}${Math.abs(pct).toFixed(1)}%`;
          const nextClass = `market-delta${pct < -0.05 ? ' down' : pct > 0.05 ? ' up' : ''}`;
          if (changeEl.textContent !== nextDelta) changeEl.textContent = nextDelta;
          if (changeEl.className !== nextClass) changeEl.className = nextClass;
        } else {
          if (changeEl.textContent !== '') changeEl.textContent = '';
          if (changeEl.className !== 'market-delta') changeEl.className = 'market-delta';
        }
      }

      // The depth chart is unaffected by new history points. The price chart
      // only depends on the best ASK, not all the other price levels.
      const nextChartKey = JSON.stringify([
        chartMode, offline, Boolean(levels), !levels && current?.readFailed,
        itemId, currency.value, document.documentElement.lang, limitPrice,
        chartMode === 'depth' ? levels : [avg7d?.avg, bestAsk, history, !history.length && current?.updatedAt],
      ]);
      if (chartKey === nextChartKey) return;
      chartKey = nextChartKey;
      if (chartReadout) chartReadout.textContent = '';
      legend.hidden = true;
      for (const tab of chartTabs) {
        const active = tab.dataset.chartMode === chartMode;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', String(active));
      }

      if (offline) {
        chartSvg.innerHTML = '';
        chartPoints = [];
        chartSteps = [];
        if (chartEmpty) { chartEmpty.textContent = t('market.offline'); chartEmpty.hidden = false; }
        return;
      }
      if (current?.readFailed && !levels) {
        chartSvg.innerHTML = '';
        chartPoints = [];
        chartSteps = [];
        if (chartEmpty) { chartEmpty.textContent = t('market.retry'); chartEmpty.hidden = false; }
        return;
      }
      if (!levels) {
        chartSvg.innerHTML = '';
        chartPoints = [];
        chartSteps = [];
        if (chartEmpty) { chartEmpty.textContent = t('market.loading'); chartEmpty.hidden = false; }
        return;
      }

      const rendered = chartMode === 'depth'
        ? chartApi.buildDepthChartSvg({ levels, limitPrice, currencyLabel: t(`market.${currency.value}`), formatInt, t })
        : chartApi.buildPriceChartSvg({ history, bestAsk, updatedAt: current.updatedAt, avg7d, limitPrice, formatInt, t });

      if (rendered.empty) {
        chartSvg.innerHTML = '';
        chartPoints = [];
        chartSteps = [];
        if (chartEmpty) {
          chartEmpty.textContent = t(chartMode === 'depth' ? 'market.noAsks' : 'market.chartEmpty');
          chartEmpty.hidden = false;
        }
        return;
      }

      chartPoints = rendered.points || [];
      chartSteps = rendered.steps || [];
      if (chartEmpty) chartEmpty.hidden = true;
      chartSvg.setAttribute('viewBox', rendered.viewBox);
      chartSvg.innerHTML = rendered.html;
      legend.hidden = false;
      legend.querySelector('.mc-legend-ask').hidden = chartMode !== 'price';
      legend.querySelector('.mc-legend-depth').hidden = chartMode !== 'depth';
      legend.querySelector('.mc-legend-held').hidden = chartMode !== 'depth' || !totalHeld;
      legend.querySelector('.mc-legend-avg').hidden = chartMode !== 'price' || !(avg7d?.avg > 0);
      legend.querySelector('.mc-legend-limit').hidden = !limitPrice;
    }

    function renderFreshness() {
      clearTimeout(freshnessTimer);
      if (!visible) return;
      const book = currentBook();
      const elapsed = Math.max(0, Date.now() - (book?.updatedAt || 0));
      const status = !slot?.connected || (session.index && !catalog.has(itemId)) ? 'offline'
        : book?.readFailed || session.error ? 'error'
        : !book?.updatedAt ? 'loading' : elapsed >= LIVE_MS ? 'stale' : 'live';
      const time = book?.updatedAt ? new Date(book.updatedAt).toLocaleTimeString() : '';
      const label = t(`market.status.${status}`, { seconds: Math.floor(elapsed / 1000) });
      const suffix = time && (status === 'live' || status === 'error') ? ' · ' + time : '';
      setText(asofEl, label + suffix);
      if (asofEl.dataset.status !== status) asofEl.dataset.status = status;
      asofEl.title = time ? t('market.updated', { time }) : '';
      retry.hidden = status !== 'error';
      if (status === 'stale' || status === 'live') {
        freshnessTimer = setTimeout(renderFreshness, status === 'live' ? LIVE_MS - elapsed : 1000);
      }
    }

    function renderBook(force = false) {
      const quote = currency.value;
      const watchedId = slot?.connected && catalog.has(itemId) ? itemId : null;
      const key = [session.key, watchedId, quote].join('/');
      if (force || lastWatch !== key) {
        lastWatch = key;
        session.error = false;
        const requestGeneration = generation;
        client.watchMarket(slotId, watchedId, quote, force).catch(() => {
          if (lastWatch !== key || requestGeneration !== generation) return;
          session.error = true;
          renderFreshness();
          showToast(t('error.requestFailed'), true);
        });
      }
      const current = currentBook();
      const levels = current?.levels;
      renderPairs();
      const nextDetailsKey = [
        key, itemId, document.documentElement.lang, current?.bookRevision, current?.updatedAt,
        current?.readFailed, Boolean(levels), chartMode, activeLimitPrice(),
      ].join('/');
      if (detailsKey === nextDetailsKey && !force) return;
      detailsKey = nextDetailsKey;
      const symbol = itemId ? '#' + itemId + ' / ' + t(`market.${quote}`) : '—';
      setText(symbolEl, symbol);
      setText(ticketEl, symbol);
      setText(nameEl, catalog.get(itemId) || '');
      setText(bestEl, levels?.length ? formatInt(levels[0].price) : '—');
      submitBtn.disabled = !itemId;
      renderFreshness();
      renderChart(current, levels);

      const nextAsksKey = JSON.stringify([key, document.documentElement.lang, !levels && current?.readFailed, levels]);
      if (asksKey === nextAsksKey) return;
      asksKey = nextAsksKey;
      let html;
      if (!watchedId) {
        html = empty(t('market.offline'));
      } else if (!levels) {
        html = empty(t(current?.readFailed ? 'market.retry' : 'market.loading'));
      } else if (!levels.length) {
        html = empty(t('market.noAsks'));
      } else {
        let total = 0;
        const units = levels.reduce((sum, level) => sum + level.units, 0);
        html = levels.map(level => {
          total += level.units;
          const held = level.held
            ? '<small>' + escapeHtml(t('market.held', { count: formatInt(level.held) })) + '</small>'
            : '';
          const heldAttr = level.held ? ' data-held="true"' : '';
          return '<button type="button" data-ask="' + level.price + '"' + heldAttr +
            ' class="market-columns market-level">' +
            '<progress aria-hidden="true" max="' + units + '" value="' + total + '"></progress>' +
            '<b>' + formatInt(level.price) + '</b><span>' + formatInt(level.units) + held +
            '</span><span>' + formatInt(total) + '</span></button>';
        }).join('');
      }
      asks.innerHTML = html;
    }

    function openSession(key) {
      leaveMarket();
      let saved = sessions.get(slotId);
      if (saved?.key !== key) {
        saved = { key, quote: 'gold', chartMode: 'price', search: '', scrollTop: 0 };
        sessions.set(slotId, saved);
      }
      session = saved;
      mounted.clear();
      pairs.replaceChildren();
      asks.replaceChildren();
      rules.replaceChildren();
      activity.replaceChildren();
      clearBookDisplay();
      marketForm.reset();
      itemId = session.itemId ?? null;
      currency.value = session.quote;
      search.value = session.search;
      chartMode = session.chartMode;
      matches = [];
      rulesKey = activityKey = filterKey = null;
      catalog = session.catalog ?? new Map();
    }

    function requestCatalog() {
      const current = session;
      const ticket = ++generation;
      // A quick leave/reopen shares the in-flight IPC request. Its original
      // callback cannot subscribe the previous account after navigation.
      current.request ??= client.getMarketItems(slotId).then(entries => {
        current.catalog = new Map(Array.isArray(entries) ? entries : []);
        current.index = Array.from(current.catalog, ([id, name]) => indexedItem(id, name));
      }).finally(() => { current.request = null; });
      current.request.then(() => {
        if (generation === ticket) renderMarket();
      }).catch(() => {
        if (generation !== ticket) return;
        current.error = true;
        renderFreshness();
        showToast(t('error.requestFailed'), true);
      });
    }

    function renderMarket() {
      const key = slotId + '/' + slot?.welcomeRevision + '/' + slot?.connected;
      const changed = session?.key !== key;
      if (changed) openSession(key);
      const opening = !visible;
      visible = true;
      if (opening) {
        generation++;
        detailsKey = null;
        restoreScroll = true;
      }
      marketToggle.checked = market.enabled;
      marketToggle.disabled = !market.enabled && !market.rules.some(rule => rule.enabled);
      if (!slot?.connected && !session.index) {
        session.catalog = catalog;
        session.index = [];
      }
      // The request may have finished while this same account's view was hidden.
      const catalogReady = session.catalog && session.catalog !== catalog;
      if (catalogReady) {
        catalog = session.catalog;
        rulesKey = null;
      }

      renderRules();
      if (!session.index) {
        if (opening) {
          renderFreshness();
          requestCatalog();
        }
      } else {
        if (opening) filterPairs(true);
        if (catalogReady || changed || (!catalog.has(itemId) && !market.rules.some(r => r.itemId === itemId))) {
          const rule = market.rules[0];
          if (itemId && (catalog.has(itemId) || market.rules.some(r => r.itemId === itemId))) {
            selectPair(itemId, currency.value, session.draft);
          } else {
            selectPair(rule?.itemId ?? session.index[0]?.id ?? null, rule?.currency ?? currency.value);
          }
        } else renderBook();
      }

      const entries = slot?.marketActivity || [];
      const nextActivityKey = JSON.stringify([document.documentElement.lang, entries]);
      if (activityKey === nextActivityKey) return;
      activityKey = nextActivityKey;
      const lines = entries.map(entry => {
        const units = entry.qty ? ' ×' + formatInt(entry.qty) : '';
        const cost = entry.price ? ' · ' + formatInt(entry.price) + ' ' + t(`market.${entry.currency}`) + units : '';
        const listing = entry.id ? ' · ' + t('market.listing') + ' #' + entry.id : '';
        return new Date(entry.at).toLocaleTimeString() + ' · #' + entry.itemId + listing + cost +
          ' · ' + t(`market.result.${entry.code}`);
      });
      activity.innerHTML = (lines.length ? lines : [t('market.idle')]).map(line => '<li>' + escapeHtml(line) + '</li>').join('');
    }

    function rememberGoal() {
      if (target.value === String(chase.target) && first.value === chase.catchFirst) {
        drafts.delete(slotId);
      } else {
        drafts.set(slotId, {
          target: target.value, first: first.value,
          connected: slot.connected, revision: slot.welcomeRevision,
        });
      }
      draftHint.hidden = !drafts.has(slotId);
    }

    chaseForm.oninput = chaseForm.onchange = rememberGoal;

    function render(id, state) {
      const account = state?.config?.gameAutomation?.[id];
      if (state?.viewMode !== 'market') leaveMarket();
      slotId = id;
      slot = state?.slots?.[id];
      market = account?.market ?? { enabled: false, rules: [] };
      chase = account?.chase ?? { enabled: false, target: 1, catchFirst: 'kills', smartMode: false };
      if (state?.viewMode === 'market') return renderMarket();
      const saved = drafts.get(id);
      if (saved && (saved.revision !== slot.welcomeRevision || saved.connected !== slot.connected ||
          (saved.target === String(chase.target) && saved.first === chase.catchFirst))) drafts.delete(id);
      const draft = drafts.get(id);
      const value = draft?.target ?? String(chase.target);
      if (target.value !== value) target.value = value;
      if (first.value !== (draft?.first ?? chase.catchFirst)) first.value = draft?.first ?? chase.catchFirst;
      draftHint.hidden = !draft;
      chaseToggle.checked = chase.enabled;
      smartToggle.checked = chase.smartMode === true;
      const action = byId('chase-action');
      setText(action, t(chase.enabled ? 'chase.stop' : 'chase.enable'));
      action.toggleAttribute('data-running', chase.enabled);
      const run = slot?.chase;
      smartStatus.hidden = !(chase.enabled && chase.smartMode && slot?.connected && run?.boosts);
      if (!smartStatus.hidden) {
        const strategy = t(`chase.smart.${run.boosts}`) + ' → ' + t(`chase.${run.effectiveFirst}`);
        setText(smartStatus, [strategy, run.tier && t(`chase.tier.${run.tier}`),
          run.outlandFallback && t('chase.outlandFallback')].filter(Boolean).join(' · '));
      }
      const progress = byId('chase-progress');
      const finished = ['complete', 'exhausted'].includes(run?.status);
      const status = slot.connected ? run?.status || 'waiting' : 'waiting';
      const known = finished || chase.run?.completed != null || (slot.connected && run?.weeklyCount != null);
      const count = known ? (chase.run?.completed ?? run?.progress) : null;
      progress.hidden = !(chase.enabled || finished) || count == null;
      if (progress.max !== chase.target) progress.max = chase.target;
      if (progress.value !== (count ?? 0)) progress.value = count ?? 0;
      const message = !chase.enabled && !finished ? '' : [
        [t(`chase.status.${status}`), slot.connected && run?.slug].filter(Boolean).join(' · '),
        [t('chase.progress', { count: count ?? '—', total: chase.target }),
          chase.enabled && t(`chase.${run?.effectiveFirst || chase.catchFirst}`)].filter(Boolean).join(' · '),
        slot.connected && run?.weeklyCount != null && t('chase.weekly', { count: run.weeklyCount }),
        run?.origin && t('chase.origin', { route: run.origin }),
      ].filter(Boolean).join('\n');
      setText(byId('chase-status'), message);
    }

    async function save(kind, options) {
      const id = slotId;
      try {
        const state = await client.setGameAutomation(id, kind, {
          ...options, expected: kind === 'market' ? market : chase,
          connected: slot.connected, welcomeRevision: slot.welcomeRevision,
        });
        if (!state) throw new Error(t('streams.status.wrong-game'));
        if (applyIncomingState(state) === false) return false;
        if (state.marketConflict || state.chaseConflict) {
          if (id === slotId) showToast(t(state.marketConflict ? 'market.conflict' : 'chase.conflict'), true);
          return false;
        }
        if (id === slotId) showToast(t('automation.rulesSaved'));
        return id === slotId;
      } catch (error) {
        if (id !== slotId) return false;
        if (kind === 'market') {
          marketToggle.checked = market.enabled;
          rulesKey = null;
          renderRules();
        } else {
          chaseToggle.checked = chase.enabled;
          smartToggle.checked = chase.smartMode === true;
        }
        showToast(error.message || t('error.requestFailed'), true);
      }
    }

    function saveRules(next) {
      return save('market', { enabled: market.enabled && next.some(rule => rule.enabled), rules: next });
    }
    marketToggle.onchange = () => save('market', { ...market, enabled: marketToggle.checked, stop: !marketToggle.checked });
    search.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        filterPairs();
        renderPairs();
      }, 100);
    };
    currency.onchange = () => selectPair(itemId, currency.value);
    price.oninput = () => {
      if (slot) {
        const current = currentBook();
        renderChart(current, current?.levels);
      }
    };
    for (const tab of chartTabs) {
      tab.onclick = () => {
        const mode = tab.dataset.chartMode;
        if (mode !== 'price' && mode !== 'depth') return;
        if (chartMode === mode) return;
        chartMode = mode;
        chartKey = null;
        if (chartReadout) chartReadout.textContent = '';
        renderBook();
      };
    }
    chartSvg?.addEventListener('mousemove', event => {
      if (!chartReadout) return;
      const hit = event.target.closest('[data-point-idx], [data-depth-idx]')?.dataset;
      const pt = chartPoints[hit?.pointIdx];
      const time = pt?.at ? ' · ' + new Date(pt.at).toLocaleTimeString() : '';
      setText(chartReadout, pt ? formatInt(pt.price) + ' ' + t(`market.${currency.value}`) + time
        : chartSteps[hit?.depthIdx]?.label || '');
    });
    chartSvg?.addEventListener('mouseleave', () => {
      if (chartReadout) chartReadout.textContent = '';
    });
    chartSvg?.addEventListener('click', event => {
      const hit = event.target?.closest?.('[data-ask]');
      if (!hit) return;
      // Read-only autofill: selecting a depth price level only fills max price.
      price.value = hit.dataset.ask;
      price.focus();
      const current = currentBook();
      renderChart(current, current?.levels);
    });
    pairs.onclick = event => {
      const button = event.target.closest('[data-pair]');
      if (!button) return;
      cursor = Number(button.getAttribute('aria-posinset')) - 1;
      pairs.focus({ preventScroll: true });
      const id = Number(button.dataset.pair);
      if (id !== itemId) selectPair(id, currency.value);
      else renderPairs();
    };
    retry.onclick = () => {
      if (!session.index) {
        session.error = false;
        renderFreshness();
        requestCatalog();
      } else renderBook(true);
    };
    asks.onclick = event => {
      const button = event.target.closest('[data-ask]');
      if (!button) return;
      price.value = button.dataset.ask;
      price.focus();
      const current = currentBook();
      renderChart(current, current?.levels);
    };
    marketForm.onsubmit = event => {
      event.preventDefault();
      if (!itemId || !marketForm.reportValidity()) return;
      const current = market.rules.find(rule => rule.itemId === itemId && rule.currency === currency.value);
      const nextQty = qty.valueAsNumber;
      const prevBought = current?.bought || 0;
      // Editing never starts another run. Only explicitly enabling a completed
      // rule in Saved rules resets its counter. Stage new rules if already live.
      const rule = {
        itemId, currency: currency.value, maxPrice: price.valueAsNumber,
        qty: nextQty, bought: prevBought,
        enabled: current ? current.enabled && prevBought < nextQty : !market.enabled,
      };
      void saveRules(current ? market.rules.map(row => row === current ? rule : row) : [...market.rules, rule]);
    };
    rules.onchange = event => {
      const index = Number(event.target.dataset.rule);
      const next = market.rules.map((rule, i) => {
        if (i !== index) return rule;
        const enabled = event.target.checked;
        const bought = enabled && (rule.bought || 0) >= rule.qty ? 0 : (rule.bought || 0);
        return { ...rule, enabled, bought };
      });
      void saveRules(next);
    };
    rules.onclick = event => {
      const { edit, remove } = event.target.dataset;
      if (remove != null) {
        void saveRules(market.rules.filter((_, i) => i !== Number(remove)));
      }
      if (edit != null) {
        const rule = market.rules[edit];
        if (!rule) return;
        clearTimeout(searchTimer);
        search.value = '';
        filterPairs();
        selectPair(rule.itemId, rule.currency);
        price.focus();
      }
    };
    function saveChase(enabled) {
      if (!chaseForm.reportValidity()) { chaseToggle.checked = chase.enabled; return; }
      void save('chase', { enabled, target: target.valueAsNumber, catchFirst: first.value, smartMode: smartToggle.checked });
    }
    smartToggle.onchange = () => save('chase', { ...chase, smartMode: smartToggle.checked });
    chaseToggle.onchange = () => {
      if (chaseToggle.checked) saveChase(true);
      else void save('chase', { stop: true });
    };
    chaseForm.onsubmit = event => {
      event.preventDefault();
      saveChase(chase.enabled);
    };
    return { render, leaveMarket };
  }

  window.FieldStation.gameAutomation = { init };
})();
