'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');

const {
  ACCOUNT_IDS,
  DEFAULT_GAME_URL,
  resolveAppDataDir,
  isValidGameUrl,
  defaultClientConfig,
  normalizeClientConfig,
  createConfigStore,
} = require('../electron/config-store');

const {
  normalizeRect,
  computeViewLayout,
} = require('../electron/layout');

const {
  stripAppToken,
  plainChromeUserAgent,
  buildUserAgents,
  isGoogleSignInUrl,
  userAgentForUrl,
} = require('../electron/user-agent');

const ROOT_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(ROOT_DIR, 'electron', 'ui');
const LOCALES_DIR = path.join(UI_DIR, 'locales');

test('resolveAppDataDir respects POKEIDLE_DATA_DIR override and OS conventions', () => {
  const custom = resolveAppDataDir('win32', { POKEIDLE_DATA_DIR: 'C:\\temp\\custom-pokeidle' }, 'C:\\Users\\test');
  assert.equal(custom, path.resolve('C:\\temp\\custom-pokeidle'));

  const win = resolveAppDataDir('win32', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'C:\\Users\\test');
  assert.ok(win.endsWith('PokeIdleFarmManager'));

  const mac = resolveAppDataDir('darwin', {}, '/Users/test');
  assert.equal(mac, path.join('/Users/test', 'Library', 'Application Support', 'PokeIdleFarmManager'));

  const linux = resolveAppDataDir('linux', { XDG_CONFIG_HOME: '/home/test/.cfg' }, '/home/test');
  assert.equal(linux, path.join('/home/test/.cfg', 'PokeIdleFarmManager'));
});

test('createConfigStore migrates legacy config.json, validates URLs, and preserves partitions on reset', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-cfg-'));
  try {
    // Seed legacy Python config.json and an isolated partition marker file
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({
        game_url: 'https://pokeidle.io/app',
        accounts: [
          { id: 'main', name: 'Ash Main' },
          { id: 'farm-1', name: 'Misty Farm' },
        ],
      }),
      'utf8',
    );
    const partitionMarker = path.join(tmpDir, 'Partitions', 'pokeidle-main', 'Cookies');
    fs.mkdirSync(path.dirname(partitionMarker), { recursive: true });
    fs.writeFileSync(partitionMarker, 'isolated-cookie-jar', 'utf8');

    const store = createConfigStore(tmpDir);
    const initial = store.get();
    assert.equal(initial.gameUrl, DEFAULT_GAME_URL);
    assert.equal(initial.accounts.length, 4);
    assert.equal(initial.accounts[0].name, 'Ash Main');
    assert.equal(initial.accounts[1].name, 'Misty Farm');
    assert.equal(initial.accounts[2].name, 'Farm 2');
    assert.equal(initial.accounts[3].name, 'Farm 3');
    assert.equal(initial.lowRamMode, true);
    assert.equal(initial.farmFpsCap, 15);

    assert.throws(() => store.update({ gameUrl: 'ftp://invalid-host' }), /valid game URL/i);
    assert.equal(isValidGameUrl('javascript:alert(1)'), false);
    assert.equal(isValidGameUrl('https://pokeidle.io/app'), true);

    const updated = store.update({
      lowRamMode: false,
      farmFpsCap: 30,
      windowBounds: { width: 1600, height: 960, x: 40, y: 50 },
    });
    assert.equal(updated.lowRamMode, false);
    assert.equal(updated.farmFpsCap, 30);
    assert.equal(updated.windowBounds.width, 1600);

    const reset = store.reset();
    assert.equal(reset.lowRamMode, defaultClientConfig().lowRamMode);
    assert.equal(reset.accounts[0].name, 'Main');
    assert.equal(reset.windowBounds.width, 1600);
    assert.equal(fs.existsSync(partitionMarker), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeViewLayout switches cleanly between single-slot tab, 2x2 grid, and modal overlay hiding', () => {
  assert.equal(normalizeRect({ x: 0, y: 0, width: 10, height: 10 }), null);

  const stageBounds = { x: 0, y: 54, width: 1004, height: 804 };
  const tabLayout = computeViewLayout({
    viewMode: 'farm-1',
    stageBounds,
    overlayOpen: false,
    runningSlots: ['main', 'farm-1', 'farm-2'],
  });
  assert.equal(tabLayout['farm-1'].visible, true);
  assert.deepEqual(tabLayout['farm-1'].bounds, stageBounds);
  assert.equal(tabLayout.main.visible, false);
  assert.equal(tabLayout['farm-2'].visible, false);

  const gridLayout = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    overlayOpen: false,
    runningSlots: ACCOUNT_IDS,
    gap: 4,
  });
  for (const id of ACCOUNT_IDS) {
    assert.equal(gridLayout[id].visible, true);
    assert.equal(gridLayout[id].bounds.width, 500);
    assert.equal(gridLayout[id].bounds.height, 400);
  }
  assert.equal(gridLayout['farm-1'].bounds.x, 504);
  assert.equal(gridLayout['farm-2'].bounds.y, 458);

  const overlayHidden = computeViewLayout({
    viewMode: 'grid',
    stageBounds,
    overlayOpen: true,
    runningSlots: ACCOUNT_IDS,
  });
  for (const id of ACCOUNT_IDS) {
    assert.equal(overlayHidden[id].visible, false);
    assert.equal(overlayHidden[id].bounds, null);
  }
});

test('Electron client UI locales maintain full key and placeholder parity and cover all template keys', () => {
  const indexMap = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'index.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();

  const extractPlaceholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  for (const locale of Object.keys(indexMap)) {
    const filePath = path.join(LOCALES_DIR, `${locale}.json`);
    assert.equal(fs.existsSync(filePath), true, `Missing locale bundle: ${locale}`);
    const bundle = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(Object.keys(bundle).sort(), enKeys, `Key mismatch in ${locale}.json`);
    for (const key of enKeys) {
      assert.equal(typeof bundle[key], 'string');
      assert.ok(bundle[key].length > 0, `Empty translation for ${key} in ${locale}`);
      assert.deepEqual(
        extractPlaceholders(bundle[key]),
        extractPlaceholders(en[key]),
        `Placeholder mismatch for ${key} in ${locale}`,
      );
    }
  }

  const html = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');
  const modulesDir = path.join(UI_DIR, 'modules');
  const moduleSources = fs.existsSync(modulesDir)
    ? fs.readdirSync(modulesDir)
        .filter((name) => name.endsWith('.js'))
        .map((name) => fs.readFileSync(path.join(modulesDir, name), 'utf8'))
    : [];

  const referencedKeys = new Set();
  for (const match of html.matchAll(/data-i18n="([^"]+)"/g)) {
    referencedKeys.add(match[1]);
  }
  for (const match of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of match[1].split(';')) {
      const parts = pair.split(':');
      if (parts[1]) referencedKeys.add(parts[1].trim());
    }
  }
  for (const source of [appJs, ...moduleSources]) {
    for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
      referencedKeys.add(match[1]);
    }
    for (const match of source.matchAll(/\btr\(\s*\w+\s*,\s*['"]([^'"]+)['"]/g)) {
      referencedKeys.add(match[1]);
    }
    for (const match of source.matchAll(/\bapplyMsg\(\s*\w+\s*,\s*['"]([^'"]+)['"]/g)) {
      referencedKeys.add(match[1]);
    }
  }

  for (const key of referencedKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `UI references missing translation key: ${key}`);
  }

});

test('time-to-kill and ETA labels are resolved through the locale bundle', () => {
  const format = require('../electron/ui/modules/format.js');
  format.setLocale('en');

  const t = (key, vars = {}) => {
    const suffix = Object.entries(vars).map(([name, value]) => `|${name}=${value}`).join('');
    return `${key}${suffix}`;
  };

  assert.equal(format.formatTtk(0.5, t), 'time.underOneSecond');
  assert.equal(format.formatTtk(12.34, t), 'time.seconds|value=12.3');
  assert.equal(format.formatTtk(80, t), 'time.minutesSeconds|minutes=1|seconds=20');
  assert.equal(format.formatEtaFromPerHour(2, t), 'time.minutesShort|value=30');
  assert.equal(format.formatEtaFromPerHour(1, t), 'time.hoursShort|value=1');
  assert.equal(format.formatEtaFromPerHour(1 / 48, t), 'time.hoursShort|value=48');
  assert.equal(format.formatEtaFromPerHour(1 / 240, t), 'time.daysShort|value=10');
});

test('restoring wrong-game automation settings clears and persists the disabled preference', () => {
  const appJs = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8');
  const start = appJs.indexOf('function clearWrongGameAutomationPreference(');
  const end = appJs.indexOf('\n  async function restoreAutoCaptureSettings()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  let persistCalls = 0;
  const sandbox = {
    automationUi: {
      accounts: {
        main: { autoCapture: true },
        'farm-1': { autoCapture: true },
      },
    },
    persistAutomationPreferences: () => { persistCalls += 1; },
  };
  vm.runInNewContext(
    `${appJs.slice(start, end)}\nglobalThis.testFunction = clearWrongGameAutomationPreference;`,
    sandbox,
  );

  const cleared = sandbox.testFunction([
    { slotId: 'main', result: { status: 'wrong-game' } },
    { slotId: 'farm-1', result: { status: 'queued' } },
  ], 'autoCapture');
  assert.equal(cleared, true);
  assert.equal(sandbox.automationUi.accounts.main.autoCapture, false);
  assert.equal(sandbox.automationUi.accounts['farm-1'].autoCapture, true);
  assert.equal(persistCalls, 1);
});

test('user-agent policy strips custom app tokens while preserving Electron identity for Google Sign-In', () => {
  const sampleRaw = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) pokeidle-farm-manager/0.2.0 Chrome/148.0.0.0 Electron/45.6.1 Safari/537.36';
  const agents = buildUserAgents(sampleRaw, '45.6.1');

  assert.equal(
    stripAppToken(sampleRaw),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Electron/45.6.1 Safari/537.36',
  );
  assert.equal(
    plainChromeUserAgent(sampleRaw),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  );
  assert.equal(isGoogleSignInUrl('https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn'), true);
  assert.equal(isGoogleSignInUrl('https://ACCOUNTS.YOUTUBE.COM/accounts/SetSID'), true);
  assert.equal(isGoogleSignInUrl('https://pokeidle.io/auth/google?ida=abc'), false);
  assert.equal(isGoogleSignInUrl('https://pokeidle.io/app'), false);

  assert.equal(
    userAgentForUrl('https://accounts.google.com/o/oauth2/v2/auth', agents),
    agents.electron,
  );
  assert.equal(
    userAgentForUrl('https://pokeidle.io/app', agents),
    agents.electron,
  );
  assert.equal(
    userAgentForUrl('https://challenges.cloudflare.com/turnstile/v0/api.js', agents),
    agents.electron,
  );
});

test('desktop client launchers include safe official repository update checks and unset ELECTRON_RUN_AS_NODE', () => {
  const winLauncher = fs.readFileSync(path.join(ROOT_DIR, 'Launch_Client.bat'), 'utf8');
  const unixLauncher = fs.readFileSync(path.join(ROOT_DIR, 'launch_client.sh'), 'utf8');
  for (const script of [winLauncher, unixLauncher]) {
    assert.match(script, /https:\/\/github\.com\/SoletherPy\/PokeIdleFieldStation\.git/);
    assert.match(script, /https:\/\/github\.com\/SoletherPy\/PokeIdleFarmManager\.git/);
    assert.match(script, /POKEIDLE_MANAGER_SKIP_UPDATE/);
    assert.match(script, /refs\/heads\/main/);
    assert.match(script, /ELECTRON_RUN_AS_NODE/);
    assert.match(script, /npm start/);
    assert.match(script, /package\.json/);
    assert.match(script, /package-lock\.json/);
    assert.match(script, /npm install/);
  }
});

test('the native source launcher repairs a missing updater and forwards arguments to npm', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const launcher = windows ? 'Launch_Client.bat' : 'launch_client.sh';
  fs.copyFileSync(path.join(ROOT_DIR, launcher), path.join(dir, launcher));
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(path.join(modules, 'electron'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'electron', 'index.js'), 'module.exports = process.execPath;');
  const npm = windows ? 'npm.cmd' : 'npm';
  fs.writeFileSync(path.join(dir, npm), windows ? '@echo off\r\n>>calls.log echo %*\r\nexit /b 0\r\n'
    : '#!/bin/sh\nprintf "%s\\n" "$*" >> calls.log\n', { mode: 0o755 });
  const env = { ...process.env, POKEIDLE_MANAGER_SKIP_UPDATE: '1' };
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  env[pathKey] = dir + path.delimiter + env[pathKey];
  for (const complete of [false, true]) {
    if (complete) {
      fs.mkdirSync(path.join(modules, 'electron-updater'));
      fs.writeFileSync(path.join(modules, 'electron-updater', 'index.js'), 'module.exports = {};');
    }
    fs.writeFileSync(path.join(dir, 'calls.log'), '');
    const res = spawnSync(windows ? process.env.ComSpec : '/bin/sh',
      windows ? ['/d', '/c', launcher, '--smoke-test'] : [launcher, '--smoke-test'],
      { cwd: dir, env, stdio: 'inherit', timeout: 15000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0);
    const calls = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(calls, [...(complete ? [] : ['install --no-audit --no-fund']), 'start -- --smoke-test']);
  }
});

let electronBinary = null;
try {
  const candidate = require('electron');
  if (typeof candidate === 'string' && fs.existsSync(candidate)) {
    electronBinary = candidate;
  }
} catch {
  electronBinary = null;
}

const headlessLinuxWithoutDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

test(
  'Electron runtime boots cleanly and renders Dashboard, Route Scout routes, Bounties, locales, and Settings',
  { skip: !electronBinary || headlessLinuxWithoutDisplay },
  () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-e2e-'));
    try {
      const env = { ...process.env, POKEIDLE_DATA_DIR: tmpDir };
      delete env.ELECTRON_RUN_AS_NODE;

      const linuxSandboxArgs = process.platform === 'linux' ? ['--no-sandbox'] : [];
      const res = spawnSync(electronBinary, [...linuxSandboxArgs, '.', '--smoke-test'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        env,
        timeout: 30_000,
      });

      assert.ifError(res.error);
      assert.equal(res.status, 0, `Electron exited with ${res.status}. stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
      const reportLine = (res.stdout || '')
        .split(/\r?\n/)
        .find((line) => line.startsWith('SMOKE_REPORT:'));
      assert.ok(reportLine, `Missing SMOKE_REPORT in stdout:\n${res.stdout}`);

      const report = JSON.parse(reportLine.slice('SMOKE_REPORT:'.length));
      assert.equal(report.ok, true, `Smoke report failed: ${JSON.stringify(report)}`);
      assert.equal(report.cardCount, 4);
      assert.equal(report.sessionMetricCount, 5);
      assert.equal(report.sessionSummary.trainerXp, 120);
      assert.equal(report.sessionSummary.pokemonXp, 80);
      assert.equal(report.sessionSummary.netProfit, 15);
      assert.equal(report.sessionSummary.defeats, 1);
      assert.equal(report.sessionSummary.captures, 1);
      assert.equal(report.routeCards, 1);
      assert.equal(report.routeEmblems, report.routeCards);
      assert.equal(report.featuredEmblem, true);
      assert.equal(report.dashboardVisible, true);
      assert.equal(report.windowTitle, require('../package.json').productName);
      assert.equal(report.bountySlotsRendered, 2);
      assert.equal(report.bountyCandidate, 'Venusaur');
      assert.equal(report.automationVisible, true);
      assert.equal(report.automationActive, true);
      assert.equal(report.automationOptionCount, 9);
      assert.equal(report.automationAccountCount, 4);
      assert.equal(report.accountPreferencesIsolated, true);
      assert.deepEqual(report.rendererErrors, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  'Electron keeps User-Agent 100% unified across main page, cross-site Turnstile OOPIF, blob workers, OAuth redirects, and preserves native WebSocket invariants',
  { skip: !electronBinary || headlessLinuxWithoutDisplay },
  () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pifm-ua-oopif-'));
    const scriptPath = path.join(tmpDir, 'ua-oopif-roundtrip.js');
    const userAgentModulePath = path.join(ROOT_DIR, 'electron', 'user-agent.js');
    const gamePreloadPath = path.join(ROOT_DIR, 'electron', 'game-preload.js');

    fs.writeFileSync(
      scriptPath,
      `'use strict';
      const http = require('node:http');
      const { app, BrowserWindow, WebContentsView, session } = require('electron');
      app.setPath('userData', process.env.POKEIDLE_DATA_DIR);
      app.setPath('sessionData', process.env.POKEIDLE_DATA_DIR);
      const {
        buildUserAgents,
        configureSessionUserAgent,
        attachWebContentsUserAgentPolicy,
      } = require(${JSON.stringify(userAgentModulePath)});

      const agents = buildUserAgents(app.userAgentFallback, process.versions.electron);
      app.userAgentFallback = agents.electron;

      app.whenReady().then(async () => {
        const log = [];
        let port = 0;

        const srv = http.createServer((req, res) => {
          log.push({ host: req.headers.host, url: req.url, ua: req.headers['user-agent'] });
          if (req.url === '/turnstile-frame') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(\`<script>
              const workerSrc = 'fetch("http://localhost:' + \${port} + '/from-frame-blob-worker").finally(() => postMessage(navigator.userAgent))';
              const w = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' })));
              w.onmessage = (e) => parent.postMessage({ frameUa: navigator.userAgent, frameBlobWorkerUa: e.data }, '*');
            </script>\`);
            return;
          }
          if (req.url === '/app') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(\`<body><script>
              window.addEventListener('message', (e) => {
                if (e.data && e.data.frameUa) {
                  window.__uaReport = {
                    pageUa: navigator.userAgent,
                    frameUa: e.data.frameUa,
                    frameBlobWorkerUa: e.data.frameBlobWorkerUa,
                    wsName: window.WebSocket.name,
                    wsLength: window.WebSocket.length,
                    wsToString: Function.prototype.toString.call(window.WebSocket),
                    wsCtorMatch: window.WebSocket.prototype.constructor === window.WebSocket,
                    leakedGlobals: Object.getOwnPropertyNames(window).filter((k) => k.includes('pifm')),
                  };
                }
              });
              const f = document.createElement('iframe');
              f.src = 'http://localhost:\${port}/turnstile-frame';
              document.body.appendChild(f);
            </script></body>\`);
            return;
          }
          if (req.url.startsWith('/start-google')) {
            res.writeHead(302, { Location: 'http://localhost:' + port + '/oauth2/auth?state=123' });
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body>oauth-ok</body></html>');
        });

        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        port = srv.address().port;

        const gameOrigin = 'http://127.0.0.1:' + port;
        const part = 'persist:ua-oopif-test';
        const sess = session.fromPartition(part);
        configureSessionUserAgent(sess, agents);

        const win = new BrowserWindow({ show: false });
        const view = new WebContentsView({
          webPreferences: {
            partition: part,
            preload: ${JSON.stringify(gamePreloadPath)},
            additionalArguments: ['--pokeidle-slot=main', '--pokeidle-origin=' + gameOrigin],
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        attachWebContentsUserAgentPolicy(view.webContents, agents);
        win.contentView.addChildView(view);

        await view.webContents.loadURL(gameOrigin + '/app');
        let report = null;
        for (let i = 0; i < 40; i += 1) {
          report = await view.webContents.executeJavaScript('window.__uaReport || null');
          if (report) break;
          await new Promise((r) => setTimeout(r, 50));
        }

        // Also verify 302 OAuth redirect keeps the exact same honest Electron UA
        await view.webContents.loadURL(gameOrigin + '/start-google');
        const googleNavUa = await view.webContents.executeJavaScript('navigator.userAgent');

        process.stdout.write('UA_OOPIF_REPORT:' + JSON.stringify({
          expectedUa: agents.electron,
          report,
          googleNavUa,
          log,
        }) + '\\n');

        srv.close();
        app.quit();
      });`,
      'utf8',
    );

    try {
      const env = { ...process.env, POKEIDLE_DATA_DIR: tmpDir };
      delete env.ELECTRON_RUN_AS_NODE;

      const linuxSandboxArgs = process.platform === 'linux' ? ['--no-sandbox'] : [];
      const res = spawnSync(electronBinary, [...linuxSandboxArgs, scriptPath], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        env,
        timeout: 30_000,
      });

      assert.ifError(res.error);
      assert.equal(res.status, 0, `OOPIF test exited with ${res.status}. stderr:\n${res.stderr}`);
      const line = (res.stdout || '').split(/\r?\n/).find((l) => l.startsWith('UA_OOPIF_REPORT:'));
      assert.ok(line, `Missing UA_OOPIF_REPORT:\n${res.stdout}`);
      const data = JSON.parse(line.slice('UA_OOPIF_REPORT:'.length));

      assert.ok(data.report, 'Expected cross-site iframe + blob worker report');
      assert.match(data.expectedUa, /\bElectron\//);
      assert.doesNotMatch(data.expectedUa, /pokeidle-farm-manager/i);

      // Every JS context (page, cross-site Turnstile iframe, iframe blob worker, OAuth redirect) matches 100%
      assert.equal(data.report.pageUa, data.expectedUa);
      assert.equal(data.report.frameUa, data.expectedUa);
      assert.equal(data.report.frameBlobWorkerUa, data.expectedUa);
      assert.equal(data.googleNavUa, data.expectedUa);

      // Every HTTP request header (page, cross-site iframe, blob worker fetch, OAuth 302 target) matches 100%
      assert.ok(data.log.some((e) => e.url === '/from-frame-blob-worker'));
      for (const reqEntry of data.log) {
        assert.equal(reqEntry.ua, data.expectedUa, `Mismatched HTTP UA on ${reqEntry.url}`);
      }

      // Native WebSocket constructor integrity on host page (Turnstile host-page check)
      assert.equal(data.report.wsName, 'WebSocket');
      assert.equal(data.report.wsLength, 1);
      assert.match(data.report.wsToString, /\[native code\]/);
      assert.equal(data.report.wsCtorMatch, true);
      assert.deepEqual(data.report.leakedGlobals, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
