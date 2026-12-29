'use strict';

async function runSmokeVerification({
  app,
  mainWindow,
  sharedCatalog,
  slots,
  resolveCycleDateKey,
  handleGamePacket,
  pkg,
}) {
  const rendererErrors = [];
  mainWindow.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') rendererErrors.push(message);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    rendererErrors.push(`render-process-gone:${details?.reason || 'unknown'}`);
  });

  try {
    // Seed a synthetic species catalog + live game telemetry into 'main' slot for full Route Scout + Bounty E2E check
    sharedCatalog.version = 'smoke-test';
    sharedCatalog.revision += 1;
    sharedCatalog.speciesMap.clear();
    sharedCatalog.speciesMap.set(6, {
      pokeId: 6,
      name: 'Charizard',
      looktype: 106,
      type1: 'FIRE',
      type2: 'FLYING',
      baseHp: 78,
      baseAtk: 84,
      baseDef: 78,
      baseSpAtk: 109,
      baseSpDef: 85,
      baseSpeed: 100,
      priceNpc: 12000,
      huntLevel: 100,
      evolveLevel: 0,
      evolvesToId: 0,
      catchTier: 100,
      attacks: [
        { name: 'Flamethrower', type: 'FIRE', category: 'SPECIAL', power: 90, cooldownMs: 12000, learnLevel: 1 },
      ],
    });
    sharedCatalog.speciesMap.set(3, {
      pokeId: 3,
      name: 'Venusaur',
      looktype: 103,
      type1: 'GRASS',
      type2: 'POISON',
      baseHp: 80,
      baseAtk: 82,
      baseDef: 83,
      baseSpAtk: 100,
      baseSpDef: 100,
      baseSpeed: 80,
      priceNpc: 10000,
      huntLevel: 80,
      evolveLevel: 0,
      evolvesToId: 0,
      catchTier: 100,
      attacks: [
        { name: 'Vine Whip', type: 'GRASS', category: 'PHYSICAL', power: 45, cooldownMs: 10000, learnLevel: 1 },
      ],
    });

    const mainRt = slots.get('main');
    mainRt.status = 'running';
    const todayKey = resolveCycleDateKey();
    handleGamePacket({
      slotId: 'main',
      packetType: 'welcome',
      payload: {
        hunts: [
          { slug: 'viridian_grove', nome: 'Viridian Grove', area: 'kanto', nivel: 80, especies: [{ pokeId: 3, pontos: 10 }] },
        ],
        tabelaTipos: { FIRE: { GRASS: 2 }, GRASS: { FIRE: 0.5 } },
        ampliacaoHunt: 1.5,
        multHpSelvagem: 5,
        multDanoSelvagem: 1.8,
        catalogoBolas: [{ id: 1, nome: 'Ultra Ball', catchRate: 2, priceGold: 10, compravel: true }],
        estado: {
          level: 150,
          xp: 1000,
          xpProximo: 2000,
          activeId: 'pk-char',
          pokemons: [
            {
              id: 'pk-char',
              speciesId: 6,
              nome: 'Charizard',
              level: 150,
              xp: 500,
              xpProximo: 900,
              potencia: 2,
              quality: 1.125,
              ivs: { hp: 32, atk: 32, def: 32, spAtk: 32, spDef: 32, speed: 32 },
              stats: { hp: 450, atk: 500, def: 420, spAtk: 820, spDef: 440, speed: 480 },
            },
          ],
          automation: {
            prey: {
              dia: todayKey,
              cartelas: [{ lista: [3], pk: 3, bonus: 'dano', est: 4, n: [1, 0, 0] }, null],
            },
          },
        },
      },
    });
    handleGamePacket({
      slotId: 'main',
      packetType: 'campo.init',
      payload: { slug: 'viridian_grove', mapa: 'kanto_forest_1', mobs: [] },
    });
    handleGamePacket({
      slotId: 'main',
      packetType: 'batalha',
      payload: {
        ev: [
          { k: 'morte', quem: 'selvagem', xpTreinador: 120, xpPokemon: 80, ouro: 25 },
          { k: 'capturado', pokemon: { speciesId: 25 } },
          { k: 'bola', ballId: 1 },
        ],
      },
    });

    const report = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (predicate, timeoutMs = 4000, intervalMs = 25) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() > deadline) return false;
          await wait(intervalMs);
        }
        return true;
      };
      await waitFor(() => document.querySelectorAll('#dashboard-accounts .account-card').length === 4, 2000, 50);
      await waitFor(() => document.querySelectorAll('[data-card-slot="main"] .session-metric').length === 5, 1000, 50);
      const state = await window.pokeidleClient.getState();
      const cardCount = document.querySelectorAll('#dashboard-accounts .account-card').length;
      const sessionMetricCount = document.querySelectorAll('[data-card-slot="main"] .session-metric').length;
      const sessionSummary = state?.slots?.main?.sessionSummary;
      const langSelect = document.getElementById('language');
      const langOptions = langSelect?.options?.length || 0;
      const brandText = document.querySelector('.brand-title')?.textContent?.trim() || '';

      // Open Route Scout drawer and verify live route cards + Bounty Board tab render
      document.getElementById('toggle-scout-drawer')?.click();
      // The previous run leaves the Bounties tab selected in this profile.
      document.querySelector('[data-scout-mode="xp"]')?.click();
      // The catalog and rankings arrive from the Scout worker on a cold launch.
      if (!await waitFor(() => document.querySelector('.scout-featured-card .scout-featured-route-title')?.textContent?.trim())) {
        throw new Error('Scout did not render the fixture route within 4 seconds');
      }
      const scoutDrawerOpen = !document.getElementById('scout-drawer')?.hidden;
      const featuredRouteTitle = document.querySelector('.scout-featured-card .scout-featured-route-title')?.textContent?.trim() || '';
      const routeCards = document.querySelectorAll('.scout-route-list .scout-route-card').length;
      const routeEmblems = document.querySelectorAll('.scout-route-list .route-emblem svg path').length;
      const featuredEmblem = Boolean(document.querySelector('.scout-featured-card .route-emblem svg path'));

      // Switch to Bounties tab
      document.querySelector('[data-scout-mode="bounties"]')?.click();
      await waitFor(() => Boolean(document.querySelector('.bounty-candidate strong')), 1000, 50);
      const bountySlotsRendered = document.querySelectorAll('.bounty-slot-card').length;
      const bountyCandidate = document.querySelector('.bounty-candidate strong')?.textContent;

      // Switch locale to pt-BR, then it, and back to en
      langSelect.value = 'pt-BR';
      langSelect.dispatchEvent(new Event('change'));
      await waitFor(() => (document.querySelector('[data-view="settings"] .nav-label')?.textContent?.trim() || '') === 'Configurações', 2000);
      const ptSettingsLabel = document.querySelector('[data-view="settings"] .nav-label')?.textContent?.trim() || '';
      langSelect.value = 'it';
      langSelect.dispatchEvent(new Event('change'));
      await waitFor(() => document.documentElement.lang === 'it' &&
        (document.querySelector('[data-view="settings"] .nav-label')?.textContent?.trim() || '').length > 0, 2000);
      const itLangActive = document.documentElement.lang === 'it' &&
        (document.querySelector('[data-view="settings"] .nav-label')?.textContent?.trim() || '').length > 0;
      langSelect.value = 'en';
      langSelect.dispatchEvent(new Event('change'));
      await waitFor(() => document.documentElement.lang === 'en', 2000);

      // Verify Automation and Settings navigation
      document.querySelector('[data-view="automation"]')?.click();
      await waitFor(() => (
        !document.getElementById('automation-panel')?.hidden &&
        document.querySelectorAll('#automation-account option').length === 4
      ));
      const automationVisible = !document.getElementById('automation-panel')?.hidden;
      const automationActive = document.querySelector('[data-view="automation"]')?.getAttribute('aria-current') === 'page';
      const automationOptions = Array.from(document.querySelectorAll('#automation-panel [data-automation-option]'),
        input => input.dataset.automationOption);
      const automationOptionCount = automationOptions.length;
      const automationAccountCount = document.querySelectorAll('#automation-account option').length;
      const autoSwitchOption = document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]');
      const automationAccountSelect = document.getElementById('automation-account');
      if (autoSwitchOption && !autoSwitchOption.checked) autoSwitchOption.click();
      await waitFor(() => document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]')?.checked === true);
      if (automationAccountSelect) {
        automationAccountSelect.value = 'farm-1';
        automationAccountSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await waitFor(() => (
        automationAccountSelect?.value === 'farm-1' &&
        document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]')?.checked === false
      ), 2000);
      const farmSwitchOption = document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]');
      const farmSwitchIsolated = farmSwitchOption?.checked === false;
      if (automationAccountSelect) {
        automationAccountSelect.value = 'main';
        automationAccountSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await waitFor(() => (
        automationAccountSelect?.value === 'main' &&
        document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]')?.checked === true
      ), 2000);
      const accountPreferencesIsolated = farmSwitchIsolated &&
        document.querySelector('#automation-panel [data-automation-option="autoSwitchXp"]')?.checked === true;

      document.querySelector('[data-view="settings"]')?.click();
      await waitFor(() => !document.getElementById('settings-panel')?.hidden);
      const settingsVisible = !document.getElementById('settings-panel')?.hidden;

      document.querySelector('[data-view="streams"]')?.click();
      await waitFor(() => (
        !document.getElementById('streams-panel')?.hidden &&
        document.querySelectorAll('#stream-accounts .stream-account').length === 4 &&
        document.querySelectorAll('#stream-accounts [data-stream-platform]').length === 8
      ));
      const streamsVisible = !document.getElementById('streams-panel')?.hidden;
      const streamCards = document.querySelectorAll('#stream-accounts .stream-account').length;
      const streamPlatforms = document.querySelectorAll('#stream-accounts [data-stream-platform]').length;

      // Exercise 0.4.0 IPC bridge methods: diagnostics, storage, trim, grid layout, theme overlay, stage capture
      const diagnostics = await window.pokeidleClient.getDiagnostics();
      const diagnosticsOk = Boolean(
        diagnostics &&
        diagnostics.memory &&
        typeof diagnostics.memory.totalMB === 'number' &&
        Array.isArray(diagnostics.processes),
      );
      const storage = await window.pokeidleClient.getStorageUsage();
      const storageOk = Boolean(
        storage &&
        typeof storage.totalBytes === 'number' &&
        storage.bySlot &&
        typeof storage.bySlot.main?.totalBytes === 'number',
      );
      const trimResult = await window.pokeidleClient.trimMemory();
      const trimOk = Boolean(
        trimResult &&
        typeof trimResult.beforeMB === 'number' &&
        typeof trimResult.afterMB === 'number',
      );
      const focusGridState = await window.pokeidleClient.setGridLayout({ gridLayout: 'focus' });
      const restoredGridState = await window.pokeidleClient.setGridLayout({ gridLayout: '2x2' });
      const gridIpcOk = focusGridState?.config?.gridLayout === 'focus' &&
        restoredGridState?.config?.gridLayout === '2x2';
      const midnightOverlay = await window.pokeidleClient.setThemeOverlay('midnight');
      const restoredOverlay = await window.pokeidleClient.setThemeOverlay('lookout');
      const themeOverlayOk = midnightOverlay?.theme === 'midnight' &&
        restoredOverlay?.theme === 'lookout';
      const capturedFrame = await window.pokeidleClient.captureStageFrame();
      const captureStageOk = capturedFrame === null ||
        (typeof capturedFrame === 'object' && Array.isArray(capturedFrame.slots));

      // Exercise Command Palette open/close
      document.getElementById('open-command-palette')?.click();
      await waitFor(() => (
        Boolean(document.getElementById('command-palette')?.open) &&
        document.querySelectorAll('#command-palette-list .cp-item').length > 0
      ), 2000);
      const commandPaletteOpened = Boolean(document.getElementById('command-palette')?.open) &&
        document.querySelectorAll('#command-palette-list .cp-item').length > 0;
      document.getElementById('command-palette-close')?.click();
      await waitFor(() => !document.getElementById('command-palette')?.open, 2000);
      const commandPaletteClosed = !document.getElementById('command-palette')?.open;

      // Return to Dashboard and exercise Resource Monitor open/close
      document.querySelector('[data-view="dashboard"]')?.click();
      await waitFor(() => !document.getElementById('dashboard-panel')?.hidden, 4000);
      document.getElementById('open-resource-monitor')?.click();
      await waitFor(() => (
        Boolean(document.getElementById('resource-monitor-dialog')?.open) &&
        document.querySelectorAll('#rm-processes-body tr').length > 0 &&
        document.querySelectorAll('#rm-storage-body tr').length === 4
      ), 4000);
      const resourceMonitorOpened = Boolean(document.getElementById('resource-monitor-dialog')?.open) &&
        document.querySelectorAll('#rm-processes-body tr').length > 0 &&
        document.querySelectorAll('#rm-storage-body tr').length === 4;
      document.getElementById('rm-close-btn')?.click();
      await waitFor(() => !document.getElementById('resource-monitor-dialog')?.open, 2000);
      const resourceMonitorClosed = !document.getElementById('resource-monitor-dialog')?.open;

      return {
        ok: Boolean(
          state &&
          cardCount === 4 &&
          sessionMetricCount === 5 &&
          sessionSummary?.trainerXp === 120 &&
          sessionSummary?.pokemonXp === 80 &&
          sessionSummary?.netProfit === 15 &&
          sessionSummary?.defeats === 1 &&
          sessionSummary?.captures === 1 &&
          langOptions >= 4 &&
          scoutDrawerOpen &&
          featuredRouteTitle.includes('Viridian Grove') &&
          routeCards === 1 &&
          routeEmblems === routeCards && featuredEmblem &&
          bountySlotsRendered === 2 && bountyCandidate === 'Venusaur' &&
          ptSettingsLabel === 'Configurações' &&
          itLangActive &&
          automationVisible &&
          automationActive &&
          automationOptionCount === 8 &&
          ['autoCapture', 'autoSwitchXp', 'refillPotions', 'refillPokeballs', 'refillRevives',
            'autoRedeemPass', 'streamTwitch', 'streamKick'].every(key => automationOptions.includes(key)) &&
          automationAccountCount === 4 &&
          accountPreferencesIsolated &&
          settingsVisible &&
          streamsVisible && streamCards === 4 && streamPlatforms === 8 &&
          !document.querySelector('#streams-hide-chat, [data-stream-option="liteMode"]') &&
          diagnosticsOk &&
          storageOk &&
          trimOk &&
          gridIpcOk &&
          themeOverlayOk &&
          captureStageOk &&
          commandPaletteOpened &&
          commandPaletteClosed &&
          resourceMonitorOpened &&
          resourceMonitorClosed
        ),
        version: state?.version,
        cardCount,
        sessionMetricCount,
        sessionSummary,
        langOptions,
        brandText,
        scoutDrawerOpen,
        featuredRouteTitle,
        routeCards,
        routeEmblems,
        featuredEmblem,
        bountySlotsRendered,
        bountyCandidate,
        ptSettingsLabel,
        itLangActive,
        automationVisible,
        automationActive,
        automationOptionCount,
        automationAccountCount,
        accountPreferencesIsolated,
        settingsVisible,
        streamsVisible,
        streamCards,
        streamPlatforms,
        diagnosticsOk,
        storageOk,
        trimOk,
        gridIpcOk,
        themeOverlayOk,
        captureStageOk,
        commandPaletteOpened,
        commandPaletteClosed,
        resourceMonitorOpened,
        resourceMonitorClosed,
      };
    })()`);
    report.rendererErrors = rendererErrors;
    report.dashboardVisible = mainWindow.isVisible();
    report.windowTitle = mainWindow.getTitle();
    report.ok &&= report.dashboardVisible && report.windowTitle === pkg.productName &&
      report.brandText === 'Field Station' && rendererErrors.length === 0;
    process.stdout.write(`SMOKE_REPORT:${JSON.stringify(report)}\n`);
    process.exitCode = report && report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`SMOKE_ERROR:${err?.stack || err}\n`);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
}

module.exports = { runSmokeVerification };
