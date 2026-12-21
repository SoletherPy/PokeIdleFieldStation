(() => {
  'use strict';

  const ACCOUNT_IDS = ['main', 'farm-1', 'farm-2', 'farm-3'];
  const STAGE_VIEWS = new Set([...ACCOUNT_IDS, 'grid', 'stream']);
  const ALL_REGIONS = [
    { id: '', labelKey: 'scout.regionAll' },
    { id: 'kanto', label: 'Kanto' },
    { id: 'outland', label: 'Outland' },
    { id: 'johto', label: 'Johto' },
    { id: 'hoenn', label: 'Hoenn' },
    { id: 'sinnoh', label: 'Sinnoh' },
    { id: 'unova', label: 'Unova' },
    { id: 'kalos', label: 'Kalos' },
    { id: 'alola', label: 'Alola' },
    { id: 'galar', label: 'Galar' },
    { id: 'paldea', label: 'Paldea' },
  ];
  const REGION_LABELS = Object.fromEntries(
    ALL_REGIONS.filter((r) => r.id).map((r) => [r.id, r.label]),
  );

  const LOCALE_STORAGE_KEY = 'pokeidle-client-locale';
  const SCOUT_PREFS_KEY = 'pokeidle-client-scout-prefs';
  const AUTOMATION_PREFS_KEY = 'pokeidle-client-automation-prefs';
  const AUTOMATION_OPTION_KEYS = [
    'autoCapture',
    'autoSwitchXp',
    'refillPotions',
    'refillPokeballs',
    'refillRevives',
    'autoRedeemPass',
    'autoVote',
    'streamTwitch',
    'streamKick',
  ];
  const ROWS_PER_PAGE = 25;
  // Shown in the Automation panel but not implemented yet; they can never be enabled.
  const UNAVAILABLE_AUTOMATION_OPTIONS = new Set(['autoVote']);
  // Stream farm toggles live in the main-process config (the farm runs without the UI).
  const STREAM_AUTOMATION_OPTIONS = { streamTwitch: 'twitch', streamKick: 'kick' };
  const STREAM_PLATFORMS = ['twitch', 'kick'];
  const STREAM_BONUS_TYPES = ['xp', 'captura', 'shiny'];

  const client = window.pokeidleClient || window.fieldStationPreview;
  const isBrowserPreview = Boolean(window.fieldStationPreview && !window.pokeidleClient);

  // ---- Application State --------------------------------------------------------------------
  let appState = null;
  let currentLocale = 'en';
  let localeBundles;
  let messages = {};
  let toastTimer = null;

  let motionCtrl = null;
  let stageOverlayCtrl = null;
  let heroCtrl = null;
  let shortcutsCtrl = null;
  let commandPaletteCtrl = null;
  let resourceMonitorCtrl = null;
  let updateStatusState = null;
  const closingAnimatedDialogs = new WeakSet();
  let pendingModalOpens = 0;

  let gridFocusedSlot = 'main';
  let settingsDirty = false;
  let lastSettingsSignature = '';
  let lastSettingsLocale = '';
  let lastAboutSig = '';
  let lastStageLayoutSig = '';
  let lastBoundsKey = '';
  let lastGridSubbarHtml = null;
  let lastViewportStageHtml = null;
  const dashboardCards = new Map();
  let topbarCache = null;
  let boundsRafId = 0;
  const streamUi = {
    openOptions: new Set(),
    cards: new Map(),
    savingForms: new Set(),
    logHtml: '',
  };

  function loadStoredJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
    } catch {
      return fallback;
    }
  }

  function saveStoredJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage errors
    }
  }

  function loadAutomationPreferences() {
    const stored = loadStoredJson(AUTOMATION_PREFS_KEY, {});
    const savedAccounts = stored.accounts && typeof stored.accounts === 'object'
      ? stored.accounts
      : {};
    const legacyScoutPartnerIds = Object.fromEntries(ACCOUNT_IDS.map((slotId) => {
      const savedId = savedAccounts[slotId]?.xpPartnerId;
      return [slotId, typeof savedId === 'string' ? savedId : ''];
    }));
    return {
      slotId: ACCOUNT_IDS.includes(stored.selectedSlot) ? stored.selectedSlot : 'main',
      legacyScoutPartnerIds,
      accounts: Object.fromEntries(ACCOUNT_IDS.map((slotId) => {
        const savedOptions = savedAccounts[slotId] && typeof savedAccounts[slotId] === 'object'
          ? savedAccounts[slotId]
          : {};
        return [
          slotId,
          {
            ...Object.fromEntries(AUTOMATION_OPTION_KEYS.map((key) => [
              key,
              !UNAVAILABLE_AUTOMATION_OPTIONS.has(key) && savedOptions[key] === true,
            ])),
          },
        ];
      })),
      accountNamesSignature: '',
    };
  }

  const automationUi = loadAutomationPreferences();

  function persistAutomationPreferences() {
    saveStoredJson(AUTOMATION_PREFS_KEY, {
      selectedSlot: automationUi.slotId,
      accounts: automationUi.accounts,
    });
  }

  const storedScoutPrefs = loadStoredJson(SCOUT_PREFS_KEY, {
    mode: 'xp',
    unlockedOnly: true,
    region: '',
    wide: false,
  });
  const storedScoutPartnerIds = storedScoutPrefs.partnerIds && typeof storedScoutPrefs.partnerIds === 'object'
    ? storedScoutPrefs.partnerIds
    : {};
  const scoutPartnerIds = Object.fromEntries(ACCOUNT_IDS.map((slotId) => [
    slotId,
    typeof storedScoutPartnerIds[slotId] === 'string'
      ? storedScoutPartnerIds[slotId]
      : automationUi.legacyScoutPartnerIds[slotId],
  ]));

  const scoutUi = {
    open: false,
    wide: Boolean(storedScoutPrefs.wide),
    slotId: 'main',
    pinned: false,
    pokemonId: scoutPartnerIds.main,
    partnerIds: scoutPartnerIds,
    mode: ['xp', 'gold', 'shiny', 'shards', 'bounties'].includes(storedScoutPrefs.mode)
      ? storedScoutPrefs.mode
      : 'xp',
    unlockedOnly: storedScoutPrefs.unlockedOnly !== false,
    region: typeof storedScoutPrefs.region === 'string' ? storedScoutPrefs.region : '',
    visibleRows: ROWS_PER_PAGE,
    loading: false,
    result: null,
    reqSeq: 0,
    lastAutoSignature: '',
    debounceTimer: 0,
    catalogRetryTimer: 0,
    lastSelectSignature: '',
    partnerLists: Object.create(null),
    partnerListRequests: Object.create(null),
    renderedResult: undefined,
    renderedKey: '',
    slotTabsHtml: '',
    regionPillsHtml: '',
  };
  function routeEmblem(featured = false) {
    return `<span class="route-emblem" aria-hidden="true">${stationGlyph(featured ? 'camp' : 'mountain')}</span>`;
  }

  function persistScoutPrefs() {
    saveStoredJson(SCOUT_PREFS_KEY, {
      mode: scoutUi.mode,
      unlockedOnly: scoutUi.unlockedOnly,
      region: scoutUi.region,
      wide: scoutUi.wide,
      partnerIds: scoutUi.partnerIds,
    });
  }

  if (
    Object.keys(storedScoutPartnerIds).length === 0 &&
    Object.values(scoutUi.partnerIds).some(Boolean)
  ) {
    persistScoutPrefs();
  }

  // ---- Localization & Formatting ------------------------------------------------------------
  function t(key, values = {}) {
    const template = messages[key] ?? localeBundles?.en?.[key] ?? key;
    return String(template).replace(/\{(\w+)\}/g, (_, token) => (
      values[token] !== undefined && values[token] !== null ? String(values[token]) : `{${token}}`
    ));
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function getFormatModule() {
    return window.FieldStation?.format || null;
  }

  function formatInt(value) {
    const fmt = getFormatModule();
    if (fmt?.formatInt) return fmt.formatInt(value);
    const n = Number(value);
    return Number.isFinite(n) ? String(Math.round(n)) : '0';
  }

  function formatCompact(value) {
    const fmt = getFormatModule();
    if (fmt?.formatCompact) return fmt.formatCompact(value);
    return formatInt(value);
  }

  function formatSmallNumber(value) {
    const fmt = getFormatModule();
    if (fmt?.formatSmallNumber) return fmt.formatSmallNumber(value);
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : '0';
  }

  function formatSmallPct(prob) {
    const fmt = getFormatModule();
    if (fmt?.formatSmallPct) return fmt.formatSmallPct(prob);
    const n = Number(prob);
    return Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : '0%';
  }

  function formatSignedPct(ratio) {
    const fmt = getFormatModule();
    if (fmt?.formatSignedPct) return fmt.formatSignedPct(ratio);
    const n = Number(ratio);
    if (!Number.isFinite(n)) return '0%';
    return `${n >= 0 ? '+' : '−'}${Math.abs(n * 100).toFixed(1)}%`;
  }

  function formatTtk(seconds) {
    const fmt = getFormatModule();
    if (fmt?.formatTtk) return fmt.formatTtk(seconds, t);
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 1) return t('time.underOneSecond');
    if (s < 60) return t('time.seconds', { value: s.toFixed(1) });
    return t('time.minutesSeconds', {
      minutes: formatInt(Math.floor(s / 60)),
      seconds: formatInt(Math.round(s % 60)),
    });
  }

  function formatElapsed(ms) {
    const fmt = getFormatModule();
    if (fmt?.formatElapsed) return fmt.formatElapsed(ms);
    const totalMinutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${formatInt(hours)}h ${formatInt(minutes)}m` : `${formatInt(minutes)}m`;
  }

  function formatRate(value, decimals = 0) {
    const fmt = getFormatModule();
    if (fmt?.formatRate) return fmt.formatRate(value, decimals);
    const rate = Number(value);
    if (!Number.isFinite(rate)) return '—';
    return `${rate.toFixed(decimals)}/h`;
  }

  function formatLevelEta(xp, xpToNextLevel, xpPerHour, nextLevel) {
    const fmt = getFormatModule();
    if (fmt?.formatLevelEta) return fmt.formatLevelEta(xp, xpToNextLevel, xpPerHour, nextLevel, t);
    return t('dashboard.etaUnavailable');
  }

  function formatEtaFromPerHour(perHour) {
    const fmt = getFormatModule();
    if (fmt?.formatEtaFromPerHour) return fmt.formatEtaFromPerHour(perHour, t);
    const rate = Number(perHour);
    if (!(rate > 0)) return '—';
    const hours = 1 / rate;
    if (hours < 1) return t('time.minutesShort', { value: formatInt(Math.max(1, hours * 60)) });
    if (hours < 100) return t('time.hoursShort', { value: formatInt(hours) });
    return t('time.daysShort', { value: formatInt(hours / 24) });
  }

  function formatBytes(bytes) {
    const fmt = getFormatModule();
    if (fmt?.formatBytes) return fmt.formatBytes(bytes);
    return `${formatInt(bytes)} B`;
  }

  function formatShortcut(combo) {
    const fmt = getFormatModule();
    const platform = appState?.platform || 'win32';
    if (fmt?.formatShortcut) return fmt.formatShortcut(combo, platform);
    return String(combo || '');
  }

  function regionDisplayName(regionId) {
    if (!regionId) return t('scout.regionAll');
    return REGION_LABELS[regionId] || (regionId.charAt(0).toUpperCase() + regionId.slice(1));
  }

  function typeDisplayName(rawType) {
    if (!rawType) return '';
    const code = String(rawType).toLowerCase();
    const key = `type.${code}`;
    const localized = t(key);
    if (localized !== key) return localized;
    return code.charAt(0).toUpperCase() + code.slice(1);
  }

  function slotDisplayName(slotId) {
    const accounts = appState?.config?.accounts || [];
    const entry = accounts.find((a) => a.id === slotId);
    const rawName = entry?.name || '';
    if (slotId === 'main' && (!rawName || rawName === 'Main')) {
      return t('account.defaultMain');
    }
    const farmMatch = slotId.match(/^farm-(\d)$/);
    if (farmMatch && (!rawName || rawName === `Farm ${farmMatch[1]}`)) {
      return t('account.defaultFarm', { number: farmMatch[1] });
    }
    return rawName || slotId;
  }

  function slotIconHtml(slotId, className = '') {
    return `<img class="slot-art ${className}" src="assets/${slotId}.png" alt="">`;
  }

  function statusLabel(status) {
    if (status === 'running') return t('status.running');
    if (status === 'loading') return t('status.loading');
    if (status === 'crashed') return t('status.crashed');
    if (status === 'failed') return t('status.loadFailed');
    return t('status.hibernated');
  }

  function showToast(message, isError = false) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.className = `toast show${isError ? ' error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = 'toast';
    }, 3600);
  }

  function applyStaticTranslations() {
    document.documentElement.lang = currentLocale;
    document.querySelectorAll('[data-i18n]').forEach((node) => {
      node.textContent = t(node.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-attr]').forEach((node) => {
      node.dataset.i18nAttr.split(';').forEach((pair) => {
        const [attr, key] = pair.split(':');
        if (attr && key) {
          node.setAttribute(attr.trim(), t(key.trim()));
        }
      });
    });
    // Localize FPS and stream-limit select options
    const fpsSelect = document.getElementById('farm-fps-cap');
    if (fpsSelect) {
      Array.from(fpsSelect.options).forEach((opt) => {
        opt.textContent = t('settings.fpsOption', { fps: opt.value });
      });
    }
    const unfocusedFpsSelect = document.getElementById('setting-unfocused-fps');
    if (unfocusedFpsSelect) {
      Array.from(unfocusedFpsSelect.options).forEach((opt) => {
        opt.textContent = opt.value === '0'
          ? t('settings.unfocusedFpsUncapped')
          : t('settings.fpsOption', { fps: opt.value });
      });
    }
    const maxTotalSelect = document.getElementById('streams-max-total');
    if (maxTotalSelect) {
      Array.from(maxTotalSelect.options).forEach((opt) => {
        opt.textContent = opt.value === '0' ? t('streams.maxTotalNoLimit') : formatInt(opt.value);
      });
    }
  }

  function setLocale(locale) {
    const target = Object.hasOwn(localeBundles, locale) ? locale : 'en';
    currentLocale = target;
    messages = localeBundles[target];
    window.FieldStation?.format?.setLocale?.(target);
    const select = document.getElementById('language');
    if (select) select.value = target;
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, target);
    } catch {
      // Ignore storage errors
    }
    applyStaticTranslations();
    lastSettingsSignature = '';
    scoutUi.lastSelectSignature = '';
    lastGridSubbarHtml = null;
    if (commandPaletteCtrl?.isOpen?.()) commandPaletteCtrl.refresh();
    renderAll();
  }

  // ---- Viewport Geometry Sync (Zero Z-Order Overlap) ----------------------------------------
  function syncViewportBounds(force = false) {
    const stageView = document.getElementById('stage-view');
    const viewportStage = document.getElementById('viewport-stage');
    const viewMode = appState?.viewMode || 'dashboard';

    let rect = { x: 0, y: 0, width: 0, height: 0 };
    if (STAGE_VIEWS.has(viewMode) && stageView && !stageView.hidden && viewportStage) {
      const r = viewportStage.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rect = {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      }
    }

    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
    if (!force && key === lastBoundsKey) return;
    lastBoundsKey = key;
    Promise.resolve(client.setViewportBounds?.(rect)).catch(() => {});
  }

  function scheduleViewportBoundsSync(force = false) {
    cancelAnimationFrame(boundsRafId);
    boundsRafId = requestAnimationFrame(() => {
      syncViewportBounds(force);
    });
  }

  // ---- Modal <dialog> Overlay Management ----------------------------------------------------
  function syncOverlayFlag() {
    const anyOpen = document.querySelectorAll('dialog[open]').length > 0 || pendingModalOpens > 0;
    if (!anyOpen) {
      stageOverlayCtrl?.hide?.();
    }
    Promise.resolve(client.setOverlayOpen?.(anyOpen)).catch(() => {});
    if (!anyOpen) {
      scheduleViewportBoundsSync(true);
    }
  }

  async function openModalDialog(dialogEl) {
    if (!dialogEl || dialogEl.open) return;
    pendingModalOpens += 1;
    try {
      const motionApi = window.FieldStation?.motion;
      if (motionApi?.openModalDialog) {
        await motionApi.openModalDialog(dialogEl, async () => {
          if (STAGE_VIEWS.has(appState?.viewMode)) {
            await stageOverlayCtrl?.show?.();
          }
          try {
            await client.setOverlayOpen?.(true);
          } catch {
            // Ignore IPC errors
          }
        });
        return;
      }
      if (STAGE_VIEWS.has(appState?.viewMode)) {
        await stageOverlayCtrl?.show?.();
      }
      try {
        await client.setOverlayOpen?.(true);
      } catch {
        // Ignore IPC errors
      }
      if (typeof dialogEl.showModal === 'function') {
        dialogEl.showModal();
      } else {
        dialogEl.setAttribute('open', '');
      }
    } finally {
      pendingModalOpens = Math.max(0, pendingModalOpens - 1);
      if (pendingModalOpens === 0 && document.querySelectorAll('dialog[open]').length === 0) {
        syncOverlayFlag();
      }
    }
  }

  function closeModalDialog(dialogEl) {
    if (!dialogEl || (!dialogEl.open && !dialogEl.hasAttribute('open'))) return;
    const motionApi = window.FieldStation?.motion;
    if (motionApi?.closeModalDialog) {
      closingAnimatedDialogs.add(dialogEl);
      motionApi.closeModalDialog(dialogEl, {
        getMotionMode: () => appState?.config?.motionMode || 'full',
        onOverlayRelease: () => {
          closingAnimatedDialogs.delete(dialogEl);
          syncOverlayFlag();
        },
      });
      return;
    }
    if (typeof dialogEl.close === 'function') {
      dialogEl.close();
    } else {
      dialogEl.removeAttribute('open');
      syncOverlayFlag();
    }
  }

  function wireDialogSafety(dialogEl) {
    if (!dialogEl) return;
    dialogEl.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeModalDialog(dialogEl);
    });
    dialogEl.addEventListener('close', () => {
      if (!closingAnimatedDialogs.has(dialogEl)) {
        syncOverlayFlag();
      }
    });
    dialogEl.addEventListener('click', (event) => {
      if (event.target === dialogEl) {
        closeModalDialog(dialogEl);
      }
    });
  }

  // ---- Rendering: Topbar, Dashboard, Stage, Settings ----------------------------------------
  function slotSubtitleTooltip(slotId) {
    const name = slotDisplayName(slotId);
    const slot = appState?.slots?.[slotId];
    if (!slot) return name;
    const status = statusLabel(slot.status);
    const ram = appState?.memory?.bySlot?.[slotId] || 0;
    const ramPart = slot.status === 'hibernated' ? '' : ` · ${ram} MB`;
    if (slot.connected && slot.trainerLevel != null) {
      const pk = slot.activePokemon;
      const pkPart = pk
        ? t('dashboard.telemetrySynced', {
            trainerLv: formatInt(slot.trainerLevel),
            pokemon: pk.name,
            pokeLv: formatInt(pk.level),
          })
        : t('dashboard.telemetryNoActive', { trainerLv: formatInt(slot.trainerLevel) });
      const scoutPart = slot.currentZone ? ` · ${slot.currentZone}` : '';
      return `${name} (${status}${ramPart}) — ${pkPart}${scoutPart}`;
    }
    return `${name} (${status}${ramPart})`;
  }

  function resolveGridPairSlots(rawPair) {
    const pair = [];
    if (Array.isArray(rawPair)) {
      for (const id of rawPair) {
        if (ACCOUNT_IDS.includes(id) && !pair.includes(id)) {
          pair.push(id);
          if (pair.length === 2) break;
        }
      }
    }
    for (const fallbackId of ACCOUNT_IDS) {
      if (pair.length === 2) break;
      if (!pair.includes(fallbackId)) pair.push(fallbackId);
    }
    return pair;
  }

  function currentQuickTargetSlot() {
    const mode = appState?.viewMode || 'dashboard';
    if (ACCOUNT_IDS.includes(mode)) return mode;
    if (mode === 'grid') {
      const cfg = appState?.config || {};
      if (cfg.gridLayout === '1x2') {
        const pair = resolveGridPairSlots(cfg.gridPairSlots);
        return pair.includes(gridFocusedSlot) ? gridFocusedSlot : pair[0];
      }
      return ACCOUNT_IDS.includes(gridFocusedSlot) ? gridFocusedSlot : 'main';
    }
    return null;
  }

  function setElText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setElTitle(el, title) {
    if (el && el.title !== title) el.title = title;
  }

  function setElAttr(el, attr, value) {
    if (el && el.getAttribute(attr) !== value) el.setAttribute(attr, value);
  }

  function getTopbarCache() {
    if (topbarCache) return topbarCache;
    const navButtons = [...document.querySelectorAll('#topbar-nav [data-view]')];
    const slotRefs = Object.fromEntries(ACCOUNT_IDS.map((slotId) => [
      slotId,
      {
        labels: [...document.querySelectorAll(`[data-slot-label="${slotId}"]`)],
        dots: [...document.querySelectorAll(`[data-nav-dot="${slotId}"]`)],
        tabBtn: document.querySelector(`[data-slot-tab="${slotId}"]`),
      },
    ]));
    topbarCache = {
      viewName: document.getElementById('view-name'),
      clientVersion: document.getElementById('client-version'),
      clientEdition: document.getElementById('client-edition'),
      navButtons,
      slotRefs,
      quickWrap: document.getElementById('slot-quick-actions'),
      reloadBtn: document.getElementById('quick-reload'),
      muteBtn: document.getElementById('quick-mute'),
      muteIcon: document.getElementById('quick-mute-icon'),
      hibBtn: document.getElementById('quick-hibernate'),
      streamsDot: document.getElementById('streams-nav-dot'),
      scoutToggle: document.getElementById('toggle-scout-drawer'),
    };
    return topbarCache;
  }

  function renderTopbar() {
    if (!appState) return;
    const refs = getTopbarCache();
    const viewMode = appState.viewMode || 'dashboard';
    const currentName = ACCOUNT_IDS.includes(viewMode) ? slotDisplayName(viewMode) : t(`nav.${viewMode}`);
    setElText(refs.viewName, currentName);
    setElText(refs.clientVersion, isBrowserPreview ? '' : `v${appState.version}`);
    setElText(refs.clientEdition, isBrowserPreview ? t('station.preview') : 'Field Station');

    for (const btn of refs.navButtons) {
      const isActive = btn.dataset.view === viewMode;
      btn.classList.toggle('active', isActive);
      setElAttr(btn, 'aria-current', isActive ? 'page' : 'false');
    }

    for (const slotId of ACCOUNT_IDS) {
      const slot = appState.slots?.[slotId];
      const name = slotDisplayName(slotId);
      const sRef = refs.slotRefs[slotId];
      for (const el of sRef.labels) setElText(el, name);
      const dotClass = `status-dot ${slot?.status || 'hibernated'}`;
      for (const dot of sRef.dots) {
        if (dot.className !== dotClass) dot.className = dotClass;
      }
      if (sRef.tabBtn) {
        setElTitle(sRef.tabBtn, slotSubtitleTooltip(slotId));
        setElAttr(sRef.tabBtn, 'aria-label', name);
      }
    }

    const targetId = currentQuickTargetSlot();
    if (refs.quickWrap) {
      if (!targetId) {
        if (!refs.quickWrap.hidden) refs.quickWrap.hidden = true;
      } else {
        if (refs.quickWrap.hidden) refs.quickWrap.hidden = false;
        const slot = appState.slots?.[targetId];
        const slotName = slotDisplayName(targetId);
        const isHibernated = !slot || slot.status === 'hibernated';

        if (refs.reloadBtn) {
          if (refs.reloadBtn.disabled !== isHibernated) refs.reloadBtn.disabled = isHibernated;
          const reloadTitle = `${t('topbar.reload')} — ${slotName}`;
          setElTitle(refs.reloadBtn, reloadTitle);
          setElAttr(refs.reloadBtn, 'aria-label', reloadTitle);
        }
        if (refs.muteBtn && refs.muteIcon) {
          const muted = Boolean(slot?.muted);
          if (refs.muteIcon.dataset.muted !== String(muted)) {
            refs.muteIcon.innerHTML = stationGlyph(muted ? 'muted' : 'sound');
            refs.muteIcon.dataset.muted = String(muted);
          }
          const muteText = `${muted ? t('topbar.unmute') : t('topbar.mute')} — ${slotName}`;
          setElTitle(refs.muteBtn, muteText);
          setElAttr(refs.muteBtn, 'aria-label', muteText);
        }
        if (refs.hibBtn) {
          const actionText = isHibernated ? t('topbar.start') : t('topbar.hibernate');
          setElText(refs.hibBtn, viewMode === 'grid' ? `${actionText}: ${slotName}` : actionText);
          setElTitle(refs.hibBtn, `${actionText} — ${slotName}`);
        }
      }
    }

    if (refs.streamsDot) {
      const farm = appState.streamSummary || appState.streamFarm;
      const dotClass = `status-dot ${farm?.watching ? 'running' : (farm?.enabledCount ? 'loading' : '')}`.trim();
      if (refs.streamsDot.className !== dotClass) refs.streamsDot.className = dotClass;
    }
    if (refs.scoutToggle) {
      setElAttr(refs.scoutToggle, 'aria-expanded', String(scoutUi.open));
      refs.scoutToggle.classList.toggle('active', scoutUi.open);
    }
    const kbdEl = document.getElementById('topbar-palette-kbd');
    if (kbdEl) {
      const comboText = shortcutsCtrl ? shortcutsCtrl.formatCombo('Mod+K') : formatShortcut('Mod+K');
      setElText(kbdEl, comboText);
    }
  }

  function ensureDashboardCard(cardsHost, slotId) {
    let ref = dashboardCards.get(slotId);
    if (ref && ref.card.parentNode === cardsHost) return ref;
    const card = document.createElement('article');
    card.className = 'account-card';
    card.dataset.cardSlot = slotId;
    card.innerHTML = `<div class="account-identity">
        <span class="portrait">${slotIconHtml(slotId)}</span>
        <div class="account-name"><span class="micro"></span><h3></h3></div>
        <span class="status-badge"><span class="status-dot" aria-hidden="true"></span><span class="status-text"></span></span>
      </div>
      <div class="card-readout"><span class="telemetry">${stationGlyph('activity')}<span></span></span><span class="slot-ram">${stationGlyph('memory')}<span></span></span></div>
      <span class="scout-slug-chip" hidden></span>
      <div class="xp-bar" hidden>
        <div class="xp-bar-header"><span></span><strong></strong></div>
        <div class="xp-bar-track"><div class="xp-bar-fill"></div></div>
      </div>
      <div class="auto-badges" hidden>
        <span class="auto-badge active" data-badge-kind="autoCapture" hidden>${stationGlyph('zap')}<span></span></span>
        <span class="auto-badge active" data-badge-kind="autoSwitchXp" hidden>${stationGlyph('route')}<span></span></span>
        <span class="auto-badge active" data-badge-kind="autoRestock" hidden>${stationGlyph('pack')}<span></span></span>
        <span class="auto-badge active" data-badge-kind="autoRedeemPass" hidden>${stationGlyph('reward')}<span></span></span>
        <span class="auto-badge active" data-badge-kind="stream" hidden>${stationGlyph('broadcast')}<span></span></span>
      </div>
      <details class="account-session-summary" hidden>
        <summary class="session-summary-heading"><strong></strong><small></small>${stationGlyph('chevron')}</summary>
        <div class="session-metrics">
          <div class="session-metric"><span></span><strong></strong><small></small></div>
          <div class="session-metric"><span></span><strong></strong><small></small></div>
          <div class="session-metric"><span></span><strong></strong><small></small></div>
          <div class="session-metric"><span></span><strong></strong><small></small></div>
          <div class="session-metric"><span></span><strong></strong><small></small></div>
        </div>
      </details>
      <div class="account-card-actions">
        <button class="open-slot" type="button" data-view="${slotId}"><span></span> ${stationGlyph('open')}</button>
        <button class="power-button" type="button" data-slot-id="${slotId}"><span class="power-glyph">${stationGlyph('play')}</span><span class="power-label"></span></button>
        <div class="card-tools">
          <button class="icon-btn" type="button" data-slot-action="toggle-mute" data-slot-id="${slotId}">${stationGlyph('sound')}</button>
          <button class="icon-btn" type="button" data-slot-action="reload" data-slot-id="${slotId}">${stationGlyph('reload')}</button>
          <button class="icon-btn" type="button" data-open-scout="${slotId}">${stationGlyph('scout')}</button>
        </div>
      </div>`;
    cardsHost.append(card);
    const detailsEl = card.querySelector('.account-session-summary');
    const metricEls = [...card.querySelectorAll('.session-metric')].map((wrap) => ({
      wrap,
      labelEl: wrap.querySelector('span'),
      valueEl: wrap.querySelector('strong'),
      subEl: wrap.querySelector('small'),
    }));
    const badgeEls = Object.fromEntries(
      ['autoCapture', 'autoSwitchXp', 'autoRestock', 'autoRedeemPass', 'stream'].map((kind) => {
        const el = card.querySelector(`[data-badge-kind="${kind}"]`);
        return [kind, { el, labelEl: el?.querySelector('span:last-child') }];
      }),
    );
    ref = {
      card,
      roleEl: card.querySelector('.account-name .micro'),
      nameEl: card.querySelector('.account-name h3'),
      badgeEl: card.querySelector('.status-badge'),
      dotEl: card.querySelector('.status-badge .status-dot'),
      statusTextEl: card.querySelector('.status-text'),
      telemetryWrapEl: card.querySelector('.telemetry'),
      telemetryTextEl: card.querySelector('.telemetry > span:last-child'),
      ramTextEl: card.querySelector('.slot-ram > span:last-child'),
      zoneChipEl: card.querySelector('.scout-slug-chip'),
      xpBarEl: card.querySelector('.xp-bar'),
      xpLabelEl: card.querySelector('.xp-bar-header > span'),
      xpValueEl: card.querySelector('.xp-bar-header > strong'),
      xpFillEl: card.querySelector('.xp-bar-fill'),
      autoBadgesEl: card.querySelector('.auto-badges'),
      badgeEls,
      detailsEl,
      summaryTitleEl: detailsEl.querySelector('summary strong'),
      elapsedEl: detailsEl.querySelector('summary small'),
      metricEls,
      openBtn: card.querySelector('.open-slot'),
      openLabelEl: card.querySelector('.open-slot > span:first-child'),
      powerBtn: card.querySelector('.power-button'),
      powerGlyphEl: card.querySelector('.power-glyph'),
      powerLabelEl: card.querySelector('.power-label'),
      muteBtn: card.querySelector('[data-slot-action="toggle-mute"]'),
      reloadBtn: card.querySelector('[data-slot-action="reload"]'),
      scoutBtn: card.querySelector('[data-open-scout]'),
      lastPowerHibernated: null,
      lastMuted: null,
    };
    detailsEl.addEventListener('toggle', () => {
      if (detailsEl.open) renderDashboard();
    });
    dashboardCards.set(slotId, ref);
    return ref;
  }

  function renderDashboard() {
    if (!appState) return;
    const slots = appState.slots || {};
    const mem = appState.memory || { totalMB: 0, sharedMB: 0, streamsMB: 0, bySlot: {} };
    const cfg = appState.config || {};

    let activeCount = 0;
    let hibernatedCount = 0;
    let viewsMB = 0;

    for (const id of ACCOUNT_IDS) {
      const st = slots[id]?.status || 'hibernated';
      if (st === 'hibernated') hibernatedCount += 1;
      else activeCount += 1;
      viewsMB += Number(mem.bySlot?.[id]) || 0;
    }

    const activeEl = document.getElementById('summary-active-sessions');
    const activeSub = document.getElementById('summary-active-sub');
    setElText(activeEl, `${activeCount} / 4`);
    setElText(activeSub, t('dashboard.summaryActiveSub', {
      running: activeCount,
      hibernated: hibernatedCount,
    }));

    const ramEl = document.getElementById('summary-total-ram');
    const ramSub = document.getElementById('summary-ram-sub');
    const streamsMB = Number(mem.streamsMB) || 0;
    if (ramEl) {
      setElText(ramEl, `${formatInt(mem.totalMB || 0)} MB`);
      const tooltipKey = streamsMB > 0 ? 'topbar.ramTooltipStreams' : 'topbar.ramTooltip';
      setElTitle(ramEl, t(tooltipKey, {
        total: formatInt(mem.totalMB || 0),
        shared: formatInt(mem.sharedMB || 0),
        streams: formatInt(streamsMB),
        slots: ACCOUNT_IDS.map(id => `${slotDisplayName(id)}: ${formatInt(mem.bySlot?.[id] || 0)} MB`).join(', '),
      }));
    }
    if (ramSub) {
      const subKey = streamsMB > 0 ? 'dashboard.summaryRamSubStreams' : 'dashboard.summaryRamSub';
      setElText(ramSub, t(subKey, {
        shared: formatInt(mem.sharedMB || 0),
        views: formatInt(viewsMB),
        streams: formatInt(streamsMB),
      }));
    }
    const ramSpark = document.getElementById('dashboard-ram-sparkline');
    if (ramSpark && window.FieldStation?.sparkline?.renderSparkline) {
      const hist = Array.isArray(mem.history)
        ? mem.history.map((p) => (typeof p === 'number' ? p : Number(p?.totalMB))).filter(Number.isFinite)
        : [];
      window.FieldStation.sparkline.renderSparkline(ramSpark, hist.length ? hist : [Number(mem.totalMB) || 0], { min: 0 });
    }

    const perfEl = document.getElementById('summary-perf-mode');
    const perfSub = document.getElementById('summary-perf-sub');
    const profile = cfg.performanceProfile || (cfg.lowRamMode === false ? 'performance' : 'balanced');
    if (profile === 'performance') {
      setElText(perfEl, t('dashboard.perfFull'));
      setElText(perfSub, t('dashboard.perfSubFull'));
    } else if (profile === 'ultra-eco') {
      setElText(perfEl, t('dashboard.perfUltraEco'));
      setElText(perfSub, t('dashboard.perfSubEco', {
        fps: cfg.farmFpsCap || 15,
        unfocused: cfg.unfocusedFpsCap ?? 1,
      }));
    } else {
      setElText(perfEl, t('dashboard.perfLowRam'));
      setElText(perfSub, t('dashboard.perfSubLow', { fps: cfg.farmFpsCap || 15 }));
    }

    const cardsHost = document.getElementById('dashboard-accounts');
    if (!cardsHost) return;

    for (const slotId of ACCOUNT_IDS) {
      const ref = ensureDashboardCard(cardsHost, slotId);
      const slot = slots[slotId] || { id: slotId, status: 'hibernated', muted: false };
      const name = slotDisplayName(slotId);
      const role = slotId === 'main' ? t('account.roleMain') : t('account.roleFarm');
      const status = slot.status || 'hibernated';
      const isHibernated = status === 'hibernated';
      const slotMb = Number(mem.bySlot?.[slotId]) || 0;
      const ramText = isHibernated
        ? t('dashboard.slotRamOff')
        : t('dashboard.slotRam', { mb: formatInt(slotMb) });

      let telemetryText;
      let synced = false;
      if (slot.connected && slot.trainerLevel != null) {
        synced = true;
        telemetryText = slot.activePokemon
          ? t('dashboard.telemetrySynced', {
              trainerLv: formatInt(slot.trainerLevel),
              pokemon: slot.activePokemon.name,
              pokeLv: formatInt(slot.activePokemon.level),
            })
          : t('dashboard.telemetryNoActive', {
              trainerLv: formatInt(slot.trainerLevel),
            });
      } else {
        telemetryText = t(isHibernated ? 'station.noSession' : 'dashboard.telemetryWaiting');
      }

      setElText(ref.roleEl, role);
      setElText(ref.nameEl, name);
      const badgeClass = `status-badge ${status}`;
      if (ref.badgeEl.className !== badgeClass) ref.badgeEl.className = badgeClass;
      const dotClass = `status-dot ${status}`;
      if (ref.dotEl.className !== dotClass) ref.dotEl.className = dotClass;
      setElText(ref.statusTextEl, statusLabel(status));

      const telClass = `telemetry${synced ? ' synced' : ''}`;
      if (ref.telemetryWrapEl.className !== telClass) ref.telemetryWrapEl.className = telClass;
      setElText(ref.telemetryTextEl, telemetryText);
      setElText(ref.ramTextEl, ramText);

      if (synced && slot.currentZone) {
        ref.zoneChipEl.hidden = false;
        setElText(ref.zoneChipEl, t('dashboard.zoneChip', { zone: slot.currentZone }));
      } else {
        ref.zoneChipEl.hidden = true;
      }

      // XP bar (prefer active Pokemon XP, fall back to trainer XP)
      const pkXp = slot.activePokemon;
      let xpLabel = '';
      let xpValue = '';
      let xpPct = null;
      if (synced && pkXp && Number(pkXp.xpToNextLevel) > 0) {
        const cur = Math.max(0, Number(pkXp.xp) || 0);
        const target = Number(pkXp.xpToNextLevel);
        xpPct = Math.max(0, Math.min(100, Math.round((cur / target) * 100)));
        xpLabel = pkXp.name || t('dashboard.pokemonXp');
        xpValue = `${t('scout.levelShort', { level: formatInt(pkXp.level || 1) })} · ${xpPct}%`;
      } else if (synced && slot.trainerLevel != null && Number(slot.trainerXpToNextLevel) > 0) {
        const cur = Math.max(0, Number(slot.trainerXp) || 0);
        const target = Number(slot.trainerXpToNextLevel);
        xpPct = Math.max(0, Math.min(100, Math.round((cur / target) * 100)));
        xpLabel = t('dashboard.trainerXp');
        xpValue = `${t('scout.levelShort', { level: formatInt(slot.trainerLevel) })} · ${xpPct}%`;
      }
      if (xpPct !== null && ref.xpBarEl) {
        ref.xpBarEl.hidden = false;
        setElText(ref.xpLabelEl, xpLabel);
        setElText(ref.xpValueEl, xpValue);
        const widthStr = `${xpPct}%`;
        if (ref.xpFillEl && ref.xpFillEl.style.width !== widthStr) {
          ref.xpFillEl.style.width = widthStr;
        }
      } else if (ref.xpBarEl) {
        ref.xpBarEl.hidden = true;
      }

      // Automation micro-badges
      const auto = slot.automations || {};
      const uiPrefs = automationUi.accounts[slotId] || {};
      const streamSumAcct = appState.streamSummary?.accounts?.[slotId];
      const streamFullAcct = appState.streamFarm?.accounts?.[slotId];
      const restockOn = typeof auto.autoRestock === 'object' && auto.autoRestock !== null
        ? Object.values(auto.autoRestock).some(Boolean)
        : Boolean(auto.autoRestock ?? (uiPrefs.refillPotions || uiPrefs.refillPokeballs || uiPrefs.refillRevives));
      const streamOn = Boolean(
        streamSumAcct?.twitch?.enabled ||
        streamSumAcct?.kick?.enabled ||
        streamFullAcct?.twitch?.prefs?.enabled ||
        streamFullAcct?.kick?.prefs?.enabled,
      );
      const badgeFlags = {
        autoCapture: [Boolean(auto.autoCapture ?? uiPrefs.autoCapture), t('dashboard.badgeCapture')],
        autoSwitchXp: [Boolean(auto.autoSwitchXp ?? uiPrefs.autoSwitchXp), t('dashboard.badgeSwitchXp')],
        autoRestock: [restockOn, t('dashboard.badgeRestock')],
        autoRedeemPass: [Boolean(auto.autoRedeemPass ?? uiPrefs.autoRedeemPass), t('dashboard.badgePass')],
        stream: [streamOn, t('dashboard.badgeStream')],
      };
      let anyBadge = false;
      for (const [kind, [active, label]] of Object.entries(badgeFlags)) {
        const bRef = ref.badgeEls?.[kind];
        if (!bRef?.el) continue;
        bRef.el.hidden = !active;
        if (active) {
          anyBadge = true;
          setElText(bRef.labelEl, label);
        }
      }
      if (ref.autoBadgesEl) ref.autoBadgesEl.hidden = !anyBadge;

      const summary = slot.sessionSummary;
      if (!summary) {
        ref.detailsEl.hidden = true;
      } else {
        ref.detailsEl.hidden = false;
        setElText(ref.summaryTitleEl, t('dashboard.sessionSummary'));
        setElText(ref.elapsedEl, formatElapsed(summary.elapsedMs));
        if (ref.detailsEl.open) {
          const trainerEta = formatLevelEta(
            slot.trainerXp,
            slot.trainerXpToNextLevel,
            summary.rates?.trainerXp,
            Number(slot.trainerLevel || 0) + 1,
          );
          const pokemonEta = slot.activePokemon
            ? formatLevelEta(
                slot.activePokemon.xp,
                slot.activePokemon.xpToNextLevel,
                summary.rates?.pokemonXp,
                Number(slot.activePokemon.level || 0) + 1,
              )
            : t('dashboard.etaUnavailable');
          const profit = summary.netProfit == null
            ? '—'
            : `${summary.netProfit < 0 ? '−' : ''}${formatInt(Math.abs(summary.netProfit))}`;
          const spendText = summary.spendComplete
            ? t('dashboard.profitBreakdown', {
                gold: formatInt(summary.gold),
                spend: formatInt(summary.spent),
              })
            : t('dashboard.profitIncomplete', {
                gold: formatInt(summary.gold),
                spend: formatInt(summary.spent),
              });
          const captureCoverage = slot.autoCapture?.bodies
            ? ` · ${t('dashboard.autoCaptureCoverage', {
                thrown: formatInt(slot.autoCapture.thrown),
                bodies: formatInt(slot.autoCapture.bodies),
              })}`
            : '';
          const rows = [
            ['dashboard.trainerXp', formatCompact(summary.trainerXp), `${formatRate(summary.rates?.trainerXp)} · ${trainerEta}`, false],
            ['dashboard.pokemonXp', formatCompact(summary.pokemonXp), `${formatRate(summary.rates?.pokemonXp)} · ${pokemonEta}`, false],
            ['dashboard.netProfit', profit, spendText, summary.netProfit != null && summary.netProfit < 0],
            ['dashboard.defeats', formatInt(summary.defeats), formatRate(summary.rates?.defeats, 1), false],
            ['dashboard.captures', formatInt(summary.captures), `${formatRate(summary.rates?.captures, 1)}${captureCoverage}`, false],
          ];
          rows.forEach(([labelKey, value, sub, isNegative], idx) => {
            const m = ref.metricEls[idx];
            setElText(m.labelEl, t(labelKey));
            setElText(m.valueEl, value);
            setElText(m.subEl, sub);
            m.wrap.classList.toggle('negative', Boolean(isNegative));
          });
        }
      }

      setElText(ref.openLabelEl, t('dashboard.openTab'));
      const powerAction = isHibernated ? 'start' : 'hibernate';
      const powerLabel = isHibernated ? t('topbar.start') : t('topbar.hibernate');
      if (ref.powerBtn.dataset.slotAction !== powerAction) ref.powerBtn.dataset.slotAction = powerAction;
      if (ref.lastPowerHibernated !== isHibernated) {
        ref.powerGlyphEl.innerHTML = stationGlyph(isHibernated ? 'play' : 'moon');
        ref.lastPowerHibernated = isHibernated;
      }
      setElText(ref.powerLabelEl, powerLabel);

      const muted = Boolean(slot.muted);
      const muteLabel = `${muted ? t('topbar.unmute') : t('topbar.mute')} · ${name}`;
      if (ref.lastMuted !== muted) {
        ref.muteBtn.innerHTML = stationGlyph(muted ? 'muted' : 'sound');
        ref.lastMuted = muted;
      }
      setElTitle(ref.muteBtn, muteLabel);
      setElAttr(ref.muteBtn, 'aria-label', muteLabel);

      const reloadTitle = `${t('topbar.reload')} · ${name}`;
      if (ref.reloadBtn.disabled !== isHibernated) ref.reloadBtn.disabled = isHibernated;
      setElTitle(ref.reloadBtn, reloadTitle);
      setElAttr(ref.reloadBtn, 'aria-label', reloadTitle);

      const scoutLabel = `${t('scout.title')} · ${name}`;
      setElTitle(ref.scoutBtn, scoutLabel);
      setElAttr(ref.scoutBtn, 'aria-label', scoutLabel);
    }
  }

  function setSettingsDirty(dirty) {
    settingsDirty = Boolean(dirty);
    const saveBtn = document.getElementById('save-settings');
    if (saveBtn) saveBtn.classList.toggle('dirty', settingsDirty);
  }

  function revertUnsavedVisualPreview() {
    const savedTheme = appState?.config?.theme || 'lookout';
    const savedMotion = appState?.config?.motionMode || 'full';
    if (document.documentElement?.dataset?.theme !== savedTheme) {
      motionCtrl?.syncTheme(savedTheme);
      window.FieldStation?.motion?.syncTheme?.(savedTheme, document);
      Promise.resolve(client.setThemeOverlay?.(savedTheme)).catch(() => {});
    }
    if (document.documentElement?.dataset?.motion !== savedMotion) {
      motionCtrl?.syncMotion(savedMotion);
      window.FieldStation?.motion?.syncMotion?.(savedMotion, document);
    }
  }

  function getEffectiveUpdateState() {
    return updateStatusState || appState?.update || {
      status: 'idle',
      version: null,
      percent: null,
      error: null,
      manualOnly: isBrowserPreview,
    };
  }

  function formatUpdateStatusText(u) {
    if (!u) return t('update.idle');
    if (u.manualOnly) return t('update.manualOnly');
    switch (u.status) {
      case 'checking': return t('update.checking');
      case 'available': return t('update.available', { version: u.version || '' });
      case 'downloading':
        return u.percent != null
          ? t('update.downloadingPct', { percent: formatInt(u.percent) })
          : t('update.downloading');
      case 'downloaded': return t('update.ready', { version: u.version || '' });
      case 'up-to-date': return t('update.upToDate');
      case 'error': return u.error ? `${t('update.error')}: ${u.error}` : t('update.error');
      case 'unsupported': return t('update.unsupported');
      default: return t('update.idle');
    }
  }

  function renderUpdateUi() {
    const u = getEffectiveUpdateState();
    const status = u?.status || 'idle';
    const pill = document.getElementById('update-pill');
    const pillLabel = document.getElementById('update-pill-label');
    if (pill && pillLabel) {
      const showPill = ['available', 'downloading', 'downloaded', 'error'].includes(status);
      pill.hidden = !showPill;
      if (showPill) {
        if (pill.dataset.status !== status) pill.dataset.status = status;
        setElText(pillLabel, formatUpdateStatusText(u));
        const tip = status === 'downloaded'
          ? t('update.clickToInstall')
          : (u.error || formatUpdateStatusText(u));
        setElTitle(pill, tip);
      }
    }
    const statusEl = document.getElementById('settings-update-status');
    if (statusEl) {
      setElText(statusEl, formatUpdateStatusText(u));
    }
    const checkBtn = document.getElementById('settings-check-updates');
    if (checkBtn) {
      const labelSpan = checkBtn.querySelector('span[data-i18n]');
      if (status === 'downloaded') {
        if (labelSpan) setElText(labelSpan, t('settings.installUpdate'));
        checkBtn.disabled = false;
        setElTitle(checkBtn, t('update.clickToInstall'));
      } else {
        if (labelSpan) setElText(labelSpan, t('settings.checkUpdates'));
        checkBtn.disabled = isBrowserPreview || Boolean(u?.manualOnly) || status === 'unsupported' || status === 'checking';
        setElTitle(checkBtn, isBrowserPreview ? t('station.desktopOnly') : '');
      }
    }
  }

  function renderSettings() {
    if (!appState?.config) return;
    const cfg = appState.config;
    const sig = JSON.stringify([currentLocale, cfg]);
    const namesHost = document.getElementById('settings-account-names');
    const partitionsHost = document.getElementById('settings-partitions');

    const renderPartitions = () => {
      if (!partitionsHost) return;
      const desktopOnly = isBrowserPreview ? ` disabled title="${escapeHtml(t('station.desktopOnly'))}"` : '';
      partitionsHost.innerHTML = ACCOUNT_IDS.map((slotId) => {
        const name = slotDisplayName(slotId);
        return `<div class="partition-item">
          <span class="partition-name">${slotIconHtml(slotId)} ${escapeHtml(name)}</span>
          <div class="partition-btns">
            <button class="compact-btn secondary" type="button" data-open-path="${slotId}"${desktopOnly}>${escapeHtml(t('settings.partitionFolder'))}</button>
            <button class="compact-btn secondary" type="button" data-slot-action="clear-cache" data-slot-id="${slotId}"${desktopOnly}>${escapeHtml(t('settings.clearCache'))}</button>
          </div>
        </div>`;
      }).join('');
    };

    if (settingsDirty) {
      if (lastSettingsLocale !== currentLocale) {
        lastSettingsLocale = currentLocale;
        if (namesHost) {
          ACCOUNT_IDS.forEach((slotId, idx) => {
            const roleText = slotId === 'main'
              ? t('account.roleMain')
              : `${t('account.roleFarm')} ${idx}`;
            const labelEl = namesHost.querySelector(`input[data-account-name="${slotId}"]`)
              ?.closest('.field-label')
              ?.querySelector('.name-field-role');
            if (labelEl) setElText(labelEl, roleText);
          });
        }
        renderPartitions();
      }
      renderUpdateUi();
      return;
    }
    if (sig === lastSettingsSignature) {
      renderUpdateUi();
      return;
    }
    lastSettingsSignature = sig;
    lastSettingsLocale = currentLocale;

    const urlInput = document.getElementById('game-url');
    const themeSelect = document.getElementById('setting-theme');
    const motionSelect = document.getElementById('setting-motion-mode');
    const heroCycleSelect = document.getElementById('setting-hero-cycle');
    const profileSelect = document.getElementById('setting-performance-profile');
    const autoStart = document.getElementById('auto-start-all');
    const lowRam = document.getElementById('low-ram-mode');
    const muteFarms = document.getElementById('mute-farms-default');
    const hwAccel = document.getElementById('setting-hardware-accel');
    const fpsSelect = document.getElementById('farm-fps-cap');
    const unfocusedFpsSelect = document.getElementById('setting-unfocused-fps');
    const ramGuardEnabled = document.getElementById('setting-ram-guard-enabled');
    const ramGuardThreshold = document.getElementById('setting-ram-guard-threshold');
    const ramGuardAction = document.getElementById('setting-ram-guard-action');
    const watchdogEnabled = document.getElementById('setting-watchdog-enabled');
    const minToTray = document.getElementById('setting-minimize-to-tray');
    const closeToTray = document.getElementById('setting-close-to-tray');
    const notifEnabled = document.getElementById('setting-notifications-enabled');
    const notifCrash = document.getElementById('setting-notif-slot-crash');
    const notifPopup = document.getElementById('setting-notif-popup-blocker');
    const notifStream = document.getElementById('setting-notif-stream-alert');
    const notifRestock = document.getElementById('setting-notif-restock-warning');
    const notifUpdate = document.getElementById('setting-notif-update-ready');
    const notifShiny = document.getElementById('setting-notif-shiny-catch');

    if (urlInput) urlInput.value = cfg.gameUrl || 'https://pokeidle.io/app';
    if (themeSelect) themeSelect.value = cfg.theme || 'lookout';
    if (motionSelect) motionSelect.value = cfg.motionMode || 'full';
    if (heroCycleSelect) heroCycleSelect.value = cfg.heroCycle || 'auto';
    if (profileSelect) {
      profileSelect.value = cfg.performanceProfile || (cfg.lowRamMode === false ? 'performance' : 'balanced');
    }
    if (autoStart) autoStart.checked = Boolean(cfg.autoStartAll);
    if (lowRam) lowRam.checked = cfg.lowRamMode !== false;
    if (muteFarms) muteFarms.checked = cfg.muteFarmsByDefault !== false;
    if (hwAccel) hwAccel.checked = cfg.hardwareAcceleration !== false;
    if (fpsSelect) {
      const val = String(cfg.farmFpsCap || 15);
      if (!Array.from(fpsSelect.options).some((o) => o.value === val)) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = t('settings.fpsOption', { fps: val });
        fpsSelect.appendChild(opt);
      }
      fpsSelect.value = val;
    }
    if (unfocusedFpsSelect) {
      const fallbackCap = cfg.performanceProfile === 'performance' ? 0 : (cfg.performanceProfile === 'ultra-eco' ? 1 : 5);
      const uVal = String(cfg.unfocusedFpsCap ?? fallbackCap);
      if (!Array.from(unfocusedFpsSelect.options).some((o) => o.value === uVal)) {
        const opt = document.createElement('option');
        opt.value = uVal;
        opt.textContent = uVal === '0' ? t('settings.unfocusedFpsUncapped') : t('settings.fpsOption', { fps: uVal });
        unfocusedFpsSelect.appendChild(opt);
      }
      unfocusedFpsSelect.value = uVal;
    }
    if (ramGuardEnabled) ramGuardEnabled.checked = Boolean(cfg.ramGuard?.enabled);
    if (ramGuardThreshold) ramGuardThreshold.value = String(cfg.ramGuard?.thresholdMB ?? 2500);
    if (ramGuardAction) ramGuardAction.value = cfg.ramGuard?.action || 'notify';
    if (watchdogEnabled) watchdogEnabled.checked = Boolean(cfg.watchdog?.enabled);
    if (minToTray) minToTray.checked = Boolean(cfg.minimizeToTray);
    if (closeToTray) closeToTray.checked = Boolean(cfg.closeToTray);
    if (notifEnabled) notifEnabled.checked = Boolean(cfg.notifications?.enabled);
    if (notifCrash) notifCrash.checked = cfg.notifications?.slotCrash !== false;
    if (notifPopup) notifPopup.checked = cfg.notifications?.popupBlocker !== false;
    if (notifStream) notifStream.checked = cfg.notifications?.streamAlert !== false;
    if (notifRestock) notifRestock.checked = cfg.notifications?.restockWarning !== false;
    if (notifUpdate) notifUpdate.checked = cfg.notifications?.updateReady !== false;
    if (notifShiny) notifShiny.checked = Boolean(cfg.notifications?.shinyCatch);

    if (namesHost) {
      namesHost.innerHTML = ACCOUNT_IDS.map((slotId, idx) => {
        const role = slotId === 'main'
          ? t('account.roleMain')
          : `${t('account.roleFarm')} ${idx}`;
        const val = slotDisplayName(slotId);
        return `<label class="field-label">
          <span class="name-field-head">${slotIconHtml(slotId)} <span class="name-field-role">${escapeHtml(role)}</span></span>
          <input type="text" maxlength="80" data-account-name="${slotId}" value="${escapeHtml(val)}">
        </label>`;
      }).join('');
    }

    const openData = document.getElementById('open-data-folder');
    if (openData) {
      openData.disabled = isBrowserPreview;
      openData.title = isBrowserPreview ? t('station.desktopOnly') : '';
    }
    renderPartitions();
    renderUpdateUi();
  }

  function buildStagePlaceholderHtml(slotId, isQuadrant) {
    const slot = appState?.slots?.[slotId] || { status: 'hibernated' };
    const status = slot.status || 'hibernated';
    const name = slotDisplayName(slotId);
    const quadClass = isQuadrant ? ' quadrant' : '';
    const cellClass = isQuadrant ? ' grid-stage-placeholder quadrant' : '';

    // When running, Electron positions the native WebContentsView directly over this rect.
    // Keeping an empty dark backdrop avoids visual clutter behind active views during window resize.
    if (status === 'running' && isBrowserPreview) {
      return `<div class="stage-placeholder preview-stage${cellClass}" data-stage-slot="${slotId}"><div class="placeholder-card">
        ${slotIconHtml(slotId, 'placeholder-avatar')}<h3>${escapeHtml(name)}</h3>
        <p class="placeholder-status">${escapeHtml(t('station.previewGame'))}</p><p>${escapeHtml(t('station.previewHint'))}</p>
      </div></div>`;
    }
    if (status === 'running') {
      return `<div class="stage-placeholder${quadClass} active-behind" data-stage-slot="${slotId}"></div>`;
    }

    if (status === 'loading') {
      return `<div class="stage-placeholder${cellClass}" data-stage-slot="${slotId}">
        <div class="game-panel placeholder-card">
          ${slotIconHtml(slotId, 'placeholder-avatar')}
          <h3>${escapeHtml(name)}</h3>
          <div class="spinner" aria-hidden="true"></div>
          <p class="placeholder-status">${escapeHtml(t('stage.loadingTitle'))}</p>
          <p>${escapeHtml(t('stage.loadingDesc', { url: slot.url || appState?.config?.gameUrl || '' }))}</p>
        </div>
      </div>`;
    }

    if (status === 'crashed' || status === 'failed') {
      const stateKey = status === 'failed' ? 'loadFailed' : 'crashed';
      return `<div class="stage-placeholder${cellClass}" data-stage-slot="${slotId}">
        <div class="game-panel placeholder-card">
          ${slotIconHtml(slotId, 'placeholder-avatar')}
          <h3>${escapeHtml(name)}</h3>
          <p class="placeholder-status">${escapeHtml(t(`stage.${stateKey}Title`))}</p>
          <p>${escapeHtml(t(`stage.${stateKey}Desc`))}</p>
          ${slot.recovering ? `<p class="placeholder-retry">${escapeHtml(t('stage.autoRetry'))}</p>` : ''}
          <div class="placeholder-actions">
            <button class="compact-btn primary-btn" type="button" data-slot-action="reload" data-slot-id="${slotId}">${escapeHtml(t('stage.restartBtn'))}</button>
          </div>
        </div>
      </div>`;
    }

    return `<div class="stage-placeholder${cellClass}" data-stage-slot="${slotId}">
      <div class="game-panel placeholder-card">
        ${slotIconHtml(slotId, 'placeholder-avatar')}
        <h3>${escapeHtml(name)}</h3>
        <p class="placeholder-status">${escapeHtml(t('stage.hibernatedTitle'))}</p>
        <p>${escapeHtml(t('stage.hibernatedDesc'))}</p>
        <div class="placeholder-actions">
          <button class="compact-btn primary-btn" type="button" data-slot-action="start" data-slot-id="${slotId}">${escapeHtml(t('stage.startBtn'))}</button>
        </div>
      </div>
    </div>`;
  }

  function renderStageAndPanels() {
    if (!appState) return;
    const viewMode = appState.viewMode || 'dashboard';
    const clientApp = document.getElementById('client-app');
    const dashboardPanel = document.getElementById('dashboard-panel');
    const automationPanel = document.getElementById('automation-panel');
    const settingsPanel = document.getElementById('settings-panel');
    const stageView = document.getElementById('stage-view');
    const gridSubbar = document.getElementById('grid-subbar');
    const viewportStage = document.getElementById('viewport-stage');

    const isStage = STAGE_VIEWS.has(viewMode);
    if (clientApp) {
      clientApp.classList.toggle('stage-active', isStage);
      if (viewMode === 'dashboard') {
        if (clientApp.dataset.view !== 'dashboard') clientApp.dataset.view = 'dashboard';
      } else if (clientApp.hasAttribute('data-view')) {
        clientApp.removeAttribute('data-view');
      }
      if (clientApp.dataset.activeView !== viewMode) clientApp.dataset.activeView = viewMode;
    }
    motionCtrl?.syncStageActive(isStage);
    const streamsPanel = document.getElementById('streams-panel');
    if (dashboardPanel) dashboardPanel.hidden = viewMode !== 'dashboard';
    if (automationPanel) automationPanel.hidden = viewMode !== 'automation';
    if (streamsPanel) streamsPanel.hidden = viewMode !== 'streams';
    if (settingsPanel) settingsPanel.hidden = viewMode !== 'settings';
    if (stageView) stageView.hidden = !isStage;
    if (viewMode === 'automation') renderAutomationPanel();

    if (!isStage) {
      if (gridSubbar) gridSubbar.hidden = true;
      const layoutSig = `non-stage:${viewMode}`;
      if (layoutSig !== lastStageLayoutSig) {
        lastStageLayoutSig = layoutSig;
        scheduleViewportBoundsSync();
      }
      return;
    }

    if (viewMode === 'stream') {
      renderStreamViewerStage(gridSubbar, viewportStage);
      const layoutSig = `stream:${lastGridSubbarHtml}:${lastViewportStageHtml}`;
      if (layoutSig !== lastStageLayoutSig) {
        lastStageLayoutSig = layoutSig;
        scheduleViewportBoundsSync();
      }
      return;
    }

    const isGrid = viewMode === 'grid';
    const cfg = appState.config || {};
    const gridLayout = ['2x2', 'focus', '1x2'].includes(cfg.gridLayout) ? cfg.gridLayout : '2x2';
    const gridFocusSlot = ACCOUNT_IDS.includes(cfg.gridFocusSlot) ? cfg.gridFocusSlot : 'main';
    const pairSlots = resolveGridPairSlots(cfg.gridPairSlots);

    if (gridSubbar) {
      gridSubbar.hidden = !isGrid;
      if (isGrid) {
        const slotOptionsHtml = (selectedId) => ACCOUNT_IDS.map((id) => (
          `<option value="${id}"${id === selectedId ? ' selected' : ''}>${escapeHtml(slotDisplayName(id))}</option>`
        )).join('');
        const layoutControlsHtml = gridLayout === 'focus'
          ? `<div class="grid-layout-controls">
              <select class="grid-slot-select" id="grid-focus-select" aria-label="${escapeHtml(t('grid.focusSlotLabel'))}">${slotOptionsHtml(gridFocusSlot)}</select>
            </div>`
          : gridLayout === '1x2'
            ? `<div class="grid-layout-controls">
                <select class="grid-slot-select" id="grid-pair-a" aria-label="${escapeHtml(t('grid.pairFirstLabel'))}">${slotOptionsHtml(pairSlots[0])}</select>
                <select class="grid-slot-select" id="grid-pair-b" aria-label="${escapeHtml(t('grid.pairSecondLabel'))}">${slotOptionsHtml(pairSlots[1])}</select>
              </div>`
            : '';
        const html = `<div class="layout-switcher" role="group" aria-label="${escapeHtml(t('grid.layoutLabel'))}">
          <button class="layout-btn${gridLayout === '2x2' ? ' active' : ''}" type="button" data-grid-layout="2x2" aria-pressed="${gridLayout === '2x2'}" title="${escapeHtml(t('grid.layout2x2'))}">${stationGlyph('grid')}<span>${escapeHtml(t('grid.layout2x2'))}</span></button>
          <button class="layout-btn${gridLayout === 'focus' ? ' active' : ''}" type="button" data-grid-layout="focus" aria-pressed="${gridLayout === 'focus'}" title="${escapeHtml(t('grid.layoutFocus'))}">${stationGlyph('layoutFocus')}<span>${escapeHtml(t('grid.layoutFocus'))}</span></button>
          <button class="layout-btn${gridLayout === '1x2' ? ' active' : ''}" type="button" data-grid-layout="1x2" aria-pressed="${gridLayout === '1x2'}" title="${escapeHtml(t('grid.layout1x2'))}">${stationGlyph('layoutPair')}<span>${escapeHtml(t('grid.layout1x2'))}</span></button>
        </div>
        ${layoutControlsHtml}
        <div class="grid-subbar-slots">
          <span class="grid-bar-label">${escapeHtml(t('grid.focusHint'))}</span>
          ${ACCOUNT_IDS.map((slotId) => {
            const slot = appState.slots?.[slotId];
            const st = slot?.status || 'hibernated';
            const isHib = st === 'hibernated';
            const focused = gridFocusedSlot === slotId;
            return `<div class="grid-slot-chip${focused ? ' focused' : ''}">
              <span class="status-dot ${st}" aria-hidden="true"></span>
              <button class="grid-chip-btn" type="button" data-grid-focus="${slotId}" aria-pressed="${focused}">${escapeHtml(slotDisplayName(slotId))}</button>
              <button class="grid-mini-btn" type="button" data-view="${slotId}" title="${escapeHtml(t('grid.expandSlot'))}" aria-label="${escapeHtml(t('grid.expandSlot') + ' · ' + slotDisplayName(slotId))}">${stationGlyph('open')}</button>
              <button class="grid-mini-btn" type="button" data-slot-action="${isHib ? 'start' : 'hibernate'}" data-slot-id="${slotId}" title="${escapeHtml(t(isHib ? 'topbar.start' : 'topbar.hibernate'))}" aria-label="${escapeHtml(t(isHib ? 'topbar.start' : 'topbar.hibernate') + ' · ' + slotDisplayName(slotId))}">${stationGlyph(isHib ? 'play' : 'moon')}</button>
            </div>`;
          }).join('')}
        </div>
        <div class="grid-subbar-actions">
          <button class="grid-mini-btn" type="button" id="grid-start-all">${escapeHtml(t('dashboard.startAll'))}</button>
          <button class="grid-mini-btn" type="button" id="grid-hibernate-farms">${escapeHtml(t('dashboard.hibernateFarms'))}</button>
        </div>`;
        const activeEl = document.activeElement;
        const inSubbar = Boolean(activeEl && gridSubbar.contains(activeEl));
        const editingSelect = Boolean(inSubbar && activeEl.matches?.('select'));
        if (html !== lastGridSubbarHtml && !editingSelect) {
          let restoreSelector = '';
          let fallbackSelector = '';
          if (inSubbar) {
            if (activeEl.dataset?.gridLayout) {
              restoreSelector = `[data-grid-layout="${activeEl.dataset.gridLayout}"]`;
            } else if (activeEl.dataset?.gridFocus) {
              restoreSelector = `[data-grid-focus="${activeEl.dataset.gridFocus}"]`;
            } else if (activeEl.id === 'grid-start-all' || activeEl.id === 'grid-hibernate-farms') {
              restoreSelector = `#${activeEl.id}`;
            } else if (activeEl.dataset?.slotAction && activeEl.dataset?.slotId) {
              restoreSelector = `[data-slot-action="${activeEl.dataset.slotAction}"][data-slot-id="${activeEl.dataset.slotId}"]`;
              fallbackSelector = `[data-slot-action][data-slot-id="${activeEl.dataset.slotId}"]`;
            } else if (activeEl.dataset?.view) {
              restoreSelector = `[data-view="${activeEl.dataset.view}"]`;
            }
          }
          gridSubbar.innerHTML = html;
          lastGridSubbarHtml = html;
          if (restoreSelector) {
            const nextControl = gridSubbar.querySelector(restoreSelector)
              || (fallbackSelector ? gridSubbar.querySelector(fallbackSelector) : null);
            nextControl?.focus?.({ preventScroll: true });
          }
        }
      }
    }

    if (viewportStage) {
      viewportStage.classList.toggle('grid-mode', isGrid);
      viewportStage.classList.toggle('layout-2x2', isGrid && gridLayout === '2x2');
      viewportStage.classList.toggle('layout-focus', isGrid && gridLayout === 'focus');
      viewportStage.classList.toggle('layout-1x2', isGrid && gridLayout === '1x2');
      const orderedGridSlots = gridLayout === 'focus'
        ? [gridFocusSlot, ...ACCOUNT_IDS.filter((id) => id !== gridFocusSlot)]
        : (gridLayout === '1x2' ? pairSlots : ACCOUNT_IDS);
      const html = isGrid
        ? orderedGridSlots.map((id) => buildStagePlaceholderHtml(id, true)).join('')
        : buildStagePlaceholderHtml(viewMode, false);
      if (html !== lastViewportStageHtml) {
        viewportStage.innerHTML = html;
        lastViewportStageHtml = html;
      }
    }

    const layoutSig = `${viewMode}:${gridLayout}:${gridFocusSlot}:${pairSlots.join(',')}:${Boolean(gridSubbar?.hidden)}:${lastGridSubbarHtml}:${lastViewportStageHtml}`;
    if (layoutSig !== lastStageLayoutSig) {
      lastStageLayoutSig = layoutSig;
      scheduleViewportBoundsSync();
    }
  }

  function renderAutomationPanel() {
    const accountSelect = document.getElementById('automation-account');
    if (!accountSelect) return;

    const accountNamesSignature = JSON.stringify(ACCOUNT_IDS.map((slotId) => slotDisplayName(slotId)));
    if (automationUi.accountNamesSignature !== accountNamesSignature) {
      accountSelect.innerHTML = ACCOUNT_IDS.map((slotId) => (
        `<option value="${slotId}">${escapeHtml(slotDisplayName(slotId))}</option>`
      )).join('');
      automationUi.accountNamesSignature = accountNamesSignature;
    }

    if (accountSelect.value !== automationUi.slotId) accountSelect.value = automationUi.slotId;
    const preferences = automationUi.accounts[automationUi.slotId];
    const streamSummaryAccount = appState?.streamSummary?.accounts?.[automationUi.slotId];
    const streamAccount = appState?.streamFarm?.accounts?.[automationUi.slotId];
    document.querySelectorAll('#automation-panel [data-automation-option]').forEach((input) => {
      const key = input.dataset.automationOption;
      if (!AUTOMATION_OPTION_KEYS.includes(key)) return;
      const platform = STREAM_AUTOMATION_OPTIONS[key];
      const checked = platform
        ? (streamSummaryAccount?.[platform]?.enabled ?? streamAccount?.[platform]?.prefs?.enabled) === true
        : preferences[key] === true;
      if (input.checked !== checked) input.checked = checked;
    });
  }

  function reportAutoSwitchXpResult(result, slotId, announceSuccess = false) {
    if (!result) {
      showToast(t('error.requestFailed'), true);
      return;
    }

    if (result.status === 'wrong-game') {
      showToast(t('automation.switchErrorWrongGame'), true);
    } else if (result.status === 'no-pokemon') {
      showToast(t('automation.switchNoPokemon'), true);
    } else if (result.status === 'no-route') {
      showToast(t('automation.switchNoRoute'), true);
    } else if (
      result.status === 'unavailable' ||
      result.status === 'scout-error'
    ) {
      showToast(t('error.requestFailed'), true);
    } else if (announceSuccess && result.status === 'queued') {
      showToast(t('automation.switchQueued', { account: slotDisplayName(slotId) }));
    } else if (announceSuccess) {
      showToast(t('automation.switchEnabled', { account: slotDisplayName(slotId) }));
    }
  }

  async function handleAutoSwitchXpToggle(slotId, input, enabled) {
    input.disabled = true;
    try {
      const result = await client.setAutoSwitchXp(slotId, enabled);
      const acceptedStatuses = [
        'disabled',
        'queued',
        'sent',
        'pending',
        'already-best',
        'no-pokemon',
        'no-route',
        'scout-error',
        'unavailable',
        'wrong-game',
      ];
      if (!result || !acceptedStatuses.includes(result.status)) {
        reportAutoSwitchXpResult(null, slotId);
        return;
      }

      const nextEnabled = result.status === 'wrong-game'
        ? false
        : typeof result.enabled === 'boolean' ? result.enabled : enabled;
      automationUi.accounts[slotId].autoSwitchXp = nextEnabled;
      persistAutomationPreferences();
      if (!nextEnabled) {
        showToast(t('automation.switchDisabled', { account: slotDisplayName(slotId) }));
      } else {
        reportAutoSwitchXpResult(result, slotId, true);
      }
    } catch (error) {
      showToast(error?.message || t('error.requestFailed'), true);
    } finally {
      input.disabled = false;
      renderAutomationPanel();
    }
  }

  async function handleAutoCaptureToggle(slotId, input, enabled) {
    const errorKeys = {
      'wrong-game': 'automation.captureErrorWrongGame',
      unavailable: 'automation.captureErrorUnavailable',
    };

    input.disabled = true;
    try {
      const result = await client.setAutoCapture(slotId, enabled);
      if (!result || !['enabled', 'unchanged', 'disabled', 'queued'].includes(result.status)) {
        showToast(t(errorKeys[result?.status] || 'error.requestFailed'), true);
        return;
      }

      const nextEnabled = typeof result.enabled === 'boolean' ? result.enabled : enabled;
      automationUi.accounts[slotId].autoCapture = nextEnabled;
      persistAutomationPreferences();
      if (result.status === 'queued' && nextEnabled) {
        showToast(t('automation.captureQueued', { account: slotDisplayName(slotId) }));
      } else {
        showToast(t(
          nextEnabled ? 'automation.captureEnabled' : 'automation.captureDisabled',
          { account: slotDisplayName(slotId) },
        ));
      }
    } catch (error) {
      showToast(error?.message || t('error.requestFailed'), true);
    } finally {
      input.disabled = false;
      renderAutomationPanel();
    }
  }

  function clearWrongGameAutomationPreference(outcomes, preferenceKey) {
    const wrongGameSlots = outcomes
      .filter((outcome) => outcome.result?.status === 'wrong-game')
      .map((outcome) => outcome.slotId);
    if (wrongGameSlots.length === 0) return false;
    for (const slotId of wrongGameSlots) {
      automationUi.accounts[slotId][preferenceKey] = false;
    }
    persistAutomationPreferences();
    return true;
  }

  async function restoreAutoCaptureSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => automationUi.accounts[slotId].autoCapture);
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        return { slotId, result: await client.setAutoCapture(slotId, true) };
      } catch (error) {
        return { slotId, error };
      }
    }));

    clearWrongGameAutomationPreference(outcomes, 'autoCapture');
    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
      return;
    }

    const failedResult = outcomes.find((outcome) => (
      outcome.result?.status === 'wrong-game' || outcome.result?.status === 'unavailable'
    ));
    if (failedResult) {
      const key = failedResult.result.status === 'wrong-game'
        ? 'automation.captureErrorWrongGame'
        : 'automation.captureErrorUnavailable';
      showToast(t(key), true);
    }
  }

  async function restoreAutoSwitchXpSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => automationUi.accounts[slotId].autoSwitchXp);
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        return {
          slotId,
          result: await client.setAutoSwitchXp(slotId, true),
        };
      } catch (error) {
        return { slotId, error };
      }
    }));

    clearWrongGameAutomationPreference(outcomes, 'autoSwitchXp');
    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
      return;
    }
    for (const outcome of outcomes) {
      reportAutoSwitchXpResult(outcome.result, outcome.slotId);
    }
  }

  async function handleAutoRedeemPassToggle(slotId, input, enabled) {
    input.disabled = true;
    try {
      const result = await client.setAutoRedeemPass(slotId, enabled);
      if (!result || !['disabled', 'queued', 'pending', 'up-to-date', 'redeeming', 'wrong-game'].includes(result.status)) {
        showToast(t('error.requestFailed'), true);
        return;
      }

      const nextEnabled = result.status === 'wrong-game'
        ? false
        : typeof result.enabled === 'boolean' ? result.enabled : enabled;
      automationUi.accounts[slotId].autoRedeemPass = nextEnabled;
      persistAutomationPreferences();
      if (result.status === 'wrong-game') {
        showToast(t('automation.passErrorWrongGame'), true);
      } else if (!nextEnabled) {
        showToast(t('automation.passDisabled', { account: slotDisplayName(slotId) }));
      } else if (result.status === 'queued') {
        showToast(t('automation.passQueued', { account: slotDisplayName(slotId) }));
      } else {
        showToast(t('automation.passEnabled', { account: slotDisplayName(slotId) }));
      }
    } catch (error) {
      showToast(error?.message || t('error.requestFailed'), true);
    } finally {
      input.disabled = false;
      renderAutomationPanel();
    }
  }

  async function handleAutoRestockToggle(slotId, kind, input, enabled) {
    input.disabled = true;
    try {
      const result = await client.setAutoRestock(slotId, kind, enabled);
      // 'insufficient-funds' / 'missing-basic-revive' still mean the option was saved; they
      // previously showed a "request failed" toast and the choice was not remembered.
      const acceptedStatuses = [
        'disabled', 'queued', 'restocking', 'up-to-date', 'wrong-game',
        'insufficient-funds', 'missing-basic-revive',
      ];
      if (!result || !acceptedStatuses.includes(result.status)) {
        showToast(t('error.requestFailed'), true);
        return;
      }

      if (result.status === 'wrong-game') {
        for (const key of ['refillPotions', 'refillPokeballs', 'refillRevives']) {
          automationUi.accounts[slotId][key] = false;
        }
        showToast(t('automation.restockErrorWrongGame'), true);
      } else {
        automationUi.accounts[slotId][kind] = enabled;
        showToast(t(
          enabled ? 'automation.restockEnabled' : 'automation.restockDisabled',
          { account: slotDisplayName(slotId) },
        ));
      }
      persistAutomationPreferences();
    } catch (error) {
      showToast(error?.message || t('error.requestFailed'), true);
    } finally {
      input.disabled = false;
      renderAutomationPanel();
    }
  }

  async function restoreAutoRedeemPassSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => automationUi.accounts[slotId].autoRedeemPass);
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        return { slotId, result: await client.setAutoRedeemPass(slotId, true) };
      } catch (error) {
        return { slotId, error };
      }
    }));

    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
      return;
    }
    const wrongGame = outcomes.filter((outcome) => outcome.result?.status === 'wrong-game');
    if (wrongGame.length) {
      for (const outcome of wrongGame) {
        automationUi.accounts[outcome.slotId].autoRedeemPass = false;
      }
      persistAutomationPreferences();
      showToast(t('automation.passErrorWrongGame'), true);
    }
  }

  async function restoreAutoRestockSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => (
      ['refillPotions', 'refillPokeballs', 'refillRevives']
        .some((kind) => automationUi.accounts[slotId][kind])
    ));
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        const options = Object.fromEntries(
          ['refillPotions', 'refillPokeballs', 'refillRevives'].map((kind) => [
            kind,
            automationUi.accounts[slotId][kind],
          ]),
        );
        return { slotId, result: await client.setAutoRestockOptions(slotId, options) };
      } catch (error) {
        return { slotId, error };
      }
    }));

    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
      return;
    }
    const wrongGame = outcomes.filter((outcome) => outcome.result?.status === 'wrong-game');
    if (wrongGame.length) {
      for (const outcome of wrongGame) {
        for (const key of ['refillPotions', 'refillPokeballs', 'refillRevives']) {
          automationUi.accounts[outcome.slotId][key] = false;
        }
      }
      persistAutomationPreferences();
      showToast(t('automation.restockErrorWrongGame'), true);
    }
  }

  function renderAboutMetadata(force = false) {
    if (!appState) return;
    const aboutDialog = document.getElementById('about-dialog');
    if (!force && !aboutDialog?.open) return;
    const versionText = isBrowserPreview ? t('station.preview') : (appState.version || '—');
    const dirText = appState.dataDirectory || '—';
    const sig = `${currentLocale}|${versionText}|${dirText}`;
    if (!force && sig === lastAboutSig) return;
    lastAboutSig = sig;
    const verLabel = document.querySelector('#about-dialog [data-i18n="about.versionLabel"]');
    if (verLabel) verLabel.hidden = isBrowserPreview;
    setElText(document.getElementById('about-version'), versionText);
    setElText(document.getElementById('about-data-directory'), dirText);
  }

  // ---- Route Scout Drawer --------------------------------------------------------------------
  function computeScoutAutoSignature() {
    if (!appState) return '';
    const slot = appState.slots?.[scoutUi.slotId];
    return JSON.stringify([currentLocale, scoutUi.slotId, scoutUi.pokemonId, scoutUi.mode, scoutUi.unlockedOnly, scoutUi.region,
      slot?.effectiveAutoPotion === true,
      appState.catalogLoaded, slot?.status, slot?.connected, slot?.trainerLevel, slot?.activePokemon?.id,
      slot?.activePokemon?.level, slot?.currentZone, slot?.pokemonListRevision]);
  }

  function bountyBonusLabel(category) {
    const keys = { damage: 'bounty.bonusDamage', defense: 'bounty.bonusDefense', capture: 'bounty.bonusCapture', spawn: 'bounty.bonusSpawn' };
    return t(keys[category] || 'bounty.bonusDamage');
  }

  function renderScoutHeaderAndControls() {
    const drawer = document.getElementById('scout-drawer');
    if (!drawer) return;
    drawer.hidden = !scoutUi.open;
    drawer.classList.toggle('wide', scoutUi.wide);

    const pinBtn = document.getElementById('scout-pin-slot');
    if (pinBtn) {
      pinBtn.setAttribute('aria-pressed', String(scoutUi.pinned));
      const label = scoutUi.pinned ? t('scout.unpinSlot') : t('scout.pinSlot');
      pinBtn.title = label;
      pinBtn.setAttribute('aria-label', label);
    }
    document.getElementById('scout-expand')?.setAttribute('aria-pressed', String(scoutUi.wide));

    const slotTabs = document.getElementById('scout-slot-tabs');
    if (slotTabs && appState) {
      const slotTabsHtml = ACCOUNT_IDS.map((slotId) => {
        const status = appState.slots?.[slotId]?.status || 'hibernated';
        const selected = scoutUi.slotId === slotId;
        return `<button class="scout-slot-tab${selected ? ' active' : ''}" type="button" aria-pressed="${selected}" data-scout-slot="${slotId}"><span class="status-dot ${status}" aria-hidden="true"></span><span>${escapeHtml(slotDisplayName(slotId))}</span></button>`;
      }).join('');
      // Rewriting unchanged markup on every state push drops hover/focus and forces layout.
      if (slotTabsHtml !== scoutUi.slotTabsHtml || !slotTabs.firstElementChild) {
        const focusedSlot = document.activeElement?.dataset.scoutSlot;
        slotTabs.innerHTML = slotTabsHtml;
        if (ACCOUNT_IDS.includes(focusedSlot)) slotTabs.querySelector(`[data-scout-slot="${focusedSlot}"]`)?.focus({ preventScroll: true });
        scoutUi.slotTabsHtml = slotTabsHtml;
      }
    }

    const slot = appState?.slots?.[scoutUi.slotId];
    const partnerListLoaded = hasCurrentScoutPokemonList(scoutUi.slotId);
    const partners = partnerListLoaded ? scoutUi.partnerLists[scoutUi.slotId].pokemonList : [];
    const selector = document.getElementById('scout-pokemon-select');
    if (selector) {
      let selectionInvalidated = false;
      if (partnerListLoaded && slot?.connected === true && scoutUi.pokemonId &&
          !partners.some((partner) => String(partner.id) === String(scoutUi.pokemonId))) {
        scoutUi.pokemonId = '';
        selectionInvalidated = true;
      }
      if (partnerListLoaded && slot?.connected === true &&
          partners.some((partner) => partner.active && String(partner.id) === String(scoutUi.pokemonId))) {
        scoutUi.pokemonId = '';
        scoutUi.partnerIds[scoutUi.slotId] = '';
        persistScoutPrefs();
      }
      if (selectionInvalidated) {
        scoutUi.partnerIds[scoutUi.slotId] = '';
        persistScoutPrefs();
      }
      const signature = `${currentLocale}:${scoutUi.slotId}:${slot?.pokemonListRevision ?? 0}`;
      if (signature !== scoutUi.lastSelectSignature) {
        scoutUi.lastSelectSignature = signature;
        selector.disabled = partners.length === 0;
        selector.innerHTML = partners.length
          ? partners.slice().sort((a, b) => Number(b.active) - Number(a.active) || b.level - a.level).map((partner) => {
              const selectedId = partner.active ? '' : String(partner.id);
              const label = partner.active
                ? t('scout.activePartner', { name: partner.name, level: formatInt(partner.level) })
                : t('scout.partnerOption', { name: partner.name, level: formatInt(partner.level) });
              return `<option value="${escapeHtml(selectedId)}">${escapeHtml(label)}</option>`;
            }).join('')
          : `<option value="">${escapeHtml(t('scout.noPartnerOption'))}</option>`;
        if (!partners.some((partner) => partner.active) && !scoutUi.pokemonId && partners[0]) {
          scoutUi.pokemonId = String(partners[0].id);
          scoutUi.partnerIds[scoutUi.slotId] = scoutUi.pokemonId;
          persistScoutPrefs();
        }
      }
      if (!selector.disabled) selector.value = scoutUi.pokemonId;
    }

    const trainerLevel = Number(scoutUi.result?.trainerLevel ?? slot?.trainerLevel ?? 0);
    const shardsTab = document.getElementById('scout-mode-shards');
    if (shardsTab) {
      shardsTab.disabled = Boolean(slot?.connected && trainerLevel < 5000);
      shardsTab.title = shardsTab.disabled ? t('scout.modeShardsLocked') : '';
    }
    document.querySelectorAll('#scout-mode-tabs [data-scout-mode]').forEach((tab) => {
      const selected = tab.dataset.scoutMode === scoutUi.mode;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-pressed', String(selected));
    });
    const accessibleOnly = document.getElementById('scout-accessible-only');
    if (accessibleOnly) accessibleOnly.checked = scoutUi.unlockedOnly;
    const filters = document.getElementById('scout-filters-row');
    if (filters) filters.hidden = scoutUi.mode === 'bounties';

    const regionHost = document.getElementById('scout-region-pills');
    if (regionHost) {
      const regions = scoutUi.result?.report?.availableRegions || [];
      const regionPillsHtml = [{ id: '', label: t('scout.regionAll') }, ...regions.map((region) => ({ id: region.id, label: REGION_LABELS[region.id] || region.id }))]
        .map((region) => {
          const selected = scoutUi.region === region.id;
          return `<button class="scout-region-pill${selected ? ' active' : ''}" type="button" data-scout-region="${escapeHtml(region.id)}" aria-pressed="${selected}">${escapeHtml(region.label)}</button>`;
        }).join('');
      if (regionPillsHtml !== scoutUi.regionPillsHtml || !regionHost.firstElementChild) {
        regionHost.innerHTML = regionPillsHtml;
        scoutUi.regionPillsHtml = regionPillsHtml;
      }
    }
  }

  function hasCurrentScoutPokemonList(slotId) {
    const slot = appState?.slots?.[slotId];
    const cached = scoutUi.partnerLists[slotId];
    return Boolean(cached && cached.revision === (slot?.pokemonListRevision ?? 0));
  }

  function ensureScoutPokemonList(slotId) {
    if (!ACCOUNT_IDS.includes(slotId) || typeof client.getPokemonList !== 'function') return;
    if (hasCurrentScoutPokemonList(slotId) || scoutUi.partnerListRequests[slotId]) return;

    const requestedRevision = appState?.slots?.[slotId]?.pokemonListRevision ?? 0;
    let newerRevisionPending = false;
    const request = client.getPokemonList(slotId)
      .then((result) => {
        if (!result || !Array.isArray(result.pokemonList)) {
          throw new Error('Route Scout received an invalid Pokemon list');
        }
        const currentRevision = appState?.slots?.[slotId]?.pokemonListRevision ?? 0;
        if (result.revision !== currentRevision) {
          newerRevisionPending = result.revision < currentRevision && requestedRevision !== currentRevision;
          return;
        }
        scoutUi.partnerLists[slotId] = result;
        scoutUi.lastSelectSignature = '';
        if (scoutUi.open && scoutUi.slotId === slotId) {
          renderScoutHeaderAndControls();
          scheduleScoutRefresh(true);
        }
      })
      .catch((error) => {
        console.error(`[Route Scout] Failed to load Pokemon for ${slotId}:`, error);
        if (scoutUi.open && scoutUi.slotId === slotId) {
          showToast(error?.message || t('error.requestFailed'), true);
        }
      })
      .finally(() => {
        delete scoutUi.partnerListRequests[slotId];
        if (newerRevisionPending && scoutUi.open && scoutUi.slotId === slotId) ensureScoutPokemonList(slotId);
      });
    scoutUi.partnerListRequests[slotId] = request;
  }

  function renderScoutPartnerDetails(report) {
    const statsEl = document.getElementById('scout-stats-strip');
    const badgesEl = document.getElementById('scout-badges-strip');
    if (!statsEl || !badgesEl) return;
    const partner = report?.partner;
    if (!partner?.stats) {
      statsEl.hidden = true;
      badgesEl.hidden = true;
      return;
    }
    const statKeys = ['hp', 'atk', 'def', 'spAtk', 'spDef', 'speed'];
    statsEl.hidden = false;
    statsEl.innerHTML = statKeys.map((key) => `<div class="scout-stat-cell"><b>${escapeHtml(t(`scout.stat.${key}`))}</b><span>${escapeHtml(formatInt(partner.stats[key] || 0))}</span>${partner.ivs?.[key] != null ? `<i>IV ${escapeHtml(String(partner.ivs[key]))}</i>` : ''}</div>`).join('');
    const badges = [];
    if (report.bike) badges.push(`<span class="scout-mod-chip">${escapeHtml(t('scout.badgeBike', { name: report.bike.label, pct: Math.round(report.bike.speedBonus * 100) }))}</span>`);
    if (report.dailyElement) badges.push(`<span class="scout-mod-chip gold">${escapeHtml(t(report.underdogShield ? 'scout.badgeDayShield' : 'scout.badgeDay', { type: typeDisplayName(report.dailyElement) }))}</span>`);
    if (report.gymPodium) badges.push(`<span class="scout-mod-chip gold">${escapeHtml(t('scout.badgeGym', { place: report.gymPodium.rank, pct: report.gymPodium.bonusPct }))}</span>`);
    if (report.demoralized) badges.push(`<span class="scout-mod-chip warning">${escapeHtml(t('scout.badgeDemoralized'))}</span>`);
    if (report.hasAoeDisc) badges.push(`<span class="scout-mod-chip">${escapeHtml(t('scout.badgeAoe'))}</span>`);
    if (report.autoPotion) badges.push(`<span class="scout-mod-chip">${escapeHtml(t('scout.badgeAutoPotion'))}</span>`);
    if (report.xpMultipliers) badges.push(`<span class="scout-mod-chip">${escapeHtml(t('scout.badgeXpSplit', { pk: Number(report.xpMultipliers.partner || 1).toFixed(2), tr: Number(report.xpMultipliers.trainer || 1).toFixed(2) }))}</span>`);
    badgesEl.hidden = badges.length === 0;
    badgesEl.innerHTML = badges.join('');
  }

  function routeValue(route, mode) {
    if (mode === 'gold') return route.coinsPerHour;
    if (mode === 'shiny') return route.shiniesPerHour;
    if (mode === 'shards') return route.shardsPerHour;
    return route.partnerXpPerHour;
  }

  function renderRouteCard(route, index, mode) {
    const metric = routeValue(route, mode);
    const modeKey = `scout.mode${mode[0].toUpperCase()}${mode.slice(1)}`;
    const modeLabel = t(modeKey);
    if (!route.defeatable) {
      return `<article class="scout-route-card${index === 0 ? ' top-route' : ''}">
        <div class="scout-route-rank">${index + 1}</div><div class="scout-route-content">
          <div class="scout-route-heading">${routeEmblem()}<strong>${escapeHtml(route.title)}</strong><span>${escapeHtml(regionDisplayName(route.region))} · ${escapeHtml(t('scout.levelShort', { level: formatInt(route.level) }))}</span></div>
          <div class="scout-route-metrics"><span>${escapeHtml(t('scout.unbeatable'))}</span></div>
        </div></article>`;
    }
    const primary = mode === 'shiny' || mode === 'shards'
      ? formatEtaFromPerHour(metric)
      : `${formatCompact(metric)} ${modeLabel}/h`;
    const bounty = route.activeBounty ? `<span class="scout-bounty-chip">${escapeHtml(bountyBonusLabel(route.activeBounty.category))} ${'★'.repeat(route.activeBounty.stars)}</span>` : '';
    return `<article class="scout-route-card${index === 0 ? ' top-route' : ''}${!route.accessible ? ' locked-route' : ''}">
      <div class="scout-route-rank">${index + 1}</div><div class="scout-route-content">
        <div class="scout-route-heading">${routeEmblem()}<strong>${escapeHtml(route.title)}</strong><span>${escapeHtml(regionDisplayName(route.region))} · ${escapeHtml(t('scout.levelShort', { level: formatInt(route.level) }))}</span></div>
        <div class="scout-route-metrics"><span class="scout-route-primary">${escapeHtml(primary)}</span>
          <span>${escapeHtml(t('scout.clearsRate', { val: formatSmallNumber(route.clearsPerHour) }))}</span>
          <span>${escapeHtml(t('scout.clearTime', { time: formatTtk(route.clearDurationSec) }))}</span>
          ${route.faintsPerHour > 0 ? `<span>${escapeHtml(t('scout.faintsRate', { val: formatSmallNumber(route.faintsPerHour) }))}</span>` : ''}${bounty}</div>
      </div></article>`;
  }

  function renderScoutRoutes(response) {
    const report = response.report;
    const routes = Array.isArray(report?.routes) ? report.routes : [];
    const top = routes[0];
    if (!top) return `<div class="scout-empty"><h3>${escapeHtml(t('scout.emptyNoRoutes'))}</h3></div>`;
    const shown = routes.slice(0, scoutUi.visibleRows);
    const mainMetric = routeValue(top, scoutUi.mode);
    const metricText = scoutUi.mode === 'shiny' || scoutUi.mode === 'shards'
      ? formatEtaFromPerHour(mainMetric)
      : `${formatCompact(mainMetric)} ${t(`scout.mode${scoutUi.mode[0].toUpperCase()}${scoutUi.mode.slice(1)}`)}/h`;
    const routeCards = shown.map((route, index) => renderRouteCard(route, index, scoutUi.mode)).join('');
    const remaining = routes.length - shown.length;
    return `<article class="scout-featured-card"><div class="scout-featured-ribbon">${escapeHtml(t('scout.bestRouteRibbon'))}</div>
      <div class="scout-featured-heading">${routeEmblem(true)}<div><div class="scout-featured-route-title">${escapeHtml(top.title)}</div><div class="scout-featured-meta">${escapeHtml(regionDisplayName(top.region))} · ${escapeHtml(t('scout.levelShort', { level: formatInt(top.level) }))}</div></div></div>
      <strong>${escapeHtml(metricText)}</strong><div class="scout-featured-sub">${escapeHtml(t('scout.clearsRate', { val: formatSmallNumber(top.clearsPerHour) }))} · ${escapeHtml(t('scout.partnerXpRate', { val: formatCompact(top.partnerXpPerHour) }))}</div></article>
      <div class="scout-route-list">${routeCards}</div>
      ${remaining > 0 ? `<button class="scout-show-more" id="scout-show-more" type="button">${escapeHtml(t('scout.showMore', { count: formatInt(remaining) }))}</button>` : ''}
      <p class="scout-footer-note">${escapeHtml(t('scout.footerSummary', { shown: formatInt(shown.length), total: formatInt(routes.length), ms: formatInt(report.computeTimeMs), level: formatInt(response.trainerLevel || 0) }))}<br>${escapeHtml(report.hasAoeDisc ? t('scout.footerAoeNote') : (report.autoPotion ? t('scout.footerPotionNote') : t('scout.footerStandardNote')))}</p>`;
  }

  function renderBountyBoard(response) {
    const slots = Array.isArray(response.bountyBoard?.slots) ? response.bountyBoard.slots : [];
    return slots.map((slot, index) => {
      const title = t('bounty.slotTitle', { num: index + 1 });
      if (slot.isLocked) return `<article class="bounty-slot-card"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(t('bounty.slotLocked'))}</p></article>`;
      if (!slot.hasRoll) return `<article class="bounty-slot-card"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(t('bounty.slotUnrolled'))}</p></article>`;
      const baseline = slot.benchmarkRoute ? `${slot.benchmarkRoute.title} · ${formatCompact(slot.benchmarkScore)}/h` : t('bounty.benchmarkNone');
      const candidates = slot.candidates.map((candidate) => {
        const status = !candidate.accessible ? t('bounty.candidateLocked', { level: candidate.zone?.level ?? '?' }) : t('bounty.candidateNever');
        return `<div class="bounty-candidate${candidate.outperformsBenchmark ? ' outperforms' : ''}${!candidate.accessible ? ' locked' : ''}">
          <div><strong>${escapeHtml(candidate.name)}</strong><small>${escapeHtml(candidate.zone?.title || status)}</small></div>
          <div class="bounty-candidate-score"><span>${escapeHtml(formatCompact(candidate.score))}/h</span>${candidate.isSelected ? `<em>${escapeHtml(t('bounty.selectedTag'))}</em>` : ''}</div></div>`;
      }).join('');
      const paths = slot.upgradePaths.map((path) => `${bountyBonusLabel(path.category)} ${'★'.repeat(path.stars)}`).join(' · ');
      return `<article class="bounty-slot-card"><div class="bounty-card-heading"><h3>${escapeHtml(title)}</h3><span>${escapeHtml(bountyBonusLabel(slot.category))} ${'★'.repeat(slot.stars)}${slot.bonusAmount ? ` +${escapeHtml(String(slot.bonusAmount))}` : ''}</span></div>
        <p class="bounty-benchmark"><b>${escapeHtml(t('bounty.benchmarkLabel'))}:</b> ${escapeHtml(baseline)}</p><div class="bounty-candidates">${candidates}</div>
        <p class="bounty-upgrades">${escapeHtml(paths ? t('bounty.upgradePaths', { paths }) : t('bounty.noUpgradePaths'))}</p></article>`;
    }).join('');
  }

  function renderScoutResults() {
    const body = document.getElementById('scout-results-body');
    if (!body) return;
    // State pushes arrive several times per second; only rebuild the (large) results list
    // when something that affects its contents actually changed.
    const renderKey = [
      currentLocale,
      scoutUi.slotId,
      scoutUi.mode,
      scoutUi.visibleRows,
      scoutUi.loading && !scoutUi.result,
      scoutUi.result ? '' : (appState?.slots?.[scoutUi.slotId]?.status || ''),
    ].join('|');
    if (
      scoutUi.renderedResult === scoutUi.result &&
      scoutUi.renderedKey === renderKey &&
      body.firstElementChild
    ) {
      return;
    }
    scoutUi.renderedResult = scoutUi.result;
    scoutUi.renderedKey = renderKey;
    const awaitingBountyBoard = scoutUi.mode === 'bounties' && scoutUi.result?.ready && !scoutUi.result.bountyBoard;
    if ((scoutUi.loading && !scoutUi.result) || awaitingBountyBoard) {
      renderScoutPartnerDetails(null);
      body.innerHTML = '<div class="scout-empty"><div class="spinner" aria-hidden="true"></div></div>';
      return;
    }
    const response = scoutUi.result;
    const slot = appState?.slots?.[scoutUi.slotId];
    if (!response?.ready) {
      renderScoutPartnerDetails(null);
      const reason = response?.reason || (slot?.status === 'hibernated' ? 'not-started' : 'waiting-game');
      const emptyStates = { 'not-started': ['scout.emptyHibernatedTitle', 'scout.emptyHibernatedDesc'], 'waiting-game': ['scout.emptyWaitingTitle', 'scout.emptyWaitingDesc'], 'catalog-loading': ['scout.emptyCatalogTitle', 'scout.emptyCatalogDesc'], 'no-pokemon': ['scout.emptyNoPartnerTitle', 'scout.emptyNoPartnerDesc'] };
      const [titleKey, descriptionKey] = emptyStates[reason] || ['error.requestFailed', ''];
      const action = reason === 'not-started'
        ? `<button class="compact-btn primary-btn" type="button" data-slot-action="start" data-slot-id="${scoutUi.slotId}">${escapeHtml(t('topbar.start'))} — ${escapeHtml(slotDisplayName(scoutUi.slotId))}</button>`
        : reason === 'error' ? `<button class="compact-btn secondary" type="button" id="scout-retry-btn">${escapeHtml(t('scout.refresh'))}</button>` : '';
      body.innerHTML = `<div class="scout-empty">${stationGlyph('route')}<h3>${escapeHtml(t(titleKey))}</h3>${descriptionKey ? `<p>${escapeHtml(t(descriptionKey))}</p>` : ''}${reason === 'error' && response?.error ? `<p>${escapeHtml(response.error)}</p>` : ''}${action}</div>`;
      return;
    }
    renderScoutPartnerDetails(response.report);
    body.innerHTML = scoutUi.mode === 'bounties' ? renderBountyBoard(response) : renderScoutRoutes(response);
  }

  async function runScoutCalculation() {
    if (!scoutUi.open) return;
    clearTimeout(scoutUi.catalogRetryTimer);
    const sequence = ++scoutUi.reqSeq;
    if (!hasCurrentScoutPokemonList(scoutUi.slotId)) {
      scoutUi.loading = true;
      ensureScoutPokemonList(scoutUi.slotId);
      renderScoutResults();
      return;
    }
    scoutUi.loading = true;
    if (!scoutUi.result) renderScoutResults();
    try {
      const response = await client.evaluateScout({
        slotId: scoutUi.slotId, partnerId: scoutUi.pokemonId || undefined,
        rankingMode: ['xp', 'gold', 'shiny', 'shards'].includes(scoutUi.mode) ? scoutUi.mode : 'xp',
        accessibleOnly: scoutUi.unlockedOnly, region: scoutUi.mode === 'bounties' ? '' : scoutUi.region,
        // The Bounty Board roughly doubles the cost; only compute it when it is shown.
        includeBountyBoard: scoutUi.mode === 'bounties',
      });
      if (sequence !== scoutUi.reqSeq || !hasCurrentScoutPokemonList(scoutUi.slotId) || response?.reason === 'superseded') return;
      scoutUi.loading = false;
      scoutUi.result = response;
      renderScoutHeaderAndControls();
      renderScoutResults();
      if (!response?.ready && response?.reason === 'catalog-loading' && !document.hidden) {
        scoutUi.catalogRetryTimer = setTimeout(() => {
          if (scoutUi.open && !document.hidden) runScoutCalculation();
        }, 1200);
      }
    } catch (error) {
      if (sequence !== scoutUi.reqSeq) return;
      scoutUi.loading = false;
      scoutUi.result = { ready: false, reason: 'error', error: error?.message || t('error.requestFailed') };
      renderScoutResults();
    }
  }

  function scheduleScoutRefresh(immediate = false) {
    if (!scoutUi.open) return;
    clearTimeout(scoutUi.debounceTimer);
    if (immediate) {
      scoutUi.lastAutoSignature = computeScoutAutoSignature();
      runScoutCalculation();
      return;
    }
    scoutUi.debounceTimer = setTimeout(() => {
      scoutUi.lastAutoSignature = computeScoutAutoSignature();
      runScoutCalculation();
    }, 140);
  }

  function cancelScoutRefresh() {
    scoutUi.reqSeq++;
    clearTimeout(scoutUi.debounceTimer);
    clearTimeout(scoutUi.catalogRetryTimer);
  }

  function selectScoutSlot(slotId) {
    if (!ACCOUNT_IDS.includes(slotId) || scoutUi.slotId === slotId) return false;
    cancelScoutRefresh();
    scoutUi.slotId = slotId;
    scoutUi.pokemonId = scoutUi.partnerIds[slotId] || '';
    scoutUi.visibleRows = ROWS_PER_PAGE;
    scoutUi.result = null;
    return true;
  }

  function toggleScoutDrawer(forceOpen, targetSlotId) {
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !scoutUi.open;
    if (targetSlotId && ACCOUNT_IDS.includes(targetSlotId)) {
      selectScoutSlot(targetSlotId);
    } else if (nextOpen && !scoutUi.open && !scoutUi.pinned) {
      const candidate = ACCOUNT_IDS.includes(appState?.viewMode) ? appState.viewMode : (appState?.activeSlot || 'main');
      selectScoutSlot(candidate);
    }
    scoutUi.open = nextOpen;
    renderTopbar(); renderScoutHeaderAndControls(); scheduleViewportBoundsSync(true);
    if (scoutUi.open) {
      if (hasCurrentScoutPokemonList(scoutUi.slotId)) scheduleScoutRefresh(true);
      else {
        scoutUi.loading = true;
        renderScoutResults();
        ensureScoutPokemonList(scoutUi.slotId);
      }
    }
    else cancelScoutRefresh();
    if (nextOpen) document.getElementById('scout-close')?.focus({ preventScroll: true });
    else document.getElementById('toggle-scout-drawer')?.focus({ preventScroll: true });
  }
  // ---- Stream Farm --------------------------------------------------------------------------
  function platformLabel(platform) {
    return t(platform === 'kick' ? 'streams.platformKick' : 'streams.platformTwitch');
  }

  function bonusLabel(type) {
    return t(`streams.bonus.${type}`);
  }

  function formatDurationShort(ms) {
    const value = Math.max(0, Number(ms) || 0);
    if (value < 60_000) return t('time.seconds', { value: formatInt(Math.ceil(value / 1000)) });
    return formatElapsed(value);
  }

  function formatClock(timestamp) {
    try {
      return new Date(timestamp).toLocaleTimeString(currentLocale, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function streamFailureText(detail) {
    if (!detail) return '';
    const key = `streams.fail.${detail}`;
    const text = t(key);
    return text === key ? String(detail) : text;
  }

  function streamFallbackReasonText(reason) {
    if (!reason) return '';
    const key = `streams.fallbackReason.${reason}`;
    const text = t(key);
    return text === key ? String(reason) : text;
  }

  const POPUP_TYPE_SLUGS = new Set([
    'security-challenge',
    'cookie-consent',
    'welcome',
    'unknown',
    'popup-action-required',
  ]);

  function streamPopupDescription(blockingPopup, lastFailure = null) {
    if (!blockingPopup) return '';
    let channel = '';
    let rawDesc = '';
    let rawType = '';
    if (typeof blockingPopup === 'object') {
      channel = typeof blockingPopup.channel === 'string' ? blockingPopup.channel.trim() : '';
      rawDesc = typeof blockingPopup.description === 'string' ? blockingPopup.description.trim() : '';
      rawType = typeof blockingPopup.type === 'string' ? blockingPopup.type.trim() : '';
    } else if (typeof blockingPopup === 'string') {
      const value = blockingPopup.trim();
      const failureDesc = lastFailure?.detail === 'popup-action-required' && typeof lastFailure.popupDescription === 'string'
        ? lastFailure.popupDescription.trim()
        : '';
      if (failureDesc && !POPUP_TYPE_SLUGS.has(failureDesc.toLowerCase())) {
        rawDesc = failureDesc;
      } else if (POPUP_TYPE_SLUGS.has(value.toLowerCase())) {
        rawType = value;
      } else {
        rawDesc = value;
      }
    }
    const lowerDesc = rawDesc.toLowerCase();
    let label = '';
    if (rawDesc && !POPUP_TYPE_SLUGS.has(lowerDesc)) {
      label = rawDesc;
    } else {
      const code = (rawType || lowerDesc).toLowerCase();
      label = code === 'security-challenge'
        ? t('streams.fallbackReason.challenge')
        : streamFailureText('popup-action-required');
    }
    if (channel && !label.toLowerCase().startsWith(channel.toLowerCase())) {
      return `${channel} · ${label}`;
    }
    return label;
  }

  function streamStatusClass(status) {
    if (status === 'watching') return 'running';
    if (status === 'loading' || status === 'stalled' || status === 'waiting-game') return 'loading';
    if (status === 'signed-out' || status === 'not-linked' || status === 'wrong-game' || status === 'crashed' || status === 'error') return 'failed';
    return '';
  }

  function streamLogText(entry) {
    const params = entry.params || {};
    const stopKey = params.reason ? `streams.stopReason.${params.reason}` : '';
    const stopText = stopKey ? t(stopKey) : '';
    const rawDescription = typeof params.description === 'string' ? params.description.trim() : '';
    const values = {
      ...params,
      bonus: params.type ? bonusLabel(params.type) : (params.bonus || ''),
      channel: params.channel || params.login || '',
      cost: params.cost != null ? formatInt(params.cost) : '',
      description: streamPopupDescription(rawDescription || params.popupType || 'popup-action-required'),
      minutes: params.retryMinutes != null ? formatInt(params.retryMinutes) : '',
      reason: streamFailureText(params.detail),
      reasonText: stopKey ? (stopText === stopKey ? String(params.reason) : stopText) : '',
      fallbackReason: streamFallbackReasonText(params.reason || params.fallbackReason),
    };
    const key = `streams.log.${entry.code}`;
    const text = t(key, values);
    return text === key ? entry.code : text;
  }

  function renderStreamOptionsBody(slotId, platform, prefs) {
    const enabledBonuses = prefs.bonuses || [];
    const order = [...enabledBonuses, ...STREAM_BONUS_TYPES.filter((type) => !enabledBonuses.includes(type))];
    const attrs = `data-slot-id="${slotId}" data-platform="${platform}"`;
    const bonusRows = order.map((type, index) => {
      const label = bonusLabel(type);
      return `<li class="stream-bonus-row" data-bonus-row="${type}">
        <label class="scout-check"><input type="checkbox" data-stream-bonus="${type}" ${attrs}${enabledBonuses.includes(type) ? ' checked' : ''}><span>${escapeHtml(label)}</span></label>
        <button class="icon-btn" type="button" data-stream-action="bonus-up" data-bonus="${type}" ${attrs} title="${escapeHtml(t('streams.moveUp', { bonus: label }))}" aria-label="${escapeHtml(t('streams.moveUp', { bonus: label }))}"${index === 0 ? ' disabled' : ''}>${stationGlyph('up')}</button>
      </li>`;
    }).join('');
    const number = (option, value, min, max) => `<input type="number" inputmode="numeric" min="${min}" max="${max}" step="1" value="${escapeHtml(value)}" data-stream-option="${option}" ${attrs}>`;
    const concurrencyCap = Number.isFinite(Number(prefs.concurrencyCap)) ? Number(prefs.concurrencyCap) : 2;
    const concurrencyChoices = [1, 2, 3, 4, 6, 8, 12, 24, 0];
    if (!concurrencyChoices.includes(concurrencyCap)) {
      concurrencyChoices.splice(concurrencyChoices.length - 1, 0, concurrencyCap);
    }
    return `<label class="check-row"><span class="option-copy"><strong>${escapeHtml(t('streams.autoRedeem'))}</strong><small>${escapeHtml(t('streams.autoRedeemHint'))}</small></span><input class="switch" type="checkbox" data-stream-option="autoRedeem" ${attrs}${prefs.autoRedeem ? ' checked' : ''}></label>
      <div class="stream-option-grid">
        <div class="field-label"><span>${escapeHtml(t('streams.bonusOrder'))}</span><ol class="stream-bonus-order">${bonusRows}</ol></div>
        <div class="stream-option-fields">
          <label class="field-label"><span>${escapeHtml(t('streams.redeemMode'))}</span><select data-stream-option="redeemMode" ${attrs}>
            ${['keep-active', 'stack'].map((mode) => `<option value="${mode}"${prefs.redeemMode === mode ? ' selected' : ''}>${escapeHtml(t(`streams.mode.${mode}`))}</option>`).join('')}
          </select></label>
          <label class="field-label"${prefs.redeemMode === 'stack' ? ' hidden' : ''}><span>${escapeHtml(t('streams.topUpMinutes'))}</span>${number('topUpMinutes', prefs.topUpMinutes, 1, 240)}</label>
          <label class="field-label"${prefs.redeemMode === 'stack' ? '' : ' hidden'}><span>${escapeHtml(t('streams.maxStackHours'))}</span>${number('maxStackHours', prefs.maxStackHours, 1, 168)}</label>
          <label class="field-label"><span>${escapeHtml(t('streams.reservePoints'))}</span>${number('reservePoints', prefs.reservePoints, 0, 10000000)}</label>
          <label class="field-label"><span>${escapeHtml(t('streams.concurrencyCap'))}</span><select data-stream-option="concurrencyCap" ${attrs}>
            ${concurrencyChoices.map((count) => `<option value="${count}"${concurrencyCap === count ? ' selected' : ''}>${escapeHtml(count ? formatInt(count) : t('streams.maxStreamsAll'))}</option>`).join('')}
          </select><small class="field-hint">${escapeHtml(t('streams.concurrencyCapHint'))}</small></label>
          <label class="field-label"><span>${escapeHtml(t('streams.maxStreams'))}</span><select data-stream-option="maxStreams" ${attrs}>
            ${[0, 1, 2, 3, 4, 6, 8, 12, 16, 24].map((count) => `<option value="${count}"${prefs.maxStreams === count ? ' selected' : ''}>${escapeHtml(count ? formatInt(count) : t('streams.maxStreamsAll'))}</option>`).join('')}
          </select><small class="field-hint">${escapeHtml(t('streams.maxStreamsHint'))}</small></label>
        </div>
      </div>
      <label class="scout-check stream-save-priority"><input type="checkbox" data-stream-option="saveForPriority" ${attrs}${prefs.saveForPriority ? ' checked' : ''}><span>${escapeHtml(t('streams.saveForPriority'))}</span></label>
      <label class="field-label"><span>${escapeHtml(t('streams.preferredChannels'))}</span><input type="text" spellcheck="false" value="${escapeHtml((prefs.preferredChannels || []).join(', '))}" data-stream-option="preferredChannels" ${attrs}><small class="field-hint">${escapeHtml(t('streams.preferredHint'))}</small></label>`;
  }

  function ensureStreamAccountCard(host, slotId) {
    let ref = streamUi.cards.get(slotId);
    if (ref && ref.card.parentNode === host) return ref;
    const card = document.createElement('article');
    card.className = 'stream-account';
    card.dataset.cardSlot = slotId;
    card.dataset.streamCard = slotId;
    const platformsHtml = STREAM_PLATFORMS.map((platform) => {
      const key = `${slotId}:${platform}`;
      const attrs = `data-slot-id="${slotId}" data-platform="${platform}"`;
      const redeemButtons = STREAM_BONUS_TYPES.map((type) => (
        `<button class="compact-btn" type="button" data-stream-action="redeem" data-bonus="${type}" ${attrs} hidden></button>`
      )).join('');
      return `<section class="stream-platform" data-stream-platform="${platform}">
        <header class="stream-platform-head">
          <h4>${stationGlyph(platform)}<span></span></h4>
          <span class="stream-mode-pill" hidden></span>
          <span class="status-badge"><span class="status-dot" aria-hidden="true"></span><span class="status-text"></span></span>
          <label class="stream-enable"><span class="sr-only"></span><input class="switch" type="checkbox" data-stream-option="enabled" ${attrs}></label>
        </header>
        <div class="stream-platform-telemetry"></div>
        <div class="stream-actions">
          <button class="compact-btn" type="button" data-stream-action="viewer" ${attrs}>${stationGlyph('open')}<span></span></button>
          <button class="icon-btn" type="button" data-stream-action="reload" ${attrs} hidden>${stationGlyph('reload')}</button>
          <span class="stream-actions-spacer"></span>
          ${redeemButtons}
        </div>
        <label class="check-row stream-lite-row">
          <span class="option-copy"><strong class="stream-lite-title"></strong><small class="stream-lite-hint"></small></span>
          <input class="switch" type="checkbox" data-stream-option="liteMode" ${attrs}>
        </label>
        <details class="stream-options" data-stream-options="${key}"${streamUi.openOptions.has(key) ? ' open' : ''}>
          <summary class="session-summary-heading"><strong></strong>${stationGlyph('chevron')}</summary>
          <div class="stream-options-body" data-stream-form="${key}"></div>
        </details>
      </section>`;
    }).join('');
    card.innerHTML = `<div class="account-identity">
        <span class="portrait">${slotIconHtml(slotId)}</span>
        <div class="account-name"><span class="micro"></span><h3></h3></div>
        <span class="status-badge"><span class="status-dot" aria-hidden="true"></span><span class="status-text"></span></span>
      </div>
      <div class="stream-platforms">${platformsHtml}</div>`;
    host.append(card);

    const platforms = {};
    for (const platform of STREAM_PLATFORMS) {
      const sec = card.querySelector(`[data-stream-platform="${platform}"]`);
      const redeemBtns = {};
      for (const type of STREAM_BONUS_TYPES) {
        redeemBtns[type] = sec.querySelector(`[data-stream-action="redeem"][data-bonus="${type}"]`);
      }
      platforms[platform] = {
        section: sec,
        titleEl: sec.querySelector('.stream-platform-head h4 > span:last-child'),
        modePillEl: sec.querySelector('.stream-mode-pill'),
        badgeEl: sec.querySelector('.status-badge'),
        dotEl: sec.querySelector('.status-badge .status-dot'),
        statusTextEl: sec.querySelector('.status-text'),
        enableLabel: sec.querySelector('.stream-enable'),
        enableSrText: sec.querySelector('.stream-enable .sr-only'),
        enableInput: sec.querySelector('[data-stream-option="enabled"]'),
        telemetryEl: sec.querySelector('.stream-platform-telemetry'),
        viewerBtn: sec.querySelector('[data-stream-action="viewer"]'),
        viewerLabelEl: sec.querySelector('[data-stream-action="viewer"] > span:last-child'),
        reloadBtn: sec.querySelector('[data-stream-action="reload"]'),
        redeemBtns,
        liteTitleEl: sec.querySelector('.stream-lite-title'),
        liteHintEl: sec.querySelector('.stream-lite-hint'),
        liteInput: sec.querySelector('[data-stream-option="liteMode"]'),
        optionsDetails: sec.querySelector('.stream-options'),
        optionsSummaryEl: sec.querySelector('.stream-options summary strong'),
        optionsBodyEl: sec.querySelector('.stream-options-body'),
        telemetryHtml: null,
        optionsSig: null,
      };
    }

    ref = {
      card,
      roleEl: card.querySelector('.account-identity .micro'),
      nameEl: card.querySelector('.account-identity h3'),
      badgeEl: card.querySelector('.account-identity .status-badge'),
      dotEl: card.querySelector('.account-identity .status-dot'),
      statusTextEl: card.querySelector('.account-identity .status-text'),
      platforms,
    };
    streamUi.cards.set(slotId, ref);
    return ref;
  }

  function buildStreamTelemetryHtml(platform, data) {
    const now = Date.now();
    const prefs = data.prefs || {};
    const status = data.status || 'disabled';
    const linkLine = data.linked
      ? t('streams.linkedAs', { login: data.login || '—' })
      : !data.gameConnected
        ? t('streams.gameOffline')
        : data.available ? t('streams.notLinked') : t('streams.unavailable');

    const rewards = new Map((data.rewards || []).map((reward) => [reward.type, reward]));
    const bonusChips = STREAM_BONUS_TYPES.filter((type) => rewards.has(type) || Number(data.bonusUntil?.[type]) > now).map((type) => {
      const until = Number(data.bonusUntil?.[type]) || 0;
      const active = until > now;
      const reward = rewards.get(type);
      const label = `${bonusLabel(type)} +${formatInt(data.pct || 0)}%`;
      return `<div class="stream-bonus${active ? ' active' : ''}">
        <strong>${escapeHtml(label)}</strong>
        <span>${escapeHtml(active ? t('streams.bonusActive', { time: formatDurationShort(until - now) }) : t('streams.bonusOff'))}</span>
        ${reward ? `<small>${escapeHtml(t('streams.bonusCost', { cost: formatInt(reward.cost), minutes: formatInt(data.minutes || 60) }))}</small>` : ''}
      </div>`;
    }).join('');

    const streams = data.streams || [];
    const streamRows = streams.map((stream) => {
      const quality = stream.quality?.height
        ? t('streams.quality', { height: stream.quality.height })
        : stream.rendition?.height
          ? t('streams.quality', { height: stream.rendition.height })
          : stream.mode === 'lite'
            ? t('streams.liteTag')
            : '—';
      const balance = stream.balance != null ? t('streams.balance', { points: formatInt(stream.balance) }) : t('streams.balanceUnknown');
      const meta = [
        quality,
        stream.ptsPerHour != null ? t('streams.ratePerHour', { rate: formatInt(stream.ptsPerHour) }) : '',
        stream.earned ? t('streams.earned', { points: formatInt(stream.earned) }) : '',
        stream.chests ? t('streams.chests', { count: formatInt(stream.chests) }) : '',
        stream.watchingSince ? t('streams.watchingSince', { time: formatDurationShort(now - stream.watchingSince) }) : '',
      ].filter(Boolean).join(' · ');
      const countedBadge = stream.counted === true
        ? `<span class="stream-counted-badge counted">${escapeHtml(t('streams.counted'))}</span>`
        : stream.counted === false
          ? `<span class="stream-counted-badge uncounted" title="${escapeHtml(t('streams.notCountedHint'))}">${escapeHtml(t('streams.notCounted'))}</span>`
          : '';
      const cheapest = STREAM_BONUS_TYPES
        .map((type) => ({ type, count: stream.affordable?.[type] || 0 }))
        .filter((entry) => entry.count > 0 && (prefs.bonuses || []).includes(entry.type))[0];
      const streamStatusKey = `streams.status.${stream.status}`;
      const streamStatusText = t(streamStatusKey);
      return `<li class="stream-row">
        <span class="status-dot ${streamStatusClass(stream.status)}" aria-hidden="true"></span>
        <div class="stream-row-main">
          <div class="stream-row-head"><strong>${escapeHtml(stream.name || stream.login)}</strong>${countedBadge}</div>
          <small>${escapeHtml(`${streamStatusText !== streamStatusKey ? streamStatusText : stream.status} · ${meta}`)}</small>
          ${cheapest ? `<small class="stream-affordable">${escapeHtml(t('streams.affordable', { count: formatInt(cheapest.count), bonus: bonusLabel(cheapest.type) }))}</small>` : ''}
        </div>
        <span class="stream-balance">${escapeHtml(balance)}</span>
      </li>`;
    }).join('');

    const liveCount = (data.liveChannels || []).length;
    const liveChips = data.linked && liveCount
      ? `<div class="stream-live-list" aria-label="${escapeHtml(t('streams.liveList'))}">${(data.liveChannels || []).map((channel) => (
        `<span class="stream-live-chip${channel.watched ? ' watched' : ''}" title="${escapeHtml(t(channel.watched ? 'streams.chipWatched' : 'streams.chipWaiting', { viewers: formatInt(channel.viewers) }))}"><span class="status-dot ${channel.watched ? 'running' : ''}" aria-hidden="true"></span>${escapeHtml(channel.name || channel.login)}</span>`
      )).join('')}</div>`
      : '';
    const emptyText = prefs.enabled
      ? (status === 'no-live' || status === 'waiting-game' ? t(`streams.status.${status}`) : t('streams.noStreams'))
      : '';
    const notes = [];
    if (prefs.mode === 'lite') {
      notes.push(`<p class="stream-note">${escapeHtml(t('streams.liteTosNotice'))}</p>`);
      if (prefs.concurrencyCap > 0) {
        notes.push(`<p class="stream-note">${escapeHtml(t('streams.concurrencyCapInfo', { cap: formatInt(prefs.concurrencyCap) }))}</p>`);
      }
    }
    if (data.fallbackReason) {
      notes.push(`<p class="stream-note warn">${escapeHtml(t('streams.liteFallbackNote', { reason: streamFallbackReasonText(data.fallbackReason) }))}</p>`);
    }
    if (data.brokerBusy) {
      notes.push(`<p class="stream-note">${escapeHtml(t('streams.brokerActive'))}</p>`);
    }
    if (data.limited) {
      notes.push(`<p class="stream-note warn">${escapeHtml(t('streams.limited', { watching: formatInt(streams.length), live: formatInt(data.wanted || liveCount) }))}</p>`);
    }
    if (data.pending) notes.push(`<p class="stream-note">${escapeHtml(t('streams.pending', { bonus: bonusLabel(data.pending.type), channel: data.pending.channel }))}</p>`);
    if (data.blockingPopup) {
      notes.push(`<p class="stream-note warn" data-stream-popup-blocked>${escapeHtml(t('streams.popupBlocked', { description: streamPopupDescription(data.blockingPopup, data.lastFailure) }))}</p>`);
    }
    if (data.blockedUntil) {
      notes.push(`<p class="stream-note warn">${escapeHtml(t('streams.blocked', { time: formatClock(data.blockedUntil), reason: streamFailureText(data.lastFailure?.detail) }))}</p>`);
    }

    return `<p class="stream-link${data.linked ? ' linked' : ''}">${escapeHtml(linkLine)}${data.linked && data.gameConnected ? ` · ${escapeHtml(t('streams.liveChannels', { count: formatInt(liveCount) }))}` : ''}</p>
      ${bonusChips ? `<div class="stream-bonuses">${bonusChips}</div>` : ''}
      ${liveChips}
      ${streamRows ? `<ul class="stream-rows">${streamRows}</ul>` : (emptyText ? `<p class="stream-empty">${escapeHtml(emptyText)}</p>` : '')}
      ${notes.join('')}`;
  }

  function updateStreamPlatform(slotId, platform, pRef, data) {
    const key = `${slotId}:${platform}`;
    const prefs = data.prefs || {};
    const status = data.status || 'disabled';
    const statusClass = streamStatusClass(status);
    const streams = data.streams || [];
    const rewards = new Map((data.rewards || []).map((reward) => [reward.type, reward]));

    setElText(pRef.titleEl, platformLabel(platform));
    const isLiteActive = data.mode === 'lite';
    pRef.modePillEl.hidden = !isLiteActive;
    if (isLiteActive) setElText(pRef.modePillEl, t('streams.liteTag'));
    const badgeClass = `status-badge ${statusClass}`.trim();
    if (pRef.badgeEl.className !== badgeClass) pRef.badgeEl.className = badgeClass;
    const dotClass = `status-dot ${statusClass}`.trim();
    if (pRef.dotEl.className !== dotClass) pRef.dotEl.className = dotClass;
    setElText(pRef.statusTextEl, t(`streams.status.${status}`));

    setElTitle(pRef.enableLabel, t('streams.enable'));
    setElText(pRef.enableSrText, `${t('streams.enable')} · ${platformLabel(platform)}`);
    if (!streamUi.savingForms.has(key) && pRef.enableInput.checked !== Boolean(prefs.enabled)) {
      pRef.enableInput.checked = Boolean(prefs.enabled);
    }

    setElText(pRef.liteTitleEl, t('streams.liteMode'));
    setElText(pRef.liteHintEl, t('streams.liteModeHint'));
    const wantLite = prefs.mode === 'lite';
    if (!streamUi.savingForms.has(key) && pRef.liteInput.checked !== wantLite) {
      pRef.liteInput.checked = wantLite;
    }

    const telemetryHtml = buildStreamTelemetryHtml(platform, data);
    if (pRef.telemetryHtml !== telemetryHtml) {
      const prevRows = pRef.telemetryEl.querySelector('.stream-rows');
      const prevScroll = prevRows ? prevRows.scrollTop : 0;
      pRef.telemetryEl.innerHTML = telemetryHtml;
      pRef.telemetryHtml = telemetryHtml;
      if (prevScroll > 0) {
        const nextRows = pRef.telemetryEl.querySelector('.stream-rows');
        if (nextRows) nextRows.scrollTop = prevScroll;
      }
    }

    setElText(pRef.viewerLabelEl, t('streams.showStream'));
    pRef.reloadBtn.hidden = !(streams.length > 0 || Boolean(data.fallbackReason) || (prefs.enabled && prefs.mode === 'lite'));
    const reloadTitle = t('streams.reload');
    setElTitle(pRef.reloadBtn, reloadTitle);
    setElAttr(pRef.reloadBtn, 'aria-label', `${reloadTitle} · ${platformLabel(platform)}`);

    const busy = Boolean(data.busy || data.brokerBusy || data.pending);
    for (const type of STREAM_BONUS_TYPES) {
      const btn = pRef.redeemBtns[type];
      const hasReward = rewards.has(type);
      btn.hidden = !hasReward;
      if (hasReward) {
        setElText(btn, t('streams.redeem', { bonus: bonusLabel(type) }));
        btn.disabled = busy || !streams.length;
      }
    }

    setElText(pRef.optionsSummaryEl, t('streams.redeemOptions'));
    const shouldOpen = streamUi.openOptions.has(key);
    if (pRef.optionsDetails.open !== shouldOpen) pRef.optionsDetails.open = shouldOpen;

    const optionsSig = JSON.stringify([currentLocale, prefs]);
    const isEditing = pRef.optionsBodyEl.contains(document.activeElement) &&
      document.activeElement.matches('input[type="number"], input[type="text"], select');
    if (pRef.optionsSig !== optionsSig && !isEditing && !streamUi.savingForms.has(key)) {
      pRef.optionsBodyEl.innerHTML = renderStreamOptionsBody(slotId, platform, prefs);
      pRef.optionsSig = optionsSig;
    }
  }

  function renderStreamFarm() {
    const farm = appState?.streamFarm;
    const host = document.getElementById('stream-accounts');
    if (!farm || !host) return;

    let earned = 0;
    let chests = 0;
    let redemptions = 0;
    let watchMs = 0;
    for (const slotId of ACCOUNT_IDS) {
      for (const platform of STREAM_PLATFORMS) {
        const totals = farm.accounts?.[slotId]?.[platform]?.totals || {};
        earned += Number(totals.earned) || 0;
        chests += Number(totals.chests) || 0;
        redemptions += Number(totals.redemptions) || 0;
        watchMs += Number(totals.watchMs) || 0;
      }
    }
    setElText(document.getElementById('streams-summary-watching'), formatInt(farm.watching || 0));
    setElText(document.getElementById('streams-summary-watching-sub'), t('streams.summaryWatchingSub', {
      enabled: formatInt(farm.enabledCount || 0),
      open: formatInt(farm.openStreams || 0),
    }));
    setElText(document.getElementById('streams-summary-points'), formatCompact(earned));
    setElText(document.getElementById('streams-summary-points-sub'), t('streams.summaryPointsSub', {
      chests: formatInt(chests),
      hours: formatElapsed(watchMs),
    }));
    setElText(document.getElementById('streams-summary-redeemed'), formatInt(redemptions));
    setElText(document.getElementById('streams-summary-redeemed-sub'), t('streams.summaryRedeemedSub', {
      mb: formatInt(appState?.memory?.streamsMB || 0),
    }));
    const hideChat = document.getElementById('streams-hide-chat');
    if (hideChat && document.activeElement !== hideChat) hideChat.checked = farm.hideChat !== false;
    const totalLimit = document.getElementById('streams-max-total');
    if (totalLimit && document.activeElement !== totalLimit) {
      const value = String(farm.maxTotalStreams ?? 12);
      if (![...totalLimit.options].some((option) => option.value === value)) {
        totalLimit.add(new Option(value === '0' ? t('streams.maxTotalNoLimit') : formatInt(value), value));
      }
      if (totalLimit.value !== value) totalLimit.value = value;
    }

    for (const slotId of ACCOUNT_IDS) {
      const account = farm.accounts?.[slotId];
      if (!account) continue;
      const ref = ensureStreamAccountCard(host, slotId);
      const slot = appState.slots?.[slotId] || {};
      const status = slot.status || 'hibernated';
      setElText(ref.roleEl, slotId === 'main' ? t('account.roleMain') : t('account.roleFarm'));
      setElText(ref.nameEl, slotDisplayName(slotId));
      const badgeClass = `status-badge ${status}`;
      if (ref.badgeEl.className !== badgeClass) ref.badgeEl.className = badgeClass;
      const dotClass = `status-dot ${status}`;
      if (ref.dotEl.className !== dotClass) ref.dotEl.className = dotClass;
      setElText(ref.statusTextEl, statusLabel(status));

      for (const platform of STREAM_PLATFORMS) {
        updateStreamPlatform(slotId, platform, ref.platforms[platform], account[platform] || {});
      }
    }

    const logHost = document.getElementById('stream-log');
    if (logHost) {
      const entries = farm.log || [];
      const html = entries.length
        ? entries.map((entry) => `<li class="stream-log-entry ${entry.level === 'warn' ? 'warn' : ''}">
            <time>${escapeHtml(formatClock(entry.at))}</time>
            <span class="stream-log-who">${stationGlyph(entry.platform)}${escapeHtml(slotDisplayName(entry.slotId))}</span>
            <span>${escapeHtml(streamLogText(entry))}</span>
          </li>`).join('')
        : `<li class="stream-log-empty">${escapeHtml(t('streams.activityEmpty'))}</li>`;
      if (html !== streamUi.logHtml) {
        logHost.innerHTML = html;
        streamUi.logHtml = html;
      }
    }
  }

  function renderStreamViewerStage(gridSubbar, viewportStage) {
    const viewer = appState?.streamFarm?.viewer || appState?.streamSummary?.viewer;
    if (gridSubbar) {
      gridSubbar.hidden = false;
      const html = `<div class="grid-subbar-slots"><span class="grid-bar-label">${escapeHtml(viewer
        ? t('streams.viewerHint', { platform: platformLabel(viewer.platform), account: slotDisplayName(viewer.slotId) })
        : t('streams.noStreams'))}</span></div>
        <div class="grid-subbar-actions"><button class="grid-mini-btn" type="button" data-stream-action="close-viewer">${escapeHtml(t('streams.viewerBack'))}</button></div>`;
      if (html !== lastGridSubbarHtml) {
        gridSubbar.innerHTML = html;
        lastGridSubbarHtml = html;
      }
    }
    if (viewportStage) {
      viewportStage.classList.remove('grid-mode', 'layout-2x2', 'layout-focus', 'layout-1x2');
      const html = viewer && isBrowserPreview
        ? `<div class="stage-placeholder preview-stage"><div class="placeholder-card">
            ${slotIconHtml(viewer.slotId, 'placeholder-avatar')}
            <h3>${escapeHtml(`${platformLabel(viewer.platform)} · ${slotDisplayName(viewer.slotId)}`)}</h3>
            <p class="placeholder-status">${escapeHtml(t('station.previewGame'))}</p>
            <p>${escapeHtml(t('streams.viewerHint', { platform: platformLabel(viewer.platform), account: slotDisplayName(viewer.slotId) }))}</p>
          </div></div>`
        : '<div class="stage-placeholder active-behind"></div>';
      if (html !== lastViewportStageHtml) {
        viewportStage.innerHTML = html;
        lastViewportStageHtml = html;
      }
    }
  }

  function collectStreamOptions(slotId, platform) {
    const form = document.querySelector(`[data-stream-form="${slotId}:${platform}"]`);
    if (!form) return null;
    const value = (option) => form.querySelector(`[data-stream-option="${option}"]`);
    const bonuses = [...form.querySelectorAll('[data-bonus-row]')]
      .map((row) => row.dataset.bonusRow)
      .filter((type) => form.querySelector(`[data-stream-bonus="${type}"]`)?.checked);
    return {
      autoRedeem: Boolean(value('autoRedeem')?.checked),
      redeemMode: value('redeemMode')?.value,
      topUpMinutes: Number(value('topUpMinutes')?.value),
      maxStackHours: Number(value('maxStackHours')?.value),
      reservePoints: Number(value('reservePoints')?.value),
      concurrencyCap: Number(value('concurrencyCap')?.value),
      maxStreams: Number(value('maxStreams')?.value),
      saveForPriority: Boolean(value('saveForPriority')?.checked),
      preferredChannels: String(value('preferredChannels')?.value || '').split(/[\s,;]+/).filter(Boolean),
      bonuses,
    };
  }

  async function saveStreamOptions(slotId, platform, options, successMessage = null) {
    if (!client.setStreamFarmOptions) return;
    const key = `${slotId}:${platform}`;
    streamUi.savingForms.add(key);
    let reverted = false;
    try {
      const result = await client.setStreamFarmOptions(slotId, platform, options);
      if (result?.status === 'wrong-game') {
        reverted = true;
        showToast(t('automation.streamErrorWrongGame'), true);
      } else {
        if (result?.options) {
          const acct = appState?.streamFarm?.accounts?.[slotId]?.[platform];
          if (acct) acct.prefs = result.options;
          const summaryAcct = appState?.streamSummary?.accounts?.[slotId]?.[platform];
          if (summaryAcct) summaryAcct.enabled = Boolean(result.options.enabled);
        }
        if (successMessage) {
          showToast(successMessage);
        }
      }
    } catch (error) {
      reverted = true;
      showToast(error?.message || t('error.requestFailed'), true);
    } finally {
      streamUi.savingForms.delete(key);
      if (reverted || appState?.viewMode === 'streams' || appState?.viewMode === 'automation') {
        if (appState?.viewMode === 'streams') renderStreamFarm();
        else if (appState?.viewMode === 'automation') renderAutomationPanel();
      }
    }
  }

  async function setStreamFarmEnabled(slotId, platform, enabled) {
    await saveStreamOptions(slotId, platform, { enabled }, t(enabled ? 'automation.streamEnabled' : 'automation.streamDisabled', {
      platform: platformLabel(platform),
      account: slotDisplayName(slotId),
    }));
  }

  async function handleStreamAction(btn) {
    const action = btn.dataset.streamAction;
    const slotId = btn.dataset.slotId;
    const platform = btn.dataset.platform;
    try {
      if (action === 'close-viewer') {
        applyIncomingState(await client.closeStreamViewer());
        scheduleViewportBoundsSync(true);
        return;
      }
      if (!ACCOUNT_IDS.includes(slotId) || !STREAM_PLATFORMS.includes(platform)) return;
      if (action === 'viewer') {
        applyIncomingState(await client.openStreamViewer(slotId, platform));
        scheduleViewportBoundsSync(true);
      } else if (action === 'reload') {
        await client.reloadStreamFarm(slotId, platform);
        showToast(t('streams.reload'));
      } else if (action === 'redeem') {
        const type = btn.dataset.bonus;
        btn.disabled = true;
        try {
          const result = await client.redeemStreamBonus(slotId, platform, type);
          const status = result?.status || 'failed';
          const message = t(`streams.redeemResult.${status}`, {
            bonus: bonusLabel(type),
            reason: streamFailureText(result?.detail),
            balance: formatInt(result?.balance ?? 0),
            cost: formatInt(result?.cost ?? 0),
          });
          showToast(message, status !== 'sent');
        } finally {
          const acct = appState?.streamFarm?.accounts?.[slotId]?.[platform];
          btn.disabled = Boolean(acct?.busy || acct?.brokerBusy || acct?.pending || !(acct?.streams?.length));
        }
      } else if (action === 'bonus-up') {
        const row = btn.closest('[data-bonus-row]');
        const previous = row?.previousElementSibling;
        if (row && previous) {
          row.parentElement.insertBefore(row, previous);
          const options = collectStreamOptions(slotId, platform);
          if (options) await saveStreamOptions(slotId, platform, { bonuses: options.bonuses });
        }
      }
    } catch (error) {
      showToast(error?.message || t('error.requestFailed'), true);
    }
  }

  function handleStreamOptionChange(input) {
    const slotId = input.dataset.slotId;
    const platform = input.dataset.platform;
    if (!ACCOUNT_IDS.includes(slotId) || !STREAM_PLATFORMS.includes(platform)) return;
    if (input.dataset.streamOption === 'enabled') {
      void setStreamFarmEnabled(slotId, platform, input.checked);
      return;
    }
    if (input.dataset.streamOption === 'liteMode') {
      void saveStreamOptions(slotId, platform, { mode: input.checked ? 'lite' : 'browser' });
      return;
    }
    if (input.dataset.streamOption === 'redeemMode') {
      const form = input.closest('[data-stream-form]');
      const stack = input.value === 'stack';
      const topUp = form?.querySelector('[data-stream-option="topUpMinutes"]')?.closest('label');
      const maxStack = form?.querySelector('[data-stream-option="maxStackHours"]')?.closest('label');
      if (topUp) topUp.hidden = stack;
      if (maxStack) maxStack.hidden = !stack;
    }
    const options = collectStreamOptions(slotId, platform);
    if (options) void saveStreamOptions(slotId, platform, options);
  }

  // ---- Master Render & State Updates --------------------------------------------------------
  function syncEnvironmentVisuals() {
    if (!appState) return;
    const viewMode = appState.viewMode || 'dashboard';
    const cfg = appState.config || {};
    const activeTheme = (viewMode === 'settings' && settingsDirty)
      ? (document.getElementById('setting-theme')?.value || cfg.theme || 'lookout')
      : (cfg.theme || 'lookout');
    const activeMotion = (viewMode === 'settings' && settingsDirty)
      ? (document.getElementById('setting-motion-mode')?.value || cfg.motionMode || 'full')
      : (cfg.motionMode || 'full');

    motionCtrl?.syncTheme(activeTheme);
    motionCtrl?.syncMotion(activeMotion);
    motionCtrl?.syncPlatform(appState.platform || (isBrowserPreview ? 'preview' : 'win32'));
    motionCtrl?.syncStageActive(STAGE_VIEWS.has(viewMode));
    heroCtrl?.update();
  }

  function renderAll() {
    if (!appState) return;
    const viewMode = appState.viewMode || 'dashboard';
    renderTopbar();
    renderUpdateUi();
    if (viewMode === 'dashboard') renderDashboard();
    if (viewMode === 'settings') renderSettings();
    if (viewMode === 'streams') renderStreamFarm();
    renderStageAndPanels();
    renderAboutMetadata();
    syncEnvironmentVisuals();
    if (scoutUi.open) {
      const pokemonListReady = hasCurrentScoutPokemonList(scoutUi.slotId);
      if (!pokemonListReady) ensureScoutPokemonList(scoutUi.slotId);
      renderScoutHeaderAndControls();
      if (pokemonListReady) {
        const nextSig = computeScoutAutoSignature();
        if (nextSig !== scoutUi.lastAutoSignature) {
          scheduleScoutRefresh(false);
        } else {
          renderScoutResults();
        }
      } else {
        scoutUi.result = null;
        scoutUi.loading = true;
        renderScoutResults();
      }
    }
  }

  function applyIncomingState(nextState) {
    if (!nextState || typeof nextState !== 'object') return;
    if (nextState.config === undefined && appState?.config) {
      nextState = { ...nextState, config: appState.config };
    }
    if (nextState.update) {
      updateStatusState = nextState.update;
    }
    const prevView = appState?.viewMode;
    const scoutSlotBeforeUpdate = scoutUi.slotId;
    const activePokemonBeforeUpdate = appState?.slots?.[scoutSlotBeforeUpdate]?.activePokemon?.id;
    appState = nextState;

    if (ACCOUNT_IDS.includes(nextState.viewMode)) {
      gridFocusedSlot = nextState.viewMode;
      if (!scoutUi.pinned && nextState.viewMode !== prevView && scoutUi.slotId !== nextState.viewMode) {
        selectScoutSlot(nextState.viewMode);
      }
    }

    renderAll();
    const activePokemonAfterUpdate = appState.slots?.[scoutUi.slotId]?.activePokemon?.id;
    if (scoutSlotBeforeUpdate === scoutUi.slotId &&
        activePokemonBeforeUpdate !== activePokemonAfterUpdate &&
        !scoutUi.partnerIds[scoutUi.slotId]) {
      scheduleScoutRefresh(true);
    }
  }

  // ---- Actions & Event Wiring ---------------------------------------------------------------
  async function switchView(mode) {
    if (appState?.viewMode === 'settings' && mode !== 'settings' && settingsDirty) {
      revertUnsavedVisualPreview();
    }
    try {
      const nextState = await client.setViewMode(mode);
      applyIncomingState(nextState);
      scheduleViewportBoundsSync(true);
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function performSlotAction(slotId, action) {
    if (!ACCOUNT_IDS.includes(slotId)) return;
    try {
      const name = slotDisplayName(slotId);
      const nextState = await client.slotAction(slotId, action);
      applyIncomingState(nextState);
      scheduleViewportBoundsSync(true);
      if (action === 'start') showToast(t('toast.slotStarted', { name }));
      else if (action === 'hibernate') showToast(t('toast.slotHibernated', { name }));
      else if (action === 'reload') showToast(t('toast.slotReloaded', { name }));
      else if (action === 'clear-cache') showToast(t('toast.cacheCleared', { name }));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function startAllSlotsAction() {
    try {
      const nextState = await client.startAllSlots();
      applyIncomingState(nextState);
      scheduleViewportBoundsSync(true);
      showToast(t('toast.startedAll'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function hibernateFarmSlotsAction() {
    try {
      const nextState = await client.hibernateFarmSlots();
      applyIncomingState(nextState);
      scheduleViewportBoundsSync(true);
      showToast(t('toast.hibernatedFarms'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function setGridLayoutAction(payload) {
    try {
      const nextState = await client.setGridLayout?.(payload);
      if (nextState) applyIncomingState(nextState);
      scheduleViewportBoundsSync(true);
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function saveQuickConfig(partial, isTheme = false) {
    try {
      if (isTheme && partial.theme) {
        await Promise.resolve(client.setThemeOverlay?.(partial.theme)).catch(() => {});
      }
      const nextState = await client.saveConfig(partial);
      if ((nextState?.viewMode || appState?.viewMode) === 'settings' && settingsDirty) {
        const savedCfg = nextState?.config || partial;
        if (partial.theme !== undefined) {
          const themeSelect = document.getElementById('setting-theme');
          if (themeSelect && savedCfg.theme) themeSelect.value = savedCfg.theme;
        }
        if (partial.motionMode !== undefined) {
          const motionSelect = document.getElementById('setting-motion-mode');
          if (motionSelect && savedCfg.motionMode) motionSelect.value = savedCfg.motionMode;
        }
        if (partial.heroCycle !== undefined) {
          const heroCycleSelect = document.getElementById('setting-hero-cycle');
          if (heroCycleSelect && savedCfg.heroCycle) heroCycleSelect.value = savedCfg.heroCycle;
        }
      }
      lastSettingsSignature = '';
      applyIncomingState(nextState);
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function checkUpdatesAction() {
    if (isBrowserPreview) {
      showToast(t('station.desktopOnly'));
      return;
    }
    try {
      const u = await client.checkForUpdates?.();
      if (u) {
        updateStatusState = u;
        renderUpdateUi();
      }
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function saveSettingsForm(event) {
    if (event) event.preventDefault();
    const urlInput = document.getElementById('game-url');
    const rawUrl = (urlInput?.value || '').trim();
    try {
      const parsed = new URL(rawUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
    } catch {
      showToast(t('error.invalidUrl'), true);
      urlInput?.focus();
      return;
    }

    const existingAccounts = appState?.config?.accounts || [];
    const accounts = ACCOUNT_IDS.map((slotId, idx) => {
      const existing = existingAccounts.find((a) => a.id === slotId) || {};
      const inputEl = document.querySelector(`input[data-account-name="${slotId}"]`);
      const entered = (inputEl?.value || '').trim();
      const localizedDefault = slotId === 'main'
        ? t('account.defaultMain')
        : t('account.defaultFarm', { number: idx });
      const canonicalDefault = slotId === 'main' ? 'Main' : `Farm ${idx}`;
      const finalName = !entered || entered === localizedDefault ? canonicalDefault : entered;
      return {
        id: slotId,
        name: finalName,
        role: existing.role || (slotId === 'main' ? 'Main account' : `Farm account ${idx}`),
      };
    });

    const prevConfig = appState?.config || {};
    const performanceProfile = document.getElementById('setting-performance-profile')?.value ||
      (document.getElementById('low-ram-mode')?.checked === false ? 'performance' : 'balanced');
    const lowRamMode = performanceProfile !== 'performance';
    const unfocusedRaw = document.getElementById('setting-unfocused-fps')?.value;
    const unfocusedFpsCap = unfocusedRaw !== undefined ? Number(unfocusedRaw) : (prevConfig.unfocusedFpsCap ?? 5);
    const hardwareAcceleration = document.getElementById('setting-hardware-accel')?.checked !== false;
    const theme = document.getElementById('setting-theme')?.value || prevConfig.theme || 'lookout';
    const thresholdRaw = Number(document.getElementById('setting-ram-guard-threshold')?.value);
    const thresholdMB = Number.isFinite(thresholdRaw) ? Math.min(32768, Math.max(512, Math.round(thresholdRaw))) : 2500;

    const payload = {
      gameUrl: rawUrl,
      theme,
      motionMode: document.getElementById('setting-motion-mode')?.value || prevConfig.motionMode || 'full',
      heroCycle: document.getElementById('setting-hero-cycle')?.value || prevConfig.heroCycle || 'auto',
      performanceProfile,
      lowRamMode,
      unfocusedFpsCap,
      hardwareAcceleration,
      autoStartAll: Boolean(document.getElementById('auto-start-all')?.checked),
      muteFarmsByDefault: Boolean(document.getElementById('mute-farms-default')?.checked),
      farmFpsCap: Number(document.getElementById('farm-fps-cap')?.value) || 15,
      minimizeToTray: Boolean(document.getElementById('setting-minimize-to-tray')?.checked),
      closeToTray: Boolean(document.getElementById('setting-close-to-tray')?.checked),
      ramGuard: {
        enabled: Boolean(document.getElementById('setting-ram-guard-enabled')?.checked),
        thresholdMB,
        action: document.getElementById('setting-ram-guard-action')?.value || 'notify',
        cooldownSec: prevConfig.ramGuard?.cooldownSec ?? 300,
      },
      watchdog: {
        ...(prevConfig.watchdog || {}),
        enabled: Boolean(document.getElementById('setting-watchdog-enabled')?.checked),
      },
      notifications: {
        enabled: Boolean(document.getElementById('setting-notifications-enabled')?.checked),
        slotCrash: document.getElementById('setting-notif-slot-crash')?.checked !== false,
        popupBlocker: document.getElementById('setting-notif-popup-blocker')?.checked !== false,
        streamAlert: document.getElementById('setting-notif-stream-alert')?.checked !== false,
        restockWarning: document.getElementById('setting-notif-restock-warning')?.checked !== false,
        updateReady: document.getElementById('setting-notif-update-ready')?.checked !== false,
        shinyCatch: Boolean(document.getElementById('setting-notif-shiny-catch')?.checked),
      },
      accounts,
    };

    try {
      const hwChanged = prevConfig.hardwareAcceleration !== undefined && hardwareAcceleration !== prevConfig.hardwareAcceleration;
      await Promise.resolve(client.setThemeOverlay?.(theme)).catch(() => {});
      const nextState = await client.saveConfig(payload);
      // Only discard the edited form once the save succeeded; a rejected URL keeps the edits.
      setSettingsDirty(false);
      lastSettingsSignature = '';
      applyIncomingState(nextState);
      showToast(t(hwChanged ? 'toast.hardwareAccelRestart' : 'toast.settingsSaved'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function confirmResetSettings() {
    closeModalDialog(document.getElementById('reset-confirm-dialog'));
    try {
      const nextState = await client.resetConfig();
      setSettingsDirty(false);
      lastSettingsSignature = '';
      await Promise.resolve(client.setThemeOverlay?.(nextState?.config?.theme || 'lookout')).catch(() => {});
      applyIncomingState(nextState);
      showToast(t('toast.settingsReset'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  function buildPaletteCommands() {
    const viewCommands = [
      { id: 'view-dashboard', title: t('palette.cmdView', { name: t('nav.dashboard') }), subtitle: t('palette.catViews'), icon: 'dashboard', shortcut: 'Mod+0', keywords: ['dashboard', 'home'], run: () => switchView('dashboard') },
      { id: 'view-grid', title: t('palette.cmdView', { name: t('nav.grid') }), subtitle: t('palette.catViews'), icon: 'grid', shortcut: 'Mod+G', keywords: ['grid', '2x2'], run: () => switchView('grid') },
      { id: 'view-automation', title: t('palette.cmdView', { name: t('nav.automation') }), subtitle: t('palette.catViews'), icon: 'automation', shortcut: 'Mod+Shift+A', keywords: ['automation'], run: () => switchView('automation') },
      { id: 'view-streams', title: t('palette.cmdView', { name: t('nav.streams') }), subtitle: t('palette.catViews'), icon: 'broadcast', shortcut: 'Mod+Shift+S', keywords: ['twitch', 'kick', 'streams'], run: () => switchView('streams') },
      { id: 'view-settings', title: t('palette.cmdView', { name: t('nav.settings') }), subtitle: t('palette.catViews'), icon: 'settings', shortcut: 'Mod+,', keywords: ['settings', 'preferences'], run: () => switchView('settings') },
    ];
    const slotTabCommands = ACCOUNT_IDS.map((slotId, idx) => ({
      id: `view-${slotId}`,
      title: t('palette.cmdView', { name: slotDisplayName(slotId) }),
      subtitle: t('palette.catAccounts'),
      icon: 'sessions',
      shortcut: `Mod+${idx + 1}`,
      keywords: [slotId, slotDisplayName(slotId)],
      run: () => switchView(slotId),
    }));
    const slotActionCommands = [];
    for (const slotId of ACCOUNT_IDS) {
      const name = slotDisplayName(slotId);
      const slot = appState?.slots?.[slotId];
      const isHib = !slot || slot.status === 'hibernated';
      const muted = Boolean(slot?.muted);
      slotActionCommands.push(
        {
          id: `slot-power-${slotId}`,
          title: t(isHib ? 'palette.cmdStartSlot' : 'palette.cmdHibernateSlot', { name }),
          subtitle: t('palette.catAccounts'),
          icon: isHib ? 'play' : 'moon',
          keywords: [slotId, name, isHib ? 'start' : 'hibernate'],
          run: () => performSlotAction(slotId, isHib ? 'start' : 'hibernate'),
        },
        {
          id: `slot-reload-${slotId}`,
          title: t('palette.cmdReloadSlot', { name }),
          subtitle: t('palette.catAccounts'),
          icon: 'reload',
          disabled: isHib,
          keywords: [slotId, name, 'reload'],
          run: () => performSlotAction(slotId, 'reload'),
        },
        {
          id: `slot-mute-${slotId}`,
          title: t(muted ? 'palette.cmdUnmuteSlot' : 'palette.cmdMuteSlot', { name }),
          subtitle: t('palette.catAccounts'),
          icon: muted ? 'sound' : 'muted',
          keywords: [slotId, name, 'mute', 'audio'],
          run: () => performSlotAction(slotId, 'toggle-mute'),
        },
        {
          id: `slot-scout-${slotId}`,
          title: t('palette.cmdScoutSlot', { name }),
          subtitle: t('scout.title'),
          icon: 'scout',
          keywords: [slotId, name, 'scout', 'routes'],
          run: () => toggleScoutDrawer(true, slotId),
        },
      );
    }

    const batchCommands = [
      { id: 'start-all', title: t('palette.cmdStartAll'), subtitle: t('palette.catAccounts'), icon: 'play', keywords: ['start', 'all'], run: () => startAllSlotsAction() },
      { id: 'hibernate-farms', title: t('palette.cmdHibernateFarms'), subtitle: t('palette.catAccounts'), icon: 'moon', shortcut: 'Mod+Shift+H', keywords: ['hibernate', 'farms'], run: () => hibernateFarmSlotsAction() },
    ];

    const layoutCommands = [
      ['2x2', 'grid', 'grid.layout2x2'],
      ['focus', 'layoutFocus', 'grid.layoutFocus'],
      ['1x2', 'layoutPair', 'grid.layout1x2'],
    ].map(([layout, icon, labelKey]) => ({
      id: `layout-${layout}`,
      title: t('palette.cmdLayout', { layout: t(labelKey) }),
      subtitle: t('palette.catLayout'),
      icon,
      keywords: ['grid', 'layout', layout],
      run: async () => {
        await setGridLayoutAction({ gridLayout: layout });
        if (appState?.viewMode !== 'grid') await switchView('grid');
      },
    }));

    const diagCommands = [
      { id: 'open-monitor', title: t('palette.cmdMonitor'), subtitle: t('palette.catDiagnostics'), icon: 'activity', keywords: ['ram', 'cpu', 'diagnostics', 'memory'], run: () => resourceMonitorCtrl?.open() },
      { id: 'trim-ram', title: t('palette.cmdTrim'), subtitle: t('palette.catDiagnostics'), icon: 'zap', keywords: ['trim', 'memory', 'gc'], run: () => resourceMonitorCtrl?.trimMemory() },
      { id: 'clear-caches', title: t('palette.cmdClearCaches'), subtitle: t('palette.catDiagnostics'), icon: 'trash', keywords: ['cache', 'storage'], run: () => resourceMonitorCtrl?.clearAllCaches() },
      { id: 'open-data', title: t('palette.cmdOpenData'), subtitle: t('palette.catDiagnostics'), icon: 'folder', disabled: isBrowserPreview, keywords: ['folder', 'data', 'partitions'], run: () => client.openPath('data').then(() => showToast(t('toast.folderOpened'))).catch((e) => showToast(e?.message || t('error.requestFailed'), true)) },
      { id: 'check-updates', title: t('palette.cmdCheckUpdates'), subtitle: t('palette.catDiagnostics'), icon: 'download', disabled: isBrowserPreview, keywords: ['update', 'version'], run: () => checkUpdatesAction() },
    ];

    const themeCommands = [
      ['lookout', 'settings.themeLookout'],
      ['midnight', 'settings.themeMidnight'],
      ['pine-contrast', 'settings.themePineContrast'],
      ['amber-dusk', 'settings.themeAmberDusk'],
    ].map(([theme, labelKey]) => ({
      id: `theme-${theme}`,
      title: t('palette.cmdTheme', { theme: t(labelKey) }),
      subtitle: t('palette.catAppearance'),
      icon: 'palette',
      keywords: ['theme', 'color', theme],
      run: () => saveQuickConfig({ theme }, true),
    }));

    const motionCommands = [
      ['full', 'settings.motionFull'],
      ['subtle', 'settings.motionSubtle'],
      ['off', 'settings.motionOff'],
    ].map(([motionMode, labelKey]) => ({
      id: `motion-${motionMode}`,
      title: t('palette.cmdMotion', { mode: t(labelKey) }),
      subtitle: t('palette.catAppearance'),
      icon: 'sparkles',
      keywords: ['motion', 'animation', motionMode],
      run: () => saveQuickConfig({ motionMode }),
    }));

    return [
      ...viewCommands,
      ...slotTabCommands,
      ...batchCommands,
      ...layoutCommands,
      ...diagCommands,
      ...themeCommands,
      ...motionCommands,
      ...slotActionCommands,
    ];
  }

  function handleShortcutCommand(id) {
    switch (id) {
      case 'open-palette': {
        const openDialogs = [...document.querySelectorAll('dialog[open]')];
        const paletteEl = document.getElementById('command-palette');
        if (openDialogs.length > 0 && !paletteEl?.open) {
          closeModalDialog(openDialogs[openDialogs.length - 1]);
        }
        commandPaletteCtrl?.toggle();
        break;
      }
      case 'view-dashboard':
        void switchView('dashboard');
        break;
      case 'view-slot-1':
        void switchView(ACCOUNT_IDS[0]);
        break;
      case 'view-slot-2':
        void switchView(ACCOUNT_IDS[1]);
        break;
      case 'view-slot-3':
        void switchView(ACCOUNT_IDS[2]);
        break;
      case 'view-slot-4':
        void switchView(ACCOUNT_IDS[3]);
        break;
      case 'view-grid':
        void switchView('grid');
        break;
      case 'view-automation':
        void switchView('automation');
        break;
      case 'view-streams':
        void switchView('streams');
        break;
      case 'view-settings':
        void switchView('settings');
        break;
      case 'toggle-scout':
        toggleScoutDrawer();
        break;
      case 'toggle-mute': {
        const target = currentQuickTargetSlot() || appState?.activeSlot || 'main';
        void performSlotAction(target, 'toggle-mute');
        break;
      }
      case 'reload-slot': {
        const target = currentQuickTargetSlot() || appState?.activeSlot || 'main';
        void performSlotAction(target, 'reload');
        break;
      }
      case 'hibernate-farms':
        void hibernateFarmSlotsAction();
        break;
      case 'close-modal': {
        const openDialogs = [...document.querySelectorAll('dialog[open]')];
        if (openDialogs.length > 0) {
          closeModalDialog(openDialogs[openDialogs.length - 1]);
        } else if (scoutUi.open) {
          toggleScoutDrawer(false);
        }
        break;
      }
      default:
        break;
    }
  }

  function wireEvents() {
    const aboutDialog = document.getElementById('about-dialog');
    const resetDialog = document.getElementById('reset-confirm-dialog');
    const paletteDialog = document.getElementById('command-palette');
    const monitorDialog = document.getElementById('resource-monitor-dialog');
    wireDialogSafety(aboutDialog);
    wireDialogSafety(resetDialog);
    wireDialogSafety(paletteDialog);
    wireDialogSafety(monitorDialog);

    // ResizeObserver on #viewport-stage for exact native WebContentsView bounds
    const viewportStage = document.getElementById('viewport-stage');
    if (viewportStage && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        scheduleViewportBoundsSync();
      });
      ro.observe(viewportStage);
    }
    document.getElementById('scout-drawer')?.addEventListener('transitionend', (ev) => {
      if (ev.propertyName === 'width' || ev.propertyName === 'transform') {
        scheduleViewportBoundsSync(true);
      }
    });
    window.addEventListener('resize', () => scheduleViewportBoundsSync());

    // Language selector
    document.getElementById('language')?.addEventListener('change', (ev) => {
      setLocale(ev.target.value);
    });

    // Settings form dirty tracking, live visual preview & submit
    const settingsForm = document.getElementById('settings-form');
    settingsForm?.addEventListener('input', () => {
      setSettingsDirty(true);
    });
    settingsForm?.addEventListener('change', (event) => {
      setSettingsDirty(true);
      const target = event.target;
      if (target?.id === 'setting-theme') {
        motionCtrl?.syncTheme(target.value);
        Promise.resolve(client.setThemeOverlay?.(target.value)).catch(() => {});
      } else if (target?.id === 'setting-motion-mode') {
        motionCtrl?.syncMotion(target.value);
        heroCtrl?.update();
      } else if (target?.id === 'setting-performance-profile') {
        const lowRam = document.getElementById('low-ram-mode');
        const unfocusedFps = document.getElementById('setting-unfocused-fps');
        const farmFps = document.getElementById('farm-fps-cap');
        const motionSelect = document.getElementById('setting-motion-mode');
        if (lowRam) lowRam.checked = target.value !== 'performance';
        if (unfocusedFps) {
          unfocusedFps.value = target.value === 'performance' ? '0' : (target.value === 'ultra-eco' ? '1' : '5');
        }
        if (farmFps) {
          farmFps.value = target.value === 'performance' ? '30' : (target.value === 'ultra-eco' ? '5' : '15');
        }
        if (motionSelect && !(target.value === 'ultra-eco' && motionSelect.value === 'off')) {
          motionSelect.value = target.value === 'ultra-eco' ? 'subtle' : 'full';
          motionCtrl?.syncMotion(motionSelect.value);
          heroCtrl?.update();
        }
      } else if (target?.id === 'low-ram-mode') {
        const profile = document.getElementById('setting-performance-profile');
        const unfocusedFps = document.getElementById('setting-unfocused-fps');
        if (profile) profile.value = target.checked ? 'balanced' : 'performance';
        if (unfocusedFps) unfocusedFps.value = target.checked ? '5' : '0';
      }
    });
    settingsForm?.addEventListener('submit', saveSettingsForm);

    // Grid subbar focus/pair layout selectors
    document.getElementById('stage-view')?.addEventListener('change', (event) => {
      const target = event.target;
      if (target?.id === 'grid-focus-select' && ACCOUNT_IDS.includes(target.value)) {
        gridFocusedSlot = target.value;
        void setGridLayoutAction({ gridLayout: 'focus', gridFocusSlot: target.value });
      } else if (target?.id === 'grid-pair-a' || target?.id === 'grid-pair-b') {
        const selA = document.getElementById('grid-pair-a');
        const selB = document.getElementById('grid-pair-b');
        let a = selA?.value || 'main';
        let b = selB?.value || 'farm-1';
        if (a === b) {
          const alt = ACCOUNT_IDS.find((id) => id !== a) || 'farm-1';
          if (target.id === 'grid-pair-a') b = alt;
          else a = alt;
          if (selA) selA.value = a;
          if (selB) selB.value = b;
        }
        gridFocusedSlot = target.value;
        void setGridLayoutAction({ gridLayout: '1x2', gridPairSlots: [a, b] });
      }
    });

    // Game-backed automation options use the isolated game preload bridge.
    document.getElementById('automation-panel')?.addEventListener('change', (event) => {
      const accountSelect = event.target.closest('#automation-account');
      if (accountSelect) {
        if (!ACCOUNT_IDS.includes(accountSelect.value)) return;
        automationUi.slotId = accountSelect.value;
        persistAutomationPreferences();
        renderAutomationPanel();
        return;
      }

      const input = event.target.closest('[data-automation-option]');
      const key = input?.dataset.automationOption;
      if (!input || !AUTOMATION_OPTION_KEYS.includes(key)) return;
      if (UNAVAILABLE_AUTOMATION_OPTIONS.has(key)) {
        input.checked = false;
        return;
      }
      if (STREAM_AUTOMATION_OPTIONS[key]) {
        void setStreamFarmEnabled(automationUi.slotId, STREAM_AUTOMATION_OPTIONS[key], input.checked);
        return;
      }
      if (key === 'autoCapture') {
        void handleAutoCaptureToggle(automationUi.slotId, input, input.checked);
        return;
      }
      if (key === 'autoSwitchXp') {
        void handleAutoSwitchXpToggle(automationUi.slotId, input, input.checked);
        return;
      }
      if (key === 'autoRedeemPass') {
        void handleAutoRedeemPassToggle(automationUi.slotId, input, input.checked);
        return;
      }
      if (['refillPotions', 'refillPokeballs', 'refillRevives'].includes(key)) {
        void handleAutoRestockToggle(automationUi.slotId, key, input, input.checked);
        return;
      }
      automationUi.accounts[automationUi.slotId][key] = input.checked;
      persistAutomationPreferences();
    });

    // Route Scout partner selection and route accessibility filter
    const streamsPanel = document.getElementById('streams-panel');
    streamsPanel?.addEventListener('change', (event) => {
      if (event.target.id === 'streams-hide-chat') {
        void Promise.resolve(client.setStreamFarmGlobal?.({ hideChat: event.target.checked })).catch((error) => {
          showToast(error?.message || t('error.requestFailed'), true);
        });
        return;
      }
      if (event.target.id === 'streams-max-total') {
        void Promise.resolve(client.setStreamFarmGlobal?.({ maxTotalStreams: Number(event.target.value) })).catch((error) => {
          showToast(error?.message || t('error.requestFailed'), true);
        });
        return;
      }
      const input = event.target.closest('[data-stream-option], [data-stream-bonus]');
      if (input) handleStreamOptionChange(input);
    });
    // <details> toggle events do not bubble; remember which option panels are open.
    streamsPanel?.addEventListener('toggle', (event) => {
      const key = event.target?.dataset?.streamOptions;
      if (!key) return;
      if (event.target.open) streamUi.openOptions.add(key);
      else streamUi.openOptions.delete(key);
    }, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && scoutUi.open && !scoutUi.result?.ready && !scoutUi.catalogRetryTimer) {
        runScoutCalculation();
      }
    });

    document.getElementById('scout-pokemon-select')?.addEventListener('change', (ev) => {
      scoutUi.pokemonId = ev.target.value;
      scoutUi.partnerIds[scoutUi.slotId] = scoutUi.pokemonId;
      persistScoutPrefs();
      scoutUi.visibleRows = ROWS_PER_PAGE;
      scheduleScoutRefresh(true);
    });

    document.getElementById('scout-accessible-only')?.addEventListener('change', (ev) => {
      scoutUi.unlockedOnly = Boolean(ev.target.checked);
      scoutUi.visibleRows = ROWS_PER_PAGE;
      persistScoutPrefs();
      scheduleScoutRefresh(true);
    });

    // Delegated click handler across client controls
    document.addEventListener('click', async (event) => {
      const btn = event.target.closest('button');
      if (!btn || btn.disabled) return;

      // Stream Farm controls
      if (btn.dataset.streamAction) {
        await handleStreamAction(btn);
        return;
      }

      // Navigation tabs & Open Tab buttons
      if (btn.dataset.view) {
        if (scoutUi.open && window.matchMedia('(max-width: 760px)').matches) toggleScoutDrawer(false);
        await switchView(btn.dataset.view);
        return;
      }

      // Dashboard & Stage slot actions
      if (btn.dataset.slotAction && btn.dataset.slotId) {
        await performSlotAction(btn.dataset.slotId, btn.dataset.slotAction);
        return;
      }

      // Open Route Scout for a specific account
      if (btn.dataset.openScout) {
        toggleScoutDrawer(true, btn.dataset.openScout);
        return;
      }

      // Open partition or data folder
      if (btn.dataset.openPath) {
        try {
          await client.openPath(btn.dataset.openPath);
          showToast(t('toast.folderOpened'));
        } catch (err) {
          showToast(err?.message || t('error.requestFailed'), true);
        }
        return;
      }

      // Grid layout switcher
      if (btn.dataset.gridLayout) {
        await setGridLayoutAction({ gridLayout: btn.dataset.gridLayout });
        return;
      }

      // Grid sub-bar slot focus
      if (btn.dataset.gridFocus) {
        gridFocusedSlot = btn.dataset.gridFocus;
        renderTopbar();
        renderStageAndPanels();
        if (scoutUi.open && !scoutUi.pinned && scoutUi.slotId !== gridFocusedSlot) {
          selectScoutSlot(gridFocusedSlot);
          renderScoutHeaderAndControls();
          scheduleScoutRefresh(true);
        }
        return;
      }

      // Route Scout account tabs
      if (btn.dataset.scoutSlot) {
        if (scoutUi.slotId !== btn.dataset.scoutSlot) {
          selectScoutSlot(btn.dataset.scoutSlot);
          renderScoutHeaderAndControls();
          scheduleScoutRefresh(true);
        }
        return;
      }

      // Route Scout ranking mode
      if (btn.dataset.scoutMode) {
        const nextMode = btn.dataset.scoutMode;
        if (scoutUi.mode !== nextMode) {
          scoutUi.mode = nextMode;
          scoutUi.visibleRows = ROWS_PER_PAGE;
          persistScoutPrefs();
          renderScoutHeaderAndControls();
          scheduleScoutRefresh(true);
        }
        return;
      }

      // Route Scout region filter
      if (btn.dataset.scoutRegion !== undefined) {
        const nextRegion = btn.dataset.scoutRegion;
        if (scoutUi.region !== nextRegion) {
          scoutUi.region = nextRegion;
          scoutUi.visibleRows = ROWS_PER_PAGE;
          persistScoutPrefs();
          renderScoutHeaderAndControls();
          scheduleScoutRefresh(true);
        }
        return;
      }

      // Specific button IDs
      switch (btn.id) {
        case 'toggle-scout-drawer':
          toggleScoutDrawer();
          break;
        case 'scout-close':
          toggleScoutDrawer(false);
          break;
        case 'scout-expand':
          scoutUi.wide = !scoutUi.wide;
          persistScoutPrefs();
          renderScoutHeaderAndControls();
          scheduleViewportBoundsSync(true);
          break;
        case 'scout-pin-slot':
          scoutUi.pinned = !scoutUi.pinned;
          renderScoutHeaderAndControls();
          break;
        case 'scout-refresh':
        case 'scout-retry-btn':
          scheduleScoutRefresh(true);
          break;
        case 'scout-show-more':
          scoutUi.visibleRows += ROWS_PER_PAGE;
          renderScoutResults();
          break;
        case 'quick-reload': {
          const slotId = currentQuickTargetSlot();
          if (slotId) await performSlotAction(slotId, 'reload');
          break;
        }
        case 'quick-mute': {
          const slotId = currentQuickTargetSlot();
          if (slotId) await performSlotAction(slotId, 'toggle-mute');
          break;
        }
        case 'quick-hibernate': {
          const slotId = currentQuickTargetSlot();
          if (slotId) {
            const st = appState?.slots?.[slotId]?.status || 'hibernated';
            await performSlotAction(slotId, st === 'hibernated' ? 'start' : 'hibernate');
          }
          break;
        }
        case 'start-all-btn':
        case 'grid-start-all':
          await startAllSlotsAction();
          break;
        case 'hibernate-farms-btn':
        case 'grid-hibernate-farms':
          await hibernateFarmSlotsAction();
          break;
        case 'open-command-palette':
          commandPaletteCtrl?.open();
          break;
        case 'command-palette-close':
          commandPaletteCtrl?.close();
          break;
        case 'open-resource-monitor':
        case 'settings-open-monitor':
          await resourceMonitorCtrl?.open();
          break;
        case 'dashboard-trim-ram':
        case 'settings-trim-ram':
          await resourceMonitorCtrl?.trimMemory();
          break;
        case 'settings-clear-caches':
          await resourceMonitorCtrl?.clearAllCaches();
          break;
        case 'settings-check-updates':
          if (getEffectiveUpdateState().status === 'downloaded') {
            await Promise.resolve(client.installUpdate?.()).catch((e) => showToast(e?.message || t('error.requestFailed'), true));
          } else {
            await checkUpdatesAction();
          }
          break;
        case 'update-pill': {
          const uStatus = getEffectiveUpdateState().status;
          if (uStatus === 'downloaded') {
            await Promise.resolve(client.installUpdate?.()).catch((e) => showToast(e?.message || t('error.requestFailed'), true));
          } else {
            await switchView('settings');
          }
          break;
        }
        case 'open-data-folder':
          try {
            await client.openPath('data');
            showToast(t('toast.folderOpened'));
          } catch (err) {
            showToast(err?.message || t('error.requestFailed'), true);
          }
          break;
        case 'reset-settings':
          await openModalDialog(resetDialog);
          break;
        case 'cancel-reset-btn':
          closeModalDialog(resetDialog);
          break;
        case 'confirm-reset-btn':
          await confirmResetSettings();
          break;
        case 'open-about':
          renderAboutMetadata(true);
          await openModalDialog(aboutDialog);
          break;
        case 'close-about':
          closeModalDialog(aboutDialog);
          break;
        default:
          break;
      }
    });
  }

  // ---- Initialization -----------------------------------------------------------------------
  function initModules() {
    const fs = window.FieldStation || {};
    if (fs.motion?.init) {
      motionCtrl = fs.motion.init({
        document,
        window,
        getTheme: () => appState?.config?.theme || 'lookout',
        getMotionMode: () => appState?.config?.motionMode || 'full',
        getPlatform: () => appState?.platform || (isBrowserPreview ? 'preview' : 'win32'),
        isStageActive: () => STAGE_VIEWS.has(appState?.viewMode),
        onVisibilityChange: () => {
          heroCtrl?.update();
        },
      });
    }
    if (fs.stageOverlay?.init) {
      stageOverlayCtrl = fs.stageOverlay.init({
        canvas: document.getElementById('stage-overlay-canvas'),
        client,
        stageEl: document.getElementById('stage-view'),
        isStageActive: () => STAGE_VIEWS.has(appState?.viewMode),
      });
    }
    if (fs.heroScene?.init) {
      heroCtrl = fs.heroScene.init({
        heroEl: document.querySelector('.hero'),
        getConfig: () => appState?.config || {},
        isDashboardVisible: () => (appState?.viewMode || 'dashboard') === 'dashboard',
      });
    }
    if (fs.resourceMonitor?.init) {
      resourceMonitorCtrl = fs.resourceMonitor.init({
        dialogEl: document.getElementById('resource-monitor-dialog'),
        client,
        getSlotName: slotDisplayName,
        getPlatformName: platformLabel,
        openDialog: openModalDialog,
        closeDialog: closeModalDialog,
        onToast: showToast,
        t,
      });
    }
    if (fs.commandPalette?.init) {
      commandPaletteCtrl = fs.commandPalette.init({
        dialogEl: document.getElementById('command-palette'),
        inputEl: document.getElementById('command-palette-input'),
        listEl: document.getElementById('command-palette-list'),
        emptyEl: document.getElementById('command-palette-empty'),
        getCommands: buildPaletteCommands,
        openDialog: openModalDialog,
        closeDialog: closeModalDialog,
        getPlatform: () => appState?.platform || (isBrowserPreview ? 'preview' : 'win32'),
        icon: stationGlyph,
        t,
      });
    }
    if (fs.shortcuts?.init) {
      shortcutsCtrl = fs.shortcuts.init({
        document,
        window,
        client,
        getPlatform: () => appState?.platform || (isBrowserPreview ? 'preview' : 'win32'),
        onCommand: handleShortcutCommand,
      });
    }
  }

  async function init() {
    let availableLocales;
    try {
      const { names, bundles } = await client.getLocales();
      availableLocales = names;
      localeBundles = bundles;
    } catch (error) {
      console.error('Unable to initialize Field Station:', error);
      const toast = document.getElementById('toast');
      toast.textContent = 'Could not open the desktop interface. Restart PokeIdle Field Station.';
      toast.className = 'toast error show';
      return;
    }

    const langSelect = document.getElementById('language');
    if (langSelect) {
      langSelect.innerHTML = Object.entries(availableLocales)
        .map(([code, label]) => `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`)
        .join('');
    }

    let preferred = 'en';
    try {
      const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (saved && Object.prototype.hasOwnProperty.call(availableLocales, saved)) {
        preferred = saved;
      }
    } catch {
      // Default to English
    }
    initModules();
    setLocale(preferred);
    wireEvents();

    client.onStateChanged?.((nextState) => {
      applyIncomingState(nextState);
    });
    client.onUpdateStatus?.((nextUpdate) => {
      updateStatusState = nextUpdate;
      renderUpdateUi();
    });

    try {
      const initialState = await client.getState();
      applyIncomingState(initialState);
      scheduleViewportBoundsSync(true);
      void restoreAutoCaptureSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
      void restoreAutoSwitchXpSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
      void restoreAutoRedeemPassSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
      void restoreAutoRestockSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
    } catch (err) {
      console.error('Unable to initialize the desktop client UI:', err);
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
