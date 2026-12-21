'use strict';

// Empirical spike for Stream Farm RedemptionBroker optimizations on Windows Electron 45.6.1:
// 1. Hidden non-offscreen window (`show: false, skipTaskbar: true, paintWhenInitiallyHidden: true, offscreen: false`)
//    vs baseline (`offscreen: true`, 15 FPS), plus `focusable: false` safety check and local HTML
//    `webContents.sendInputEvent` `isTrusted === true` verification.
// 2. `brokerOnly` mode (`autoplay: false` + per-webContents CDP `Target.setAutoAttach` + `Network.setBlockedURLs`
//    for HLS media segments) measuring actual live CDN hostnames, segment extensions, bytes saved,
//    clean-process RAM/GPU delta, DOM readiness, and Kasada / GQL / Kick API health on live public
//    Twitch & Kick channels.
//
// Safety: Strictly read-only. Uses disposable os.tmpdir() userData + `persist:spike-broker-test*`
// partitions. NEVER clicks redeem, NEVER touches real user cookies/sessions, NEVER bypasses Kasada/CF.
//
// Usage:
//   node scripts/spike-broker-optimizations.cjs
//   .\node_modules\electron\dist\electron.exe scripts/spike-broker-optimizations.cjs

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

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
const OBSERVE_MS = Math.max(4_000, Number(cliArgs['observe-ms'] || 16_000));

function isSafeTempDir(dirPath) {
  const norm = path.resolve(dirPath).toLowerCase();
  if (norm.includes('pokeidlefarmmanager')) return false;
  const tmpNorm = path.resolve(os.tmpdir()).toLowerCase();
  return norm.startsWith(tmpNorm) || norm.includes('spike-broker');
}

function logProgress(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stderr.write(line);
  if (cliArgs.log) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(cliArgs.log)), { recursive: true });
      fs.appendFileSync(path.resolve(cliArgs.log), line, 'utf8');
    } catch {}
  }
}

const SCENARIOS = [
  { id: 'offscreen-baseline', offscreen: true, paintWhenInitiallyHidden: true, focusable: true, autoplay: true, blockHlsSegments: false },
  { id: 'hidden-paint-autoplay', offscreen: false, paintWhenInitiallyHidden: true, focusable: true, autoplay: true, blockHlsSegments: false },
  { id: 'hidden-paint-broker-only', offscreen: false, paintWhenInitiallyHidden: true, focusable: true, autoplay: false, blockHlsSegments: true },
  { id: 'hidden-paint-focusable-false', offscreen: false, paintWhenInitiallyHidden: true, focusable: false, autoplay: false, blockHlsSegments: true },
];

// ---- Supervisor / Orchestrator (runs each task in a clean isolated Electron child) ----------
if (!cliArgs['user-data-dir'] || !cliArgs['worker-task']) {
  const electronBinary = process.versions.electron ? process.execPath : require('electron');

  function runElectronWorker(workerTask, extraArgs = []) {
    return new Promise((resolve, reject) => {
      const childUd = fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-spike-broker-'));
      const resultFile = path.join(childUd, 'worker-result.json');
      const args = [
        __filename,
        `--user-data-dir=${childUd}`,
        `--worker-task=${workerTask}`,
        `--worker-out=${resultFile}`,
        `--observe-ms=${OBSERVE_MS}`,
        ...(cliArgs.log ? [`--log=${cliArgs.log}`] : []),
        ...extraArgs,
      ];
      const child = spawn(electronBinary, args, { stdio: 'inherit', windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`Worker ${workerTask} timed out`));
      }, 90_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        let parsed = null;
        try {
          parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
        } catch {}
        try {
          fs.rmSync(childUd, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
        } catch {}
        if (code !== 0 || !parsed) {
          reject(new Error(`Worker ${workerTask} failed with code ${code}`));
        } else {
          resolve(parsed);
        }
      });
    });
  }

  function formatLocalTable(rows) {
    const headers = ['Mode', 'Visible', 'Focused', 'HitTest', 'TrustedClick', 'rAF(400ms)', 'RendPrivMB', 'GpuPrivMB'];
    const data = rows.map((r) => [
      r.id,
      String(r.isVisible),
      String(r.anyWindowFocused),
      String(r.hitTestOk),
      String(r.trustedClickFired),
      String(r.rafFramesIn400ms),
      r.rendererPrivateMB.toFixed(2),
      r.gpuPrivateMB.toFixed(2),
    ]);
    const widths = headers.map((h, i) => Math.max(h.length, ...data.map((d) => d[i].length)));
    const fmt = (cols) => cols.map((c, i) => c.padEnd(widths[i])).join(' | ');
    return [fmt(headers), widths.map((w) => '-'.repeat(w)).join('-+-'), ...data.map(fmt)].join('\n');
  }

  function formatLiveTable(rows) {
    const headers = ['Platform', 'Scenario', 'RendMB', 'TabsMB', 'GpuMB', 'DOM(ms)', 'Points(ms)', 'BlockedSegs', 'AllowedMediaKB', 'Kasada', 'API/GQL', '403/429/CF'];
    const data = rows.map((r) => [
      `${r.platform}/${r.slug}`,
      r.scenario,
      r.metrics.rendererPrivateMB.toFixed(1),
      r.metrics.allTabsPrivateMB.toFixed(1),
      r.metrics.gpuPrivateMB.toFixed(1),
      String(r.timing.domReadyMs ?? '-'),
      String(r.timing.pointsDomMs ?? '-'),
      String(r.network.blockedMediaRequests),
      String(r.network.allowedMediaKB),
      `${r.network.kasadaCount}(${r.network.kasadaStatuses.join(',') || '-'})`,
      r.platform === 'twitch' ? `${r.network.gql200Count}/${r.network.gqlCount}` : `${r.network.kickApi200Count}/${r.network.kickApiCount}`,
      `${r.network.status403Count}/${r.network.status429Count}/${r.network.cloudflareChallenges}`,
    ]);
    const widths = headers.map((h, i) => Math.max(h.length, ...data.map((d) => d[i].length)));
    const fmt = (cols) => cols.map((c, i) => c.padEnd(widths[i])).join(' | ');
    return [fmt(headers), widths.map((w) => '-'.repeat(w)).join('-+-'), ...data.map(fmt)].join('\n');
  }

  (async () => {
    try {
      logProgress('Running local + discovery worker');
      const baseExtra = [
        ...(cliArgs.twitch ? [`--twitch=${cliArgs.twitch}`] : []),
        ...(cliArgs.kick ? [`--kick=${cliArgs.kick}`] : []),
      ];
      const initRes = await runElectronWorker('local-and-discover', baseExtra);
      const { localResults, discoveredChannels, env } = initRes;

      const liveResults = [];
      for (const platform of ['twitch', 'kick']) {
        const slug = discoveredChannels[platform];
        if (!slug) continue;
        for (const sc of SCENARIOS) {
          logProgress(`Running isolated live worker: ${platform}/${slug} [${sc.id}]`);
          const res = await runElectronWorker(`live:${platform}:${slug}:${sc.id}`);
          liveResults.push(res);
          logProgress(
            `Completed ${platform}/${slug} [${sc.id}]: gpu=${res.metrics.gpuPrivateMB}MB rend=${res.metrics.rendererPrivateMB}MB blockedSegs=${res.network.blockedMediaRequests} allowedKB=${res.network.allowedMediaKB}`,
          );
        }
      }

      const report = {
        ok: true,
        ...env,
        observeMs: OBSERVE_MS,
        discoveredChannels,
        localResults,
        liveResults,
      };

      const summaryText =
        `\n=== Local Hidden Window + sendInputEvent Spike (${env.os}, Electron ${env.electron}) ===\n` +
        `${formatLocalTable(localResults)}\n\n` +
        `=== Live Twitch & Kick Clean-Process Comparison (observe=${OBSERVE_MS}ms) ===\n` +
        `${formatLiveTable(liveResults)}\n\n` +
        `SPIKE_REPORT:${JSON.stringify(report, null, 2)}\n`;

      process.stdout.write(summaryText);
      if (cliArgs.out) {
        fs.mkdirSync(path.dirname(path.resolve(cliArgs.out)), { recursive: true });
        fs.writeFileSync(path.resolve(cliArgs.out), summaryText, 'utf8');
      }
      if (process.versions.electron) {
        require('electron').app.exit(0);
      } else {
        process.exit(0);
      }
    } catch (err) {
      process.stderr.write(`SPIKE_ERROR:${err?.stack || err}\n`);
      if (process.versions.electron) {
        require('electron').app.exit(1);
      } else {
        process.exit(1);
      }
    }
  })();
  return;
}

// ---- Electron Worker Mode -------------------------------------------------------------------
const { app, BrowserWindow, session, net } = require('electron');
const { buildUserAgents, configureSessionUserAgent } = require('../electron/user-agent');
const { MASTER_PLAYLIST_URL_PATTERNS, rewriteMasterPlaylist } = require('../electron/stream-farm/hls');

const tempUserDataDir = path.resolve(cliArgs['user-data-dir']);
if (!isSafeTempDir(tempUserDataDir)) {
  process.stderr.write(`FATAL: Refusing non-temp userData dir: ${tempUserDataDir}\n`);
  process.exit(99);
}

fs.mkdirSync(tempUserDataDir, { recursive: true });
app.setPath('userData', tempUserDataDir);
app.setPath('sessionData', tempUserDataDir);
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(24 * 1024 * 1024));
app.on('window-all-closed', () => {});

setTimeout(() => {
  process.stderr.write('SPIKE_WORKER_ERROR:Watchdog timeout exceeded\n');
  process.exit(2);
}, 80_000).unref();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kbToMB = (kb) => Math.round((Number(kb || 0) / 1024) * 100) / 100;
const bytesToKB = (b) => Math.round((Number(b || 0) / 1024) * 10) / 10;

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise),
    sleep(ms).then(() => fallback),
  ]);
}

const STREAM_BLOCKED_URLS = [
  '*://*.ext-twitch.tv/*',
  '*://*.imasdk.googleapis.com/*',
  '*://*.googlesyndication.com/*',
  '*://*.doubleclick.net/*',
  '*://*.adtrafficquality.google/*',
  '*://*.tiktok.com/*',
  '*://static-cdn.jtvnw.net/emoticons/*',
  '*://static-cdn.jtvnw.net/badges/*',
  '*://static-cdn.jtvnw.net/previews-ttv/*',
];

// Verified live HLS media-segment block patterns for brokerOnly mode (never touches .m3u8, GQL, Kasada, API, JS/CSS).
const BROKER_HLS_SEGMENT_PATTERNS = [
  '*://*.ttvnw.net/*.ts*',
  '*://*.ttvnw.net/*.m4s*',
  '*://*.ttvnw.net/*.cmfv*',
  '*://*.ttvnw.net/*.cmfa*',
  '*://*.live-video.net/*.ts*',
  '*://*.live-video.net/*.m4s*',
  '*://*.live-video.net/*.cmfv*',
  '*://*.live-video.net/*.cmfa*',
];

function sampleMetrics(wc) {
  const metrics = app.getAppMetrics();
  const byPid = new Map(metrics.map((m) => [m.pid, m]));
  const gpuProcs = metrics.filter((m) => m.type === 'GPU');
  const tabProcs = metrics.filter((m) => m.type === 'Tab');
  const pid = wc && !wc.isDestroyed() ? wc.getOSProcessId() : null;
  const ownProc = pid ? byPid.get(pid) : null;
  const sumMB = (procs, field) => kbToMB(
    procs.reduce((sum, p) => sum + (p.memory?.[field] || p.memory?.workingSetSize || 0), 0),
  );
  return {
    pid,
    rendererPrivateMB: ownProc ? kbToMB(ownProc.memory?.privateBytes || ownProc.memory?.workingSetSize || 0) : 0,
    rendererWorkingSetMB: ownProc ? kbToMB(ownProc.memory?.workingSetSize || 0) : 0,
    allTabsPrivateMB: sumMB(tabProcs, 'privateBytes'),
    tabCount: tabProcs.length,
    gpuPrivateMB: sumMB(gpuProcs, 'privateBytes'),
    gpuWorkingSetMB: sumMB(gpuProcs, 'workingSetSize'),
    totalAppPrivateMB: sumMB(metrics, 'privateBytes'),
  };
}

function startLocalTestServer() {
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Broker Hidden Click Spike</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #18181b; color: #fff; font-family: sans-serif; }
  #wrap { padding: 24px; }
  #target-btn { width: 180px; height: 48px; border: 0; border-radius: 6px; background: #9147ff; color: #fff; font-size: 16px; cursor: pointer; }
</style>
</head>
<body>
  <div id="wrap">
    <button id="target-btn" type="button">Spike Click Target</button>
    <div id="status">waiting</div>
  </div>
  <script>
    window.__spikeEvents = [];
    const btn = document.getElementById('target-btn');
    for (const type of ['mousemove', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click']) {
      btn.addEventListener(type, (ev) => {
        window.__spikeEvents.push({
          type: ev.type,
          isTrusted: ev.isTrusted,
          clientX: ev.clientX,
          clientY: ev.clientY,
          button: ev.button,
        });
        if (ev.type === 'click') {
          document.getElementById('status').textContent = 'clicked:' + ev.isTrusted;
        }
      });
    }
  </script>
</body>
</html>`;

  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function runLocalHiddenWindowTest(testUrl, spec) {
  const baseline = sampleMetrics(null);
  const partition = `persist:spike-broker-test-local-${spec.id}`;
  const slotSession = session.fromPartition(partition);
  configureSessionUserAgent(slotSession, spec.agents);

  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    paintWhenInitiallyHidden: spec.paintWhenInitiallyHidden,
    ...(spec.focusable !== undefined ? { focusable: spec.focusable } : {}),
    width: 960,
    height: 540,
    webPreferences: {
      partition,
      offscreen: spec.offscreen,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  const wc = win.webContents;
  if (spec.offscreen) wc.setFrameRate(15);

  const visibleBeforeLoad = win.isVisible();
  const focusedBeforeLoad = win.isFocused();

  await wc.loadURL(testUrl);
  await sleep(600);

  const visibleAfterLoad = win.isVisible();
  const focusedAfterLoad = win.isFocused();
  const globalFocusedAfterLoad = Boolean(BrowserWindow.getFocusedWindow());

  const preClickDom = await wc.executeJavaScript(`(() => {
    const btn = document.getElementById('target-btn');
    const rect = btn.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const hit = document.elementFromPoint(x, y);
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      x,
      y,
      hitMatchesTarget: Boolean(hit && (hit === btn || btn.contains(hit))),
      visibilityState: document.visibilityState,
      hidden: document.hidden,
      hasFocus: document.hasFocus(),
    };
  })()`);

  const rafCheck = await withTimeout(wc.executeJavaScript(`new Promise((resolve) => {
    let frames = 0;
    const t0 = performance.now();
    const guard = setTimeout(() => {
      resolve({ frames, elapsedMs: Math.round(performance.now() - t0), timedOut: true });
    }, 600);
    function step() {
      frames += 1;
      if (performance.now() - t0 >= 400) {
        clearTimeout(guard);
        resolve({ frames, elapsedMs: Math.round(performance.now() - t0), timedOut: false });
      } else {
        requestAnimationFrame(step);
      }
    }
    requestAnimationFrame(step);
  })`), 1_500, { frames: 0, elapsedMs: 1500, timedOut: true });

  wc.sendInputEvent({ type: 'mouseMove', x: preClickDom.x, y: preClickDom.y });
  wc.sendInputEvent({ type: 'mouseDown', x: preClickDom.x, y: preClickDom.y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: preClickDom.x, y: preClickDom.y, button: 'left', clickCount: 1 });
  await sleep(200);

  const visibleAfterClick = win.isVisible();
  const focusedAfterClick = win.isFocused();
  const globalFocusedAfterClick = Boolean(BrowserWindow.getFocusedWindow());

  const postClick = await wc.executeJavaScript(`({
    events: window.__spikeEvents,
    status: document.getElementById('status').textContent,
    hasFocusAfterClick: document.hasFocus(),
  })`);

  await sleep(500);
  const afterMetrics = sampleMetrics(wc);

  win.destroy();
  await sleep(150);

  const clickEvents = postClick.events.filter((e) => e.type === 'click');
  return {
    id: spec.id,
    offscreen: spec.offscreen,
    paintWhenInitiallyHidden: spec.paintWhenInitiallyHidden,
    focusable: spec.focusable ?? true,
    isVisible: visibleBeforeLoad || visibleAfterLoad || visibleAfterClick,
    anyWindowFocused: focusedBeforeLoad || focusedAfterLoad || focusedAfterClick || globalFocusedAfterLoad || globalFocusedAfterClick,
    hasFocusBeforeClick: preClickDom.hasFocus,
    hasFocusAfterClick: postClick.hasFocusAfterClick,
    rectNonZero: preClickDom.rect.width > 0 && preClickDom.rect.height > 0,
    rect: preClickDom.rect,
    hitTestOk: preClickDom.hitMatchesTarget,
    rafFramesIn400ms: rafCheck.frames,
    rafTimedOut: Boolean(rafCheck.timedOut),
    trustedClickFired: clickEvents.length === 1 && clickEvents[0].isTrusted === true,
    eventCount: postClick.events.length,
    rendererPrivateMB: afterMetrics.rendererPrivateMB,
    rendererWorkingSetMB: afterMetrics.rendererWorkingSetMB,
    gpuPrivateMB: afterMetrics.gpuPrivateMB,
    gpuDeltaMB: Math.round((afterMetrics.gpuPrivateMB - baseline.gpuPrivateMB) * 100) / 100,
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8_000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await net.fetch(url, { ...options, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function discoverLiveTwitchChannel() {
  if (cliArgs.twitch) return cliArgs.twitch.trim().toLowerCase();
  try {
    const res = await fetchWithTimeout('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: {
        'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: 'query { streams(first: 10) { edges { node { viewersCount broadcaster { login displayName } } } } }',
      }),
    });
    if (res.ok) {
      const json = await res.json();
      for (const edge of json?.data?.streams?.edges || []) {
        const login = edge?.node?.broadcaster?.login;
        if (login) return login.toLowerCase();
      }
    }
  } catch {}
  for (const candidate of ['lofi_girl', 'monstercat', 'esl_csgo', 'riotgames', 'gamesdonequick']) {
    try {
      const res = await fetchWithTimeout('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: {
          'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: `query { user(login: "${candidate}") { stream { id } } }` }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.data?.user?.stream?.id) return candidate;
      }
    } catch {}
  }
  return null;
}

async function discoverLiveKickChannel() {
  if (cliArgs.kick) return cliArgs.kick.trim().toLowerCase();
  for (const url of [
    'https://kick.com/stream/featured-livestreams/en',
    'https://kick.com/api/v1/subcategories/just-chatting/livestreams',
  ]) {
    try {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) continue;
      const json = await res.json();
      const rows = Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : []);
      for (const row of rows.slice(0, 6)) {
        const slug = row?.channel?.slug || row?.slug;
        if (!slug) continue;
        const check = await fetchWithTimeout(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/info`, {
          headers: { Accept: 'application/json' },
        });
        if (check.ok) {
          const info = await check.json();
          if (info?.livestream?.is_live === true) return slug.toLowerCase();
        }
      }
    } catch {}
  }
  for (const candidate of ['xqc', 'adinross', 'n3on', 'westcol', 'trainwreckstv']) {
    try {
      const check = await fetchWithTimeout(`https://kick.com/api/v2/channels/${encodeURIComponent(candidate)}/info`, {
        headers: { Accept: 'application/json' },
      });
      if (check.ok) {
        const info = await check.json();
        if (info?.livestream?.is_live === true) return candidate;
      }
    } catch {}
  }
  return null;
}

function classifyUrl(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return { host: 'invalid', ext: '', isHlsManifest: false, isMediaSegment: false, isKasada: false, isCloudflare: false, isTwitchGql: false, isKickApi: false };
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.toLowerCase();
  const extMatch = /\.([a-z0-9]{1,8})$/.exec(pathname);
  const ext = extMatch ? `.${extMatch[1]}` : '';

  const isHlsManifest = ext === '.m3u8';
  const isMediaHost = host.endsWith('.ttvnw.net') || host.endsWith('.live-video.net') || host.includes('cloudfront') || host.includes('fastly') || host.includes('akamaized');
  const isMediaExt = ['.ts', '.m4s', '.cmfv', '.cmfa', '.mp4', '.aac'].includes(ext);
  const isSegmentPath = /\/v1\/segment\/|\/hls\/.*\/chunk|\/segment/i.test(pathname);
  const isMediaSegment = isMediaHost && (isMediaExt || (isSegmentPath && !isHlsManifest));
  const isKasada = /kpsdk|ips\.js|\/integrity|149e9513-01fa-4fb0-aad4-566afd725d1b/i.test(urlStr);
  const isCloudflare = host.includes('challenges.cloudflare.com');
  const isTwitchGql = host === 'gql.twitch.tv';
  const isKickApi = host === 'kick.com' && pathname.startsWith('/api/');

  return { host, ext, isHlsManifest, isMediaSegment, isKasada, isCloudflare, isTwitchGql, isKickApi };
}

async function runLiveScenario({ platform, slug, scenario, agents }) {
  const partition = `persist:spike-broker-test-${platform}-${scenario.id}`;
  const slotSession = session.fromPartition(partition);
  configureSessionUserAgent(slotSession, agents);

  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    paintWhenInitiallyHidden: scenario.paintWhenInitiallyHidden,
    ...(scenario.focusable !== undefined ? { focusable: scenario.focusable } : {}),
    width: platform === 'kick' ? 1080 : 960,
    height: platform === 'kick' ? 640 : 540,
    webPreferences: {
      partition,
      offscreen: scenario.offscreen,
      backgroundThrottling: false,
      autoplayPolicy: scenario.autoplay ? 'no-user-gesture-required' : 'document-user-activation-required',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  const wc = win.webContents;
  if (scenario.offscreen) wc.setFrameRate(15);
  wc.setAudioMuted(true);
  wc.setImageAnimationPolicy?.('noAnimation');

  const reqMap = new Map();
  const stats = {
    totalRequests: 0,
    blockedRequests: 0,
    blockedMediaRequests: 0,
    blockedMediaHosts: new Set(),
    blockedMediaExts: new Set(),
    allowedMediaRequests: 0,
    allowedMediaBytes: 0,
    allowedMediaHosts: new Set(),
    allowedMediaExts: new Set(),
    manifestRequests: 0,
    manifestHosts: new Set(),
    rewrittenPlaylists: 0,
    kasadaRequests: [],
    gqlRequests: [],
    kickApiRequests: [],
    cloudflareChallenges: 0,
    status403: [],
    status429: [],
    totalResponseBytes: 0,
  };

  const blockPatterns = scenario.blockHlsSegments
    ? [...STREAM_BLOCKED_URLS, ...BROKER_HLS_SEGMENT_PATTERNS]
    : [...STREAM_BLOCKED_URLS];

  const dbg = wc.debugger;
  dbg.attach('1.3');
  const send = async (method, params, sid) => {
    try {
      if (!wc.isDestroyed() && dbg.isAttached()) {
        return await withTimeout(dbg.sendCommand(method, params, sid), 4_000, null);
      }
    } catch {}
    return null;
  };

  dbg.on('message', async (_event, method, params, sessionId) => {
    if (method === 'Target.attachedToTarget' && params.sessionId) {
      await send('Network.enable', {}, params.sessionId);
      await send('Network.setBlockedURLs', { urls: blockPatterns }, params.sessionId);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const urlStr = params.request?.url || '';
      const headers = params.request?.headers || {};
      const cls = classifyUrl(urlStr);
      stats.totalRequests += 1;
      const hasKpsdkHeader = Object.keys(headers).some((k) => k.toLowerCase().startsWith('x-kpsdk-'));
      reqMap.set(params.requestId, { url: urlStr, cls, hasKpsdkHeader });
      return;
    }
    if (method === 'Network.responseReceived') {
      const info = reqMap.get(params.requestId);
      if (!info) return;
      const status = params.response?.status;
      const mimeType = String(params.response?.mimeType || '').toLowerCase();
      const respHeaders = params.response?.headers || {};
      const headerNames = Object.keys(respHeaders).map((k) => k.toLowerCase());
      const cfMitigated = respHeaders['cf-mitigated'] || respHeaders['CF-Mitigated'] || null;

      if (status === 403) stats.status403.push({ url: info.url.slice(0, 120), cfMitigated });
      if (status === 429) stats.status429.push({ url: info.url.slice(0, 120) });
      if (info.cls.isCloudflare || cfMitigated) stats.cloudflareChallenges += 1;
      if (info.cls.isKasada || info.hasKpsdkHeader || headerNames.some((k) => k.startsWith('x-kpsdk-'))) {
        stats.kasadaRequests.push({
          url: info.url.slice(0, 100),
          status,
          hasKpsdkReqHeader: info.hasKpsdkHeader,
        });
      }
      if (info.cls.isTwitchGql) stats.gqlRequests.push({ status });
      if (info.cls.isKickApi) stats.kickApiRequests.push({ path: new URL(info.url).pathname, status });
      if (info.cls.isHlsManifest) {
        stats.manifestRequests += 1;
        stats.manifestHosts.add(info.cls.host);
      }
      info.mimeType = mimeType;
      info.status = status;
      return;
    }
    if (method === 'Network.loadingFinished') {
      const info = reqMap.get(params.requestId);
      if (!info) return;
      const bytes = Number(params.encodedDataLength || 0);
      stats.totalResponseBytes += bytes;
      const isMedia = info.cls.isMediaSegment ||
        ((info.mimeType || '').startsWith('video/') && !info.cls.isHlsManifest) ||
        ['.ts', '.m4s', '.cmfv', '.cmfa'].includes(info.cls.ext);
      if (isMedia) {
        stats.allowedMediaRequests += 1;
        stats.allowedMediaBytes += bytes;
        stats.allowedMediaHosts.add(info.cls.host);
        if (info.cls.ext) stats.allowedMediaExts.add(info.cls.ext);
      }
      return;
    }
    if (method === 'Network.loadingFailed') {
      const info = reqMap.get(params.requestId);
      if (!info) return;
      if (params.blockedReason || params.errorText === 'net::ERR_BLOCKED_BY_CLIENT') {
        stats.blockedRequests += 1;
        if (info.cls.isMediaSegment || ['.ts', '.m4s', '.cmfv', '.cmfa'].includes(info.cls.ext)) {
          stats.blockedMediaRequests += 1;
          stats.blockedMediaHosts.add(info.cls.host);
          if (info.cls.ext) stats.blockedMediaExts.add(info.cls.ext);
        }
      }
      return;
    }
    if (method === 'Fetch.requestPaused') {
      const { requestId, responseStatusCode, responseHeaders } = params;
      if (sessionId) {
        await send('Fetch.continueRequest', { requestId }, sessionId);
        return;
      }
      const reqUrl = params.request?.url || '';
      const headerValue = (name) => {
        const found = (responseHeaders || []).find((h) => String(h?.name || '').toLowerCase() === name);
        return found ? String(found.value || '') : '';
      };
      const contentType = headerValue('content-type').toLowerCase();
      const contentLength = Number(headerValue('content-length')) || 0;
      const looksLikePlaylist = /\.m3u8(\?|$)/i.test(reqUrl) || /mpegurl|text\/plain/i.test(contentType);
      const isBinarySegment = /\.(ts|m4s|mp4|aac|cmfv|cmfa)(\?|$)/i.test(reqUrl) || /^video\/|^audio\/|octet-stream/i.test(contentType);
      try {
        if (responseStatusCode && responseStatusCode < 300 && looksLikePlaylist && !isBinarySegment && contentLength <= 262_144) {
          const body = await send('Fetch.getResponseBody', { requestId });
          if (body && typeof body.body === 'string') {
            const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
            const rewritten = rewriteMasterPlaylist(text, reqUrl);
            if (rewritten) {
              stats.rewrittenPlaylists += 1;
              await send('Fetch.fulfillRequest', {
                requestId,
                responseCode: responseStatusCode,
                responseHeaders: (responseHeaders || []).filter((h) => !/^content-(length|encoding)$/i.test(h.name)),
                body: Buffer.from(rewritten.text, 'utf8').toString('base64'),
              });
              return;
            }
          }
        }
      } catch {}
      await send('Fetch.continueRequest', { requestId });
    }
  });

  Promise.resolve(send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })).catch(() => {});
  Promise.resolve(send('Network.enable')).then(() => (
    send('Network.setBlockedURLs', { urls: blockPatterns })
  )).catch(() => {});
  Promise.resolve(send('Fetch.enable', {
    patterns: MASTER_PLAYLIST_URL_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: 'Response' })),
  })).catch(() => {});

  const targetUrl = platform === 'twitch' ? `https://www.twitch.tv/${slug}` : `https://kick.com/${slug}`;
  const startedAt = Date.now();
  let domReadyAt = null;
  let pointsDomAt = null;
  let chatFooterAt = null;
  let lastDom = null;
  let videoPausedEnforced = false;
  let consentDismissed = false;

  wc.on('dom-ready', () => {
    if (!domReadyAt) domReadyAt = Date.now() - startedAt;
  });

  wc.loadURL(targetUrl).catch(() => {});

  const deadline = startedAt + OBSERVE_MS;
  while (Date.now() < deadline && !wc.isDestroyed()) {
    await sleep(800);
    try {
      const probe = await withTimeout(wc.executeJavaScript(`(() => {
        const video = Array.from(document.querySelectorAll('video')).sort((a, b) => b.readyState - a.readyState)[0] || null;
        if (${JSON.stringify(!scenario.autoplay)} && video && !video.paused) {
          try { video.pause(); } catch {}
        }
        const summary = document.querySelector('[data-test-selector="community-points-summary"], .community-points-summary');
        const twitchLogin = document.querySelector('[data-a-target="login-button"], [data-a-target="signup-button"]');
        const twitchChatFooter = document.querySelector('.chat-input, [data-a-target="chat-input"]');
        const kickFooter = document.querySelector('#chatroom-footer, #channel-chatroom');
        const kickPointsBtn = document.querySelector('button[data-testid="channel-points-button"], button[data-testid="channel-points-loading-button"], [data-testid="channel-points-value"]');
        const kickRewardsPanel = document.querySelector('#rewards-panel');
        const cfTurnstile = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile'));
        const kpsdkLoaded = Boolean(
          document.querySelector('script[src*="kpsdk"], script[src*="ips.js"], script[src*="149e9513-01fa-4fb0-aad4-566afd725d1b"]')
          || typeof window.KPSDK !== 'undefined'
        );
        const onetrustReject = document.querySelector('#onetrust-reject-all-handler');
        const onetrustRect = onetrustReject ? onetrustReject.getBoundingClientRect() : null;
        const onetrustPoint = onetrustRect && onetrustRect.width > 0 && onetrustRect.height > 0
          ? { x: Math.round(onetrustRect.left + onetrustRect.width / 2), y: Math.round(onetrustRect.top + onetrustRect.height / 2) }
          : null;
        let summaryHitOk = false;
        if (summary) {
          try { summary.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
          const r = summary.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
            summaryHitOk = Boolean(hit && (hit === summary || summary.contains(hit)));
          }
        }
        return {
          href: location.href,
          title: document.title,
          hasSummary: Boolean(summary),
          summaryHitOk,
          hasTwitchLogin: Boolean(twitchLogin),
          hasTwitchChatFooter: Boolean(twitchChatFooter),
          hasKickFooter: Boolean(kickFooter),
          hasKickPointsBtn: Boolean(kickPointsBtn),
          hasKickRewardsPanel: Boolean(kickRewardsPanel),
          onetrustPoint,
          consentDismissedNow: !Boolean(document.querySelector('#onetrust-banner-sdk')),
          cfTurnstile,
          kpsdkLoaded,
          video: video ? {
            readyState: video.readyState,
            paused: video.paused,
            currentTime: Number(video.currentTime || 0),
            width: video.videoWidth || 0,
            height: video.videoHeight || 0,
          } : null,
        };
      })()`), 4_500, null);
      if (!probe) continue;
      lastDom = probe;
      if (!consentDismissed && probe.onetrustPoint && !wc.isDestroyed()) {
        consentDismissed = true;
        wc.sendInputEvent({ type: 'mouseMove', x: probe.onetrustPoint.x, y: probe.onetrustPoint.y });
        wc.sendInputEvent({ type: 'mouseDown', x: probe.onetrustPoint.x, y: probe.onetrustPoint.y, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: probe.onetrustPoint.x, y: probe.onetrustPoint.y, button: 'left', clickCount: 1 });
      }
      const elapsed = Date.now() - startedAt;
      if (platform === 'twitch') {
        if (!pointsDomAt && probe.hasSummary) pointsDomAt = elapsed;
        if (!chatFooterAt && probe.hasTwitchChatFooter) chatFooterAt = elapsed;
      } else {
        if (!pointsDomAt && (probe.hasKickPointsBtn || probe.hasKickRewardsPanel)) pointsDomAt = elapsed;
        if (!chatFooterAt && probe.hasKickFooter) chatFooterAt = elapsed;
      }
      if (!scenario.autoplay && probe.video && probe.video.paused) {
        videoPausedEnforced = true;
      }
    } catch {}
  }

  const endMetrics = sampleMetrics(wc);
  const windowState = {
    isVisible: win.isVisible(),
    isFocused: win.isFocused(),
    globalFocused: Boolean(BrowserWindow.getFocusedWindow()),
  };

  try {
    if (dbg.isAttached()) dbg.detach();
  } catch {}
  win.destroy();
  await sleep(200);

  return {
    platform,
    slug,
    scenario: scenario.id,
    offscreen: scenario.offscreen,
    paintWhenInitiallyHidden: scenario.paintWhenInitiallyHidden,
    focusable: scenario.focusable ?? true,
    autoplay: scenario.autoplay,
    blockHlsSegments: scenario.blockHlsSegments,
    windowState,
    metrics: {
      rendererPrivateMB: endMetrics.rendererPrivateMB,
      rendererWorkingSetMB: endMetrics.rendererWorkingSetMB,
      allTabsPrivateMB: endMetrics.allTabsPrivateMB,
      tabCount: endMetrics.tabCount,
      gpuPrivateMB: endMetrics.gpuPrivateMB,
      totalAppPrivateMB: endMetrics.totalAppPrivateMB,
    },
    timing: {
      domReadyMs: domReadyAt,
      chatFooterMs: chatFooterAt,
      pointsDomMs: pointsDomAt,
    },
    dom: lastDom,
    consentDismissed,
    videoPausedEnforced,
    network: {
      totalRequests: stats.totalRequests,
      totalResponseKB: bytesToKB(stats.totalResponseBytes),
      blockedRequests: stats.blockedRequests,
      blockedMediaRequests: stats.blockedMediaRequests,
      blockedMediaHosts: [...stats.blockedMediaHosts],
      blockedMediaExts: [...stats.blockedMediaExts],
      allowedMediaRequests: stats.allowedMediaRequests,
      allowedMediaKB: bytesToKB(stats.allowedMediaBytes),
      allowedMediaHosts: [...stats.allowedMediaHosts],
      allowedMediaExts: [...stats.allowedMediaExts],
      manifestRequests: stats.manifestRequests,
      manifestHosts: [...stats.manifestHosts],
      rewrittenPlaylists: stats.rewrittenPlaylists,
      kasadaCount: stats.kasadaRequests.length,
      kasadaStatuses: [...new Set(stats.kasadaRequests.map((k) => k.status))],
      kasadaSample: stats.kasadaRequests.slice(0, 5),
      gqlCount: stats.gqlRequests.length,
      gql200Count: stats.gqlRequests.filter((g) => g.status === 200).length,
      kickApiCount: stats.kickApiRequests.length,
      kickApi200Count: stats.kickApiRequests.filter((k) => k.status === 200).length,
      cloudflareChallenges: stats.cloudflareChallenges,
      status403Count: stats.status403.length,
      status429Count: stats.status429.length,
    },
  };
}

app.whenReady().then(async () => {
  const agents = buildUserAgents(app.userAgentFallback, process.versions.electron);
  app.userAgentFallback = agents.electron;
  const workerTask = cliArgs['worker-task'];
  const workerOut = path.resolve(cliArgs['worker-out']);

  let localServer = null;
  try {
    let payload;
    if (workerTask === 'local-and-discover') {
      localServer = await startLocalTestServer();
      const localResults = [];
      for (const spec of [
        { id: 'offscreen-true', offscreen: true, paintWhenInitiallyHidden: true, focusable: true, agents },
        { id: 'hidden-paint-focusable-true', offscreen: false, paintWhenInitiallyHidden: true, focusable: true, agents },
        { id: 'hidden-paint-focusable-false', offscreen: false, paintWhenInitiallyHidden: true, focusable: false, agents },
      ]) {
        localResults.push(await runLocalHiddenWindowTest(localServer.url, spec));
      }
      localServer.server.close();
      localServer = null;
      const [twitch, kick] = await Promise.all([
        discoverLiveTwitchChannel(),
        discoverLiveKickChannel(),
      ]);
      payload = {
        env: {
          os: `${process.platform}-${process.arch}`,
          electron: process.versions.electron,
          chrome: process.versions.chrome,
        },
        localResults,
        discoveredChannels: { twitch, kick },
      };
    } else if (workerTask.startsWith('live:')) {
      const [, platform, slug, scenarioId] = workerTask.split(':');
      const scenario = SCENARIOS.find((s) => s.id === scenarioId);
      if (!scenario) throw new Error(`Unknown scenario: ${scenarioId}`);
      payload = await runLiveScenario({ platform, slug, scenario, agents });
    } else {
      throw new Error(`Unknown worker task: ${workerTask}`);
    }

    fs.writeFileSync(workerOut, JSON.stringify(payload), 'utf8');
    await sleep(100);
    app.exit(0);
  } catch (err) {
    process.stderr.write(`SPIKE_WORKER_ERROR:${err?.stack || err}\n`);
    try { localServer?.server?.close(); } catch {}
    app.exit(1);
  }
});
