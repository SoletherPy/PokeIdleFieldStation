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

  const reading = n => Number.isFinite(n) ? Math.max(0, n) : null;

  function readSlotStorage(entry, cacheEntry) {
    if (entry && typeof entry === 'object') {
      return {
        totalBytes: reading(entry.totalBytes),
        cacheBytes: reading(entry.cacheBytes ?? cacheEntry),
      };
    }
    return {
      totalBytes: reading(entry),
      cacheBytes: reading(cacheEntry),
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
      feedback: query('rm-feedback'),
      diagnosticsError: query('rm-diagnostics-error'),
      storageError: query('rm-storage-error'),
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
    let dialogRevision = 0;
    let openingRevision = null;
    let diagnosticsRequest = 0;
    let storageRequest = 0;
    let pollTimer = 0;
    let trimming = false;
    let clearing = false;

    function isOpen() {
      return Boolean(dialogEl && (dialogEl.open || dialogEl.hasAttribute?.('open')));
    }

    function reportAction(message, error) {
      if (!isOpen() || !els.feedback) return onToast(message, error);
      // A regular shell toast is behind the modal backdrop.
      els.feedback.textContent = message;
      els.feedback.classList.toggle('error', error);
      els.feedback.hidden = false;
    }

    const countText = n => Number.isFinite(n) ? fmtInt(n) : '—';
    const memoryText = n => Number.isFinite(n) ? `${fmtInt(n)} MB` : '—';
    const sum = values => values.length && values.every(Number.isFinite)
      ? values.reduce((total, n) => total + n, 0) : null;

    function computeBreakdown(diag) {
      const mem = diag?.memory || diag;
      const slotsMB = mem.slotsMB === undefined ? sum(Object.values(mem.bySlot || {})) : reading(mem.slotsMB);
      const streamsMB = reading(mem.streamsMB);
      const totalMB = reading(mem.totalMB);
      const processes = Array.isArray(diag?.processes) ? diag.processes : [];

      const sumMatching = re => sum(processes
        .filter(p => re.test(`${p.role || ''} ${p.type || ''}`))
        .map(p => p.memoryMB ?? p.workingSetMB));
      const gpuMB = mem.gpuMB === undefined ? sumMatching(/\bgpu\b/i) : reading(mem.gpuMB);
      const shellMB = mem.shellMB === undefined ? sumMatching(/\b(browser|shell|main)\b/i) : reading(mem.shellMB);
      const subtotal = sum([slotsMB, streamsMB, gpuMB, shellMB]);
      const otherMB = mem.otherMB === undefined && totalMB != null && subtotal != null
        ? Math.max(0, totalMB - subtotal) : reading(mem.otherMB);

      return { totalMB, slotsMB, streamsMB, gpuMB, shellMB, otherMB };
    }

    function renderRamOverview(diag) {
      const mem = diag?.memory || diag;
      const breakdown = computeBreakdown(diag);
      if (els.totalRam) {
        const text = memoryText(breakdown.totalMB);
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
        title: `${seg.label}: ${memoryText(seg.value)}`,
      }));

      if (els.ramBar && typeof sparklineMod?.renderStackedBar === 'function') {
        const complete = breakdown.totalMB != null && segments.every(seg => seg.value != null);
        sparklineMod.renderStackedBar(els.ramBar, complete ? segments : []);
      }

      if (els.ramLegend) {
        els.ramLegend.innerHTML = segments
          .map((seg) => `<span class="rm-legend-item" data-segment-legend="${escapeHtml(seg.key)}"><span class="rm-swatch ram-seg-${escapeHtml(seg.key)}" aria-hidden="true"></span><span>${escapeHtml(seg.label)}</span><strong>${escapeHtml(memoryText(seg.value))}</strong></span>`)
          .join('');
      }

      if (els.sparkline && typeof sparklineMod?.renderSparkline === 'function') {
        const rawHistory = Array.isArray(mem.history) ? mem.history : [];
        let series = rawHistory
          .map((point) => (typeof point === 'number' ? point : point?.totalMB))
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
          const baseLabel = proc.platform && slotLabel
            ? slotLabel + ' · ' + getPlatformName(proc.platform)
            : proc.label || proc.name || slotLabel || proc.type || 'Process';
          const roleText = proc.role === 'stream' && proc.mode
            ? tr(translate, `diagnostics.stream.${proc.mode}`, proc.mode)
            : proc.role || proc.type || '';
          const pidText = proc.pid != null ? String(proc.pid) : '—';
          const memMB = proc.memoryMB ?? proc.workingSetMB;
          const cpu = proc.cpuPercent ?? proc.cpuPct ?? proc.cpu;
          rows.push({
            label: baseLabel,
            role: roleText,
            pid: pidText,
            memoryText: memoryText(memMB),
            cpuText: formatCpu(cpu),
          });
        }
      } else {
        const slotsObj = diag?.slots || {};
        const memBySlot = diag?.memory?.bySlot || {};
        for (const slotId of DEFAULT_SLOT_IDS) {
          const slotInfo = slotsObj[slotId] || {};
          const memMB = slotInfo.memoryMB ?? memBySlot[slotId];
          rows.push({
            label: getSlotName(slotId),
            role: slotInfo.status || '—',
            pid: slotInfo.pid != null ? String(slotInfo.pid) : '—',
            memoryText: memoryText(memMB),
            cpuText: formatCpu(slotInfo.cpuPercent ?? slotInfo.cpu),
          });
        }
        const sharedMB = diag?.memory?.sharedMB;
        rows.push({
          label: tr(translate, 'diagnostics.sharedProcess', 'Shell & GPU (shared)'),
          role: 'shared',
          pid: '—',
          memoryText: memoryText(sharedMB),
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
            count: countText(item.count ?? item.workers),
            memoryText: memoryText(item.memoryMB),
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
            count: countText(item.count ?? item.workers ?? item.streams),
            memoryText: memoryText(item.memoryMB),
            cpuText: formatCpu(item.cpuPercent ?? item.cpu),
          });
        }
      } else if (Array.isArray(diag?.processes)) {
        const grouped = new Map();
        for (const proc of diag.processes) {
          if (!proc?.platform) continue;
          const platform = String(proc.platform).toLowerCase();
          const key = platform + ':' + proc.mode;
          const cur = grouped.get(key) || {
            platform,
            mode: proc.mode || '—',
            count: 0,
            memoryMB: 0,
            cpuPercent: 0,
          };
          cur.count += 1;
          cur.memoryMB = sum([cur.memoryMB, proc.memoryMB ?? proc.workingSetMB]);
          cur.cpuPercent = sum([cur.cpuPercent, proc.cpuPercent ?? proc.cpuPct ?? proc.cpu]);
          grouped.set(key, cur);
        }
        for (const item of grouped.values()) {
          rows.push({
            platform: getPlatformName(item.platform),
            mode: item.mode,
            count: fmtInt(item.count),
            memoryText: memoryText(item.memoryMB),
            cpuText: formatCpu(item.cpuPercent),
          });
        }
      }

      if (rows.length === 0) {
        const streamsMB = diag?.memory?.streamsMB;
        if (streamsMB == null && !Array.isArray(streamData)) {
          els.streamsBody.innerHTML = '<tr class="rm-empty-row"><td colspan="5">—</td></tr>';
          return;
        }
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
        <td>${escapeHtml(tr(translate, `diagnostics.stream.${row.mode}`, row.mode))}</td>
        <td class="rm-num">${escapeHtml(row.count)}</td>
        <td class="rm-num">${escapeHtml(row.memoryText)}</td>
        <td class="rm-num">${escapeHtml(row.cpuText)}</td>
      </tr>`).join('');
    }

    function renderStorage(storage) {
      const data = storage || {};
      const totalBytes = reading(data.totalBytes);
      const bySlot = data.bySlot && typeof data.bySlot === 'object' ? data.bySlot : {};
      const cacheBySlot = data.cacheBySlot && typeof data.cacheBySlot === 'object' ? data.cacheBySlot : {};
      const slotKeys = Object.keys(bySlot).length > 0 ? Object.keys(bySlot) : DEFAULT_SLOT_IDS;

      let derivedCacheTotal = 0;
      let hasSlotCache = slotKeys.length > 0;
      const slotRows = slotKeys.map((slotId) => {
        const info = readSlotStorage(bySlot[slotId], cacheBySlot[slotId]);
        if (info.cacheBytes != null) {
          derivedCacheTotal += info.cacheBytes;
        } else {
          hasSlotCache = false;
        }
        return {
          label: getSlotName(slotId),
          totalText: info.totalBytes == null ? '—' : fmtBytes(info.totalBytes),
          cacheText: info.cacheBytes != null ? fmtBytes(info.cacheBytes) : '—',
        };
      });

      const cacheTotal = data.cacheBytes != null
        ? reading(data.cacheBytes)
        : (hasSlotCache ? derivedCacheTotal : null);
      const logsBytes = reading(data.logsBytes);
      const telemetryBytes = reading(data.telemetryBytes);

      if (els.storageTotal) {
        const parts = [`${tr(translate, 'diagnostics.totalDisk', 'Total')}: ${totalBytes != null ? fmtBytes(totalBytes) : '—'}`];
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
      const request = ++diagnosticsRequest;
      let diag;
      try {
        diag = await client.getDiagnostics();
      } finally {
        if (els.diagnosticsError && request === diagnosticsRequest) {
          els.diagnosticsError.hidden = Number.isFinite((diag?.memory || diag)?.totalMB);
        }
      }
      if (request !== diagnosticsRequest || !diag) return null;
      lastDiagnostics = diag;
      renderRamOverview(diag);
      renderProcessesTable(diag);
      renderStreamsTable(diag);
      if (onDiagnostics) onDiagnostics(diag);
      return diag;
    }

    async function refreshStorage() {
      if (typeof client.getStorageUsage !== 'function') return null;
      const request = ++storageRequest;
      let storage;
      try {
        storage = await client.getStorageUsage();
      } finally {
        if (els.storageError && request === storageRequest) els.storageError.hidden = Boolean(storage);
      }
      if (request !== storageRequest || !storage) return null;
      lastStorage = storage;
      renderStorage(storage);
      return storage;
    }

    function setBusy(button, busy) {
      if (!button) return;
      button.disabled = busy;
      button.setAttribute?.('aria-busy', String(busy));
    }

    async function refresh() {
      const revision = dialogRevision;
      setBusy(els.refreshBtn, true);
      await Promise.allSettled([refreshDiagnostics(), refreshStorage()]);
      if (revision !== dialogRevision) return null;
      setBusy(els.refreshBtn, false);
      return { diagnostics: lastDiagnostics, storage: lastStorage };
    }

    async function trimMemory() {
      if (trimming || typeof client.trimMemory !== 'function') return null;
      trimming = true;
      const revision = dialogRevision;
      setBusy(els.trimBtn, true);
      try {
        const result = await client.trimMemory();
        if (revision !== dialogRevision) return null;
        await refreshDiagnostics().catch(() => null);
        if (revision !== dialogRevision) return null;
        const before = reading(result?.beforeMB);
        const after = reading(result?.afterMB);
        const freed = before == null || after == null ? null : reading(result?.freedMB) ?? Math.max(0, before - after);
        reportAction(tr(translate, 'diagnostics.trimResult', 'Trimmed RAM: {before} MB → {after} MB ({freed} MB freed)', {
          before: countText(before),
          after: countText(after),
          freed: countText(freed),
        }), false);
        return result;
      } catch (error) {
        if (revision === dialogRevision) reportAction(error?.message || tr(translate, 'error.requestFailed', 'Action failed.'), true);
        return null;
      } finally {
        trimming = false;
        setBusy(els.trimBtn, false);
      }
    }

    async function clearAllCaches() {
      if (clearing || typeof client.clearAllCaches !== 'function') return null;
      clearing = true;
      const revision = dialogRevision;
      setBusy(els.clearCachesBtn, true);
      try {
        const result = await client.clearAllCaches();
        if (revision !== dialogRevision) return null;
        await refreshStorage().catch(() => null);
        if (revision !== dialogRevision) return null;
        reportAction(tr(translate, 'diagnostics.cachesCleared', 'Cleared HTTP caches for all account partitions (logins preserved).'), false);
        return result;
      } catch (error) {
        if (revision === dialogRevision) reportAction(error?.message || tr(translate, 'error.requestFailed', 'Action failed.'), true);
        return null;
      } finally {
        clearing = false;
        setBusy(els.clearCachesBtn, false);
      }
    }

    function invalidateDialog() {
      dialogRevision++;
      diagnosticsRequest++;
      storageRequest++;
      dialogEl?.ownerDocument?.removeEventListener?.('visibilitychange', syncPolling);
      stopPolling();
    }

    function stopPolling() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = 0;
    }

    // Hidden windows have a separate, policy-driven memory check in main.
    // Only resume a visible dialog, without repeating the disk scan.
    function syncPolling(event) {
      if (!isOpen()) return invalidateDialog();
      if (dialogEl.ownerDocument?.hidden) {
        diagnosticsRequest++;
        stopPolling();
        return;
      }
      if (pollTimer) return;
      let pending = false;
      const poll = async () => {
        if (!isOpen()) return invalidateDialog();
        if (pending || dialogEl.ownerDocument?.hidden) return;
        pending = true;
        try {
          await refreshDiagnostics();
        } catch {
          // Keep the last reading until the next sample arrives.
        } finally {
          pending = false;
        }
      };
      pollTimer = setInterval(poll, pollIntervalMs);
      if (event) void poll();
    }

    async function open() {
      invalidateDialog();
      lastDiagnostics = lastStorage = null;
      for (const el of [els.totalRam, els.storageTotal]) if (el) el.textContent = '—';
      for (const el of [els.ramBar, els.ramLegend, els.sparkline, els.processesBody, els.streamsBody, els.storageBody]) {
        if (el) el.innerHTML = '';
      }
      for (const el of [els.feedback, els.diagnosticsError, els.storageError]) if (el) el.hidden = true;
      if (dialogEl) dialogEl.scrollTop = 0;
      const revision = dialogRevision;
      openingRevision = revision;
      try {
        await openDialog(dialogEl);
      } finally {
        if (openingRevision === revision) openingRevision = null;
      }
      if (revision !== dialogRevision || !isOpen()) return null;
      const result = await refresh();
      if (revision === dialogRevision && isOpen() && pollIntervalMs > 0) {
        dialogEl.ownerDocument?.addEventListener?.('visibilitychange', syncPolling);
        syncPolling();
      }
      return result;
    }

    function close() {
      invalidateDialog();
      return closeDialog(dialogEl);
    }

    const onTrimClick = () => { void trimMemory(); };
    const onClearClick = () => { void clearAllCaches(); };
    const onRefreshClick = () => { void refresh(); };
    const onCloseClick = () => { close(); };
    const onDialogClose = () => {
      // Chromium can deliver the previous close while the next showModal()
      // is still waiting for the native overlay, before the open flag is set.
      if (!isOpen() && openingRevision !== dialogRevision) invalidateDialog();
    };

    els.trimBtn?.addEventListener?.('click', onTrimClick);
    els.clearCachesBtn?.addEventListener?.('click', onClearClick);
    els.refreshBtn?.addEventListener?.('click', onRefreshClick);
    els.closeBtn?.addEventListener?.('click', onCloseClick);
    dialogEl?.addEventListener?.('close', onDialogClose);

    function destroy() {
      invalidateDialog();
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
