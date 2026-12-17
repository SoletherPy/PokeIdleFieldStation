(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.FieldStation = root.FieldStation || {};

  const DEFAULT_SLOT_IDS = ['main', 'farm-1', 'farm-2', 'farm-3'];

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

  function defaultSlotLabel(slotId) {
    if (slotId === 'main') return 'Main';
    const match = String(slotId || '').match(/^farm-(\d+)$/);
    return match ? `Farm ${match[1]}` : String(slotId || '');
  }

  function fallbackFormatInt(value) {
    const n = Number(value);
    return Number.isFinite(n) ? String(Math.round(n)) : '0';
  }

  function fallbackFormatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let val = n;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
  }

  function readSlotStorage(entry, cacheEntry) {
    if (entry && typeof entry === 'object') {
      return {
        totalBytes: Math.max(0, Number(entry.totalBytes) || 0),
        cacheBytes: entry.cacheBytes != null
          ? Math.max(0, Number(entry.cacheBytes) || 0)
          : (cacheEntry != null ? Math.max(0, Number(cacheEntry) || 0) : null),
      };
    }
    return {
      totalBytes: Math.max(0, Number(entry) || 0),
      cacheBytes: cacheEntry != null ? Math.max(0, Number(cacheEntry) || 0) : null,
    };
  }

  function formatCpu(cpu) {
    if (
      cpu === null ||
      cpu === undefined ||
      cpu === '' ||
      typeof cpu === 'boolean' ||
      (typeof cpu === 'string' && !cpu.trim())
    ) {
      return '—';
    }
    const n = Number(cpu);
    if (!Number.isFinite(n)) return '—';
    return `${n.toFixed(1)}%`;
  }

  function init(options = {}) {
    const dialogEl = options.dialogEl || null;
    const query = (id) => (dialogEl?.querySelector ? dialogEl.querySelector(`#${id}`) : null);

    const els = {
      totalRam: options.totalRamEl || query('rm-total-ram'),
      ramBar: options.ramBarEl || query('rm-ram-bar'),
      ramLegend: options.ramLegendEl || query('rm-ram-legend'),
      sparkline: options.sparklineEl || query('rm-ram-sparkline'),
      processesBody: options.processesBodyEl || query('rm-processes-body'),
      streamsBody: options.streamsBodyEl || query('rm-streams-body'),
      storageTotal: options.storageTotalEl || query('rm-storage-total'),
      storageBody: options.storageBodyEl || query('rm-storage-body'),
      trimBtn: options.trimBtn || query('rm-trim-btn'),
      clearCachesBtn: options.clearCachesBtn || query('rm-clear-caches-btn'),
      refreshBtn: options.refreshBtn || query('rm-refresh-btn'),
      closeBtn: options.closeBtn || query('rm-close-btn'),
    };

    const client = options.client || {};
    const sparklineMod = options.sparkline || root.FieldStation?.sparkline || null;
    const formatMod = options.format || root.FieldStation?.format || null;
    const fmtInt = (val) => (typeof formatMod?.formatInt === 'function' ? formatMod.formatInt(val) : fallbackFormatInt(val));
    const fmtBytes = (val) => (typeof formatMod?.formatBytes === 'function' ? formatMod.formatBytes(val) : fallbackFormatBytes(val));

    const getSlotName = typeof options.getSlotName === 'function' ? options.getSlotName : defaultSlotLabel;
    const getPlatformName = typeof options.getPlatformName === 'function'
      ? options.getPlatformName
      : (platform) => (platform === 'kick' ? 'Kick' : 'Twitch');
    const translate = options.t;
    const onToast = typeof options.onToast === 'function' ? options.onToast : () => {};
    const onDiagnostics = typeof options.onDiagnostics === 'function' ? options.onDiagnostics : null;
    const pollIntervalMs = Number.isFinite(Number(options.pollIntervalMs))
      ? Math.max(0, Number(options.pollIntervalMs))
      : 3000;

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

    let lastDiagnostics = null;
    let lastStorage = null;
    let refreshSeq = 0;
    let pollTimer = 0;
    let trimming = false;
    let clearing = false;

    function isOpen() {
      return Boolean(dialogEl && (dialogEl.open || dialogEl.hasAttribute?.('open')));
    }

    function computeBreakdown(diag) {
      const mem = diag?.memory || {};
      const bySlot = mem.bySlot || {};
      const slotsMB = Number.isFinite(Number(mem.slotsMB))
        ? Math.max(0, Number(mem.slotsMB))
        : Object.values(bySlot).reduce((sum, val) => sum + Math.max(0, Number(val) || 0), 0);
      const streamsMB = Math.max(0, Number(mem.streamsMB) || 0);
      const totalMB = Math.max(0, Number(mem.totalMB) || 0);
      const processes = Array.isArray(diag?.processes) ? diag.processes : [];

      const sumMatching = (re) => processes.reduce((sum, proc) => {
        const tag = `${proc?.role || ''} ${proc?.type || ''}`;
        if (!re.test(tag)) return sum;
        const mb = Number(proc.memoryMB ?? proc.workingSetMB ?? 0);
        return sum + (Number.isFinite(mb) && mb > 0 ? mb : 0);
      }, 0);

      const gpuMB = Number.isFinite(Number(mem.gpuMB))
        ? Math.max(0, Number(mem.gpuMB))
        : Math.round(sumMatching(/\bgpu\b/i));

      const shellMB = Number.isFinite(Number(mem.shellMB))
        ? Math.max(0, Number(mem.shellMB))
        : (processes.length > 0 ? Math.round(sumMatching(/\b(browser|shell|main)\b/i)) : 0);

      const otherMB = Number.isFinite(Number(mem.otherMB))
        ? Math.max(0, Number(mem.otherMB))
        : Math.max(0, totalMB - slotsMB - streamsMB - gpuMB - shellMB);

      return { totalMB, slotsMB, streamsMB, gpuMB, shellMB, otherMB };
    }

    function renderRamOverview(diag) {
      const mem = diag?.memory || {};
      const breakdown = computeBreakdown(diag);
      if (els.totalRam) {
        const text = `${fmtInt(breakdown.totalMB)} MB`;
        if (els.totalRam.textContent !== text) els.totalRam.textContent = text;
      }

      const segments = [
        { key: 'slots', value: breakdown.slotsMB, label: tr(translate, 'diagnostics.segSlots', 'Sessions') },
        { key: 'streams', value: breakdown.streamsMB, label: tr(translate, 'diagnostics.segStreams', 'Stream Farm') },
        { key: 'gpu', value: breakdown.gpuMB, label: tr(translate, 'diagnostics.segGpu', 'GPU') },
        { key: 'shell', value: breakdown.shellMB, label: tr(translate, 'diagnostics.segShell', 'Shell') },
        { key: 'other', value: breakdown.otherMB, label: tr(translate, 'diagnostics.segOther', 'Other') },
      ].map((seg) => ({
        ...seg,
        title: `${seg.label}: ${fmtInt(seg.value)} MB`,
      }));

      if (els.ramBar && typeof sparklineMod?.renderStackedBar === 'function') {
        sparklineMod.renderStackedBar(els.ramBar, segments);
      }

      if (els.ramLegend) {
        els.ramLegend.innerHTML = segments
          .map((seg) => `<span class="rm-legend-item" data-segment-legend="${escapeHtml(seg.key)}"><span class="rm-swatch ram-seg-${escapeHtml(seg.key)}" aria-hidden="true"></span><span>${escapeHtml(seg.label)}</span><strong>${escapeHtml(fmtInt(seg.value))} MB</strong></span>`)
          .join('');
      }

      if (els.sparkline && typeof sparklineMod?.renderSparkline === 'function') {
        const rawHistory = Array.isArray(mem.history) ? mem.history : [];
        let series = rawHistory
          .map((point) => (typeof point === 'number' ? point : Number(point?.totalMB)))
          .filter(Number.isFinite);
        if (series.length === 0 && breakdown.totalMB > 0) {
          series = [breakdown.totalMB];
        }
        sparklineMod.renderSparkline(els.sparkline, series, { min: 0 });
      }
    }

    function renderProcessesTable(diag) {
      if (!els.processesBody) return;
      const processes = Array.isArray(diag?.processes) ? diag.processes : [];
      const rows = [];

      if (processes.length > 0) {
        for (const proc of processes) {
          const slotLabel = proc.slotId ? getSlotName(proc.slotId) : '';
          const baseLabel = proc.label || proc.name || slotLabel || proc.type || 'Process';
          const roleText = proc.role || proc.type || '';
          const pidText = proc.pid != null ? String(proc.pid) : '—';
          const memMB = Number(proc.memoryMB ?? proc.workingSetMB ?? 0);
          const cpu = proc.cpuPercent ?? proc.cpu;
          rows.push({
            label: baseLabel,
            role: roleText,
            pid: pidText,
            memoryText: `${fmtInt(memMB)} MB`,
            cpuText: formatCpu(cpu),
          });
        }
      } else {
        const slotsObj = diag?.slots || {};
        const memBySlot = diag?.memory?.bySlot || {};
        for (const slotId of DEFAULT_SLOT_IDS) {
          const slotInfo = slotsObj[slotId] || {};
          const memMB = Number(slotInfo.memoryMB ?? memBySlot[slotId] ?? 0);
          rows.push({
            label: getSlotName(slotId),
            role: slotInfo.status || 'hibernated',
            pid: slotInfo.pid != null ? String(slotInfo.pid) : '—',
            memoryText: `${fmtInt(memMB)} MB`,
            cpuText: formatCpu(slotInfo.cpuPercent ?? slotInfo.cpu),
          });
        }
        const sharedMB = Number(diag?.memory?.sharedMB) || 0;
        rows.push({
          label: tr(translate, 'diagnostics.sharedProcess', 'Shell & GPU (shared)'),
          role: 'shared',
          pid: '—',
          memoryText: `${fmtInt(sharedMB)} MB`,
          cpuText: '—',
        });
      }

      els.processesBody.innerHTML = rows.map((row) => `<tr>
        <td><strong>${escapeHtml(row.label)}</strong></td>
        <td><span class="rm-role">${escapeHtml(row.role)}</span></td>
        <td class="rm-num">${escapeHtml(row.pid)}</td>
        <td class="rm-num">${escapeHtml(row.memoryText)}</td>
        <td class="rm-num">${escapeHtml(row.cpuText)}</td>
      </tr>`).join('');
    }

    function renderStreamsTable(diag) {
      if (!els.streamsBody) return;
      const rows = [];
      const streamData = diag?.streams || diag?.streamFarm || null;

      if (Array.isArray(streamData)) {
        for (const item of streamData) {
          rows.push({
            platform: getPlatformName(item.platform),
            mode: item.mode || '—',
            count: fmtInt(item.count ?? item.workers ?? 0),
            memoryText: `${fmtInt(item.memoryMB ?? 0)} MB`,
            cpuText: formatCpu(item.cpuPercent ?? item.cpu),
          });
        }
      } else if (streamData && typeof streamData === 'object') {
        for (const platform of ['twitch', 'kick']) {
          const item = streamData[platform];
          if (!item) continue;
          rows.push({
            platform: getPlatformName(platform),
            mode: item.mode || '—',
            count: fmtInt(item.count ?? item.workers ?? item.streams ?? 0),
            memoryText: `${fmtInt(item.memoryMB ?? 0)} MB`,
            cpuText: formatCpu(item.cpuPercent ?? item.cpu),
          });
        }
      } else if (Array.isArray(diag?.processes)) {
        const grouped = new Map();
        for (const proc of diag.processes) {
          if (!proc?.platform) continue;
          const key = String(proc.platform).toLowerCase();
          const cur = grouped.get(key) || {
            platform: key,
            mode: proc.mode || '—',
            count: 0,
            memoryMB: 0,
            cpuPercent: 0,
            hasCpu: false,
          };
          cur.count += 1;
          cur.memoryMB += Math.max(0, Number(proc.memoryMB ?? proc.workingSetMB ?? 0));
          const cpu = Number(proc.cpuPercent ?? proc.cpu);
          if (Number.isFinite(cpu)) {
            cur.cpuPercent += cpu;
            cur.hasCpu = true;
          }
          grouped.set(key, cur);
        }
        for (const item of grouped.values()) {
          rows.push({
            platform: getPlatformName(item.platform),
            mode: item.mode,
            count: fmtInt(item.count),
            memoryText: `${fmtInt(item.memoryMB)} MB`,
            cpuText: item.hasCpu ? formatCpu(item.cpuPercent) : '—',
          });
        }
      }

      if (rows.length === 0) {
        const streamsMB = Number(diag?.memory?.streamsMB) || 0;
        if (streamsMB > 0) {
          rows.push({
            platform: tr(translate, 'diagnostics.segStreams', 'Stream Farm'),
            mode: '—',
            count: '—',
            memoryText: `${fmtInt(streamsMB)} MB`,
            cpuText: '—',
          });
        }
      }

      if (rows.length === 0) {
        els.streamsBody.innerHTML = `<tr class="rm-empty-row"><td colspan="5">${escapeHtml(tr(translate, 'diagnostics.noStreamsActive', 'No active Stream Farm processes'))}</td></tr>`;
        return;
      }

      els.streamsBody.innerHTML = rows.map((row) => `<tr>
        <td><strong>${escapeHtml(row.platform)}</strong></td>
        <td>${escapeHtml(row.mode)}</td>
        <td class="rm-num">${escapeHtml(row.count)}</td>
        <td class="rm-num">${escapeHtml(row.memoryText)}</td>
        <td class="rm-num">${escapeHtml(row.cpuText)}</td>
      </tr>`).join('');
    }

    function renderStorage(storage) {
      const data = storage || {};
      const totalBytes = Math.max(0, Number(data.totalBytes) || 0);
      const bySlot = data.bySlot && typeof data.bySlot === 'object' ? data.bySlot : {};
      const cacheBySlot = data.cacheBySlot && typeof data.cacheBySlot === 'object' ? data.cacheBySlot : {};
      const slotKeys = Object.keys(bySlot).length > 0 ? Object.keys(bySlot) : DEFAULT_SLOT_IDS;

      let derivedCacheTotal = 0;
      let hasSlotCache = false;
      const slotRows = slotKeys.map((slotId) => {
        const info = readSlotStorage(bySlot[slotId], cacheBySlot[slotId]);
        if (info.cacheBytes != null) {
          hasSlotCache = true;
          derivedCacheTotal += info.cacheBytes;
        }
        return {
          label: getSlotName(slotId),
          totalText: fmtBytes(info.totalBytes),
          cacheText: info.cacheBytes != null ? fmtBytes(info.cacheBytes) : '—',
        };
      });

      const cacheTotal = data.cacheBytes != null
        ? Math.max(0, Number(data.cacheBytes) || 0)
        : (hasSlotCache ? derivedCacheTotal : null);
      const logsBytes = data.logsBytes != null ? Math.max(0, Number(data.logsBytes) || 0) : null;
      const telemetryBytes = data.telemetryBytes != null ? Math.max(0, Number(data.telemetryBytes) || 0) : null;

      if (els.storageTotal) {
        const parts = [`${tr(translate, 'diagnostics.totalDisk', 'Total')}: ${fmtBytes(totalBytes)}`];
        if (cacheTotal != null) parts.push(`${tr(translate, 'diagnostics.cacheDisk', 'Cache')}: ${fmtBytes(cacheTotal)}`);
        if (logsBytes != null) parts.push(`${tr(translate, 'diagnostics.logsDisk', 'Logs')}: ${fmtBytes(logsBytes)}`);
        if (telemetryBytes != null) parts.push(`${tr(translate, 'diagnostics.telemetryDisk', 'Telemetry')}: ${fmtBytes(telemetryBytes)}`);
        els.storageTotal.textContent = parts.join(' · ');
      }

      if (els.storageBody) {
        els.storageBody.innerHTML = slotRows.map((row) => `<tr>
          <td><strong>${escapeHtml(row.label)}</strong></td>
          <td class="rm-num">${escapeHtml(row.totalText)}</td>
          <td class="rm-num">${escapeHtml(row.cacheText)}</td>
        </tr>`).join('');
      }
    }

    function renderAll(diag, storage) {
      if (diag) renderRamOverview(diag);
      if (diag) renderProcessesTable(diag);
      if (diag) renderStreamsTable(diag);
      if (storage) renderStorage(storage);
    }

    async function refreshDiagnostics() {
      if (typeof client.getDiagnostics !== 'function') return null;
      const diag = await client.getDiagnostics();
      lastDiagnostics = diag;
      renderRamOverview(diag);
      renderProcessesTable(diag);
      renderStreamsTable(diag);
      if (onDiagnostics) onDiagnostics(diag);
      return diag;
    }

    async function refreshStorage() {
      if (typeof client.getStorageUsage !== 'function') return null;
      const storage = await client.getStorageUsage();
      lastStorage = storage;
      renderStorage(storage);
      return storage;
    }

    async function refresh() {
      const seq = ++refreshSeq;
      const [diagResult, storageResult] = await Promise.allSettled([
        typeof client.getDiagnostics === 'function' ? client.getDiagnostics() : Promise.resolve(null),
        typeof client.getStorageUsage === 'function' ? client.getStorageUsage() : Promise.resolve(null),
      ]);
      if (seq !== refreshSeq) return null;

      if (diagResult.status === 'fulfilled' && diagResult.value) {
        lastDiagnostics = diagResult.value;
        renderRamOverview(lastDiagnostics);
        renderProcessesTable(lastDiagnostics);
        renderStreamsTable(lastDiagnostics);
        if (onDiagnostics) onDiagnostics(lastDiagnostics);
      }
      if (storageResult.status === 'fulfilled' && storageResult.value) {
        lastStorage = storageResult.value;
        renderStorage(lastStorage);
      }
      return { diagnostics: lastDiagnostics, storage: lastStorage };
    }

    async function trimMemory() {
      if (trimming || typeof client.trimMemory !== 'function') return null;
      trimming = true;
      if (els.trimBtn) els.trimBtn.disabled = true;
      const beforeFallback = Number(lastDiagnostics?.memory?.totalMB) || 0;
      try {
        const result = await client.trimMemory();
        const fresh = await refreshDiagnostics().catch(() => null);
        const before = Number.isFinite(Number(result?.beforeMB))
          ? Number(result.beforeMB)
          : beforeFallback;
        const after = Number.isFinite(Number(result?.afterMB))
          ? Number(result.afterMB)
          : (Number(fresh?.memory?.totalMB) || before);
        const freed = Number.isFinite(Number(result?.freedMB))
          ? Number(result.freedMB)
          : Math.max(0, before - after);
        onToast(tr(translate, 'diagnostics.trimResult', 'Trimmed RAM: {before} MB → {after} MB ({freed} MB freed)', {
          before: fmtInt(before),
          after: fmtInt(after),
          freed: fmtInt(freed),
        }), false);
        return result;
      } catch (error) {
        onToast(error?.message || tr(translate, 'error.requestFailed', 'Action failed.'), true);
        return null;
      } finally {
        trimming = false;
        if (els.trimBtn) els.trimBtn.disabled = false;
      }
    }

    async function clearAllCaches() {
      if (clearing || typeof client.clearAllCaches !== 'function') return null;
      clearing = true;
      if (els.clearCachesBtn) els.clearCachesBtn.disabled = true;
      try {
        const result = await client.clearAllCaches();
        await refreshStorage().catch(() => null);
        onToast(tr(translate, 'diagnostics.cachesCleared', 'Cleared HTTP caches for all account partitions (logins preserved).'), false);
        return result;
      } catch (error) {
        onToast(error?.message || tr(translate, 'error.requestFailed', 'Action failed.'), true);
        return null;
      } finally {
        clearing = false;
        if (els.clearCachesBtn) els.clearCachesBtn.disabled = false;
      }
    }

    function stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = 0;
      }
    }

    function startPolling() {
      stopPolling();
      if (pollIntervalMs > 0) {
        pollTimer = setInterval(() => {
          if (isOpen()) {
            void refreshDiagnostics().catch(() => {});
          } else {
            stopPolling();
          }
        }, pollIntervalMs);
      }
    }

    async function open() {
      const openResult = openDialog(dialogEl);
      if (openResult && typeof openResult.then === 'function') {
        await openResult;
      }
      await refresh();
      startPolling();
      return { diagnostics: lastDiagnostics, storage: lastStorage };
    }

    function close() {
      stopPolling();
      return closeDialog(dialogEl);
    }

    const onTrimClick = () => { void trimMemory(); };
    const onClearClick = () => { void clearAllCaches(); };
    const onRefreshClick = () => { void refresh(); };
    const onCloseClick = () => { close(); };
    const onDialogClose = () => { stopPolling(); };

    els.trimBtn?.addEventListener?.('click', onTrimClick);
    els.clearCachesBtn?.addEventListener?.('click', onClearClick);
    els.refreshBtn?.addEventListener?.('click', onRefreshClick);
    els.closeBtn?.addEventListener?.('click', onCloseClick);
    dialogEl?.addEventListener?.('close', onDialogClose);

    function destroy() {
      stopPolling();
      els.trimBtn?.removeEventListener?.('click', onTrimClick);
      els.clearCachesBtn?.removeEventListener?.('click', onClearClick);
      els.refreshBtn?.removeEventListener?.('click', onRefreshClick);
      els.closeBtn?.removeEventListener?.('click', onCloseClick);
      dialogEl?.removeEventListener?.('close', onDialogClose);
    }

    return {
      open,
      close,
      refresh,
      refreshDiagnostics,
      refreshStorage,
      trimMemory,
      clearAllCaches,
      renderAll,
      isOpen,
      getLastDiagnostics: () => lastDiagnostics,
      getLastStorage: () => lastStorage,
      destroy,
    };
  }

  const api = {
    init,
  };

  root.FieldStation.resourceMonitor = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
