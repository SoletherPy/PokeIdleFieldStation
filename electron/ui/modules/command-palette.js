(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function tr(translate, key, fallback, vars = {}) {
    let text = fallback;
    if (typeof translate === 'function') {
      const candidate = translate(key, vars);
      if (candidate && candidate !== key) text = candidate;
    }
    return String(text).replace(/\{(\w+)\}/g, (_, token) => (
      vars[token] !== undefined && vars[token] !== null ? String(vars[token]) : `{${token}}`
    ));
  }

  function fuzzySubsequenceScore(haystack, needle) {
    if (!needle || !haystack) return -1;
    let hIdx = 0;
    let nIdx = 0;
    let firstMatch = -1;
    let lastMatch = -1;
    let consecutive = 0;
    let wordBonus = 0;

    while (hIdx < haystack.length && nIdx < needle.length) {
      if (haystack[hIdx] === needle[nIdx]) {
        if (firstMatch === -1) firstMatch = hIdx;
        if (lastMatch === hIdx - 1) consecutive += 1;
        if (hIdx === 0 || /[\s\-_/:.]/.test(haystack[hIdx - 1])) wordBonus += 12;
        lastMatch = hIdx;
        nIdx += 1;
      }
      hIdx += 1;
    }

    if (nIdx !== needle.length) return -1;
    const spread = lastMatch - firstMatch;
    return Math.max(25, 180 + consecutive * 18 + wordBonus - spread * 2);
  }

  function scoreCommand(cmd, rawQuery) {
    if (!cmd) return -1;
    const query = String(rawQuery || '').trim().toLowerCase();
    if (!query) return 0;

    const title = String(cmd.title || '').toLowerCase();
    const subtitle = String(cmd.subtitle || '').toLowerCase();
    const keywords = Array.isArray(cmd.keywords)
      ? cmd.keywords.join(' ').toLowerCase()
      : String(cmd.keywords || '').toLowerCase();

    if (title === query) return 1000;
    if (title.startsWith(query)) return 850 - title.length * 0.01;

    const words = title.split(/[\s\-_/:.]+/).filter(Boolean);
    if (words.some((word) => word.startsWith(query))) return 700;

    const titleIdx = title.indexOf(query);
    if (titleIdx !== -1) return 550 - titleIdx;

    if (query.includes(' ')) {
      const tokens = query.split(/\s+/).filter(Boolean);
      const combined = `${title} ${subtitle} ${keywords}`;
      if (tokens.length > 1 && tokens.every((tok) => combined.includes(tok))) {
        return 440;
      }
    }

    const subIdx = subtitle.indexOf(query);
    if (subIdx !== -1) return 350 - subIdx;

    const kwIdx = keywords.indexOf(query);
    if (kwIdx !== -1) return 300 - kwIdx;

    const fuzzyTitle = fuzzySubsequenceScore(title, query);
    if (fuzzyTitle > 0) return fuzzyTitle;

    const fuzzyCombined = fuzzySubsequenceScore(`${title} ${keywords}`, query.replace(/\s+/g, ''));
    if (fuzzyCombined > 0) return Math.max(10, fuzzyCombined - 60);

    return -1;
  }

  function filterCommands(commands, query) {
    const list = Array.isArray(commands) ? commands : [];
    const trimmed = String(query || '').trim();
    if (!trimmed) return list.slice();

    const scored = [];
    for (let i = 0; i < list.length; i += 1) {
      const cmd = list[i];
      const score = scoreCommand(cmd, trimmed);
      if (score >= 0) {
        scored.push({ cmd, score, index: i });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return scored.map((entry) => entry.cmd);
  }

  function init(options = {}) {
    const dialogEl = options.dialogEl || null;
    const inputEl = options.inputEl || null;
    const listEl = options.listEl || null;
    const emptyEl = options.emptyEl || null;
    const getCommands = typeof options.getCommands === 'function' ? options.getCommands : () => [];
    const onExecute = typeof options.onExecute === 'function' ? options.onExecute : null;
    const translate = options.t;
    const getPlatform = typeof options.getPlatform === 'function' ? options.getPlatform : () => 'win32';
    const formatShortcutFn = typeof options.formatShortcut === 'function'
      ? options.formatShortcut
      : (combo, platform) => {
          const fn = root.FieldStation?.format?.formatShortcut;
          return typeof fn === 'function' ? fn(combo, platform) : String(combo || '');
        };
    const renderIcon = typeof options.icon === 'function' ? options.icon : () => '';
    const debounceMs = Number.isFinite(Number(options.debounceMs)) ? Math.max(0, Number(options.debounceMs)) : 0;

    const openDialog = typeof options.openDialog === 'function'
      ? options.openDialog
      : (el) => {
          if (!el) return;
          if (typeof el.showModal === 'function') {
            if (!el.open) el.showModal();
          } else {
            el.setAttribute('open', '');
          }
        };

    const closeDialog = typeof options.closeDialog === 'function'
      ? options.closeDialog
      : (el) => {
          if (!el) return;
          if (typeof el.close === 'function') {
            if (el.open) el.close();
          } else {
            el.removeAttribute('open');
          }
        };

    let allCommands = [];
    let filtered = [];
    let activeIndex = -1;
    let debounceTimer = 0;
    let opening = null;

    if (inputEl) {
      inputEl.setAttribute('role', 'combobox');
      inputEl.setAttribute('aria-autocomplete', 'list');
      inputEl.setAttribute('aria-expanded', 'false');
      if (listEl?.id) inputEl.setAttribute('aria-controls', listEl.id);
    }
    if (listEl) {
      listEl.setAttribute('role', 'listbox');
    }

    function isOpen() {
      return Boolean(dialogEl && (dialogEl.open || dialogEl.hasAttribute?.('open')));
    }

    function optionId(index) {
      const prefix = listEl?.id ? `${listEl.id}-opt` : 'cp-opt';
      return `${prefix}-${index}`;
    }

    function syncActiveVisuals(scrollIntoView = false) {
      if (!listEl) return;
      const items = listEl.querySelectorAll
        ? listEl.querySelectorAll('[data-command-index]')
        : (listEl.children || []);
      for (let i = 0; i < items.length; i += 1) {
        const el = items[i];
        const isCurrent = i === activeIndex;
        el.classList?.toggle?.('active', isCurrent);
        el.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        if (isCurrent && scrollIntoView && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'nearest' });
        }
      }
      if (inputEl) {
        if (activeIndex >= 0 && activeIndex < filtered.length) {
          inputEl.setAttribute('aria-activedescendant', optionId(activeIndex));
        } else {
          inputEl.removeAttribute('aria-activedescendant');
        }
      }
    }

    function renderList() {
      const platform = getPlatform() || 'win32';
      if (filtered.length === 0) {
        activeIndex = -1;
        if (listEl) {
          listEl.innerHTML = '';
          listEl.hidden = true;
        }
        if (emptyEl) {
          emptyEl.hidden = false;
          if (!emptyEl.textContent) {
            emptyEl.textContent = tr(translate, 'palette.noResults', 'No matching commands');
          }
        }
        if (inputEl) inputEl.removeAttribute('aria-activedescendant');
        return;
      }

      if (activeIndex < 0 || activeIndex >= filtered.length) {
        activeIndex = 0;
      }

      if (emptyEl) emptyEl.hidden = true;
      if (listEl) {
        listEl.hidden = false;
        listEl.innerHTML = filtered.map((cmd, idx) => {
          const active = idx === activeIndex;
          const iconHtml = cmd.icon ? `<span class="cp-icon" aria-hidden="true">${renderIcon(cmd.icon)}</span>` : '';
          const subHtml = cmd.subtitle ? `<small class="cp-subtitle">${escapeHtml(cmd.subtitle)}</small>` : '';
          const shortcutText = cmd.shortcut ? formatShortcutFn(cmd.shortcut, platform) : '';
          const kbdHtml = shortcutText ? `<kbd class="cp-shortcut">${escapeHtml(shortcutText)}</kbd>` : '';
          return `<li class="cp-item${active ? ' active' : ''}${cmd.disabled ? ' disabled' : ''}" id="${optionId(idx)}" role="option" aria-selected="${active ? 'true' : 'false'}"${cmd.disabled ? ' aria-disabled="true"' : ''} data-command-index="${idx}" data-command-id="${escapeHtml(cmd.id)}">${iconHtml}<span class="cp-copy"><strong class="cp-title">${escapeHtml(cmd.title)}</strong>${subHtml}</span>${kbdHtml}</li>`;
        }).join('');
      }
      if (inputEl) {
        inputEl.setAttribute('aria-activedescendant', optionId(activeIndex));
      }
    }

    function applyFilter(query) {
      filtered = filterCommands(allCommands, query);
      activeIndex = filtered.length > 0 ? 0 : -1;
      renderList();
      if (listEl) listEl.scrollTop = 0;
    }

    function refresh() {
      const commands = getCommands();
      allCommands = Array.isArray(commands) ? commands : [];
      applyFilter(inputEl ? inputEl.value : '');
    }

    function open() {
      clearTimeout(debounceTimer);
      if (inputEl) inputEl.value = '';
      refresh();
      if (inputEl) inputEl.setAttribute('aria-expanded', 'true');
      const openResult = openDialog(dialogEl);
      if (openResult && typeof openResult.then === 'function') {
        opening = openResult;
        const finished = () => {
          if (opening !== openResult) return;
          opening = null;
          if (isOpen()) inputEl?.focus?.();
          else onDialogClose();
        };
        openResult.then(finished, finished);
      } else {
        inputEl?.focus?.();
      }
      return openResult;
    }

    function close() {
      opening = null;
      clearTimeout(debounceTimer);
      if (inputEl) {
        inputEl.setAttribute('aria-expanded', 'false');
        inputEl.removeAttribute('aria-activedescendant');
      }
      return closeDialog(dialogEl);
    }

    function toggle() {
      if (isOpen()) return close();
      return open();
    }

    function moveSelection(delta) {
      if (filtered.length === 0) return;
      const len = filtered.length;
      activeIndex = ((activeIndex < 0 ? 0 : activeIndex) + delta + len) % len;
      syncActiveVisuals(true);
    }

    function executeIndex(index) {
      const cmd = filtered[index];
      if (!cmd || cmd.disabled) return false;
      close();
      if (typeof cmd.run === 'function') {
        cmd.run(cmd);
      }
      if (onExecute) {
        onExecute(cmd);
      }
      return true;
    }

    const onInput = () => {
      const query = inputEl ? inputEl.value : '';
      if (debounceMs > 0) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => applyFilter(query), debounceMs);
      } else {
        applyFilter(query);
      }
    };

    const onKeydown = (event) => {
      if (!event || event.isComposing) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault?.();
        moveSelection(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault?.();
        moveSelection(-1);
      } else if (event.key === 'Home') {
        if (filtered.length > 0) {
          event.preventDefault?.();
          activeIndex = 0;
          syncActiveVisuals(true);
        }
      } else if (event.key === 'End') {
        if (filtered.length > 0) {
          event.preventDefault?.();
          activeIndex = filtered.length - 1;
          syncActiveVisuals(true);
        }
      } else if (event.key === 'Enter') {
        if (activeIndex >= 0 && activeIndex < filtered.length) {
          event.preventDefault?.();
          executeIndex(activeIndex);
        }
      } else if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        close();
      }
    };

    const onDialogKeydown = (event) => {
      if (event?.key === 'Escape' && !event.isComposing) {
        event.preventDefault?.();
        event.stopPropagation?.();
        close();
      }
    };

    const onDialogClose = () => {
      // The native close event can be queued behind a second open.
      if (opening || isOpen()) return;
      clearTimeout(debounceTimer);
      if (inputEl) {
        inputEl.setAttribute('aria-expanded', 'false');
        inputEl.removeAttribute('aria-activedescendant');
      }
    };

    const onListClick = (event) => {
      const target = event?.target;
      const item = typeof target?.closest === 'function'
        ? target.closest('[data-command-index]')
        : target;
      if (!item) return;
      const idxAttr = item.dataset?.commandIndex ?? item.getAttribute?.('data-command-index');
      const idx = Number(idxAttr);
      if (Number.isInteger(idx) && idx >= 0 && idx < filtered.length) {
        executeIndex(idx);
      }
    };

    const onListPointerMove = (event) => {
      const target = event?.target;
      const item = typeof target?.closest === 'function'
        ? target.closest('[data-command-index]')
        : null;
      if (!item) return;
      const idxAttr = item.dataset?.commandIndex ?? item.getAttribute?.('data-command-index');
      const idx = Number(idxAttr);
      if (Number.isInteger(idx) && idx >= 0 && idx < filtered.length && idx !== activeIndex) {
        activeIndex = idx;
        syncActiveVisuals(false);
      }
    };

    inputEl?.addEventListener?.('input', onInput);
    inputEl?.addEventListener?.('keydown', onKeydown);
    dialogEl?.addEventListener?.('keydown', onDialogKeydown);
    dialogEl?.addEventListener?.('close', onDialogClose);
    listEl?.addEventListener?.('click', onListClick);
    listEl?.addEventListener?.('mousemove', onListPointerMove);

    function destroy() {
      opening = null;
      clearTimeout(debounceTimer);
      inputEl?.removeEventListener?.('input', onInput);
      inputEl?.removeEventListener?.('keydown', onKeydown);
      dialogEl?.removeEventListener?.('keydown', onDialogKeydown);
      dialogEl?.removeEventListener?.('close', onDialogClose);
      listEl?.removeEventListener?.('click', onListClick);
      listEl?.removeEventListener?.('mousemove', onListPointerMove);
    }

    return {
      open,
      close,
      toggle,
      refresh,
      isOpen,
      getFilteredCommands: () => filtered.slice(),
      getActiveIndex: () => activeIndex,
      destroy,
    };
  }

  const api = {
    scoreCommand,
    filterCommands,
    init,
  };

  root.FieldStation.commandPalette = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
