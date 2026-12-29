(() => {
  'use strict';

  const VALID_THEMES = new Set(['lookout', 'midnight', 'pine-contrast', 'amber-dusk']);
  const VALID_MOTION_MODES = new Set(['full', 'subtle', 'off']);
  const CLOSE_TIMEOUT_CAP_MS = 220;

  let activeState = {
    doc: null,
    win: null,
    getMotionMode: null,
    getTheme: null,
    getPlatform: null,
    isStageActive: null,
    onVisibilityChange: null,
    listeners: [],
  };

  const pendingCloseMap = new WeakMap();

  function getRoot(docOverride) {
    const doc = docOverride || activeState.doc || (typeof document !== 'undefined' ? document : null);
    return doc?.documentElement || null;
  }

  function normalizeTheme(theme) {
    return VALID_THEMES.has(theme) ? theme : 'lookout';
  }

  function normalizeMotionMode(mode) {
    return VALID_MOTION_MODES.has(mode) ? mode : 'full';
  }

  function syncTheme(theme, docOverride) {
    const root = getRoot(docOverride);
    if (!root) return 'lookout';
    const next = normalizeTheme(theme ?? activeState.getTheme?.());
    if (root.dataset.theme !== next) root.dataset.theme = next;
    return next;
  }

  function syncMotion(mode, docOverride) {
    const root = getRoot(docOverride);
    if (!root) return 'full';
    const next = normalizeMotionMode(mode ?? activeState.getMotionMode?.());
    if (root.dataset.motion !== next) root.dataset.motion = next;
    return next;
  }

  function syncPlatform(platform, docOverride) {
    const root = getRoot(docOverride);
    if (!root) return 'preview';
    const raw = platform ?? activeState.getPlatform?.();
    const next = typeof raw === 'string' && raw.trim() ? raw.trim() : 'preview';
    if (root.dataset.platform !== next) root.dataset.platform = next;
    return next;
  }

  function syncStageActive(active, docOverride) {
    const root = getRoot(docOverride);
    if (!root?.classList) return false;
    const next = Boolean(active ?? activeState.isStageActive?.());
    root.classList.toggle('stage-active', next);
    return next;
  }

  function syncVisibility(docOverride) {
    const doc = docOverride || activeState.doc;
    const root = getRoot(doc);
    if (!doc || !root?.classList) return false;
    const hidden = Boolean(doc.hidden || doc.visibilityState === 'hidden');
    root.classList.toggle('is-hidden', hidden);
    return hidden;
  }

  function syncFocus(focused, docOverride) {
    const root = getRoot(docOverride);
    if (!root?.classList) return false;
    const isUnfocused = focused === false;
    root.classList.toggle('is-unfocused', isUnfocused);
    return isUnfocused;
  }

  function cancelPendingClose(dialogEl) {
    const pending = pendingCloseMap.get(dialogEl);
    if (!pending) return;
    pending.cancel();
    pendingCloseMap.delete(dialogEl);
  }

  async function openModalDialog(dialogEl, onBeforeOpen) {
    if (!dialogEl || dialogEl.open) return false;
    cancelPendingClose(dialogEl);
    if (typeof onBeforeOpen === 'function') {
      await Promise.resolve(onBeforeOpen(dialogEl));
    }
    if (dialogEl.open) return false;
    if (typeof dialogEl.showModal === 'function') {
      dialogEl.showModal();
    } else if (typeof dialogEl.setAttribute === 'function') {
      dialogEl.setAttribute('open', '');
    }
    return true;
  }

  function isReducedMotion(mode, doc, win) {
    if (mode === 'off') return true;
    const targetWin = win || activeState.win || (typeof window !== 'undefined' ? window : null);
    try {
      if (typeof targetWin?.matchMedia === 'function') {
        if (targetWin.matchMedia('(prefers-reduced-motion: reduce)')?.matches) {
          return true;
        }
      }
    } catch {
      // Ignore matchMedia errors in minimal environments
    }
    const root = getRoot(doc);
    return root?.dataset?.motion === 'off';
  }

  function closeModalDialog(dialogEl, options = {}) {
    if (!dialogEl) return false;
    const isOpen = Boolean(dialogEl.open) || Boolean(dialogEl.hasAttribute?.('open'));
    if (!isOpen) return false;

    cancelPendingClose(dialogEl);

    if (typeof dialogEl.close === 'function') {
      dialogEl.close();
    } else if (typeof dialogEl.removeAttribute === 'function') {
      dialogEl.removeAttribute('open');
    }

    const {
      getMotionMode: optionGetMotionMode,
      onOverlayRelease,
      document: docOverride,
      window: winOverride,
    } = options;

    const doc = docOverride || activeState.doc;
    const win = winOverride || activeState.win;
    const rawMode = typeof optionGetMotionMode === 'function'
      ? optionGetMotionMode()
      : activeState.getMotionMode?.() ?? getRoot(doc)?.dataset?.motion ?? 'full';
    const motionMode = normalizeMotionMode(rawMode);

    if (isReducedMotion(motionMode, doc, win) || typeof dialogEl.addEventListener !== 'function') {
      if (typeof onOverlayRelease === 'function') {
        onOverlayRelease(dialogEl);
      }
      return true;
    }

    let settled = false;
    let timerId = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (typeof dialogEl.removeEventListener === 'function') {
        dialogEl.removeEventListener('transitionend', handleTransitionEnd);
      }
      if (pendingCloseMap.get(dialogEl)?.cancel === cancel) {
        pendingCloseMap.delete(dialogEl);
      }
    };

    const settle = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof onOverlayRelease === 'function') {
        onOverlayRelease(dialogEl);
      }
    };

    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const handleTransitionEnd = (event) => {
      if (event && event.target && event.target !== dialogEl) return;
      settle();
    };

    pendingCloseMap.set(dialogEl, { cancel });
    dialogEl.addEventListener('transitionend', handleTransitionEnd);
    timerId = setTimeout(settle, CLOSE_TIMEOUT_CAP_MS);
    return true;
  }

  function destroy() {
    for (const { target, type, fn } of activeState.listeners) {
      target.removeEventListener?.(type, fn);
    }
    activeState = {
      doc: null,
      win: null,
      getMotionMode: null,
      getTheme: null,
      getPlatform: null,
      isStageActive: null,
      onVisibilityChange: null,
      listeners: [],
    };
  }

  function init(options = {}) {
    destroy();
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const win = options.window || (typeof window !== 'undefined' ? window : null);

    activeState = {
      doc,
      win,
      getMotionMode: typeof options.getMotionMode === 'function' ? options.getMotionMode : null,
      getTheme: typeof options.getTheme === 'function' ? options.getTheme : null,
      getPlatform: typeof options.getPlatform === 'function' ? options.getPlatform : null,
      isStageActive: typeof options.isStageActive === 'function' ? options.isStageActive : null,
      onVisibilityChange: typeof options.onVisibilityChange === 'function' ? options.onVisibilityChange : null,
      listeners: [],
    };

    syncTheme(options.theme, doc);
    syncMotion(options.motionMode, doc);
    syncPlatform(options.platform, doc);
    syncStageActive(options.stageActive, doc);
    syncVisibility(doc);
    if (typeof doc?.hasFocus === 'function') {
      syncFocus(doc.hasFocus(), doc);
    }

    const listen = (target, type, fn) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, fn);
      activeState.listeners.push({ target, type, fn });
    };

    listen(doc, 'visibilitychange', () => {
      const hidden = syncVisibility(doc);
      activeState.onVisibilityChange?.(hidden);
    });
    listen(win, 'blur', () => syncFocus(false, doc));
    listen(win, 'focus', () => syncFocus(true, doc));

    return {
      syncTheme: (t) => syncTheme(t, doc),
      syncMotion: (m) => syncMotion(m, doc),
      syncPlatform: (p) => syncPlatform(p, doc),
      syncStageActive: (a) => syncStageActive(a, doc),
      syncVisibility: () => syncVisibility(doc),
      syncFocus: (f) => syncFocus(f, doc),
      openModalDialog,
      closeModalDialog,
      destroy,
    };
  }

  const rootNs = typeof window !== 'undefined' ? window : globalThis;
  rootNs.FieldStation = rootNs.FieldStation || {};
  rootNs.FieldStation.motion = {
    VALID_THEMES: [...VALID_THEMES],
    VALID_MOTION_MODES: [...VALID_MOTION_MODES],
    CLOSE_TIMEOUT_CAP_MS,
    init,
    destroy,
    syncTheme,
    syncMotion,
    syncPlatform,
    syncStageActive,
    syncVisibility,
    syncFocus,
    openModalDialog,
    closeModalDialog,
  };
})();
