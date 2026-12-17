'use strict';

function buildProfilePerformancePolicyScript({ lowRamMode, ultraSaver }) {
  const policy = {
    lowRamMode: lowRamMode === true,
    ultraSaver: ultraSaver === true,
  };
  return `(() => {
    const policy = ${JSON.stringify(policy)};
    const OPTIMIZED_KEY = 'cfg-otimizado';
    const ULTRA_KEY = 'cfg-ultra';
    const PREVIOUS_ULTRA_KEY = 'pifm:previous-ultra-setting';
    const POLICY_REVISION_KEY = '__pifmPerformancePolicyRevision';
    const policyRevision = (Number(globalThis[POLICY_REVISION_KEY]) || 0) + 1;
    globalThis[POLICY_REVISION_KEY] = policyRevision;
    let openedSettings = false;
    let savedModalStyle = null;

    function readUltra() {
      return localStorage.getItem(ULTRA_KEY) === '1';
    }

    function ensureSettingsHandler() {
      let host = document.getElementById('cfg-corpo');
      if (host && typeof host.onclick === 'function') return host;

      const modal = document.getElementById('modal');
      if (!modal || modal.classList.contains('hidden')) {
        const btnConfig = document.getElementById('btn-config');
        if (!btnConfig || typeof btnConfig.click !== 'function') return null;
        if (modal && modal.style && !savedModalStyle) {
          savedModalStyle = {
            visibility: modal.style.visibility ?? '',
            pointerEvents: modal.style.pointerEvents ?? '',
          };
          modal.style.visibility = 'hidden';
          modal.style.pointerEvents = 'none';
        }
        openedSettings = true;
        btnConfig.click();
      }
      host = document.getElementById('cfg-corpo');
      return host && typeof host.onclick === 'function' ? host : null;
    }

    function closeOpenedSettings() {
      const modal = document.getElementById('modal');
      try {
        if (openedSettings && modal && !modal.classList.contains('hidden')) {
          document.getElementById('modal-fechar')?.click();
        }
      } finally {
        if (openedSettings && savedModalStyle && modal && modal.style) {
          modal.style.visibility = savedModalStyle.visibility;
          modal.style.pointerEvents = savedModalStyle.pointerEvents;
          savedModalStyle = null;
        }
      }
    }

    const isCurrentRevision = () => (Number(globalThis[POLICY_REVISION_KEY]) || 0) === policyRevision;

    function waitForModalClose(onClosed) {
      const modal = document.getElementById('modal');
      if (!modal || modal.classList.contains('hidden')) {
        onClosed();
        return true;
      }
      if (typeof MutationObserver !== 'function') return false;
      const observer = new MutationObserver(() => {
        if (!isCurrentRevision()) {
          observer.disconnect();
          closeOpenedSettings();
          return;
        }
        if (modal.classList.contains('hidden')) {
          observer.disconnect();
          onClosed();
        }
      });
      observer.observe(modal, { attributes: true, attributeFilter: ['class'] });
      return true;
    }

    function setUltra(target, onComplete, attempt = 0) {
      if (!isCurrentRevision()) {
        closeOpenedSettings();
        return;
      }
      if (readUltra() === target) {
        onComplete(true);
        return;
      }

      const host = ensureSettingsHandler();
      const toggle = host?.querySelector('#cfg-ultra');
      if (toggle) {
        toggle.click();
        if (readUltra() === target) {
          onComplete(true);
          return;
        }
        if (attempt < 20) {
          // The game may persist the toggle asynchronously; wait before deciding
          // whether a retry is needed so one attempt never clicks twice.
          setTimeout(() => {
            if (!isCurrentRevision()) {
              closeOpenedSettings();
              return;
            }
            if (readUltra() === target) {
              onComplete(true);
              return;
            }
            setUltra(target, onComplete, attempt + 1);
          }, 250);
          return;
        }
      } else {
        const modal = document.getElementById('modal');
        if (modal && !modal.classList.contains('hidden') && !document.getElementById('cfg-corpo')) {
          if (waitForModalClose(() => setUltra(target, onComplete, attempt))) return;
        }
        if (attempt < 20) {
          setTimeout(() => setUltra(target, onComplete, attempt + 1), 250);
          return;
        }
      }

      console.warn('[Performance] Could not apply the Ultra Battery Saver preference.');
      onComplete(false);
    }

    try {
      if (policy.lowRamMode && localStorage.getItem(OPTIMIZED_KEY) === null) {
        localStorage.setItem(OPTIMIZED_KEY, '1');
      }

      if (policy.ultraSaver) {
        if (localStorage.getItem(PREVIOUS_ULTRA_KEY) === null) {
          localStorage.setItem(PREVIOUS_ULTRA_KEY, JSON.stringify({
            value: localStorage.getItem(ULTRA_KEY),
          }));
        }
        setUltra(true, closeOpenedSettings);
        return;
      }

      const previous = localStorage.getItem(PREVIOUS_ULTRA_KEY);
      if (previous === null) return;
      let original;
      try {
        original = JSON.parse(previous).value;
      } catch (error) {
        console.warn('[Performance] Could not restore the previous Ultra Battery Saver preference:', error);
        return;
      }
      setUltra(original === '1', (restored) => {
        if (restored) {
          if (original === null) localStorage.removeItem(ULTRA_KEY);
          else localStorage.setItem(ULTRA_KEY, original);
          localStorage.removeItem(PREVIOUS_ULTRA_KEY);
        }
        closeOpenedSettings();
      });
    } catch (error) {
      console.warn('[Performance] Could not apply profile performance preferences:', error);
      closeOpenedSettings();
    }
  })();`;
}

module.exports = { buildProfilePerformancePolicyScript };
