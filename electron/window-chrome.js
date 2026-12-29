'use strict';

const THEME_CHROME_COLORS = Object.freeze({
  lookout: Object.freeze({ bg: '#0c1411', overlay: '#101a16', symbol: '#e4ebe5' }),
  midnight: Object.freeze({ bg: '#090d12', overlay: '#0e141c', symbol: '#e6edf5' }),
  'pine-contrast': Object.freeze({ bg: '#070c09', overlay: '#0c130f', symbol: '#f4f8f5' }),
  'amber-dusk': Object.freeze({ bg: '#15100d', overlay: '#1d1612', symbol: '#f2e8df' }),
});

const TITLE_BAR_HEIGHT = 42;

function resolveThemeChromeColors(theme) {
  return THEME_CHROME_COLORS[theme] || THEME_CHROME_COLORS.lookout;
}

function buildWindowChromeOptions({
  platform = process.platform,
  theme = 'lookout',
  safeBounds = {},
  preloadPath,
  appIconPath,
  title = 'PokeIdle Field Station',
} = {}) {
  const colors = resolveThemeChromeColors(theme);
  const options = {
    ...safeBounds,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title,
    backgroundColor: colors.bg,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  };

  if (appIconPath) {
    options.icon = appIconPath;
  }

  if (platform === 'darwin') {
    options.titleBarStyle = 'hiddenInset';
    options.trafficLightPosition = { x: 14, y: 14 };
  } else {
    options.titleBarStyle = 'hidden';
    options.titleBarOverlay = {
      color: colors.overlay,
      symbolColor: colors.symbol,
      height: TITLE_BAR_HEIGHT,
    };
  }

  return options;
}

function applyThemeToChrome(mainWindow, views = [], theme = 'lookout') {
  const colors = resolveThemeChromeColors(theme);
  if (!mainWindow || mainWindow.isDestroyed?.()) return;

  try {
    mainWindow.setBackgroundColor?.(colors.bg);
  } catch {
    // Ignore unsupported background updates.
  }

  try {
    if (typeof mainWindow.setTitleBarOverlay === 'function') {
      mainWindow.setTitleBarOverlay({
        color: colors.overlay,
        symbolColor: colors.symbol,
        height: TITLE_BAR_HEIGHT,
      });
    }
  } catch {
    // Unsupported on macOS or some Linux window managers; fall back cleanly.
  }

  if (!views) return;
  for (const view of views) {
    if (!view || view.webContents?.isDestroyed?.()) continue;
    try {
      view.setBackgroundColor?.(colors.bg);
    } catch {
      // Ignore view background errors on teardown.
    }
  }
}

function resolveShortcutCommand(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.isAutoRepeat) return null;
  if (input.alt) return null;

  const isMod = platform === 'darwin'
    ? (Boolean(input.meta) && !input.control)
    : (Boolean(input.control) && !input.meta);
  if (!isMod) return null;

  const key = String(input.key || '').toLowerCase();
  const shift = Boolean(input.shift);

  if (shift) {
    if (key === 'a') return 'view-automation';
    if (key === 's') return 'view-streams';
    if (key === 'h') return 'hibernate-farms';
    return null;
  }

  switch (key) {
    case 'k': return 'open-palette';
    case '0': return 'view-dashboard';
    case '1': return 'view-slot-1';
    case '2': return 'view-slot-2';
    case '3': return 'view-slot-3';
    case '4': return 'view-slot-4';
    case 'g': return 'view-grid';
    case ',': return 'view-settings';
    case 'b': return 'toggle-scout';
    case 'm': return 'toggle-mute';
    case 'r': return 'reload-slot';
    default: return null;
  }
}

function attachShortcutForwarder(webContents, onCommand, { platform = process.platform } = {}) {
  if (!webContents || typeof webContents.on !== 'function') {
    return () => {};
  }

  const listener = (event, input) => {
    const command = resolveShortcutCommand(input, platform);
    if (!command) return;
    event?.preventDefault?.();
    onCommand?.(command);
  };

  webContents.on('before-input-event', listener);
  return () => {
    webContents.removeListener?.('before-input-event', listener);
  };
}

function bgraToRgba(bitmapBuffer) {
  if (!bitmapBuffer || !bitmapBuffer.length) {
    return new Uint8Array(0);
  }
  const len = bitmapBuffer.length - (bitmapBuffer.length % 4);
  const rgba = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    rgba[i] = bitmapBuffer[i + 2];
    rgba[i + 1] = bitmapBuffer[i + 1];
    rgba[i + 2] = bitmapBuffer[i];
    rgba[i + 3] = bitmapBuffer[i + 3];
  }
  return rgba;
}

async function capturePageWithTimeout(wc, timeoutMs) {
  let timer = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      // Keep the timer ref'd until cleared in finally so Node's event loop does not exit
      // before an awaited capturePage() timeout can fire (Node 22 node:test).
      timer = setTimeout(() => reject(new Error('capturePage timeout')), timeoutMs);
    });
    // A just-resized WebContentsView may still be waiting for its compositor.
    // Retry empty frames within the original deadline, without recapturing ready views.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (wc.isDestroyed?.()) return null;
      const capture = Promise.resolve(wc.capturePage()).catch(error => {
        // Chromium can reject instead of returning an empty NativeImage during resize.
        if (error?.message === 'UnknownVizError' ||
            error?.message === 'Current display surface not available for capture') return null;
        throw error;
      });
      const image = await Promise.race([capture, timeoutPromise]);
      if (image && !image.isEmpty?.()) return image;
      if (attempt < 2) await Promise.race([new Promise(resolve => setTimeout(resolve, 16)), timeoutPromise]);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function captureStageFrame(
  mainWindow,
  visibleEntries = [],
  { maxWidth = 960, timeoutMs = 150 } = {},
) {
  if (!mainWindow || mainWindow.isDestroyed?.()) return null;

  const safeMaxWidth = Math.max(64, Math.round(Number(maxWidth) || 960));
  const safeTimeoutMs = Math.max(10, Math.min(2000, Number(timeoutMs) || 150));

  const windowBounds = mainWindow.getContentBounds?.() || mainWindow.getBounds?.() || null;
  const entries = Array.isArray(visibleEntries) ? visibleEntries : [];

  let fallbackWidth = 0;
  let fallbackHeight = 0;
  for (const entry of entries) {
    const rect = entry?.bounds || entry;
    if (!rect) continue;
    fallbackWidth = Math.max(fallbackWidth, Math.round((Number(rect.x) || 0) + (Number(rect.width) || 0)));
    fallbackHeight = Math.max(fallbackHeight, Math.round((Number(rect.y) || 0) + (Number(rect.height) || 0)));
  }

  const stageWidth = Math.max(0, Math.round(Number(windowBounds?.width) || fallbackWidth));
  const stageHeight = Math.max(0, Math.round(Number(windowBounds?.height) || fallbackHeight));

  if (entries.length === 0) {
    return { width: stageWidth, height: stageHeight, slots: [] };
  }

  const capturedSlots = await Promise.all(entries.map(async (entry) => {
    const wc = entry?.webContents || entry?.view?.webContents;
    const rect = entry?.bounds || entry;
    const x = Math.round(Number(rect?.x) || 0);
    const y = Math.round(Number(rect?.y) || 0);
    const width = Math.round(Number(rect?.width) || 0);
    const height = Math.round(Number(rect?.height) || 0);

    if (!wc || wc.isDestroyed?.() || typeof wc.capturePage !== 'function' || width <= 0 || height <= 0) {
      return null;
    }

    const image = await capturePageWithTimeout(wc, safeTimeoutMs);
    if (!image) return null;

    const rawSize = typeof image.getSize === 'function'
      ? image.getSize()
      : { width, height };
    if (!rawSize || rawSize.width <= 0 || rawSize.height <= 0) return null;

    // The overlay backing store uses CSS pixels even on high-DPI displays.
    const targetWidth = Math.max(1, Math.min(Math.round(rawSize.width), width, safeMaxWidth));
    const resized = targetWidth < rawSize.width && typeof image.resize === 'function'
      ? image.resize({ width: targetWidth, quality: 'good' })
      : image;
    if (!resized) return null;

    const resizedSize = typeof resized.getSize === 'function'
      ? resized.getSize()
      : {
          width: targetWidth,
          height: Math.max(1, Math.round((rawSize.height * targetWidth) / rawSize.width)),
        };
    const bitmapWidth = Math.max(1, Math.round(Number(resizedSize?.width) || targetWidth));
    const bitmapHeight = Math.max(1, Math.round(Number(resizedSize?.height) || 1));

    const bitmap = resized.toBitmap?.();
    if (!bitmap || !bitmap.length) return null;

    const buffer = bgraToRgba(bitmap);
    if (!buffer.length) return null;

    return {
      slotId: entry.slotId,
      x,
      y,
      width,
      height,
      bitmapWidth,
      bitmapHeight,
      stride: bitmapWidth * 4,
      buffer,
    };
  }));

  // An incomplete snapshot would leave a hole over an active game. Use the
  // shell's existing uniform backdrop if a pane missed the shared deadline.
  if (capturedSlots.some(slot => !slot)) return null;

  return {
    width: stageWidth,
    height: stageHeight,
    slots: capturedSlots,
  };
}

module.exports = {
  THEME_CHROME_COLORS,
  TITLE_BAR_HEIGHT,
  resolveThemeChromeColors,
  buildWindowChromeOptions,
  applyThemeToChrome,
  resolveShortcutCommand,
  attachShortcutForwarder,
  bgraToRgba,
  captureStageFrame,
};
