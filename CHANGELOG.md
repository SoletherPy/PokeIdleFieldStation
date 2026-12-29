# Changelog

All notable changes to PokeIdle Field Station are documented in this file.

## [Unreleased]

## [0.5.0] - 2026-12-29

### Added

- **Market** lets you search Gold and Gems pairs, compare prices and ASK depth, and set optional per-account purchase rules with quantity limits.
- **Pokédex Chase** uses Route Scout to find species missing from Weekly Top Catch and returns to the starting route. Chase and Market autobuy start disabled.

### Changed

- **Stream Farm** automatically migrates Browser and Lite settings to one Lite worker per active account and platform. Existing sessions, point histories, limits, reserves and bonus priorities carry over. The mode selector and global chat switch have been removed.
- If a watcher pauses, open its viewer, sign in or complete the requested verification, then choose **Retry**. Pending redemptions and cooldowns remain in effect. Check for confirmation before spending points again.
- The Dashboard shows four account summaries and resource usage together. Grid, Route Scout, Automation, Settings and Resource Monitor have updated layouts, keyboard navigation and guides in four languages.

### Fixed

- Trainer and Pokémon XP bars now show progress within the current level. Reconnecting a session no longer counts late messages from the old connection.
- Packaged builds include the Weekly Top Catch module so Route Scout can calculate rankings in its background worker.
- Rapid Grid changes reuse panes. Opening the command palette or Resource Monitor preserves the selected games' power settings and the four-pane backdrop. Windows notifications restore the affected account and screen.
- Compact point labels no longer inflate earnings. Capture, restock and market actions recheck current goals, pending requests and inventory.

### Performance and limitations

- In five Windows runs with four live sessions, the median 95th-percentile time for rapid Grid changes was 14.6 ms. These timings include saving preferences and updating layout, and exclude display presentation. Results depend on game load and hardware.
- Under heavy load, the palette can use a uniform backdrop if a pane misses the 150 ms capture deadline. GPU memory can rise on the first Dashboard restore. Use Resource Monitor to check usage and hibernate idle sessions to release their renderers.
- macOS packages remain unsigned and require manual updates. Windows and Linux AppImage installations use the in-app updater.

## [0.4.6] - 2026-12-22

### Fixed

- **Twitch `brokerOnly` redemption panel detection & timeouts (`electron/stream-farm/`)**: tightened Twitch `panel()` and `mode: 'result'` dialog checks in `page-scripts.js` so inline video player `Error #2000` gates (`player-overlay-content-gate`, `content-overlay-gate-text`, `.video-player`) and extension overlays (`popover-extensions-header`) are never mistaken for an open Channel Points rewards panel or redemption error when HLS segments are blocked, and increased `RedemptionBroker` default `readinessTimeoutMs` (`18 s` → `26 s`, capped at 60% of `maxOpenMs`) and `CHEST_FIND_TIMEOUT_MS` (`20 s` → `28 s`) so `community-points-summary` has time to mount under multi-account `brokerOnly` load.

## [0.4.5] - 2026-12-21

### Changed

- **Stream Farm Lite `brokerOnly` media blocking (`electron/stream-farm/manager.js`)**: transient `RedemptionBroker` windows now run with `brokerOnly: true`, setting `autoplay: false` and `autoplayPolicy: 'document-user-activation-required'`, skipping `localStorage` video-quality writes, and using per-`webContents` CDP with `Target.setAutoAttach` (`flatten: true`) to forward `Network.enable` and `Network.setBlockedURLs` (`BROKER_BLOCKED_MEDIA_URLS`) to dedicated Web Worker sessions and the main target—blocking `.ts`, `.m4s`, `.cmfv`, and `.cmfa` HLS segments on Twitch/Kick video CDNs (`*.ttvnw.net`, `*.live-video.net`) while leaving `.m3u8` manifests, Kasada, GQL/API traffic, and Browser-mode/`OriginHost` windows untouched.
- **Hidden non-offscreen broker windows (`electron/stream-farm/manager.js`)**: transient `brokerOnly` windows now default to `show: false`, `skipTaskbar: true`, `paintWhenInitiallyHidden: true`, and `offscreen: false` (configurable via `liteOptions.brokerWindowOptions`) with OSR-only calls (`setFrameRate`, `startPainting`, `stopPainting`, `invalidate`) guarded behind `stream.offscreen`, backed by the empirical Electron 45.6.1 spike (`scripts/spike-broker-optimizations.cjs`, `agents/spikes/STREAM_FARM_LITE_SPIKES.md` §5).
- **Same-channel `RedemptionBroker` action coalescing (`electron/stream-farm/lite/redemption-broker.js`)**: coalesces pre-queued and late-arriving same-`(slotId, platform, login)` actions (such as a Twitch bonus-chest claim and reward redemption) into a single transient `brokerOnly` window within the `maxOpenMs` budget (with `minCoalesceRemainingMs` headroom, `resetChannelState` between actions, error/crash isolation, and fatal-blocker abort) while preserving per-slot single-window and inter-window cooldown limits.

### Fixed

- **Stream Farm popup recovery (`electron/stream-farm/`)**: fixed invalid and overly broad popup-detection selectors in `page-scripts.js`, prevented GDPR cookie banners mentioning security or authentication terms from being misclassified as unrecoverable blockers, restored automatic clicking for mature-content and age gates, guarded `#rewards-panel` ancestors and disabled/occluded/link controls without read-only `scrollIntoView()` side effects, stopped dismissible overlays from aborting the channel-points readiness wait or interfering with Twitch bonus-chest claims, and added exponential failure backoff plus `blockingPopup` cleanup on recovery/reset so genuine unrecoverable security challenges (CAPTCHA/Turnstile, login/2FA gates) no longer trigger an infinite transient-window retry loop.
- **Stream Farm UI, notifications & localization (`electron/ui/`, `electron/main.js`)**: aligned the `notifications.popupBlocker` Settings toggle with its `true` config default, localized desktop popup-blocker notifications and `popup-action-required` Activity Log / failure reasons across all four locales (`en`, `es`, `it`, `pt-BR`), and wired `streams.popupBlocked` to display active blocker state in Stream Farm.
- **Release metadata, documentation & regression guard**: synced `package-lock.json`, `README.md`, `wiki/Home*.md`, and `docs/Release.md` version references to `0.4.4`, audited multilingual wiki popup-recovery docs and removed remaining language mixups, and strengthened `tests/challenger-regression.test.js` to enforce exact version parity across `package.json`, `package-lock.json`, `README.md`, `wiki/Home*.md`, and `CHANGELOG.md`.

## [0.4.4] - 2026-12-21

### Changed

- Bumped `package.json` from `0.4.3` to `0.4.4` so existing `0.4.3` installations can recognize subsequent builds via automatic updates, and documented in `docs/Release.md` that same-version `-fix` tags do not trigger `electron-updater` upgrades.

## [0.4.3] - 2026-12-20

### Added

- **Stream Farm popup recovery** (`electron/stream-farm/`): detects consent, onboarding, and security blockers; safely dismisses known non-security popups; and surfaces security challenges that need user action through Stream Farm state and desktop notifications. Added a notification preference with English, Spanish, Italian, and Brazilian Portuguese translations.
- **GitHub release integrity evidence**: release packages receive GitHub build provenance attestations, an SPDX dependency SBOM, SHA-256 checksums, dependency audit reports, and ClamAV scan results, with verification instructions in `docs/Release.md`.

### Fixed

- Twitch bonus-claim and receipt overlays are no longer treated as dismissible blockers, preserving chest-claim handling.
- The game socket bridge now confirms its MessageChannel handshake explicitly instead of relying on a fixed test delay.

## [0.4.2] - 2026-12-19

### Fixed

- **Kick Lite rewards panel & overlay recovery (`electron/stream-farm/`)**: transient Kick broker windows now open at Kick's desktop sidebar viewport (`1080x640`, `15 FPS`) so `#chatroom-footer` stays pinned in-viewport without mobile scroll shifts. Added `document.elementFromPoint` hit-testing and computed-style visibility checks in `page-scripts.js` so occluded consent/gate buttons (such as OneTrust behind its privacy modal backdrop) are skipped in favor of foreground clickable controls, unrelated promo/rules dialogs are dismissed safely without touching login modals, and `runRedeemSteps` recovers from occluded or missed opener clicks by dismissing overlays and retrying the opener instead of failing on the first `rewards-panel-missing`.
- **Kick enabled-rewards discovery & per-channel / pack fallback (`electron/stream-farm/`)**: `kick-worker.js` now polls `/api/v2/channels/<slug>/rewards?is_enabled=true` (cached 10 min per watched live channel, excluding disabled, paused, and text-input rewards) so `planRedemption` and `redeemNow` skip channels whose base 1h rewards are disabled or paused in favor of another watched channel, fall back to the smallest explicitly enabled pack from `info.packs` (respecting `maxStackHours`) when no watched channel can pay for the base reward, and cool down per-channel `reward-not-found` / `reward-ambiguous` / `redeem-disabled` errors without imposing a watcher-wide backoff when an alternate channel or pack is available.

## [0.4.1] - 2026-12-18

### Fixed

- **Twitch channel-points redemption (`electron/stream-farm/`)**: `RedemptionBroker` now waits for the channel-points button to mount and for consent/gate clicks to settle before opening the panel (with opener retries), preventing false `points-button-missing` errors when logged in. Updated `page-scripts.js` and `manager.js` for Twitch's merged Bits & Channel Points UI: read `copo-balance-string` instead of concatenating Bits, exclude the bonus chest button when opening, dismiss the Power-ups & Rewards onboarding screen, switch to the Rewards tab, exclude Bits cards/checkout buttons, match inline-cost `Redeem` buttons, and report `signed-out` if the login modal opens.
- **Kick channel-points redemption (`electron/stream-farm/`)**: targeted `channel-points-button` / `channel-points-error-button` and `#rewards-panel` (mobile Vaul drawer and desktop `[data-card]` `[data-expanded]`) instead of the Drops / Rewards Hub controls or unrelated dialogs; scoped `[data-state="closed"]` checks so Radix tooltip triggers stay clickable while unhovered; retried `channel-points-loading-button`; excluded Radix tooltip poppers and unrelated dialogs (promo/privacy/login) when `#rewards-panel` is closed; fixed reward title/cost parsing so Kick's leading numeric `<span dir="auto" title="...">` cost badge no longer shadows `<p title="...">` reward names; classified enabled narrow-viewport insufficient-points / out-of-stock buttons as unavailable; and captured Sonner error toasts.
- **Stage capture timeout (`electron/window-chrome.js`)**: fixed `captureStageFrame` timeout timer `unref` handling on Node 22.

## [0.4.0] - 2026-12-17

### Added

- **Stream Farm Lite as default mode** (`electron/stream-farm/lite/`): defaults both Twitch and Kick to Lite mode (`mode: 'lite'`, configurable per platform with one-click Browser mode fallback intact). Replaces one full browser renderer per stream (~350–450 MB each) with a single lightweight same-origin worker per active account × platform (`21.30–22.11 MB` private RAM standalone, `+0.14–0.20 MB` per extra stream, `<1 MB` GPU delta) running inside the account's isolated Chromium partition (`persist:pokeidle-<slot>`).
  - **Twitch Lite worker**: uses hash-rotation-proof raw web GraphQL (`LitePointsAndLiveContext`, `PlaybackAccessToken_Template`), 60-second `minute-watched` Rufio/Spade heartbeats with 0-byte `160p30` media playlist `HEAD` touches, and Hermes v1 realtime notifications (`points-earned`, `claim-available`, `stream-down`).
  - **Kick Lite worker**: verifies live status via `/api/v2/channels/<slug>/info` (ignoring stale offline `playback_url` values), tracks balances via `/api/v2/channels/<slug>/points`, and maintains dedicated `websockets.kick.com/viewer/v1/connect` presence/watch-time sockets (`channel_handshake` every 15 s, `tracking.user.watch.livestream` every 120 s).
  - **On-demand `RedemptionBroker`**: opens at most one temporary full channel page (`≤ 45 s`) per account slot when redeeming PokeIdle bonuses or claiming integrity-gated Twitch bonus chests, then destroys it immediately.
  - **Per-channel `BalanceHistory`, `pts/h` & Counted badge**: 7-day 5-minute ring buffer (`stream-farm-history.json`) with post-redemption spend compensation, displaying rolling `pts/h` and **Counted / Not counted** badges in both Browser and Lite modes, plus automatic session fallback to Browser mode on anti-bot challenges, repeated worker crashes, or 25 minutes without point accrual.
  - **Configurable Lite concurrency cap** (default 2 concurrent channels per platform) and standalone Windows benchmarks (`scripts/benchmark-stream-farm-lite.cjs`, `scripts/benchmark-client-ram.cjs`).
- **Performance Profiles, RAM Guard & Opt-in Watchdog (`electron/performance-profiles.js`, `electron/memory-monitor.js`):**
  - Three selectable profiles: **`performance`** (uncapped focused, `30 FPS` Grid, light `60 s` trim), **`balanced`** (default; Low-RAM `15 FPS` Grid, `5 FPS` unfocused cap, `20 s` trim + CDP critical pressure), and **`ultra-eco`** (`5 FPS` Grid, `1 FPS` unfocused cap, subtle motion, `5 s` trim + CDP critical pressure).
  - **Unfocused / minimized FPS cap** (`unfocusedFpsCap`) throttles `requestAnimationFrame` when the main window loses focus or is minimized.
  - **RAM Guard**: configurable total-RAM threshold, cooldown, and automatic action (`notify`, `trim`, or `hibernate-farms`).
  - **Anti-OOM Watchdog (opt-in, default OFF)**: monitors hidden slots only (`!runtime.attached`) across `>= 3` consecutive checks with per-slot cooldown (`>= 60 min`) and daily reload cap, skipping slots with open auth popups or non-game URLs; soft-reloads bloated hidden views cleanly.
  - **Resource Monitor (`electron/ui/modules/resource-monitor.js`)**: live process-by-process memory & CPU breakdown, asynchronous per-partition disk/cache usage (`getStorageUsage`), **Trim RAM now** (`trimMemory`), **Clear all caches** (`clearAllCaches`), and live RAM history sparkline (`electron/ui/modules/sparkline.js`).
- **Desktop UX, Themes, Motion & Chrome (`electron/ui/modules/`, `electron/ui/styles/`, `electron/window-chrome.js`, `electron/tray.js`):**
  - **4 themes** (`lookout`, `midnight`, `pine-contrast`, `amber-dusk`) synchronized with the native window background and titlebar overlay.
  - **GPU-composited `motionMode` (`full` / `subtle` / `off`)** with OS `prefers-reduced-motion` support and a **living pixel-art hero scene** (`electron/ui/modules/hero-scene.js` with `auto` / `dawn` / `day` / `dusk` / `night` / `static` sky phases) that automatically pauses to **`0.00%` CPU** when minimized, on non-Dashboard views, on an active game stage, or when set to `off` / `static`.
  - **Raw-RGBA `<canvas>` Stage Overlay (`electron/ui/modules/stage-overlay.js`, `captureStageFrame`)**: captures visible `WebContentsView` frames (BGRA→RGBA via `createImageBitmap`, 150 ms timeout) so modal dialogs, Command Palette, Resource Monitor, and Route Scout drawers render cleanly above native game views, zeroing canvas memory immediately on close.
  - **Grid Layouts (`2x2`, `focus`, `1x2`)** in `electron/layout.js` with configurable focus slot and 2-slot pair selection.
  - **Account card telemetry**: live XP progress bars and active-automation micro-badges on Dashboard cards.
  - **System Tray (`electron/tray.js`)**: `minimizeToTray` and `closeToTray` preferences backed by `createQuitLifecycle()` so OS shutdown and `Quit` are never trapped, plus live active/RAM tooltip and quick actions.
  - **Custom integrated titlebar (`electron/window-chrome.js`)**: `hiddenInset` with traffic lights on macOS and themed `titleBarOverlay` on Windows and Linux.
  - **Keyboard shortcuts & Command Palette (`Ctrl+K` / `Cmd+K`)**: global shell shortcuts and `WebContentsView`-forwarded shortcuts (`before-input-event`) alongside a searchable Command Palette (`electron/ui/modules/command-palette.js`).
  - **Configurable OS Notifications (`electron/notifications.js`)**: per-category toggles (`slotCrash`, `streamAlert`, `restockWarning`, `updateReady`, and opt-in passive `shinyCatch`) with per-category cooldowns and click-to-focus slot routing.
  - **In-app Auto-Update UI (`electron/auto-update.js`)**: Settings & status controls for manual update checks, download progress percentage, and one-click install-and-restart on Windows/Linux (with manual-update notice on macOS).
  - **Italian (`it`) localization (`electron/ui/locales/it.json`)**: full translation bundle with **575/575** keys at 100% parity across `en`, `pt-BR`, `es`, and `it`.

### Changed

- **Gate 0–verified Chromium 156 startup flags (`electron/chromium-flags.js`)**: applies `disk-cache-size=67108864`, `media-cache-size=25165824`, `--disable-features=BackForwardCache,Translate,MediaRouter,AutofillServerCommunication,OptimizationHints`, `--disable-spell-checking`, `--disable-speech-api`, and `--disable-breakpad`, while intentionally excluding GPU/V8 caps (`--force-gpu-mem-available-mb=256`, `--js-flags=--max-old-space-size=256`) and shared `protocol.handle('https')` static caching that caused GPU thrashing or cookie regressions at Gate 0.
- **Hidden-slot trim pipeline (`electron/slot-trim.js`, `electron/game-preload.js`)**: detaches hidden views natively (`setVisible(false)` + `removeChildView`), applies `setImageAnimationPolicy('noAnimation')` and CSS animation/paint suppression (`animation-play-state: paused`, `content-visibility: hidden`), and runs debounced `webFrame.clearCache()` + CDP `Memory.simulatePressureNotification('critical')` (`20 s` default delay in `balanced`).
  - **Verified empirical results (`agents/spikes/CLIENT_RAM_SPIKES.md`)**: 1 active visible slot dropped `-404.33 MB` total `privateBytes` (`713.03 → 308.70 MB`, `-218.78 MB` Windows `PrivateWS`, `main` mainFrame `108.77 → 98.29 MB` / `-10.48 MB`); 4-slot hidden `farm-1..3` mainFrames settled to `87.13–88.05 MB` at `0.00%` CPU; shell animation consumed `0.00%` Dashboard CPU when minimized, on non-Dashboard views, or on an active game stage; and a 30m20s (1,820 s) WebSocket soak delivered **1,869/1,869 (100.00%)** `campo`/`batalha` ticks (`0` drops, `maxGap` `1,107 ms` in `balanced` and `1,102 ms` in `ultra-eco` past Chromium's 300 s throttling boundary).
- **Stream Farm Lite post-load CDP detach (`electron/stream-farm/lite/origin-host.js`)**: runs `Fetch.disable` + `debugger.detach()` immediately after loading the synthetic origin page, saving `~0.91–0.92 MB` per worker while preserving `origin`, `isSecureContext`, cookies, `fetch`, and outbound WebSockets.
- **Main-process & IPC performance**:
  - Staggered `startAllSlots()` (`createStaggeredSlotStarter`, `2.5 s` spacing prioritizing the active slot) to avoid simultaneous startup CPU/RAM spikes.
  - Async `scoutWorker` evaluation (`evaluateAutoScoutAsync`) for `autoSwitchXp` and `autoRestock` with stale-session/revision cancellation.
  - Scalar/reference-equality `computeSlotExtraSpawns()` replacing `JSON.stringify` on hot packets.
  - `O(n)` `Map`-based species catalog extractor, persisted `catalog-cache.json` (`electron/catalog-cache.js`), and deep-frozen `welcome` interning (`createWelcomeInterner` / `createSlotCatalogView`).
  - Revisioned `configRevision` and `streamMode: 'summary'` / `streamSummary` IPC split (`getPublicState()` cache fix + `getSummaryState()`), plus modular architecture across `electron/*.js`, `electron/ui/modules/*.js`, and `electron/ui/styles/*.css`.
- **Stealth `cfg-ultra` toggle (`electron/profile-performance-policy.js`)**: suppresses `#modal` visibility during first-load settings initialization so automatic Ultra Battery Saver toggling never flashes the in-game settings dialog.
- **Stream Farm channel ranking & memory**: channel picking now ignores stale stored balances older than 1 hour so offline channels with old points do not outrank active ones; blocked third-party ad/tracker OOPIF domains (`googlesyndication`, `doubleclick`, `adtrafficquality.google`, `tiktok`) on full stream pages; and Windows memory accounting prefers `privateBytes` over shared-DLL-inflated `workingSetSize`.

### Fixed

- **Stream Farm per-channel earned counter**: retargeting a Browser-mode player window to a new channel now resets its per-channel `+N` earned points and chest counters instead of carrying over the previous channel's session delta.
- **Stream Farm live check**: a player only counts as watching once the channel's live HLS master playlist went through the quality guard (or the page shows its LIVE badge). Channels the game still lists as live but that are offline on Kick/Twitch (their page autoplays a VOD or preview, often at 1080p) are no longer reported as "Watching", earn no watch time, and are rested for 15 minutes so the player moves to a channel that is actually live. New "Not live" status and activity-log entry.
- **Twitch lowest-quality guard**: Twitch's player now requests the live master playlist from `usher.ttvnw.net/api/v2/channel/hls/`, which the guard did not intercept (players ran at 360p–720p instead of 160p). Both usher endpoints are intercepted again; VOD playlists stay untouched.

## [0.3.1] - 2026-12-16

### Changed

- **Route Scout** now automatically follows each account's live in-game auto-potion setting and healing-item stock—matching **Auto Switch XP** and **Auto Restock**—and refreshes automatically when either changes.

### Removed

- Removed the manual **Force auto-potion model** checkbox from the Automation tab (and its `client:set-auto-potion` IPC handler). **Refill potions** under Supplies continues to buy potions and configure the game's auto-potion automatically.

### Fixed

- Fixed Stream Farm delay timer `unref` handling on Node 22.

## [0.3.0] - 2026-12-16

### Added

- **Stream Farm** (new sidebar page, plus the Twitch/Kick toggles in Automation): for every account with a linked Twitch or Kick account, Field Station watches the official PokeIdle channels in hidden, muted, offscreen players and spends the channel points on the game's stream bonuses.
  - Lowest quality: the player's HLS master playlist is rewritten before the page sees it, so Twitch and Kick only ever get the smallest video rendition (160p). Hidden players paint at 1 FPS.
  - Follows the game's list of live partner channels with the PokeIdle rewards (never your own channel): by default every live channel gets a player, a player opens when a channel goes live and closes or moves when it goes offline (from the game list or the stream page itself). Players already open stay put; preferred channels and the largest balances come first when places are limited. Per-platform channel cap (1–24 or all) and a farm-wide stream limit (default 12, shared fairly between accounts); new players open three at a time.
  - Collects the Twitch bonus chest and passes mature-content gates and cookie banners with real clicks.
  - Redemption options per account and platform: auto-redeem on/off, bonus priority (XP, Capture, Shiny), "keep active" (top up before the bonus ends) or "stack hours" (up to a cap), points reserve, and saving points for the top bonus. "Redeem now" buttons for manual redemptions.
  - Redemptions are confirmed from the game (bonus event or bonus timer) or the balance; failures back off from 5 minutes up to an hour.
  - Dashboard with points earned, bonus chests, watch time, redemptions, active bonus timers, per-channel balances, farm memory use and an activity log. "Show stream" opens the player in the main window to sign in to Twitch/Kick or check a stream.
  - Each account's own session partition is reused, so the Twitch/Kick login made while linking the account in-game carries over. Farm statistics are kept in `stream-farm-state.json`; preferences are saved with the client settings and survive a settings reset.

### Changed

- Lowered Stream Farm offscreen player viewport to 960x540 with disabled image animation, blocked third-party ad/tracker/stylesheet requests via CDP, `disk-cache-size` (64 MB) and `media-cache-size` (24 MB) limits, and automatic fallback to idle paint-stopping when the main window or stream viewer is hidden.
- Dashboard, topbar, and Stream Farm cards patch DOM nodes incrementally without full innerHTML rebuilds, pause catalog-retry timers while the window is hidden, reduce background memory polling intervals outside dashboard/streams views, and keep `lastStageLayoutSig` gated so native view bounds IPC only fires when layout changes.
- Official source launchers (`Launch_Client.bat`, `launch_client.sh`) now recognize both `PokeIdleFieldStation` and legacy `PokeIdleFarmManager` origin URLs.

### Removed

- Removed the **Auto Heal** automation toggle, main-process handler, and socket commands (`centro.curar` / `team.active`) since PokeIdle includes automatic healing natively.

### Fixed

- Auto Capture left some downed Pokémon on the ground untried, especially when catching a Pokémon while more died at the same time. Previously it sent one throw at a time with a 5-second timeout; delayed `estado` ball-count updates from an already-confirmed catch (or ambiguous inventory deltas with multiple throws in flight) could falsely mark a different body as processed; same-species slot reuse without full spawn fields (or with omitted `x` / battle `morte` on a dead slot) could keep the old processed state; and giving up after 3 timeouts abandoned bodies that still had 20+ seconds on the ground. Now up to three throws at different bodies are in flight, inventory deltas absorb already-confirmed catches and never guess between multiple in-flight throws of the same ball, same-species slot reuse is tracked across coordinates, omitted `x`, and `morte`, unconfirmed throws retry up to 10 attempts while the body remains on the ground, and any body still lying on the ground 5 seconds after confirmation is automatically rechecked and thrown at again.
- The dashboard's Captures metric shows Auto Capture coverage ("thrown at X of Y bodies"), and `logs/main.log` records it every few minutes with untried, no-ball and unconfirmed counts.
- Fixed Auto Capture accounting edge cases (`packetType` forwarding on failed bridge validation, `campo.init` preserving `unaccountedConfirmations`, `fora` before settle avoiding `stats.thrown` double-counting, and external ball throws via `recordExternalAutoCaptureBall`).
- Fixed Auto Switch XP falsely disabling during temporary OAuth login redirects, blocked involuntary hunt-switching in Safari/Tower/Boss/House scenes, avoided signature invalidation on `twitch.oficiais` viewer count updates, and added `ginasiosPodio` and `effectiveAutoPotion` signature inputs plus attack/switch lock tracking.
- Fixed Auto Restock packet validation when `player.automation` contains `null` fields and prevented unfunded potion/revive plans from replacing configured item IDs with out-of-stock items.
- Fixed Route Scout telemetry 10-minute periodic flushes corrupting cumulative `clearsPerHour` (`waveWindowStartedAt`), capped `burstHistory`, cleared scout combat memoization when catalogs reload, and fixed non-purchasable balls (e.g. Beast Ball) and non-NPC heal items leaving session `spendComplete` false.
- Fixed Stream Farm HLS master playlist parsing (`#EXT-X-I-FRAME-STREAM-INF`, audio-only codec selection, relative URIs), compact number parsing (`mill.`, `1.250K`), `@handle`/URL channel normalization, synchronous point-deduction race before confirm click (`watcher.pending`), raid/SPA URL drift detection, hibernated-slot skip cleanup, `hideChat` style cleanup, and main-window viewer detach ordering.

## [0.2.2] - 2026-12-15

### Changed

- PokeIdle Farm Manager is now PokeIdle Field Station. The desktop dashboard, account views, Route Scout, automation controls and settings use the new interface with original pixel art. The window and installers use the station badge.
- Existing installations use the same account partitions, configuration folder and saved interface preferences.

### Fixed

- Route Scout combat simulation and field telemetry now handle cooldowns, gaps, stalls, wave boundaries and partner changes consistently.
- Auto Capture reserves, confirmation ordering and stale-battle recovery now advance safely across supported battle event formats.
- Auto Switch XP detects accepted route changes that have no effect and retries or waits before giving up.
- Dashboard auto-potion preferences now reach account automation, and session summary, hunt and capture spending stay consistent as catalog data arrives.
- `launch_client.sh` had Windows (CRLF) line endings, so it failed immediately on Linux and macOS (`env: 'sh\r'` / `set: invalid option`). It now uses LF, enforced by a new `.gitattributes`.
- Linux AppImage and macOS artifact names contained spaces (`${productName}`); GitHub renames such assets, so `latest-linux.yml` pointed to a file that did not exist and AppImage auto-updates could not download. Release artifacts use space-free names matching their update metadata.
- A crashed or failed account view stayed attached as a blank native view that covered its own "Reload" placeholder; it is now detached so the placeholder and its button are visible.
- A renderer crash kept the previous game state (player, zone, pending automation) as if the account were still connected; the session is now reset like a reload.
- Events still arriving from a closed view (after Hibernate or a game-URL change) could change the state of the view that replaced it.
- Closing the main window (macOS keeps the app running) left destroyed views and running automation timers behind; slots are now fully hibernated, so re-opening the window starts cleanly.
- Dropping a file onto the window navigated the dashboard away from the app; the dashboard can no longer be navigated and external links open in the system browser.
- A failed settings save (for example an invalid game URL) discarded the edited form; edits are now kept until the save succeeds.
- Restoring Auto Restock preferences on startup cleared only the first account reporting the wrong game.
- "Open folder" errors returned by the operating system were silently ignored.
- The window position could be lost when the app was closed within half a second of moving the window.
- An unreadable `client-config.json` was silently replaced with defaults; it is now kept as `client-config.json.corrupt-<timestamp>`.

### Added

- Automatic recovery for unattended sessions: a crashed account view reloads after a short delay (up to 3 times in 10 minutes, then waits for a manual restart), and a failed page load (network outage) is retried with a backoff capped at 5 minutes. The placeholder shows when a retry is pending.
- Main-process log file in `<data folder>/logs/main.log` (rotated at 2 MB, URLs logged without query strings) for bug reports, plus logging of uncaught errors instead of a blocking error dialog.
- Installed apps re-check for updates every 6 hours, so long-running sessions pick up new releases.

### Security

- Dashboard IPC channels (`client:*`) now only accept the main window as sender; game pages and login popups are refused.
- Login popups apply the same domain filter as the account view for any further popups they open; `<webview>` attachment is refused.
- Account sessions deny permissions an idle game never needs (geolocation, camera/microphone, MIDI, HID, serial, USB, screen capture, idle detection, window management).
- The page bridge secret is generated with `crypto.randomUUID()`.

### Changed

- Auto Vote and the Twitch/Kick stream-farm options have no implementation yet; they are now shown as "Coming soon" and cannot be enabled (previously they could be toggled without any effect).

## [0.2.1] - 2026-12-09

### Fixed

- Auto Restock could never buy the basic Revive (or regular potions): the welcome packet only lists the game's own extra items (`itensNossos`), while the base catalog comes from `/assets/items.json`. The game preload now loads that catalog with the game's own normalisation, and each account merges it with the welcome items (welcome items win by id, as in the game). Session net profit now also prices potion and Revive use.
- Auto Restock warnings are logged once per condition instead of on every re-plan, and no "missing Revive" warning is raised before the base catalog has loaded.
- Toggling Auto Restock while short of gold no longer shows "request failed" and now remembers the choice.
- Session summaries now reprice heal and Revive spends after the item catalog arrives, instead of leaving net profit unavailable for the rest of the session.
- Main-document reloads, game URL changes, and hibernation now clear stale automation timers and requests; hibernating also ends the session summary.
- Main-frame load failures remain visibly failed instead of being reported as running after loading stops.
- Auto Switch XP waits through the game's combat/hunt-switch lock and limits retries when the game does not confirm a requested route.
- Species catalog IPC is accepted only from an active account view, and wrong-game automation preferences are cleared when restored.

### Performance

- Auto Switch XP no longer re-runs the full Route Scout and Bounty Board on every game state packet. Route-changing inputs (active partner, moves, boosts, bike, bounties, catalog) re-evaluate promptly; routine drift (level/stats, bestiary kill counts) is coalesced to at most once per minute, with a 3-minute forced refresh. Previously each state update could block the main process for over a second with automation enabled.
- Automation (Auto Switch XP, Auto Heal resume, Auto Restock) skips the Bounty Board, which it never used. Auto Heal reuses its chosen resume route instead of re-scouting every second; Auto Restock and Auto Redeem Pass only re-plan when their inputs change.
- Route Scout engine is 4-5x faster on a cold run and ~15x faster when warm, with identical results: exact memoisation of the combat simulator, no simulation of locked zones when they are filtered out anyway, a tighter strike loop, and shared Bounty Board modifiers.
- The Route Scout drawer now computes on a worker thread (idle-terminated, with automatic main-process fallback), requests the Bounty Board only on its tab, and receives a ~60% smaller payload. Unchanged results, tabs, and region pills are no longer re-rendered on every state update.
- Game packets are forwarded as raw strings and parsed once, over a private MessageChannel instead of window.postMessage; packets from stale or foreign senders are dropped.
- Dashboard updates are coalesced (and paused while minimized), number formatters are cached, native view bounds/throttling are only updated when they change, uncapped profiles keep the native requestAnimationFrame, and telemetry saves are asynchronous.

## [0.2.0] - 2026-12-08

### Added

- Windows NSIS, Linux AppImage, and unsigned macOS DMG/ZIP releases; Windows and Linux builds use integrated GitHub Releases auto-updates.
- Embedded multi-account Electron desktop client (`electron/`, `Launch_Client.bat`, `launch_client.sh`, `npm start`) hosting all four account views inside a single window via isolated storage partitions (`persist:pokeidle-main`, `farm-1..3`) with a single shared Chromium GPU/network process.
- Memory and GPU optimization controls in the desktop client: instant single-tab view switching, optional 2x2 Grid view with configurable Farm FPS cap, per-slot Hibernate (frees renderer RAM while preserving saved logins), Low-RAM background throttling, and live per-slot RAM monitoring.
- Independent built-in **Route Scout** and **Bounty Board** in the desktop client (`electron/scout/`), estimating route rewards, combat pacing, and bounty targets locally without gameplay automation.
- English, Brazilian Portuguese (`pt-BR`), and Spanish (`es`) localization bundles for the embedded desktop client UI, plus automated Node/Electron unit and smoke tests in CI.

## [0.1.0] - 2026-12-03

### Added

- Local Web UI for one Main account and three isolated Farm account browser profiles.
- Support for Chrome, Edge, Brave, Chromium, and Firefox on Windows, macOS, and Linux.
- Configurable local host and port, optional LAN listening, and optional access-token protection.
- Browser process status, safe launcher updates, clearer browser detection feedback, and friendly busy-port recovery guidance.
- About/Help details, keyboard-visible focus styles, and a confirmed settings reset that preserves browser profiles.
- English, Brazilian Portuguese, and Spanish Web UI localization with a dependency-free locale structure.
- Officially supplied dashboard visual assets, public documentation, community contribution templates, and GitHub Actions checks.

### Changed

- Refined mobile dashboard layout for touch targets and narrow screens.
- Expanded installation, setup, security, update, troubleshooting, support, and translation documentation.
