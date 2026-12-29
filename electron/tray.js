'use strict';

/**
 * Tracks application quit intent so closeToTray only hides the main window on user
 * close-button clicks and never traps OS shutdown, restart, or app.quit().
 *
 * Main-process wiring:
 *   const quitLifecycle = createQuitLifecycle();
 *   app.on('before-quit', () => { quitLifecycle.markQuitting(); ... });
 *   mainWindow.on('close', (event) => {
 *     if (quitLifecycle.shouldHideOnClose({ closeToTray: cfg.closeToTray, isSmokeTest: IS_SMOKE_TEST })) {
 *       event.preventDefault();
 *       mainWindow.hide();
 *     }
 *   });
 */
function createQuitLifecycle() {
  let quitting = false;
  return {
    isQuitting() {
      return quitting;
    },
    markQuitting() {
      quitting = true;
    },
    reset() {
      quitting = false;
    },
    shouldHideOnClose({ closeToTray = false, isSmokeTest = false } = {}) {
      return Boolean(closeToTray) && !quitting && !isSmokeTest;
    },
  };
}

function resolveExistsSync({ fs: fsModule, existsSync } = {}) {
  if (typeof existsSync === 'function') return existsSync;
  if (fsModule && typeof fsModule.existsSync === 'function') {
    return fsModule.existsSync.bind(fsModule);
  }
  return null;
}

function selectTrayIcon({
  nativeImage,
  iconPngPath,
  iconIcoPath,
  platform = process.platform,
  fs: fsModule,
  existsSync,
} = {}) {
  const checkExists = resolveExistsSync({ fs: fsModule, existsSync });
  if (platform === 'win32') {
    if (typeof iconIcoPath === 'string' && iconIcoPath.trim()) {
      if (!checkExists) {
        return iconIcoPath;
      }
      let icoExists = false;
      try {
        icoExists = Boolean(checkExists(iconIcoPath));
      } catch {
        icoExists = false;
      }
      if (icoExists) {
        return iconIcoPath;
      }
    }
    if (typeof iconPngPath === 'string' && iconPngPath.trim()) {
      return iconPngPath;
    }
  }

  if (nativeImage && typeof nativeImage.createFromPath === 'function' && typeof iconPngPath === 'string' && iconPngPath.trim()) {
    try {
      const image = nativeImage.createFromPath(iconPngPath);
      const isEmpty = typeof image?.isEmpty === 'function' ? image.isEmpty() : false;
      if (image && !isEmpty) {
        if (typeof image.resize === 'function') {
          return image.resize({ width: 18, height: 18 });
        }
        return image;
      }
    } catch {
      // Fall through to empty or path fallback.
    }
  }

  if (nativeImage && typeof nativeImage.createEmpty === 'function') {
    try {
      return nativeImage.createEmpty();
    } catch {
      // Ignore fallback error.
    }
  }

  return iconPngPath || iconIcoPath || null;
}

function formatTrayTooltip({ labels = {}, activeCount = 0, totalSlots = 4, totalMB = 0 } = {}) {
  if (typeof labels.tooltip === 'string' && labels.tooltip.trim()) {
    return labels.tooltip.trim();
  }
  const title = typeof labels.title === 'string' && labels.title.trim()
    ? labels.title.trim()
    : 'Field Station';
  const activeWord = typeof labels.active === 'string' && labels.active.trim()
    ? labels.active.trim()
    : 'active';
  const active = Math.max(0, Math.round(Number(activeCount) || 0));
  const total = Math.max(0, Math.round(Number(totalSlots) || 0));
  const memory = Number.isFinite(totalMB) ? ` · ${Math.max(0, Math.round(totalMB))} MB` : '';
  return `${title} — ${active}/${total} ${activeWord}${memory}`;
}

function createTrayController({
  Tray,
  Menu,
  nativeImage,
  iconPngPath,
  iconIcoPath,
  platform = process.platform,
  fs: fsModule,
  existsSync,
  onToggleWindow,
  onNavigate,
  onStartAll,
  onHibernateFarms,
  onTrimRam,
  onQuit,
} = {}) {
  if (typeof Tray !== 'function') {
    return {
      supported: false,
      update() {},
      destroy() {},
      getTray() { return null; },
    };
  }

  let tray = null;
  const icon = selectTrayIcon({
    nativeImage,
    iconPngPath,
    iconIcoPath,
    platform,
    fs: fsModule,
    existsSync,
  });
  try {
    tray = new Tray(icon);
  } catch {
    if (platform === 'win32' && icon === iconIcoPath && typeof iconPngPath === 'string' && iconPngPath.trim()) {
      try {
        const fallbackIcon = selectTrayIcon({
          nativeImage,
          iconPngPath,
          iconIcoPath: null,
          platform: 'linux',
          fs: fsModule,
          existsSync,
        });
        tray = new Tray(fallbackIcon);
      } catch {
        tray = null;
      }
    }
    if (!tray) {
      return {
        supported: false,
        update() {},
        destroy() {},
        getTray() { return null; },
      };
    }
  }

  if (typeof tray.on === 'function') {
    tray.on('click', () => {
      onToggleWindow?.();
    });
    tray.on('double-click', () => {
      onToggleWindow?.();
    });
  }

  // Layout changes and telemetry call update frequently. Only the tooltip depends
  // on the live counters. Keep the native menu intact until a label changes.
  let menuLabels = null;
  let lastTooltip = null;
  function update({ labels = {}, activeCount = 0, totalSlots = 4, totalMB = 0 } = {}) {
    if (!tray || tray.isDestroyed?.()) return;

    const text = {
      showHide: labels.showHide || 'Show / Hide',
      dashboard: labels.dashboard || 'Dashboard',
      grid: labels.grid || 'Grid',
      startAll: labels.startAll || 'Start all',
      hibernateFarms: labels.hibernateFarms || 'Hibernate farms',
      trimRam: labels.trimRam || 'Trim RAM',
      quit: labels.quit || 'Quit',
    };

    if (Menu && typeof Menu.buildFromTemplate === 'function' && typeof tray.setContextMenu === 'function' &&
        (!menuLabels || Object.keys(text).some(key => text[key] !== menuLabels[key]))) {
      const template = [
        { label: text.showHide, click: () => onToggleWindow?.() },
        { type: 'separator' },
        { label: text.dashboard, click: () => onNavigate?.('dashboard') },
        { label: text.grid, click: () => onNavigate?.('grid') },
        { type: 'separator' },
        { label: text.startAll, click: () => onStartAll?.() },
        { label: text.hibernateFarms, click: () => onHibernateFarms?.() },
        { label: text.trimRam, click: () => onTrimRam?.() },
        { type: 'separator' },
        { label: text.quit, click: () => onQuit?.() },
      ];
      tray.setContextMenu(Menu.buildFromTemplate(template));
      menuLabels = text;
    }

    if (typeof tray.setToolTip === 'function') {
      const tooltip = formatTrayTooltip({ labels, activeCount, totalSlots, totalMB });
      if (tooltip !== lastTooltip) {
        tray.setToolTip(tooltip);
        lastTooltip = tooltip;
      }
    }
  }

  function destroy() {
    if (!tray) return;
    try {
      if (!tray.isDestroyed?.() && typeof tray.destroy === 'function') {
        tray.destroy();
      }
    } finally {
      tray = null;
    }
  }

  update();

  return {
    supported: true,
    update,
    destroy,
    getTray() {
      return tray;
    },
  };
}

module.exports = {
  createQuitLifecycle,
  selectTrayIcon,
  formatTrayTooltip,
  createTrayController,
};
