(() => {
  'use strict';

  const ACCOUNT_IDS = ['main', 'farm-1', 'farm-2', 'farm-3'];
  const STAGE_VIEWS = new Set([...ACCOUNT_IDS, 'grid']);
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
    'autoHeal',
    'autoSwitchXp',
    'autoPotion',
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
  const UNAVAILABLE_AUTOMATION_OPTIONS = new Set(['autoVote', 'streamTwitch', 'streamKick']);

  const client = window.pokeidleClient || window.fieldStationPreview;
  const isBrowserPreview = Boolean(window.fieldStationPreview && !window.pokeidleClient);

  // ---- Application State --------------------------------------------------------------------
  let appState = null;
  let currentLocale = 'en';
  let localeBundles;
  let messages = {};
  let toastTimer = null;

  let gridFocusedSlot = 'main';
  let settingsDirty = false;
  let lastSettingsSignature = '';
  let lastBoundsKey = '';
  let lastGridSubbarHtml = null;
  let lastViewportStageHtml = null;
  const dashboardCardMarkup = new Map();
  let boundsRafId = 0;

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

  // Constructing Intl.NumberFormat is expensive and the dashboard formats dozens of
  // numbers on every state update, so formatters are cached per locale and option set.
  const numberFormatCache = new Map();
  function getNumberFormat(key, options) {
    const cacheKey = `${currentLocale}|${key}`;
    let formatter = numberFormatCache.get(cacheKey);
    if (!formatter) {
      formatter = new Intl.NumberFormat(currentLocale, options);
      numberFormatCache.set(cacheKey, formatter);
    }
    return formatter;
  }

  function formatInt(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    return getNumberFormat('int').format(Math.round(n));
  }

  function formatCompact(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    if (Math.abs(n) >= 10000) {
      return getNumberFormat('compact1', {
        notation: 'compact',
        maximumFractionDigits: 1,
      }).format(n);
    }
    return formatInt(n);
  }

  function formatSmallNumber(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '0';
    return getNumberFormat('sig2', {
      maximumSignificantDigits: 2,
    }).format(n);
  }

  function formatSmallPct(prob) {
    const n = Number(prob);
    if (!Number.isFinite(n)) return '0%';
    return `${getNumberFormat('sig3', { maximumSignificantDigits: 3 }).format(n * 100)}%`;
  }

  function formatSignedPct(ratio) {
    const n = Number(ratio);
    if (!Number.isFinite(n)) return '0%';
    const sign = n >= 0 ? '+' : '−';
    const abs = getNumberFormat('fixed1', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(Math.abs(n * 100));
    return `${sign}${abs}%`;
  }

  function formatTtk(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 1) return t('time.underOneSecond');
    if (s < 60) {
      return t('time.seconds', {
        value: getNumberFormat('fixed1', {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }).format(s),
      });
    }
    return t('time.minutesSeconds', {
      minutes: formatInt(Math.floor(s / 60)),
      seconds: formatInt(Math.round(s % 60)),
    });
  }

  function formatElapsed(ms) {
    const totalMinutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${formatInt(hours)}h ${formatInt(minutes)}m` : `${formatInt(minutes)}m`;
  }

  function formatRate(value, decimals = 0) {
    const rate = Number(value);
    if (!Number.isFinite(rate)) return '—';
    const compact = Math.abs(rate) >= 10_000;
    const display = getNumberFormat(`rate|${compact}|${decimals}`, {
      notation: compact ? 'compact' : 'standard',
      minimumFractionDigits: decimals,
      maximumFractionDigits: compact ? Math.max(1, decimals) : decimals,
    }).format(rate);
    return `${display}/h`;
  }

  function formatLevelEta(xp, xpToNextLevel, xpPerHour, nextLevel) {
    if (xp == null || xpToNextLevel == null) return t('dashboard.etaUnavailable');
    const remaining = Number(xpToNextLevel) - Number(xp);
    const rate = Number(xpPerHour);
    if (!Number.isFinite(remaining) || !Number.isFinite(rate) || rate <= 0) return t('dashboard.etaUnavailable');
    const hours = remaining / rate;
    if (hours < 1) return t('dashboard.etaMinutes', { minutes: formatInt(Math.max(1, Math.ceil(hours * 60))) });
    if (hours < 100) return t('dashboard.etaHours', { hours: formatInt(Math.ceil(hours)), level: formatInt(nextLevel) });
    return t('dashboard.etaDays', { days: formatInt(Math.ceil(hours / 24)), level: formatInt(nextLevel) });
  }

  function formatEtaFromPerHour(perHour) {
    const rate = Number(perHour);
    if (!(rate > 0)) return '—';
    const hours = 1 / rate;
    if (hours < 1) return t('time.minutesShort', { value: formatInt(Math.max(1, hours * 60)) });
    if (hours < 100) return t('time.hoursShort', { value: formatInt(hours) });
    return t('time.daysShort', { value: formatInt(hours / 24) });
  }

  function regionDisplayName(regionId) {
    if (!regionId) return t('scout.regionAll');
    return REGION_LABELS[regionId] || (regionId.charAt(0).toUpperCase() + regionId.slice(1));
  }

  function typeDisplayName(rawType) {
    if (!rawType) return '';
    const s = String(rawType);
    return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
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
    // Localize FPS select options
    const fpsSelect = document.getElementById('farm-fps-cap');
    if (fpsSelect) {
      Array.from(fpsSelect.options).forEach((opt) => {
        opt.textContent = t('settings.fpsOption', { fps: opt.value });
      });
    }
  }

  function setLocale(locale) {
    const target = Object.hasOwn(localeBundles, locale) ? locale : 'en';
    currentLocale = target;
    messages = localeBundles[target];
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
    const anyOpen = document.querySelectorAll('dialog[open]').length > 0;
    Promise.resolve(client.setOverlayOpen?.(anyOpen)).catch(() => {});
    if (!anyOpen) {
      scheduleViewportBoundsSync(true);
    }
  }

  async function openModalDialog(dialogEl) {
    if (!dialogEl || dialogEl.open) return;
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
  }

  function closeModalDialog(dialogEl) {
    if (!dialogEl || (!dialogEl.open && !dialogEl.hasAttribute('open'))) return;
    if (typeof dialogEl.close === 'function') {
      dialogEl.close();
    } else {
      dialogEl.removeAttribute('open');
      syncOverlayFlag();
    }
  }

  function wireDialogSafety(dialogEl) {
    if (!dialogEl) return;
    dialogEl.addEventListener('close', () => {
      syncOverlayFlag();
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

  function currentQuickTargetSlot() {
    const mode = appState?.viewMode || 'dashboard';
    if (ACCOUNT_IDS.includes(mode)) return mode;
    if (mode === 'grid') return ACCOUNT_IDS.includes(gridFocusedSlot) ? gridFocusedSlot : 'main';
    return null;
  }

  function renderTopbar() {
    if (!appState) return;
    const viewMode = appState.viewMode || 'dashboard';
    const currentName = ACCOUNT_IDS.includes(viewMode) ? slotDisplayName(viewMode) : t(`nav.${viewMode}`);
    document.getElementById('view-name').textContent = currentName;
    document.getElementById('client-version').textContent = isBrowserPreview ? '' : `v${appState.version}`;
    document.getElementById('client-edition').textContent = isBrowserPreview ? t('station.preview') : 'Field Station';

    // Nav tabs active state + labels + status dots + tooltips
    document.querySelectorAll('#topbar-nav [data-view]').forEach((btn) => {
      const isActive = btn.dataset.view === viewMode;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-current', isActive ? 'page' : 'false');
    });

    for (const slotId of ACCOUNT_IDS) {
      const slot = appState.slots?.[slotId];
      const name = slotDisplayName(slotId);
      document.querySelectorAll(`[data-slot-label="${slotId}"]`).forEach((el) => {
        el.textContent = name;
      });
      document.querySelectorAll(`[data-nav-dot="${slotId}"]`).forEach((dot) => {
        dot.className = `status-dot ${slot?.status || 'hibernated'}`;
      });
      const tabBtn = document.querySelector(`[data-slot-tab="${slotId}"]`);
      if (tabBtn) {
        tabBtn.title = slotSubtitleTooltip(slotId);
        tabBtn.setAttribute('aria-label', name);
      }
    }

    // Quick slot actions
    const quickWrap = document.getElementById('slot-quick-actions');
    const targetId = currentQuickTargetSlot();
    if (quickWrap) {
      if (!targetId) {
        quickWrap.hidden = true;
      } else {
        quickWrap.hidden = false;
        const slot = appState.slots?.[targetId];
        const slotName = slotDisplayName(targetId);
        const isHibernated = !slot || slot.status === 'hibernated';

        const reloadBtn = document.getElementById('quick-reload');
        const muteBtn = document.getElementById('quick-mute');
        const muteIcon = document.getElementById('quick-mute-icon');
        const hibBtn = document.getElementById('quick-hibernate');

        if (reloadBtn) {
          reloadBtn.disabled = isHibernated;
          reloadBtn.title = `${t('topbar.reload')} — ${slotName}`;
          reloadBtn.setAttribute('aria-label', reloadBtn.title);
        }
        if (muteBtn && muteIcon) {
          const muted = Boolean(slot?.muted);
          if (muteIcon.dataset.muted !== String(muted)) {
            muteIcon.innerHTML = stationGlyph(muted ? 'muted' : 'sound');
            muteIcon.dataset.muted = String(muted);
          }
          const muteText = `${muted ? t('topbar.unmute') : t('topbar.mute')} — ${slotName}`;
          muteBtn.title = muteText;
          muteBtn.setAttribute('aria-label', muteText);
        }
        if (hibBtn) {
          const actionText = isHibernated ? t('topbar.start') : t('topbar.hibernate');
          hibBtn.textContent = viewMode === 'grid' ? `${actionText}: ${slotName}` : actionText;
          hibBtn.title = `${actionText} — ${slotName}`;
        }
      }
    }

    // Route Scout drawer toggle state
    const scoutToggle = document.getElementById('toggle-scout-drawer');
    if (scoutToggle) {
      scoutToggle.setAttribute('aria-expanded', String(scoutUi.open));
      scoutToggle.classList.toggle('active', scoutUi.open);
    }
  }

  function renderDashboard() {
    if (!appState) return;
    const slots = appState.slots || {};
    const mem = appState.memory || { totalMB: 0, sharedMB: 0, bySlot: {} };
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
    if (activeEl) activeEl.textContent = `${activeCount} / 4`;
    if (activeSub) {
      activeSub.textContent = t('dashboard.summaryActiveSub', {
        running: activeCount,
        hibernated: hibernatedCount,
      });
    }

    const ramEl = document.getElementById('summary-total-ram');
    const ramSub = document.getElementById('summary-ram-sub');
    if (ramEl) {
      ramEl.textContent = `${formatInt(mem.totalMB || 0)} MB`;
      ramEl.title = t('topbar.ramTooltip', {
        total: formatInt(mem.totalMB || 0),
        shared: formatInt(mem.sharedMB || 0),
        slots: ACCOUNT_IDS.map(id => `${slotDisplayName(id)}: ${formatInt(mem.bySlot?.[id] || 0)} MB`).join(', '),
      });
    }
    if (ramSub) {
      ramSub.textContent = t('dashboard.summaryRamSub', {
        shared: formatInt(mem.sharedMB || 0),
        views: formatInt(viewsMB),
      });
    }

    const perfEl = document.getElementById('summary-perf-mode');
    const perfSub = document.getElementById('summary-perf-sub');
    const lowRam = cfg.lowRamMode !== false;
    if (perfEl) perfEl.textContent = lowRam ? t('dashboard.perfLowRam') : t('dashboard.perfFull');
    if (perfSub) {
      perfSub.textContent = lowRam
        ? t('dashboard.perfSubLow', { fps: cfg.farmFpsCap || 15 })
        : t('dashboard.perfSubFull');
    }

    const cardsHost = document.getElementById('dashboard-accounts');
    if (!cardsHost) return;

    for (const slotId of ACCOUNT_IDS) {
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

      const scoutChip = synced && slot.currentZone
        ? `<span class="scout-slug-chip">${escapeHtml(t('dashboard.zoneChip', { zone: slot.currentZone }))}</span>`
        : '';

      const summary = slot.sessionSummary;
      const sessionSummaryHtml = summary
        ? (() => {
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
            const metric = (labelKey, value, sub, className = '') => `
              <div class="session-metric${className ? ` ${className}` : ''}">
                <span>${escapeHtml(t(labelKey))}</span>
                <strong>${escapeHtml(value)}</strong>
                <small>${escapeHtml(sub)}</small>
              </div>`;
            return `<details class="account-session-summary">
              <summary class="session-summary-heading">
                <strong>${escapeHtml(t('dashboard.sessionSummary'))}</strong>
                <small>${escapeHtml(formatElapsed(summary.elapsedMs))}</small>
                ${stationGlyph('chevron')}
              </summary>
              <div class="session-metrics">
                ${metric('dashboard.trainerXp', formatCompact(summary.trainerXp), `${formatRate(summary.rates?.trainerXp)} · ${trainerEta}`)}
                ${metric('dashboard.pokemonXp', formatCompact(summary.pokemonXp), `${formatRate(summary.rates?.pokemonXp)} · ${pokemonEta}`)}
                ${metric('dashboard.netProfit', profit, spendText, summary.netProfit != null && summary.netProfit < 0 ? 'negative' : '')}
                ${metric('dashboard.defeats', formatInt(summary.defeats), formatRate(summary.rates?.defeats, 1))}
                ${metric('dashboard.captures', formatInt(summary.captures), formatRate(summary.rates?.captures, 1))}
              </div>
            </details>`;
          })()
        : '';

      const powerAction = isHibernated ? 'start' : 'hibernate';
      const powerLabel = isHibernated ? t('topbar.start') : t('topbar.hibernate');
      const muteLabel = slot.muted ? t('topbar.unmute') : t('topbar.mute');

      const toolButton = (action, icon, label, disabled = false) => {
        const title = escapeHtml(`${label} · ${name}`);
        return `<button class="icon-btn" type="button" data-slot-action="${action}" data-slot-id="${slotId}" title="${title}" aria-label="${title}"${disabled ? ' disabled' : ''}>${stationGlyph(icon)}</button>`;
      };
      const scoutLabel = escapeHtml(`${t('scout.title')} · ${name}`);
      const inner = `<div class="account-identity">
          <span class="portrait">${slotIconHtml(slotId)}</span>
          <div class="account-name"><span class="micro">${escapeHtml(role)}</span><h3>${escapeHtml(name)}</h3></div>
          <span class="status-badge ${status}"><span class="status-dot ${status}" aria-hidden="true"></span>${escapeHtml(statusLabel(status))}</span>
        </div>
        <div class="card-readout"><span class="telemetry${synced ? ' synced' : ''}">${stationGlyph('activity')}<span>${escapeHtml(telemetryText)}</span></span><span class="slot-ram">${stationGlyph('memory')}${escapeHtml(ramText)}</span></div>
        ${scoutChip}${sessionSummaryHtml}
        <div class="account-card-actions">
          <button class="open-slot" type="button" data-view="${slotId}">${escapeHtml(t('dashboard.openTab'))} ${stationGlyph('open')}</button>
          <button class="power-button" type="button" data-slot-action="${powerAction}" data-slot-id="${slotId}">${stationGlyph(isHibernated ? 'play' : 'moon')}${escapeHtml(powerLabel)}</button>
          <div class="card-tools">
            ${toolButton('toggle-mute', slot.muted ? 'muted' : 'sound', muteLabel)}
            ${toolButton('reload', 'reload', t('topbar.reload'), isHibernated)}
            <button class="icon-btn" type="button" data-open-scout="${slotId}" title="${scoutLabel}" aria-label="${scoutLabel}">${stationGlyph('scout')}</button>
          </div>
        </div>`;
      if (dashboardCardMarkup.get(slotId) === inner) continue;
      let card = cardsHost.querySelector(`[data-card-slot="${slotId}"]`);
      if (!card) {
        card = document.createElement('article');
        card.className = 'account-card';
        card.dataset.cardSlot = slotId;
        cardsHost.append(card);
      }
      const expanded = card.querySelector('details')?.open;
      const controls = 'button, summary';
      const focusIndex = [...card.querySelectorAll(controls)].indexOf(document.activeElement);
      card.innerHTML = inner;
      if (expanded && card.querySelector('details')) card.querySelector('details').open = true;
      if (focusIndex >= 0) card.querySelectorAll(controls)[focusIndex]?.focus({ preventScroll: true });
      dashboardCardMarkup.set(slotId, inner);
    }
  }

  function renderSettings() {
    if (!appState?.config) return;
    const cfg = appState.config;
    const sig = JSON.stringify([currentLocale, cfg]);
    if (settingsDirty || sig === lastSettingsSignature) return;
    lastSettingsSignature = sig;

    const urlInput = document.getElementById('game-url');
    const autoStart = document.getElementById('auto-start-all');
    const lowRam = document.getElementById('low-ram-mode');
    const muteFarms = document.getElementById('mute-farms-default');
    const fpsSelect = document.getElementById('farm-fps-cap');

    if (urlInput) urlInput.value = cfg.gameUrl || 'https://pokeidle.io/app';
    if (autoStart) autoStart.checked = Boolean(cfg.autoStartAll);
    if (lowRam) lowRam.checked = cfg.lowRamMode !== false;
    if (muteFarms) muteFarms.checked = cfg.muteFarmsByDefault !== false;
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

    const namesHost = document.getElementById('settings-account-names');
    if (namesHost) {
      namesHost.innerHTML = ACCOUNT_IDS.map((slotId, idx) => {
        const role = slotId === 'main'
          ? t('account.roleMain')
          : `${t('account.roleFarm')} ${idx}`;
        const val = slotDisplayName(slotId);
        return `<label class="field-label">
          <span class="name-field-head">${slotIconHtml(slotId)} ${escapeHtml(role)}</span>
          <input type="text" maxlength="80" data-account-name="${slotId}" value="${escapeHtml(val)}">
        </label>`;
      }).join('');
    }

    const desktopOnly = isBrowserPreview ? ` disabled title="${escapeHtml(t('station.desktopOnly'))}"` : '';
    const openData = document.getElementById('open-data-folder');
    openData.disabled = isBrowserPreview;
    openData.title = isBrowserPreview ? t('station.desktopOnly') : '';
    const partitionsHost = document.getElementById('settings-partitions');
    if (partitionsHost) {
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
    }
  }

  function buildStagePlaceholderHtml(slotId, isQuadrant) {
    const slot = appState?.slots?.[slotId] || { status: 'hibernated' };
    const status = slot.status || 'hibernated';
    const name = slotDisplayName(slotId);
    const quadClass = isQuadrant ? ' quadrant' : '';

    // When running, Electron positions the native WebContentsView directly over this rect.
    // Keeping an empty dark backdrop avoids visual clutter behind active views during window resize.
    if (status === 'running' && isBrowserPreview) {
      return `<div class="stage-placeholder preview-stage${quadClass}" data-stage-slot="${slotId}"><div class="placeholder-card">
        ${slotIconHtml(slotId, 'placeholder-avatar')}<h3>${escapeHtml(name)}</h3>
        <p class="placeholder-status">${escapeHtml(t('station.previewGame'))}</p><p>${escapeHtml(t('station.previewHint'))}</p>
      </div></div>`;
    }
    if (status === 'running') {
      return `<div class="stage-placeholder${quadClass} active-behind" data-stage-slot="${slotId}"></div>`;
    }

    if (status === 'loading') {
      return `<div class="stage-placeholder${quadClass}" data-stage-slot="${slotId}">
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
      return `<div class="stage-placeholder${quadClass}" data-stage-slot="${slotId}">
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

    return `<div class="stage-placeholder${quadClass}" data-stage-slot="${slotId}">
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
    const dashboardPanel = document.getElementById('dashboard-panel');
    const automationPanel = document.getElementById('automation-panel');
    const settingsPanel = document.getElementById('settings-panel');
    const stageView = document.getElementById('stage-view');
    const gridSubbar = document.getElementById('grid-subbar');
    const viewportStage = document.getElementById('viewport-stage');

    const isStage = STAGE_VIEWS.has(viewMode);
    if (dashboardPanel) dashboardPanel.hidden = viewMode !== 'dashboard';
    if (automationPanel) automationPanel.hidden = viewMode !== 'automation';
    if (settingsPanel) settingsPanel.hidden = viewMode !== 'settings';
    if (stageView) stageView.hidden = !isStage;
    if (viewMode === 'automation') renderAutomationPanel();

    if (!isStage) {
      if (gridSubbar) gridSubbar.hidden = true;
      scheduleViewportBoundsSync();
      return;
    }

    const isGrid = viewMode === 'grid';
    if (gridSubbar) {
      gridSubbar.hidden = !isGrid;
      if (isGrid) {
        const html = `<div class="grid-subbar-slots">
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
          <button class="grid-mini-btn" type="button" id="grid-hibernate-farms">${escapeHtml(t('topbar.hibernate'))} 1–3</button>
        </div>`;
        if (html !== lastGridSubbarHtml) {
          gridSubbar.innerHTML = html;
          lastGridSubbarHtml = html;
        }
      }
    }

    if (viewportStage) {
      viewportStage.classList.toggle('grid-mode', isGrid);
      const html = isGrid
        ? ACCOUNT_IDS.map((id) => buildStagePlaceholderHtml(id, true)).join('')
        : buildStagePlaceholderHtml(viewMode, false);
      if (html !== lastViewportStageHtml) {
        viewportStage.innerHTML = html;
        lastViewportStageHtml = html;
      }
    }

    scheduleViewportBoundsSync();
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
    document.querySelectorAll('#automation-panel [data-automation-option]').forEach((input) => {
      const key = input.dataset.automationOption;
      if (!AUTOMATION_OPTION_KEYS.includes(key)) return;
      const checked = preferences[key] === true;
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

  async function handleAutoHealToggle(slotId, input, enabled) {
    input.disabled = true;
    try {
      const result = await client.setAutoHeal(slotId, enabled);
      const acceptedStatuses = ['disabled', 'enabled', 'healing', 'resuming', 'queued', 'wrong-game'];
      if (!result || !acceptedStatuses.includes(result.status)) {
        showToast(t('error.requestFailed'), true);
        return;
      }

      const nextEnabled = result.status === 'wrong-game'
        ? false
        : typeof result.enabled === 'boolean' ? result.enabled : enabled;
      automationUi.accounts[slotId].autoHeal = nextEnabled;
      persistAutomationPreferences();
      if (result.status === 'wrong-game') {
        showToast(t('automation.healErrorWrongGame'), true);
      } else if (!nextEnabled) {
        showToast(t('automation.healDisabled', { account: slotDisplayName(slotId) }));
      } else if (result.status === 'queued') {
        showToast(t('automation.healQueued', { account: slotDisplayName(slotId) }));
      } else {
        showToast(t('automation.healEnabled', { account: slotDisplayName(slotId) }));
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

  async function restoreAutoPotionSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => automationUi.accounts[slotId].autoPotion === true);
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        return { slotId, result: await client.setAutoPotion(slotId, true) };
      } catch (error) {
        return { slotId, error };
      }
    }));
    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
    }
  }

  async function restoreAutoHealSettings() {
    const enabledSlots = ACCOUNT_IDS.filter((slotId) => automationUi.accounts[slotId].autoHeal);
    const outcomes = await Promise.all(enabledSlots.map(async (slotId) => {
      try {
        return { slotId, result: await client.setAutoHeal(slotId, true) };
      } catch (error) {
        return { slotId, error };
      }
    }));

    clearWrongGameAutomationPreference(outcomes, 'autoHeal');
    const failedRequest = outcomes.find((outcome) => outcome.error);
    if (failedRequest) {
      showToast(failedRequest.error?.message || t('error.requestFailed'), true);
      return;
    }
    if (outcomes.some((outcome) => outcome.result?.status === 'wrong-game')) {
      showToast(t('automation.healErrorWrongGame'), true);
    }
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

  function renderAboutMetadata() {
    if (!appState) return;
    const verEl = document.getElementById('about-version');
    const dirEl = document.getElementById('about-data-directory');
    if (verEl) verEl.textContent = isBrowserPreview ? t('station.preview') : (appState.version || '—');
    if (dirEl) dirEl.textContent = appState.dataDirectory || '—';
  }

  // ---- Route Scout Drawer --------------------------------------------------------------------
  function computeScoutAutoSignature() {
    if (!appState) return '';
    const slot = appState.slots?.[scoutUi.slotId];
    return JSON.stringify([currentLocale, scoutUi.slotId, scoutUi.pokemonId, scoutUi.mode, scoutUi.unlockedOnly, scoutUi.region,
      automationUi.accounts[scoutUi.slotId]?.autoPotion === true,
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
    const statNames = [['hp', 'HP'], ['atk', 'ATK'], ['def', 'DEF'], ['spAtk', 'SP.ATK'], ['spDef', 'SP.DEF'], ['speed', 'SPD']];
    statsEl.hidden = false;
    statsEl.innerHTML = statNames.map(([key, label]) => `<div class="scout-stat-cell"><b>${label}</b><span>${escapeHtml(formatInt(partner.stats[key] || 0))}</span>${partner.ivs?.[key] != null ? `<i>IV ${escapeHtml(String(partner.ivs[key]))}</i>` : ''}</div>`).join('');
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
          <div class="scout-route-heading">${routeEmblem()}<strong>${escapeHtml(route.title)}</strong><span>${escapeHtml(regionDisplayName(route.region))} · Lv ${escapeHtml(formatInt(route.level))}</span></div>
          <div class="scout-route-metrics"><span>${escapeHtml(t('scout.unbeatable'))}</span></div>
        </div></article>`;
    }
    const primary = mode === 'shiny' || mode === 'shards'
      ? formatEtaFromPerHour(metric)
      : `${formatCompact(metric)} ${modeLabel}/h`;
    const bounty = route.activeBounty ? `<span class="scout-bounty-chip">${escapeHtml(bountyBonusLabel(route.activeBounty.category))} ${'★'.repeat(route.activeBounty.stars)}</span>` : '';
    return `<article class="scout-route-card${index === 0 ? ' top-route' : ''}${!route.accessible ? ' locked-route' : ''}">
      <div class="scout-route-rank">${index + 1}</div><div class="scout-route-content">
        <div class="scout-route-heading">${routeEmblem()}<strong>${escapeHtml(route.title)}</strong><span>${escapeHtml(regionDisplayName(route.region))} · Lv ${escapeHtml(formatInt(route.level))}</span></div>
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
      <div class="scout-featured-heading">${routeEmblem(true)}<div><div class="scout-featured-route-title">${escapeHtml(top.title)}</div><div class="scout-featured-meta">${escapeHtml(regionDisplayName(top.region))} · Lv ${escapeHtml(formatInt(top.level))}</div></div></div>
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
        autoPotion: automationUi.accounts[scoutUi.slotId]?.autoPotion === true,
        accessibleOnly: scoutUi.unlockedOnly, region: scoutUi.mode === 'bounties' ? '' : scoutUi.region,
        // The Bounty Board roughly doubles the cost; only compute it when it is shown.
        includeBountyBoard: scoutUi.mode === 'bounties',
      });
      if (sequence !== scoutUi.reqSeq || !hasCurrentScoutPokemonList(scoutUi.slotId) || response?.reason === 'superseded') return;
      scoutUi.loading = false;
      scoutUi.result = response;
      renderScoutHeaderAndControls();
      renderScoutResults();
      if (!response?.ready && response?.reason === 'catalog-loading') scoutUi.catalogRetryTimer = setTimeout(() => {
        if (scoutUi.open) runScoutCalculation();
      }, 1200);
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
  // ---- Master Render & State Updates --------------------------------------------------------
  function renderAll() {
    if (!appState) return;
    const viewMode = appState.viewMode || 'dashboard';
    renderTopbar();
    if (viewMode === 'dashboard') renderDashboard();
    if (viewMode === 'settings') renderSettings();
    renderStageAndPanels();
    renderAboutMetadata();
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

    const payload = {
      gameUrl: rawUrl,
      autoStartAll: Boolean(document.getElementById('auto-start-all')?.checked),
      lowRamMode: Boolean(document.getElementById('low-ram-mode')?.checked),
      muteFarmsByDefault: Boolean(document.getElementById('mute-farms-default')?.checked),
      farmFpsCap: Number(document.getElementById('farm-fps-cap')?.value) || 15,
      accounts,
    };

    try {
      const nextState = await client.saveConfig(payload);
      // Only discard the edited form once the save succeeded; a rejected URL keeps the edits.
      settingsDirty = false;
      lastSettingsSignature = '';
      applyIncomingState(nextState);
      showToast(t('toast.settingsSaved'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  async function confirmResetSettings() {
    closeModalDialog(document.getElementById('reset-confirm-dialog'));
    try {
      const nextState = await client.resetConfig();
      settingsDirty = false;
      lastSettingsSignature = '';
      applyIncomingState(nextState);
      showToast(t('toast.settingsReset'));
    } catch (err) {
      showToast(err?.message || t('error.requestFailed'), true);
    }
  }

  function wireEvents() {
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && scoutUi.open && !document.querySelector('dialog[open]')) {
        toggleScoutDrawer(false);
      }
    });
    const aboutDialog = document.getElementById('about-dialog');
    const resetDialog = document.getElementById('reset-confirm-dialog');
    wireDialogSafety(aboutDialog);
    wireDialogSafety(resetDialog);

    // ResizeObserver on #viewport-stage for exact native WebContentsView bounds
    const viewportStage = document.getElementById('viewport-stage');
    if (viewportStage && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        scheduleViewportBoundsSync();
      });
      ro.observe(viewportStage);
    }
    window.addEventListener('resize', () => scheduleViewportBoundsSync());

    // Language selector
    document.getElementById('language')?.addEventListener('change', (ev) => {
      setLocale(ev.target.value);
    });

    // Settings form dirty tracking & submit
    const settingsForm = document.getElementById('settings-form');
    settingsForm?.addEventListener('input', () => {
      settingsDirty = true;
    });
    settingsForm?.addEventListener('change', () => {
      settingsDirty = true;
    });
    settingsForm?.addEventListener('submit', saveSettingsForm);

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
      if (key === 'autoHeal') {
        void handleAutoHealToggle(automationUi.slotId, input, input.checked);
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
      if (key === 'autoPotion') {
        void client.setAutoPotion(automationUi.slotId, input.checked).catch((error) => {
          showToast(error?.message || t('error.requestFailed'), true);
        });
        scheduleScoutRefresh(true);
      }
    });

    // Route Scout partner selection and route accessibility filter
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
          try {
            const nextState = await client.startAllSlots();
            applyIncomingState(nextState);
            scheduleViewportBoundsSync(true);
            showToast(t('toast.startedAll'));
          } catch (err) {
            showToast(err?.message || t('error.requestFailed'), true);
          }
          break;
        case 'hibernate-farms-btn':
        case 'grid-hibernate-farms':
          try {
            const nextState = await client.hibernateFarmSlots();
            applyIncomingState(nextState);
            scheduleViewportBoundsSync(true);
            showToast(t('toast.hibernatedFarms'));
          } catch (err) {
            showToast(err?.message || t('error.requestFailed'), true);
          }
          break;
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
    setLocale(preferred);
    wireEvents();

    client.onStateChanged?.((nextState) => {
      applyIncomingState(nextState);
    });

    try {
      const initialState = await client.getState();
      applyIncomingState(initialState);
      scheduleViewportBoundsSync(true);
      await restoreAutoPotionSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
      void restoreAutoHealSettings().catch((error) => {
        showToast(error?.message || t('error.requestFailed'), true);
      });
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
