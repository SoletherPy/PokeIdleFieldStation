(() => {
  'use strict';

  const SKY_CHECK_INTERVAL_MS = 15 * 60 * 1000;
  const EXPLICIT_SKY_OVERRIDES = new Set(['dawn', 'day', 'dusk', 'night', 'static']);

  let state = {
    heroEl: null,
    sceneEl: null,
    doc: null,
    getConfig: null,
    isDashboardVisible: null,
    now: null,
    intervalId: null,
    visibilityHandler: null,
  };

  function resolveSkyPhase(heroCycle, date) {
    if (EXPLICIT_SKY_OVERRIDES.has(heroCycle)) {
      return heroCycle;
    }
    const current = date instanceof Date ? date : new Date();
    const hour = current.getHours();
    if (hour >= 5 && hour <= 7) return 'dawn';
    if (hour >= 8 && hour <= 16) return 'day';
    if (hour >= 17 && hour <= 19) return 'dusk';
    return 'night';
  }

  function createLayer(doc, className, count = 0, childClassName = '') {
    const container = doc.createElement('div');
    container.className = className;
    for (let i = 0; i < count; i += 1) {
      const item = doc.createElement('span');
      item.className = childClassName;
      container.appendChild(item);
    }
    return container;
  }

  function ensureSceneDom(heroEl, doc) {
    if (!heroEl || !doc || typeof doc.createElement !== 'function') return null;
    const existing = heroEl.querySelector?.('.hero-scene');
    if (existing) return existing;

    const sceneEl = doc.createElement('div');
    sceneEl.className = 'hero-scene';
    if (typeof sceneEl.setAttribute === 'function') {
      sceneEl.setAttribute('aria-hidden', 'true');
    }

    sceneEl.appendChild(createLayer(doc, 'hero-sky'));
    sceneEl.appendChild(createLayer(doc, 'hero-stars', 8, 'hero-star'));
    sceneEl.appendChild(createLayer(doc, 'hero-clouds', 3, 'hero-cloud'));
    sceneEl.appendChild(createLayer(doc, 'hero-glints', 4, 'hero-glint'));

    const flag = doc.createElement('span');
    flag.className = 'hero-flag';
    sceneEl.appendChild(flag);

    const lantern = doc.createElement('span');
    lantern.className = 'hero-lantern';
    sceneEl.appendChild(lantern);

    if (typeof heroEl.insertBefore === 'function') {
      heroEl.insertBefore(sceneEl, heroEl.firstChild || null);
    } else if (typeof heroEl.appendChild === 'function') {
      heroEl.appendChild(sceneEl);
    }
    return sceneEl;
  }

  function update() {
    const { heroEl, sceneEl, doc, getConfig, isDashboardVisible, now } = state;
    if (!heroEl) return null;

    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
    const heroCycle = typeof cfg.heroCycle === 'string' ? cfg.heroCycle : 'auto';
    const motionMode = typeof cfg.motionMode === 'string' ? cfg.motionMode : 'full';
    const currentDate = typeof now === 'function' ? now() : new Date();
    const sky = resolveSkyPhase(heroCycle, currentDate);

    if (heroEl.dataset) {
      if (heroEl.dataset.sky !== sky) heroEl.dataset.sky = sky;
    } else if (typeof heroEl.setAttribute === 'function') {
      heroEl.setAttribute('data-sky', sky);
    }

    const dashboardVisible = typeof isDashboardVisible === 'function' ? Boolean(isDashboardVisible()) : true;
    const docHidden = Boolean(doc?.hidden || doc?.visibilityState === 'hidden');
    const paused = !dashboardVisible || docHidden || motionMode === 'off' || motionMode === 'subtle' || heroCycle === 'static';

    sceneEl?.classList?.toggle('paused', paused);
    heroEl.classList?.toggle('hero-paused', paused);

    return { sky, paused };
  }

  function destroy() {
    if (state.intervalId !== null) {
      clearInterval(state.intervalId);
      state.intervalId = null;
    }
    if (state.doc && state.visibilityHandler && typeof state.doc.removeEventListener === 'function') {
      state.doc.removeEventListener('visibilitychange', state.visibilityHandler);
    }
    state = {
      heroEl: null,
      sceneEl: null,
      doc: null,
      getConfig: null,
      isDashboardVisible: null,
      now: null,
      intervalId: null,
      visibilityHandler: null,
    };
  }

  function init(options = {}) {
    destroy();
    const heroEl = options.heroEl || null;
    const doc = options.document || heroEl?.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!heroEl) {
      return { update: () => null, destroy };
    }

    const sceneEl = ensureSceneDom(heroEl, doc);
    state = {
      heroEl,
      sceneEl,
      doc,
      getConfig: typeof options.getConfig === 'function' ? options.getConfig : () => ({}),
      isDashboardVisible: typeof options.isDashboardVisible === 'function' ? options.isDashboardVisible : () => true,
      now: typeof options.now === 'function' ? options.now : () => new Date(),
      intervalId: null,
      visibilityHandler: null,
    };

    if (doc && typeof doc.addEventListener === 'function') {
      state.visibilityHandler = () => update();
      doc.addEventListener('visibilitychange', state.visibilityHandler);
    }

    state.intervalId = setInterval(() => {
      update();
    }, SKY_CHECK_INTERVAL_MS);
    state.intervalId?.unref?.();

    update();
    return {
      update,
      destroy,
    };
  }

  const rootNs = typeof window !== 'undefined' ? window : globalThis;
  rootNs.FieldStation = rootNs.FieldStation || {};
  rootNs.FieldStation.heroScene = {
    SKY_CHECK_INTERVAL_MS,
    resolveSkyPhase,
    init,
    update,
    destroy,
  };
})();
