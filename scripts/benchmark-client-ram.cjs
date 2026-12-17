'use strict';

// Standalone Windows/cross-platform memory & CPU benchmark for PokeIdle Field Station.
// Usage:
//   node scripts/benchmark-client-ram.cjs [--settle-ms=180000] [--step-ms=8000] [--out=report.json]
//   .\node_modules\electron\dist\electron.exe scripts/benchmark-client-ram.cjs --settle-ms=5000
//
// Safety: By default uses a disposable os.tmpdir() userData directory and cleans it up on exit.
// Pass --use-real-profile explicitly to run against the user's existing PokeIdleFarmManager
// profile (never deleted, single-instance locked, shell uses an ephemeral memory-only partition,
// and --slots=farm-1,farm-2,farm-3 restricts which account partitions are ever opened).
// Never reads, stores, or logs cookies, tokens, payloads, or Authorization headers.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function parseCliArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) out[arg.slice(2)] = 'true';
    else out[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return out;
}

const cliArgs = parseCliArgs(process.argv.slice(1));
const USE_REAL_PROFILE = cliArgs['use-real-profile'] === 'true';

function resolveDefaultAppDataDir() {
  if (process.env.POKEIDLE_DATA_DIR && process.env.POKEIDLE_DATA_DIR.trim()) {
    return path.resolve(process.env.POKEIDLE_DATA_DIR.trim());
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'PokeIdleFarmManager');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'PokeIdleFarmManager');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'PokeIdleFarmManager');
}

function isSafeTempBenchmarkDir(dirPath) {
  const norm = path.resolve(dirPath).toLowerCase();
  if (norm.includes('pokeidlefarmmanager')) return false;
  const tmpNorm = path.resolve(os.tmpdir()).toLowerCase();
  return norm.startsWith(tmpNorm) || norm.includes('spike-perf');
}

// Supervisor mode when no `--user-data-dir` was supplied on the command line:
// spawns an isolated Electron child process with `--user-data-dir=<os.tmpdir()/...>`
// (or the real profile directory when `--use-real-profile` is explicitly passed, in which
// case the directory is NEVER deleted on exit) and any extra Chromium `--flags=...`.
if (!cliArgs['user-data-dir']) {
  const electronBinary = process.versions.electron ? process.execPath : require('electron');
  const shouldDeleteChildUd = !USE_REAL_PROFILE;
  const childUd = USE_REAL_PROFILE
    ? resolveDefaultAppDataDir()
    : fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-client-bench-'));
  const forwardedArgs = process.argv
    .slice(1)
    .filter((arg) => arg.startsWith('--') && !arg.startsWith('--user-data-dir=') && !arg.startsWith('--flags='));

  const extraChromiumFlags = [];
  if (cliArgs.flags) {
    for (const rawFlag of String(cliArgs.flags).split(';')) {
      const trimmed = rawFlag.trim();
      if (trimmed) extraChromiumFlags.push(trimmed);
    }
  }

  const child = spawn(
    electronBinary,
    [__filename, `--user-data-dir=${childUd}`, ...extraChromiumFlags, ...forwardedArgs],
    { stdio: 'inherit', windowsHide: true },
  );

  child.on('exit', (code) => {
    if (shouldDeleteChildUd && !USE_REAL_PROFILE && isSafeTempBenchmarkDir(childUd)) {
      try {
        fs.rmSync(childUd, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch {}
    }
    if (process.versions.electron) {
      const { app } = require('electron');
      app.exit(code ?? 1);
    } else {
      process.exit(code ?? 1);
    }
  });
  return;
}

const { app, BrowserWindow, WebContentsView, ipcMain, session } = require('electron');
const { ACCOUNT_IDS } = require('../electron/config-store');
const { computeViewLayout } = require('../electron/layout');
const { buildFrameRateThrottleScript } = require('../electron/frame-rate-throttle');
const { buildProfilePerformancePolicyScript } = require('../electron/profile-performance-policy');
const { applyChromiumFlags } = require('../electron/chromium-flags');
const {
  PERFORMANCE_PROFILES,
  applyFpsAndThrottlePolicy,
  resolveProfileName,
} = require('../electron/performance-profiles');
const {
  scheduleHiddenTrim,
  restoreVisibleSlot,
  cancelHiddenTrim,
} = require('../electron/slot-trim');
const {
  buildUserAgents,
  configureSessionUserAgent,
  attachWebContentsUserAgentPolicy,
} = require('../electron/user-agent');
const { createOriginHost } = require('../electron/stream-farm/lite/origin-host');

const IS_BASELINE_MODE = cliArgs.baseline === 'true';
const PROFILE_ARG = cliArgs.profile ? String(cliArgs.profile) : 'balanced';
const UI_DIR = cliArgs['ui-dir']
  ? path.resolve(String(cliArgs['ui-dir']))
  : path.join(__dirname, '..', 'electron', 'ui');
const SHELL_PRELOAD = cliArgs['shell-preload']
  ? path.resolve(String(cliArgs['shell-preload']))
  : path.join(__dirname, '..', 'electron', 'shell-preload.js');

const BENCH_SLOTS = (() => {
  if (!cliArgs.slots) return [...ACCOUNT_IDS];
  const requested = String(cliArgs.slots)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = [...new Set(requested.filter((id) => ACCOUNT_IDS.includes(id)))];
  if (valid.length === 0) {
    process.stderr.write(`FATAL: --slots contained no valid slot IDs (${ACCOUNT_IDS.join(', ')})\n`);
    process.exit(98);
  }
  return valid;
})();
const PRIMARY_SLOT = BENCH_SLOTS[0];
const ALLOWED_SLOT_SET = new Set(BENCH_SLOTS);

const explicitUd = cliArgs['user-data-dir'] ? path.resolve(cliArgs['user-data-dir']) : null;
const tempUserDataDir = explicitUd || fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-client-bench-'));

if (!USE_REAL_PROFILE && !isSafeTempBenchmarkDir(tempUserDataDir)) {
  process.stderr.write(`FATAL: Refusing to run against non-temp profile without --use-real-profile: ${tempUserDataDir}\n`);
  process.exit(99);
}

fs.mkdirSync(tempUserDataDir, { recursive: true });
app.setPath('userData', tempUserDataDir);
app.setPath('sessionData', tempUserDataDir);

if (USE_REAL_PROFILE && !app.requestSingleInstanceLock()) {
  process.stderr.write('FATAL: Another Field Station instance holds the profile lock. Close it before running --use-real-profile.\n');
  app.exit(3);
  return;
}

if (cliArgs['no-default-cache-flags'] !== 'true') {
  if (IS_BASELINE_MODE) {
    app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
    app.commandLine.appendSwitch('media-cache-size', String(24 * 1024 * 1024));
  } else {
    applyChromiumFlags(app, { hardwareAcceleration: true });
  }
}

const SETTLE_MS = Math.max(1_000, Number(cliArgs['settle-ms'] ?? 180_000));
const STEP_MS = Math.max(1_000, Number(cliArgs['step-ms'] ?? 8_000));
const GRID_SETTLE_MS = Math.max(STEP_MS, Number(cliArgs['grid-settle-ms'] ?? 10_000));
const ALWAYS_ON_TOP = cliArgs['always-on-top'] === 'true';
const TARGET_URL = String(cliArgs['target-url'] || 'https://pokeidle.io/app');
const SCENARIO_FILTER = cliArgs.scenarios
  ? new Set(String(cliArgs.scenarios).split(',').map((s) => s.trim()).filter(Boolean))
  : null;
const WATCHDOG_MS = Math.max(300_000, SETTLE_MS + STEP_MS * 10 + 300_000);

setTimeout(() => {
  process.stderr.write('BENCHMARK_ERROR:Watchdog timeout exceeded\n');
  app.exit(2);
}, WATCHDOG_MS).unref();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kbToMB = (kb) => Math.round((Number(kb || 0) / 1024) * 100) / 100;
const bytesToMB = (b) => Math.round((Number(b || 0) / (1024 * 1024)) * 100) / 100;

async function queryWindowsPrivateWsByPid(pids) {
  if (process.platform !== 'win32' || !pids.length) return new Map();
  const uniquePids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (!uniquePids.length) return new Map();
  const filter = uniquePids.map((p) => `IDProcess=${p}`).join(' OR ');
  const psScript = `@(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter "${filter}" | Select-Object IDProcess,WorkingSetPrivate,WorkingSet,PrivateBytes) | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 15_000, windowsHide: true },
    );
    const trimmed = String(stdout || '').trim();
    if (!trimmed) return new Map();
    const parsed = JSON.parse(trimmed);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const map = new Map();
    for (const row of rows) {
      if (!row || !row.IDProcess) continue;
      map.set(Number(row.IDProcess), {
        privateWsMB: bytesToMB(row.WorkingSetPrivate),
        workingSetMB: bytesToMB(row.WorkingSet),
        privateBytesMB: bytesToMB(row.PrivateBytes),
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

async function sampleRendererV8Heap(wc) {
  if (!wc || wc.isDestroyed()) return null;
  const wasAttached = wc.debugger?.isAttached?.() ?? false;
  try {
    if (!wasAttached) wc.debugger.attach('1.3');
    const heap = await wc.debugger.sendCommand('Runtime.getHeapUsage');
    return {
      usedMB: bytesToMB(heap?.usedSize || 0),
      totalMB: bytesToMB(heap?.totalSize || 0),
      embedderMB: bytesToMB(heap?.embedderHeapUsedSize || 0),
    };
  } catch {
    return null;
  } finally {
    if (!wasAttached) {
      try {
        if (wc.debugger?.isAttached?.()) wc.debugger.detach();
      } catch {}
    }
  }
}

function collectFramePidTree(wc) {
  const pids = new Set();
  if (!wc || wc.isDestroyed()) return pids;
  try {
    const mainPid = wc.getOSProcessId();
    if (mainPid) pids.add(mainPid);
    for (const frame of wc.mainFrame?.framesInSubtree ?? []) {
      if (frame?.osProcessId) pids.add(frame.osProcessId);
    }
  } catch {}
  return pids;
}

async function collectFullMetrics({
  label,
  note,
  mainWindow,
  slotViews = new Map(),
  originHosts = {},
  cpuWindowMs = 2_000,
  sampleHeap = true,
}) {
  const t0 = Date.now();
  const cpuStart = new Map();
  for (const m of app.getAppMetrics()) {
    cpuStart.set(m.pid, Number(m.cpu?.cumulativeCPUUsage || 0));
  }
  await sleep(cpuWindowMs);
  const elapsedSec = Math.max(0.1, (Date.now() - t0) / 1000);
  const metrics = app.getAppMetrics();

  const pids = metrics.map((m) => m.pid);
  const winWsMap = await queryWindowsPrivateWsByPid(pids);

  const dashboardPid = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getOSProcessId() : null;
  const pidToSlot = new Map();
  const slotMainPids = new Set();
  const slotOopifPids = new Set();
  for (const [slotId, view] of slotViews.entries()) {
    if (!view || view.webContents.isDestroyed()) continue;
    const mainPid = view.webContents.getOSProcessId();
    if (mainPid) slotMainPids.add(mainPid);
    for (const pid of collectFramePidTree(view.webContents)) {
      if (!pidToSlot.has(pid)) pidToSlot.set(pid, slotId);
      if (pid !== mainPid) slotOopifPids.add(pid);
    }
  }
  const pidToHost = new Map();
  for (const [platform, host] of Object.entries(originHosts)) {
    const wc = host?.getWebContents?.();
    if (!wc || wc.isDestroyed()) continue;
    for (const pid of collectFramePidTree(wc)) {
      pidToHost.set(pid, platform);
    }
  }

  let totalPrivateMB = 0;
  let totalWorkingSetMB = 0;
  let totalPrivateWsMB = 0;
  let totalCpuPct = 0;
  let gpuPrivateMB = 0;
  let gpuPrivateWsMB = 0;
  let networkPrivateMB = 0;
  let networkPrivateWsMB = 0;
  let browserPrivateMB = 0;
  let dashboardPrivateMB = 0;
  let slotsPrivateMB = 0;
  let slotsPrivateWsMB = 0;
  let slotsMainFramePrivateMB = 0;
  let slotsOopifPrivateMB = 0;
  let hostsPrivateMB = 0;
  let hostsPrivateWsMB = 0;

  const bySlotPrivateMB = {};
  const bySlotPrivateWsMB = {};
  const byHostPrivateMB = {};
  const byHostPrivateWsMB = {};
  const processes = [];

  for (const proc of metrics) {
    const pbMB = kbToMB(proc.memory?.privateBytes || proc.memory?.workingSetSize || 0);
    const wsMB = kbToMB(proc.memory?.workingSetSize || 0);
    const winInfo = winWsMap.get(proc.pid);
    const pwsMB = winInfo ? winInfo.privateWsMB : null;

    const prevCpu = cpuStart.get(proc.pid);
    const currCpu = Number(proc.cpu?.cumulativeCPUUsage || 0);
    const cpuPct = prevCpu !== undefined
      ? Math.round(Math.max(0, ((currCpu - prevCpu) / elapsedSec) * 100) * 100) / 100
      : 0;

    totalPrivateMB += pbMB;
    totalWorkingSetMB += wsMB;
    if (pwsMB !== null) totalPrivateWsMB += pwsMB;
    totalCpuPct += cpuPct;

    let role = proc.type;
    if (proc.type === 'GPU') {
      gpuPrivateMB += pbMB;
      if (pwsMB !== null) gpuPrivateWsMB += pwsMB;
    } else if (proc.type === 'Utility' && proc.name === 'Network Service') {
      role = 'Network';
      networkPrivateMB += pbMB;
      if (pwsMB !== null) networkPrivateWsMB += pwsMB;
    } else if (proc.type === 'Browser') {
      browserPrivateMB += pbMB;
    } else if (proc.pid === dashboardPid) {
      role = 'Dashboard';
      dashboardPrivateMB += pbMB;
    } else if (pidToSlot.has(proc.pid)) {
      const slotId = pidToSlot.get(proc.pid);
      const isOopif = slotOopifPids.has(proc.pid) && !slotMainPids.has(proc.pid);
      role = isOopif ? `Slot:${slotId}:OOPIF` : `Slot:${slotId}`;
      bySlotPrivateMB[slotId] = Math.round(((bySlotPrivateMB[slotId] || 0) + pbMB) * 100) / 100;
      if (pwsMB !== null) {
        bySlotPrivateWsMB[slotId] = Math.round(((bySlotPrivateWsMB[slotId] || 0) + pwsMB) * 100) / 100;
        slotsPrivateWsMB += pwsMB;
      }
      if (isOopif) slotsOopifPrivateMB += pbMB;
      else slotsMainFramePrivateMB += pbMB;
      slotsPrivateMB += pbMB;
    } else if (pidToHost.has(proc.pid)) {
      const platform = pidToHost.get(proc.pid);
      role = `OriginHost:${platform}`;
      byHostPrivateMB[platform] = Math.round(((byHostPrivateMB[platform] || 0) + pbMB) * 100) / 100;
      if (pwsMB !== null) {
        byHostPrivateWsMB[platform] = Math.round(((byHostPrivateWsMB[platform] || 0) + pwsMB) * 100) / 100;
        hostsPrivateWsMB += pwsMB;
      }
      hostsPrivateMB += pbMB;
    }

    processes.push({
      pid: proc.pid,
      type: proc.type,
      name: proc.name || null,
      role,
      privateMB: pbMB,
      privateWsMB: pwsMB,
      workingSetMB: wsMB,
      cpuPct,
    });
  }

  const mainMem = process.memoryUsage();
  const mainV8HeapMB = {
    heapUsedMB: bytesToMB(mainMem.heapUsed),
    heapTotalMB: bytesToMB(mainMem.heapTotal),
    rssMB: bytesToMB(mainMem.rss),
  };

  let rendererV8HeapMB = {};
  if (sampleHeap) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      rendererV8HeapMB.dashboard = await sampleRendererV8Heap(mainWindow.webContents);
    }
    for (const [slotId, view] of slotViews.entries()) {
      if (view && !view.webContents.isDestroyed()) {
        rendererV8HeapMB[slotId] = await sampleRendererV8Heap(view.webContents);
      }
    }
    for (const [platform, host] of Object.entries(originHosts)) {
      const wc = host?.getWebContents?.();
      if (wc && !wc.isDestroyed()) {
        rendererV8HeapMB[`lite:${platform}`] = await sampleRendererV8Heap(wc);
      }
    }
  }

  const windowState = mainWindow && !mainWindow.isDestroyed()
    ? {
        focused: mainWindow.isFocused(),
        visible: mainWindow.isVisible(),
        minimized: mainWindow.isMinimized(),
        docHidden: await mainWindow.webContents.executeJavaScript('Boolean(document.hidden)').catch(() => null),
      }
    : null;

  const round2 = (n) => Math.round(n * 100) / 100;
  return {
    label,
    note,
    timestamp: new Date().toISOString(),
    windowState,
    processCount: processes.length,
    totals: {
      privateMB: round2(totalPrivateMB),
      privateWsMB: winWsMap.size ? round2(totalPrivateWsMB) : null,
      workingSetMB: round2(totalWorkingSetMB),
      cpuPct: round2(totalCpuPct),
    },
    breakdown: {
      browserPrivateMB: round2(browserPrivateMB),
      gpuPrivateMB: round2(gpuPrivateMB),
      gpuPrivateWsMB: winWsMap.size ? round2(gpuPrivateWsMB) : null,
      networkPrivateMB: round2(networkPrivateMB),
      networkPrivateWsMB: winWsMap.size ? round2(networkPrivateWsMB) : null,
      dashboardPrivateMB: round2(dashboardPrivateMB),
      slotsPrivateMB: round2(slotsPrivateMB),
      slotsMainFramePrivateMB: round2(slotsMainFramePrivateMB),
      slotsOopifPrivateMB: round2(slotsOopifPrivateMB),
      slotsPrivateWsMB: winWsMap.size ? round2(slotsPrivateWsMB) : null,
      hostsPrivateMB: round2(hostsPrivateMB),
      hostsPrivateWsMB: winWsMap.size ? round2(hostsPrivateWsMB) : null,
      bySlotPrivateMB,
      bySlotPrivateWsMB,
      byHostPrivateMB,
      byHostPrivateWsMB,
    },
    mainV8HeapMB,
    rendererV8HeapMB,
    processes,
  };
}

function buildBenchConfig(profileName) {
  const safeName = Object.prototype.hasOwnProperty.call(PERFORMANCE_PROFILES, profileName)
    ? profileName
    : 'balanced';
  const defaults = PERFORMANCE_PROFILES[safeName];
  return {
    gameUrl: TARGET_URL,
    autoStartAll: false,
    performanceProfile: safeName,
    lowRamMode: defaults.lowRamMode,
    farmFpsCap: defaults.farmFpsCap,
    unfocusedFpsCap: defaults.unfocusedFpsCap,
    muteFarmsByDefault: true,
    mutedBySlot: {},
    theme: 'lookout',
    motionMode: cliArgs['motion-mode'] ? String(cliArgs['motion-mode']) : (defaults.motionHint || 'full'),
    heroCycle: 'auto',
    gridLayout: '2x2',
    gridFocusSlot: 'main',
    gridPairSlots: ['main', 'farm-1'],
    accounts: ACCOUNT_IDS.map((id) => ({ id, name: id, role: id })),
    windowBounds: { width: 1440, height: 900 },
  };
}

function registerBenchmarkIpc(mainWindow, benchConfig, onViewModeChange, onGamePacketType) {
  ipcMain.handle('client:get-locales', () => {
    const names = require(path.join(UI_DIR, 'locales', 'index.json'));
    const bundles = Object.fromEntries(
      Object.keys(names).map((code) => [code, require(path.join(UI_DIR, 'locales', `${code}.json`))]),
    );
    return { names, bundles };
  });
  const buildState = (mode = 'dashboard') => ({
    version: 'benchmark',
    dataDirectory: USE_REAL_PROFILE ? '<real-profile>' : tempUserDataDir,
    config: benchConfig,
    viewMode: mode,
    activeSlot: PRIMARY_SLOT,
    catalogLoaded: false,
    catalogSize: 0,
    memory: { totalMB: 0, sharedMB: 0, streamsMB: 0, bySlot: {} },
    slots: Object.fromEntries(ACCOUNT_IDS.map((id) => [id, {
      id,
      status: 'hibernated',
      muted: true,
      url: TARGET_URL,
      connected: false,
      sessionSummary: { trainerXp: 0, pokemonXp: 0, netProfit: 0, defeats: 0, captures: 0 },
    }])),
    streamFarm: null,
  });
  ipcMain.handle('client:get-state', () => buildState('dashboard'));
  ipcMain.handle('client:get-pokemon-list', () => ({ revision: 0, pokemonList: [] }));
  ipcMain.handle('client:set-viewport-bounds', () => {});
  ipcMain.handle('client:set-view-mode', (_e, mode) => {
    onViewModeChange?.(mode);
    return buildState(mode);
  });
  ipcMain.handle('client:set-overlay-open', () => {});
  ipcMain.handle('client:slot-action', () => buildState('dashboard'));
  ipcMain.handle('client:start-all-slots', () => buildState('dashboard'));
  ipcMain.handle('client:hibernate-farm-slots', () => buildState('dashboard'));
  ipcMain.handle('client:save-config', () => buildState('dashboard'));
  ipcMain.handle('client:reset-config', () => buildState('dashboard'));
  ipcMain.handle('client:open-path', () => {});
  ipcMain.handle('client:evaluate-scout', () => ({ ready: false, reason: 'benchmark' }));
  ipcMain.handle('client:set-auto-capture', () => ({ status: 'disabled', enabled: false }));
  ipcMain.handle('client:set-auto-switch-xp', () => ({ status: 'disabled', enabled: false }));
  ipcMain.handle('client:set-auto-redeem-pass', () => ({ status: 'disabled', enabled: false }));
  ipcMain.handle('client:set-auto-restock', () => ({ status: 'disabled', enabled: false }));
  ipcMain.handle('client:set-auto-restock-options', () => ({ status: 'disabled', enabled: false }));
  ipcMain.handle('client:stream-farm-set-options', () => ({ status: 'ok' }));
  ipcMain.handle('client:stream-farm-set-global', () => ({ status: 'ok' }));
  ipcMain.handle('client:stream-farm-redeem', () => ({ status: 'disabled' }));
  ipcMain.handle('client:stream-farm-reload', () => ({ status: 'ok' }));
  ipcMain.handle('client:stream-farm-open-viewer', () => buildState('streams'));
  ipcMain.handle('client:stream-farm-close-viewer', () => buildState('streams'));
  ipcMain.handle('client:get-diagnostics', () => ({ ok: true, samples: [] }));
  ipcMain.handle('client:get-storage-usage', () => ({ totalBytes: 0, partitions: {} }));
  ipcMain.handle('client:trim-memory', () => ({ ok: true }));
  ipcMain.handle('client:clear-all-caches', () => ({ ok: true }));
  ipcMain.handle('client:capture-stage-frame', () => null);
  ipcMain.handle('client:set-grid-layout', () => buildState('grid'));
  ipcMain.handle('client:set-theme-overlay', () => {});
  ipcMain.handle('client:check-for-updates', () => ({ status: 'idle' }));
  ipcMain.handle('client:install-update', () => ({ ok: false }));
  ipcMain.handle('game:needs-catalog', () => ({ species: false, items: false }));
  ipcMain.on('game:packet', (_e, packet) => {
    // Only inspect slotId and packetType string; never parse, store, or log raw payloads.
    if (packet && ALLOWED_SLOT_SET.has(packet.slotId) && typeof packet.packetType === 'string') {
      onGamePacketType?.(packet.slotId, packet.packetType);
    }
  });
  ipcMain.on('game:catalog', () => {});
  ipcMain.on('game:item-catalog', () => {});
}

function hasTurnstileSubframe(wc) {
  if (!wc || wc.isDestroyed()) return false;
  try {
    for (const frame of wc.mainFrame?.framesInSubtree ?? []) {
      if (frame?.origin === 'https://challenges.cloudflare.com') return true;
    }
  } catch {}
  return false;
}

async function createSlotView(slotId, agents, onPacketType) {
  if (!ALLOWED_SLOT_SET.has(slotId)) {
    throw new Error(`Refused to open excluded slot: ${slotId}`);
  }
  const partition = `persist:pokeidle-${slotId}`;
  const slotSession = session.fromPartition(partition);
  configureSessionUserAgent(slotSession, agents);
  const origin = new URL(TARGET_URL).origin;
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: path.join(__dirname, '..', 'electron', 'game-preload.js'),
      additionalArguments: [`--pokeidle-slot=${slotId}`, `--pokeidle-origin=${origin}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
      spellcheck: false,
    },
  });
  attachWebContentsUserAgentPolicy(view.webContents, agents);
  view.webContents.setAudioMuted(slotId !== 'main');
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const loaded = new Promise((resolve) => {
    const done = () => resolve();
    view.webContents.once('did-finish-load', done);
    view.webContents.once('did-fail-load', done);
    setTimeout(done, 25_000).unref();
  });
  view.webContents.loadURL(TARGET_URL).catch(() => {});
  await loaded;
  return view;
}

function applySlotPerfPolicy(view, { fpsCap, lowRamMode, ultraSaver }) {
  if (!view || view.webContents.isDestroyed()) return;
  const scripts = [
    buildFrameRateThrottleScript(fpsCap),
    buildProfilePerformancePolicyScript({ lowRamMode, ultraSaver }),
  ];
  try {
    view.webContents.send('client:performance-policy', { script: scripts.join('\n') });
  } catch {}
}

function formatSummaryTable(snapshots) {
  const headers = [
    'Scenario',
    'Procs',
    'Total Priv MB',
    'Total PWS MB',
    'Total WS MB',
    'GPU Priv MB',
    'Net Priv MB',
    'Slots Priv MB',
    'CPU %',
  ];
  const rows = snapshots.map((s) => [
    s.label,
    String(s.processCount),
    s.totals.privateMB.toFixed(2),
    s.totals.privateWsMB !== null ? s.totals.privateWsMB.toFixed(2) : 'n/a',
    s.totals.workingSetMB.toFixed(2),
    s.breakdown.gpuPrivateMB.toFixed(2),
    s.breakdown.networkPrivateMB.toFixed(2),
    (s.breakdown.slotsPrivateMB + s.breakdown.hostsPrivateMB).toFixed(2),
    s.totals.cpuPct.toFixed(2),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (cols) => cols.map((c, i) => String(c).padEnd(widths[i])).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  return [fmt(headers), sep, ...rows.map(fmt)].join('\n');
}

app.whenReady().then(async () => {
  const agents = buildUserAgents(app.userAgentFallback, process.versions.electron);
  app.userAgentFallback = agents.electron;
  const benchConfig = buildBenchConfig(PROFILE_ARG);
  const resolvedProfile = IS_BASELINE_MODE ? 'baseline-0.3.1' : resolveProfileName(benchConfig);
  let currentViewMode = 'dashboard';

  const mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    show: true,
    alwaysOnTop: ALWAYS_ON_TOP,
    title: 'PokeIdle Field Station Benchmark',
    backgroundColor: '#10191e',
    autoHideMenuBar: true,
    webPreferences: {
      // Ephemeral in-memory partition so the benchmark shell never reads or mutates
      // the user's saved shell localStorage (locale, automation prefs, scout prefs).
      partition: 'benchmark-shell',
      preload: SHELL_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  const slotAuth = Object.fromEntries(BENCH_SLOTS.map((id) => [id, {
    welcome: false,
    welcomeAtMs: null,
    estadoCount: 0,
    batalhaCount: 0,
    campoInitCount: 0,
    campoCount: 0,
    otherCount: 0,
    hasTurnstileOopif: false,
  }]));
  const recordPacketType = (slotId, packetType) => {
    const entry = slotAuth[slotId];
    if (!entry) return;
    if (packetType === 'welcome') {
      if (!entry.welcome) entry.welcomeAtMs = Date.now();
      entry.welcome = true;
    } else if (packetType === 'estado') entry.estadoCount += 1;
    else if (packetType === 'batalha') entry.batalhaCount += 1;
    else if (packetType === 'campo.init') entry.campoInitCount += 1;
    else if (packetType === 'campo') entry.campoCount += 1;
    else entry.otherCount += 1;
  };
  const snapshotAuthCounts = () => Object.fromEntries(BENCH_SLOTS.map((id) => {
    const e = slotAuth[id];
    const view = slotViews.get(id);
    return [id, {
      welcome: e.welcome,
      estadoCount: e.estadoCount,
      batalhaCount: e.batalhaCount,
      campoInitCount: e.campoInitCount,
      campoCount: e.campoCount,
      hasTurnstileOopif: view ? hasTurnstileSubframe(view.webContents) : false,
    }];
  }));
  const waitForWelcome = async (slotIds, timeoutMs = 20_000) => {
    if (!USE_REAL_PROFILE) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (slotIds.every((id) => slotAuth[id]?.welcome)) return;
      await sleep(500);
    }
  };
  let steadyAuthStart = null;
  let steadyAuthEnd = null;
  registerBenchmarkIpc(mainWindow, benchConfig, (mode) => { currentViewMode = mode; }, recordPacketType);

  const slotViews = new Map();
  const slotRuntimes = new Map();
  const snapshots = [];
  const steadyTimeline = [];
  const stageBounds = { x: 220, y: 56, width: 1200, height: 820 };
  let shellAnimationCheck = null;

  const shouldRun = (name) => !SCENARIO_FILTER || SCENARIO_FILTER.has(name);

  const syncPolicy = (viewMode, windowFocused = true, windowHidden = false) => {
    if (IS_BASELINE_MODE) {
      for (const [slotId, rt] of slotRuntimes.entries()) {
        const fpsCap = slotId !== 'main' && viewMode === 'grid' ? 15 : 0;
        applySlotPerfPolicy(rt.view, {
          fpsCap,
          lowRamMode: true,
          ultraSaver: !rt.attached || windowHidden,
        });
      }
      return;
    }
    applyFpsAndThrottlePolicy(slotRuntimes, benchConfig, {
      windowFocused,
      windowHidden,
      viewMode,
      buildFrameRateThrottleScript,
      buildProfilePerformancePolicyScript,
    });
  };

  const attachSlot = (slotId, bounds) => {
    const rt = slotRuntimes.get(slotId);
    if (!rt || !rt.view || rt.view.webContents.isDestroyed()) return;
    if (!rt.attached) {
      try { mainWindow.contentView.addChildView(rt.view); } catch {}
      rt.attached = true;
      rt.view.setVisible(true);
      if (!IS_BASELINE_MODE) restoreVisibleSlot(rt);
    }
    if (bounds) rt.view.setBounds(bounds);
  };

  const detachSlot = (slotId) => {
    const rt = slotRuntimes.get(slotId);
    if (!rt || !rt.view || rt.view.webContents.isDestroyed()) return;
    rt.view.setVisible(false);
    try { mainWindow.contentView.removeChildView(rt.view); } catch {}
    rt.attached = false;
    if (!IS_BASELINE_MODE) scheduleHiddenTrim(rt, { config: benchConfig });
  };

  try {
    await mainWindow.loadFile(path.join(UI_DIR, 'index.html'));

    // 1. Fresh idle Dashboard (0 slots)
    if (shouldRun('idle_dashboard')) {
      process.stderr.write('[bench] Scenario 1: idle_dashboard...\n');
      await sleep(STEP_MS);
      snapshots.push(await collectFullMetrics({
        label: '1. idle_dashboard',
        note: `Fresh idle Dashboard (0 slots, visible 1440x900, mode=${resolvedProfile})`,
        mainWindow,
      }));
    }

    // 2. Minimized / hidden window + non-Dashboard shell animation CPU check
    if (shouldRun('minimized_dashboard')) {
      process.stderr.write('[bench] Scenario 2: minimized_dashboard + shell animation pause check...\n');
      if (ALWAYS_ON_TOP) mainWindow.setAlwaysOnTop(false);
      mainWindow.minimize();
      await sleep(STEP_MS);
      const minSnap = await collectFullMetrics({
        label: '2. minimized_dashboard',
        note: `Minimized Dashboard window (0 slots, mode=${resolvedProfile})`,
        mainWindow,
      });
      const minShellState = await mainWindow.webContents.executeJavaScript(`(() => {
        const root = document.documentElement;
        const hero = document.querySelector('.hero');
        const scene = document.querySelector('.hero-scene');
        const star = document.querySelector('.hero-star');
        return {
          isHiddenClass: root.classList.contains('is-hidden'),
          docHidden: document.hidden,
          heroPausedClass: Boolean(hero?.classList?.contains('hero-paused')),
          scenePausedClass: Boolean(scene?.classList?.contains('paused')),
          starAnimationState: star ? getComputedStyle(star).animationPlayState : null,
        };
      })()`).catch(() => null);
      snapshots.push(minSnap);

      mainWindow.restore();
      mainWindow.show();
      if (ALWAYS_ON_TOP) mainWindow.setAlwaysOnTop(true, 'floating');
      mainWindow.focus();
      await sleep(1_000);

      // Non-dashboard shell view ('settings') check
      await mainWindow.webContents.executeJavaScript(`document.querySelector('[data-view="settings"]')?.click()`);
      await sleep(3_000);
      const settingsSnap = await collectFullMetrics({
        label: '2b. shell_settings_tab',
        note: 'Non-Dashboard shell tab (Settings, hero paused)',
        mainWindow,
        sampleHeap: false,
      });
      const settingsShellState = await mainWindow.webContents.executeJavaScript(`(() => {
        const appEl = document.getElementById('client-app');
        const hero = document.querySelector('.hero');
        const scene = document.querySelector('.hero-scene');
        const star = document.querySelector('.hero-star');
        return {
          dataView: appEl?.dataset?.view || null,
          heroPausedClass: Boolean(hero?.classList?.contains('hero-paused')),
          scenePausedClass: Boolean(scene?.classList?.contains('paused')),
          starAnimationState: star ? getComputedStyle(star).animationPlayState : null,
        };
      })()`).catch(() => null);
      shellAnimationCheck = {
        minimized: {
          dashboardCpuPct: minSnap.processes.find((p) => p.role === 'Dashboard')?.cpuPct ?? null,
          ...minShellState,
        },
        nonDashboardSettings: {
          dashboardCpuPct: settingsSnap.processes.find((p) => p.role === 'Dashboard')?.cpuPct ?? null,
          ...settingsShellState,
        },
      };
      // Return to dashboard before loading slots
      await mainWindow.webContents.executeJavaScript(`document.querySelector('[data-view="dashboard"]')?.click()`);
      await sleep(1_000);
    }

    // 3. 1 active slot (visible)
    if (shouldRun('one_slot_visible') || shouldRun('four_slots_1v_3h') || shouldRun('four_slots_grid')) {
      process.stderr.write(`[bench] Scenario 3: loading primary slot ${PRIMARY_SLOT}...\n`);
      const primaryView = await createSlotView(PRIMARY_SLOT, agents);
      slotViews.set(PRIMARY_SLOT, primaryView);
      slotRuntimes.set(PRIMARY_SLOT, {
        id: PRIMARY_SLOT,
        view: primaryView,
        attached: false,
        status: 'running',
        appliedBackgroundThrottling: null,
        hiddenTrimTimer: null,
        performancePolicyWebContents: null,
        appliedPerformancePolicyKey: null,
      });
      attachSlot(PRIMARY_SLOT, stageBounds);
      await mainWindow.webContents.executeJavaScript(`document.querySelector('[data-view="${PRIMARY_SLOT}"]')?.click()`).catch(() => {});
      currentViewMode = PRIMARY_SLOT;
      syncPolicy(PRIMARY_SLOT, true, false);
      await waitForWelcome([PRIMARY_SLOT], 20_000);

      if (shouldRun('one_slot_visible')) {
        await sleep(STEP_MS);
        const oneSnap = await collectFullMetrics({
          label: '3. one_slot_visible',
          note: `1 active slot (${PRIMARY_SLOT} visible, ${TARGET_URL}, auth=${slotAuth[PRIMARY_SLOT].welcome}, mode=${resolvedProfile})`,
          mainWindow,
          slotViews,
        });
        const gameTabShellState = await mainWindow.webContents.executeJavaScript(`(() => {
          const root = document.documentElement;
          const scene = document.querySelector('.hero-scene');
          const star = document.querySelector('.hero-star');
          return {
            stageActiveClass: root.classList.contains('stage-active'),
            scenePausedClass: Boolean(scene?.classList?.contains('paused')),
            starAnimationState: star ? getComputedStyle(star).animationPlayState : null,
          };
        })()`).catch(() => null);
        if (shellAnimationCheck) {
          shellAnimationCheck.onGameTab = {
            dashboardCpuPct: oneSnap.processes.find((p) => p.role === 'Dashboard')?.cpuPct ?? null,
            ...gameTabShellState,
          };
        }
        snapshots.push(oneSnap);
      }
    }

    // 4. Multi active slots (1 visible + remaining hidden, after steady state — default 180s)
    const hiddenCount = Math.max(0, BENCH_SLOTS.length - 1);
    if (shouldRun('four_slots_1v_3h') || shouldRun('four_slots_grid')) {
      for (const slotId of BENCH_SLOTS) {
        if (slotViews.has(slotId)) continue;
        process.stderr.write(`[bench] Loading slot ${slotId}...\n`);
        const view = await createSlotView(slotId, agents);
        slotViews.set(slotId, view);
        slotRuntimes.set(slotId, {
          id: slotId,
          view,
          attached: false,
          status: 'running',
          appliedBackgroundThrottling: null,
          hiddenTrimTimer: null,
          performancePolicyWebContents: null,
          appliedPerformancePolicyKey: null,
        });
        detachSlot(slotId);
        if (USE_REAL_PROFILE && !IS_BASELINE_MODE) await sleep(1_500);
      }
      attachSlot(PRIMARY_SLOT, stageBounds);
      currentViewMode = PRIMARY_SLOT;
      syncPolicy(PRIMARY_SLOT, true, false);
      await waitForWelcome(BENCH_SLOTS, 25_000);

      if (shouldRun('four_slots_1v_3h')) {
        process.stderr.write(`[bench] Scenario 4: ${BENCH_SLOTS.length} slots (1v+${hiddenCount}h: ${BENCH_SLOTS.join(',')}) steady state ${SETTLE_MS}ms...\n`);
        steadyAuthStart = snapshotAuthCounts();
        // Sample timeline every 30s (or at end if short) without attaching debugger mid-steady-state
        const intervalMs = 30_000;
        let remaining = SETTLE_MS;
        let elapsed = 0;
        steadyTimeline.push({
          tSec: 0,
          snap: await collectFullMetrics({
            label: '4_t0',
            note: 't=0s',
            mainWindow,
            slotViews,
            cpuWindowMs: 1_000,
            sampleHeap: false,
          }),
        });
        while (remaining > 0) {
          const chunk = Math.min(intervalMs, remaining);
          await sleep(chunk);
          elapsed += chunk;
          remaining -= chunk;
          if (remaining > 0) {
            steadyTimeline.push({
              tSec: Math.round(elapsed / 1000),
              snap: await collectFullMetrics({
                label: `4_t${Math.round(elapsed / 1000)}`,
                note: `t=${Math.round(elapsed / 1000)}s`,
                mainWindow,
                slotViews,
                cpuWindowMs: 1_000,
                sampleHeap: false,
              }),
            });
          }
        }
        steadyAuthEnd = snapshotAuthCounts();
        const final4 = await collectFullMetrics({
          label: '4. four_slots_1v_3h',
          note: `${BENCH_SLOTS.length} active slots (1 visible [${PRIMARY_SLOT}] + ${hiddenCount} hidden, after ${Math.round(SETTLE_MS / 1000)}s steady state, realProfile=${USE_REAL_PROFILE})`,
          mainWindow,
          slotViews,
        });
        steadyTimeline.push({ tSec: Math.round(SETTLE_MS / 1000), snap: final4 });
        snapshots.push(final4);
      }
    }

    // 5. Multi active slots in 2x2 Grid (also restores visible/cfg-ultra before exit)
    if (shouldRun('four_slots_grid')) {
      process.stderr.write(`[bench] Scenario 5: grid (${BENCH_SLOTS.join(',')})...\n`);
      const layout = computeViewLayout({
        viewMode: 'grid',
        stageBounds,
        overlayOpen: false,
        runningSlots: BENCH_SLOTS,
        gap: 4,
      });
      for (const slotId of BENCH_SLOTS) {
        const plan = layout[slotId];
        if (!plan?.visible) continue;
        attachSlot(slotId, plan.bounds);
      }
      currentViewMode = 'grid';
      syncPolicy('grid', true, false);
      if (ALWAYS_ON_TOP) { mainWindow.setAlwaysOnTop(true, 'floating'); mainWindow.focus(); }
      await sleep(GRID_SETTLE_MS);
      snapshots.push(await collectFullMetrics({
        label: '5. four_slots_grid',
        note: `${BENCH_SLOTS.length} active slots in 2x2 Grid (${benchConfig.farmFpsCap} FPS farm cap, realProfile=${USE_REAL_PROFILE}, mode=${resolvedProfile})`,
        mainWindow,
        slotViews,
      }));
    }

    const finalAuth = snapshotAuthCounts();
    // Tear down game slot views before Stream Farm Lite check so Scenario 6 is standalone
    for (const [slotId, view] of slotViews.entries()) {
      const rt = slotRuntimes.get(slotId);
      if (rt) cancelHiddenTrim(rt);
      try { mainWindow.contentView.removeChildView(view); } catch {}
      try { if (!view.webContents.isDestroyed()) view.webContents.close(); } catch {}
      slotViews.delete(slotId);
      slotRuntimes.delete(slotId);
    }

    // 6. Stream Farm Lite (skipped by default under --use-real-profile so no stray
    // persist:pokeidle-lite-bench-* partition folders are created inside the user's profile)
    let streamFarmCdpCheck = null;
    const runStreamScenario = USE_REAL_PROFILE
      ? Boolean(SCENARIO_FILTER && SCENARIO_FILTER.has('stream_farm_lite'))
      : shouldRun('stream_farm_lite');
    if (runStreamScenario) {
      process.stderr.write('[bench] Scenario 6: stream_farm_lite...\n');
      const prepareSession = (slotId) => {
        const partition = `persist:pokeidle-lite-bench-${slotId}`;
        const slotSession = session.fromPartition(partition);
        configureSessionUserAgent(slotSession, agents);
        return partition;
      };
      const buildBootstrap = ({ slotId, platform }) => `(() => { window.__liteBench = { slotId: ${JSON.stringify(slotId)}, platform: ${JSON.stringify(platform)} }; return true; })()`;
      const buildSync = () => `(() => ({ ok: true, loggedIn: true, login: 'bench', userId: '1', challenged: false, detail: 'origin=' + location.origin, channels: {}, events: [] }))()`;
      const originHosts = {
        twitch: createOriginHost({
          BrowserWindow,
          slotId: PRIMARY_SLOT,
          platform: 'twitch',
          prepareSession,
          buildWorkerBootstrapScript: buildBootstrap,
          buildWorkerSyncScript: buildSync,
        }),
        kick: createOriginHost({
          BrowserWindow,
          slotId: PRIMARY_SLOT,
          platform: 'kick',
          prepareSession,
          buildWorkerBootstrapScript: buildBootstrap,
          buildWorkerSyncScript: buildSync,
        }),
      };

      await Promise.all([originHosts.twitch.sync({ channels: [] }), originHosts.kick.sync({ channels: [] })]);
      await sleep(Math.min(STEP_MS, 5_000));
      const preDetach = await collectFullMetrics({
        label: '6a. stream_farm_lite_cdp_attached',
        note: 'Stream Farm Lite (twitch + kick OriginHost, current CDP Fetch attached)',
        mainWindow,
        originHosts,
        sampleHeap: false,
      });

      // Now test Fetch.disable + debugger.detach() and verify origin + WS capability remain intact
      const postDetachVerify = {};
      for (const [platform, host] of Object.entries(originHosts)) {
        const wc = host.getWebContents();
        const attachedBefore = wc.debugger?.isAttached?.() ?? false;
        try {
          if (attachedBefore) {
            await wc.debugger.sendCommand('Fetch.disable').catch(() => {});
            wc.debugger.detach();
          }
        } catch {}
        const attachedAfter = wc.debugger?.isAttached?.() ?? false;
        const envCheck = await wc.executeJavaScriptInIsolatedWorld(1207, [{
          code: `(() => ({
            origin: location.origin,
            isSecureContext: window.isSecureContext,
            hasWebSocket: typeof WebSocket === 'function',
            hasFetch: typeof fetch === 'function',
          }))()`,
        }]);
        postDetachVerify[platform] = { attachedBefore, attachedAfter, envCheck };
      }

      await sleep(Math.min(STEP_MS, 5_000));
      const postDetach = await collectFullMetrics({
        label: '6. stream_farm_lite_post_detach',
        note: 'Stream Farm Lite (twitch + kick OriginHost, after Fetch.disable + debugger.detach)',
        mainWindow,
        originHosts,
      });
      snapshots.push(postDetach);
      streamFarmCdpCheck = { preDetach, postDetach, postDetachVerify };

      originHosts.twitch.destroy();
      originHosts.kick.destroy();
    }

    const report = {
      ok: true,
      environment: {
        platformOS: process.platform,
        osRelease: os.release(),
        arch: process.arch,
        cpuModel: os.cpus()?.[0]?.model || 'unknown',
        cpuCores: os.cpus()?.length || 0,
        totalSystemRamGB: Math.round((os.totalmem() / (1024 ** 3)) * 100) / 100,
        node: process.versions.node,
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        v8: process.versions.v8,
      },
      config: {
        mode: resolvedProfile,
        baseline: IS_BASELINE_MODE,
        motionMode: benchConfig.motionMode,
        targetUrl: TARGET_URL,
        slots: BENCH_SLOTS,
        primarySlot: PRIMARY_SLOT,
        settleMs: SETTLE_MS,
        stepMs: STEP_MS,
        userDataIsolatedTemp: !USE_REAL_PROFILE,
        realProfile: USE_REAL_PROFILE,
        uiDirIsCustom: Boolean(cliArgs['ui-dir']),
      },
      slotAuth: {
        final: finalAuth,
        steadyStart: steadyAuthStart,
        steadyEnd: steadyAuthEnd,
      },
      shellAnimationCheck,
      snapshots,
      steadyTimeline: steadyTimeline.map((e) => ({
        tSec: e.tSec,
        totalPrivateMB: e.snap.totals.privateMB,
        totalPrivateWsMB: e.snap.totals.privateWsMB,
        gpuPrivateMB: e.snap.breakdown.gpuPrivateMB,
        slotsPrivateMB: e.snap.breakdown.slotsPrivateMB,
        bySlotPrivateMB: e.snap.breakdown.bySlotPrivateMB,
        cpuPct: e.snap.totals.cpuPct,
      })),
      streamFarmCdpCheck,
    };

    const outputText =
      `\nPokeIdle Field Station -- Client RAM & CPU Benchmark\n` +
      `Env: Electron ${report.environment.electron} / Chrome ${report.environment.chrome} / Node ${report.environment.node} / ${process.platform}-${process.arch}\n` +
      `Target: ${TARGET_URL} (slots=${BENCH_SLOTS.join(',')}, realProfile=${USE_REAL_PROFILE}) | steady settle=${SETTLE_MS}ms\n\n` +
      `${formatSummaryTable(snapshots)}\n\n` +
      `BENCHMARK_REPORT:${JSON.stringify(report)}\n`;

    process.stdout.write(outputText);
    if (cliArgs.out) {
      fs.mkdirSync(path.dirname(path.resolve(cliArgs.out)), { recursive: true });
      fs.writeFileSync(path.resolve(cliArgs.out), JSON.stringify(report, null, 2), 'utf8');
    }

    if (USE_REAL_PROFILE) {
      for (const slotId of BENCH_SLOTS) {
        try { session.fromPartition(`persist:pokeidle-${slotId}`).flushStorageData(); } catch {}
      }
      await sleep(1_000);
    }
    mainWindow.destroy();
    if (USE_REAL_PROFILE) {
      setTimeout(() => app.exit(0), 5_000).unref();
      app.quit();
    } else {
      await sleep(200);
      app.exit(0);
    }
  } catch (error) {
    process.stderr.write(`BENCHMARK_ERROR:${error?.stack || error}\n`);
    try { mainWindow.destroy(); } catch {}
    app.exit(1);
  }
});
