'use strict';

// Standalone Windows/cross-platform memory benchmark for Stream Farm Lite's OriginHost.
// Usage:
//   .\node_modules\electron\dist\electron.exe scripts/benchmark-stream-farm-lite.cjs
//
// Safety: Uses a disposable os.tmpdir() userData directory and cleans it up on exit.
// Never touches %APPDATA%\PokeIdleFarmManager or any running Field Station instance.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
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

function isSafeTempBenchmarkDir(dirPath) {
  const norm = path.resolve(dirPath).toLowerCase();
  if (norm.includes('pokeidlefarmmanager')) return false;
  const tmpNorm = path.resolve(os.tmpdir()).toLowerCase();
  return norm.startsWith(tmpNorm) || norm.includes('spike-perf');
}

// Supervisor mode when no `--user-data-dir` was supplied on the command line (works under both
// `electron.exe scripts/benchmark-stream-farm-lite.cjs` and `node scripts/benchmark-stream-farm-lite.cjs`):
// spawns a child Electron process with an isolated `--user-data-dir=<os.tmpdir()/...>` at C++ startup,
// waits for the child Chromium process tree to exit so all Windows file handles close, and removes
// the temporary directory deterministically before exiting.
if (!cliArgs['user-data-dir']) {
  const electronBinary = process.versions.electron ? process.execPath : require('electron');
  const childUd = fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-lite-bench-'));
  const forwardedArgs = process.argv
    .slice(1)
    .filter((arg) => arg.startsWith('--') && !arg.startsWith('--user-data-dir='));

  const child = spawn(
    electronBinary,
    [__filename, `--user-data-dir=${childUd}`, ...forwardedArgs],
    { stdio: 'inherit', windowsHide: true },
  );

  child.on('exit', (code) => {
    try {
      fs.rmSync(childUd, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch {}
    if (process.versions.electron) {
      const { app } = require('electron');
      app.exit(code ?? 1);
    } else {
      process.exit(code ?? 1);
    }
  });
  return;
}

const { app, BrowserWindow, session } = require('electron');
const {
  ORIGIN_WORKER_URLS,
  createOriginHost,
} = require('../electron/stream-farm/lite/origin-host');
const { buildUserAgents, configureSessionUserAgent } = require('../electron/user-agent');

const explicitUd = cliArgs['user-data-dir'] ? path.resolve(cliArgs['user-data-dir']) : null;
const tempUserDataDir = explicitUd || fs.mkdtempSync(path.join(os.tmpdir(), 'pokeidle-lite-bench-'));

if (!isSafeTempBenchmarkDir(tempUserDataDir)) {
  process.stderr.write(`FATAL: Refusing to run against non-temp profile: ${tempUserDataDir}\n`);
  process.exit(99);
}

fs.mkdirSync(tempUserDataDir, { recursive: true });
app.setPath('userData', tempUserDataDir);
app.setPath('sessionData', tempUserDataDir);
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(24 * 1024 * 1024));

// Hard watchdog so CI / standalone runs can never hang indefinitely.
setTimeout(() => {
  process.stderr.write('BENCHMARK_ERROR:Watchdog timeout exceeded\n');
  process.exit(2);
}, 150_000).unref();

const BASE_BUDGET_MB = 40;
const EXTRA_STREAM_BUDGET_MB = 5;
const CHANNEL_STEPS = [1, 5, 10];
const SETTLE_MS = Math.max(1_500, Number(cliArgs['settle-ms'] || 5_000));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kbToMB = (kb) => Math.round((Number(kb || 0) / 1024) * 100) / 100;

function buildDummyBootstrapScript({ slotId, platform }) {
  return `(() => {
    window.__liteBench = {
      slotId: ${JSON.stringify(slotId)},
      platform: ${JSON.stringify(platform)},
      channels: new Map(),
      heartbeats: 0,
    };
    return true;
  })()`;
}

function buildDummySyncScript(command) {
  const desired = Array.isArray(command?.channels) ? command.channels : [];
  return `(() => {
    const state = window.__liteBench;
    const desired = ${JSON.stringify(desired)};
    const desiredSet = new Set(desired);

    for (const [slug, entry] of [...state.channels.entries()]) {
      if (!desiredSet.has(slug)) {
        clearInterval(entry.hbTimer);
        clearInterval(entry.pollTimer);
        state.channels.delete(slug);
      }
    }

    for (const slug of desired) {
      if (state.channels.has(slug)) continue;
      const idx = state.channels.size + 1;
      const entry = {
        slug,
        channelId: String(20000000 + idx),
        broadcastId: String(50000000000 + idx * 31),
        balance: 1000 + idx * 50,
        heartbeats: 0,
        lastHeartbeatAt: Date.now(),
        tokenBlob: JSON.stringify({ channel: slug, expires: Date.now() + 1200000, sig: 's'.repeat(64) }),
        history: Array.from({ length: 60 }, (_, k) => ({
          at: Date.now() - k * 60000,
          balance: 1000 + idx * 50,
          tag: 'evt_' + slug + '_' + k + '_' + 'x'.repeat(24),
        })),
        lastEncoded: '',
      };
      entry.hbTimer = setInterval(() => {
        const payload = [{
          event: 'minute-watched',
          properties: {
            channel: entry.slug,
            channel_id: entry.channelId,
            broadcast_id: entry.broadcastId,
            player: 'site',
            live: true,
            client_time: Date.now() / 1000,
          },
        }];
        entry.lastEncoded = 'data=' + encodeURIComponent(btoa(JSON.stringify(payload)));
        entry.heartbeats += 1;
        entry.lastHeartbeatAt = Date.now();
        entry.history.push({ at: entry.lastHeartbeatAt, balance: entry.balance, tag: 'hb_' + entry.heartbeats });
        if (entry.history.length > 72) entry.history.shift();
        state.heartbeats += 1;
      }, 2000);
      entry.pollTimer = setInterval(() => {
        const parsed = JSON.parse(JSON.stringify({
          id: entry.channelId,
          login: entry.slug,
          viewers: 250 + idx,
          balance: entry.balance + (entry.heartbeats % 4 === 0 ? 10 : 0),
        }));
        entry.balance = parsed.balance;
      }, 3000);
      state.channels.set(slug, entry);
    }

    const channelsOut = {};
    for (const [slug, entry] of state.channels.entries()) {
      channelsOut[slug] = {
        live: true,
        watching: true,
        broadcastId: entry.broadcastId,
        channelId: entry.channelId,
        balance: entry.balance,
        balanceAt: Date.now(),
        availableClaimId: null,
        lastHeartbeatAt: entry.lastHeartbeatAt,
        heartbeats: entry.heartbeats,
        viewerCount: 250,
        error: null,
      };
    }

    return {
      ok: true,
      loggedIn: true,
      login: 'bench_viewer',
      userId: '1001',
      challenged: false,
      detail: 'origin=' + location.origin + ';secure=' + String(window.isSecureContext),
      channels: channelsOut,
      events: [],
    };
  })()`;
}

function sampleHostMetrics(hostsByPlatform) {
  const metrics = app.getAppMetrics();
  const byPid = new Map(metrics.map((m) => [m.pid, m]));
  const gpuProcs = metrics.filter((m) => m.type === 'GPU');
  const gpuWorkingSetMB = kbToMB(gpuProcs.reduce((s, p) => s + (p.memory?.workingSetSize || 0), 0));
  const gpuPrivateMB = kbToMB(gpuProcs.reduce((s, p) => s + (p.memory?.privateBytes || p.memory?.workingSetSize || 0), 0));

  const out = { gpuWorkingSetMB, gpuPrivateMB, platforms: {} };
  for (const [platform, host] of Object.entries(hostsByPlatform)) {
    const wc = host.getWebContents();
    const pid = wc ? wc.getOSProcessId() : null;
    const proc = pid ? byPid.get(pid) : null;
    const wsKB = proc?.memory?.workingSetSize || 0;
    const pbKB = proc?.memory?.privateBytes || wsKB;
    out.platforms[platform] = {
      pid,
      privateMB: kbToMB(pbKB),
      workingSetMB: kbToMB(wsKB),
    };
  }
  return out;
}

function formatTable(rows) {
  const headers = ['Platform', 'Channels', 'Private MB', 'WorkingSet MB', 'GPU Private MB', 'Origin / Secure'];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmtRow = (cols) => cols.map((c, i) => String(c).padEnd(widths[i])).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  return [fmtRow(headers), sep, ...rows.map(fmtRow)].join('\n');
}

app.whenReady().then(async () => {
  const agents = buildUserAgents(app.userAgentFallback, process.versions.electron);
  app.userAgentFallback = agents.electron;

  const prepareSession = (slotId) => {
    const partition = `persist:pokeidle-lite-bench-${slotId}`;
    const slotSession = session.fromPartition(partition);
    configureSessionUserAgent(slotSession, agents);
    return partition;
  };

  const hosts = {
    twitch: createOriginHost({
      BrowserWindow,
      slotId: 'main',
      platform: 'twitch',
      prepareSession,
      buildWorkerBootstrapScript: buildDummyBootstrapScript,
      buildWorkerSyncScript: buildDummySyncScript,
    }),
    kick: createOriginHost({
      BrowserWindow,
      slotId: 'main',
      platform: 'kick',
      prepareSession,
      buildWorkerBootstrapScript: buildDummyBootstrapScript,
      buildWorkerSyncScript: buildDummySyncScript,
    }),
  };

  try {
    const stepSnapshots = [];
    const tableRows = [];

    for (const count of CHANNEL_STEPS) {
      const channelList = Array.from({ length: count }, (_, i) => `partner_${i + 1}`);
      const [twitchEnv, kickEnv] = await Promise.all([
        hosts.twitch.sync({ channels: channelList }),
        hosts.kick.sync({ channels: channelList }),
      ]);

      assert.equal(twitchEnv.ok, true);
      assert.equal(kickEnv.ok, true);
      assert.equal(Object.keys(twitchEnv.channels).length, count);
      assert.equal(Object.keys(kickEnv.channels).length, count);
      assert.equal(twitchEnv.detail, 'origin=https://www.twitch.tv;secure=true');
      assert.equal(kickEnv.detail, 'origin=https://kick.com;secure=true');

      await sleep(SETTLE_MS);
      const snap = sampleHostMetrics(hosts);
      stepSnapshots.push({ channels: count, ...snap });

      tableRows.push([
        'twitch',
        count,
        snap.platforms.twitch.privateMB.toFixed(2),
        snap.platforms.twitch.workingSetMB.toFixed(2),
        snap.gpuPrivateMB.toFixed(2),
        twitchEnv.detail,
      ]);
      tableRows.push([
        'kick',
        count,
        snap.platforms.kick.privateMB.toFixed(2),
        snap.platforms.kick.workingSetMB.toFixed(2),
        snap.gpuPrivateMB.toFixed(2),
        kickEnv.detail,
      ]);
    }

    const summary = {};
    for (const platform of ['twitch', 'kick']) {
      const s1 = stepSnapshots.find((s) => s.channels === 1).platforms[platform];
      const s5 = stepSnapshots.find((s) => s.channels === 5).platforms[platform];
      const s10 = stepSnapshots.find((s) => s.channels === 10).platforms[platform];
      const basePrivateMB = s1.privateMB;
      const perExtraStreamMB = Math.round((Math.max(0, s10.privateMB - s1.privateMB) / 9) * 100) / 100;

      assert.ok(
        basePrivateMB <= BASE_BUDGET_MB,
        `${platform} basePrivateMB (${basePrivateMB} MB) exceeded budget (${BASE_BUDGET_MB} MB)`,
      );
      assert.ok(
        perExtraStreamMB <= EXTRA_STREAM_BUDGET_MB,
        `${platform} perExtraStreamMB (${perExtraStreamMB} MB) exceeded budget (${EXTRA_STREAM_BUDGET_MB} MB)`,
      );

      summary[platform] = {
        url: ORIGIN_WORKER_URLS[platform],
        basePrivateMB,
        baseWorkingSetMB: s1.workingSetMB,
        fiveChannelsPrivateMB: s5.privateMB,
        tenChannelsPrivateMB: s10.privateMB,
        perExtraStreamMB,
      };
    }

    const report = {
      ok: true,
      platformOS: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      settleMsPerStep: SETTLE_MS,
      budgets: {
        basePrivateMB: BASE_BUDGET_MB,
        perExtraStreamMB: EXTRA_STREAM_BUDGET_MB,
      },
      summary,
      steps: stepSnapshots,
    };

    const outputText =
      `\nStream Farm Lite -- OriginHost Memory Benchmark (settle=${SETTLE_MS}ms/step)\n` +
      `${formatTable(tableRows)}\n\n` +
      `Budgets: base <= ${BASE_BUDGET_MB} MB (twitch=${summary.twitch.basePrivateMB} MB, kick=${summary.kick.basePrivateMB} MB), ` +
      `extra <= ${EXTRA_STREAM_BUDGET_MB} MB/stream (twitch=${summary.twitch.perExtraStreamMB} MB, kick=${summary.kick.perExtraStreamMB} MB) -> PASS\n` +
      `BENCHMARK_REPORT:${JSON.stringify(report)}\n`;

    process.stdout.write(outputText);
    if (cliArgs.out) {
      fs.mkdirSync(path.dirname(path.resolve(cliArgs.out)), { recursive: true });
      fs.writeFileSync(path.resolve(cliArgs.out), outputText, 'utf8');
    }

    hosts.twitch.destroy();
    hosts.kick.destroy();
    await sleep(100);
    app.exit(0);
  } catch (error) {
    const errLine = `BENCHMARK_ERROR:${error?.stack || error}\n`;
    process.stderr.write(errLine);
    if (cliArgs.out) {
      try {
        fs.mkdirSync(path.dirname(path.resolve(cliArgs.out)), { recursive: true });
        fs.writeFileSync(path.resolve(cliArgs.out), errLine, 'utf8');
      } catch {}
    }
    try { hosts.twitch.destroy(); } catch {}
    try { hosts.kick.destroy(); } catch {}
    app.exit(1);
  }
});
