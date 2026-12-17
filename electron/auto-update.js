'use strict';

// Farming sessions often run for days; without a periodic check an update published after
// startup would never be found until the app was restarted.
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function createAutoUpdater({
  app,
  updater,
  logger = console,
  platform = process.platform,
  checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
  onStatus,
  autoCheck = false,
} = {}) {
  const manualOnly = platform === 'darwin';
  const supported = Boolean(app?.isPackaged) && !manualOnly && Boolean(updater);

  let disposed = false;
  let downloaded = false;
  let timer = null;
  let state = {
    status: supported ? 'idle' : 'unsupported',
    version: null,
    percent: null,
    error: null,
    manualOnly,
  };

  function getState() {
    return { ...state };
  }

  function emitStatus() {
    if (typeof onStatus === 'function') {
      try {
        onStatus(getState());
      } catch {
        // Never let UI listener errors break updater state tracking.
      }
    }
  }

  function setState(patch) {
    state = { ...state, ...patch };
    emitStatus();
    return getState();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  if (!supported) {
    return {
      active: false,
      getState,
      async checkNow() {
        emitStatus();
        return getState();
      },
      installNow() {
        return false;
      },
      dispose() {
        disposed = true;
        stopTimer();
      },
    };
  }

  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;

  const onChecking = () => {
    if (disposed) return;
    setState({ status: 'checking', error: null });
  };

  const onAvailable = (info) => {
    if (disposed) return;
    setState({
      status: 'available',
      version: info?.version ? String(info.version) : null,
      percent: null,
      error: null,
    });
  };

  const onUpToDate = (info) => {
    if (disposed) return;
    setState({
      status: 'up-to-date',
      version: info?.version ? String(info.version) : null,
      percent: null,
      error: null,
    });
  };

  const onProgress = (progress) => {
    if (disposed) return;
    const rawPercent = Number(progress?.percent);
    const percent = Number.isFinite(rawPercent)
      ? Math.max(0, Math.min(100, Math.round(rawPercent)))
      : null;
    setState({
      status: 'downloading',
      percent,
      error: null,
    });
  };

  const onDownloaded = (info) => {
    if (disposed) return;
    downloaded = true;
    stopTimer();
    setState({
      status: 'downloaded',
      version: info?.version ? String(info.version) : state.version,
      percent: 100,
      error: null,
    });
  };

  const onError = (error) => {
    logger?.error?.('Automatic update check failed:', error);
    if (disposed) return;
    setState({
      status: 'error',
      error: error?.message ? String(error.message) : String(error || 'Automatic update check failed'),
    });
  };

  const listeners = [
    ['checking-for-update', onChecking],
    ['update-available', onAvailable],
    ['update-not-available', onUpToDate],
    ['download-progress', onProgress],
    ['update-downloaded', onDownloaded],
    ['error', onError],
  ];

  if (typeof updater.on === 'function') {
    for (const [eventName, handler] of listeners) {
      updater.on(eventName, handler);
    }
  }

  async function checkNow() {
    if (disposed || downloaded || state.status === 'checking' || state.status === 'downloading') return getState();
    setState({ status: 'checking', error: null });
    try {
      const checkFn = typeof updater.checkForUpdatesAndNotify === 'function'
        ? updater.checkForUpdatesAndNotify
        : updater.checkForUpdates;
      if (typeof checkFn !== 'function') {
        throw new Error('Updater check method is unavailable');
      }
      await checkFn.call(updater);
    } catch (error) {
      onError(error);
    }
    return getState();
  }

  function installNow() {
    if (disposed || !downloaded || state.status !== 'downloaded') return false;
    if (typeof updater.quitAndInstall !== 'function') return false;
    updater.quitAndInstall();
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopTimer();
    const removeFn = updater.off || updater.removeListener;
    if (typeof removeFn === 'function') {
      for (const [eventName, handler] of listeners) {
        removeFn.call(updater, eventName, handler);
      }
    }
  }

  if (autoCheck) {
    void checkNow();
  }

  if (Number.isFinite(checkIntervalMs) && checkIntervalMs > 0) {
    timer = setInterval(() => {
      void checkNow();
    }, checkIntervalMs);
    timer.unref?.();
  }

  return {
    active: true,
    getState,
    checkNow,
    installNow,
    dispose,
  };
}

function startAutoUpdate(
  app,
  updater,
  logger = console,
  platform = process.platform,
  options = {},
) {
  const { checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS, onStatus } = options || {};
  if (!app?.isPackaged || platform === 'darwin') return false;

  if (typeof onStatus === 'function') {
    const controller = createAutoUpdater({
      app,
      updater,
      logger,
      platform,
      checkIntervalMs,
      onStatus,
      autoCheck: true,
    });
    return controller.active;
  }

  // Legacy mode when no onStatus listener is supplied: attach only 'error' (plus once
  // 'update-downloaded' when present) to honor existing unit-test contracts.
  const reportError = (error) => {
    logger.error('Automatic update check failed:', error);
  };

  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('error', reportError);

  let downloaded = false;
  if (typeof updater.once === 'function') {
    updater.once('update-downloaded', () => {
      downloaded = true;
    });
  }

  const check = () => {
    if (downloaded) return;
    try {
      const pending = updater.checkForUpdatesAndNotify();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(reportError);
      }
    } catch (error) {
      reportError(error);
    }
  };

  check();
  if (Number.isFinite(checkIntervalMs) && checkIntervalMs > 0) {
    const timer = setInterval(check, checkIntervalMs);
    timer.unref?.();
  }

  return true;
}

module.exports = {
  DEFAULT_CHECK_INTERVAL_MS,
  createAutoUpdater,
  startAutoUpdate,
};
