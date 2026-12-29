# Testing PokeIdle Field Station

## Launch the desktop client

From the project root, with Node.js 22 or newer installed, run:

```bash
npm ci
npm start
```

This opens the Field Station desktop client using your existing saved partitions and preferences in the OS application data directory (`%APPDATA%\PokeIdleFarmManager` on Windows, `~/Library/Application Support/PokeIdleFarmManager` on macOS, or `~/.config/PokeIdleFarmManager` on Linux).

## Run automated tests

```bash
npm test
npm run test:ui
```

- `npm test` runs the full Node unit, Scout, automation, Stream Farm, performance/trim, UX module, and Electron client suite.
- `npm run test:ui` runs three UI checks using temporary profiles and synthetic fixtures.
  1. **Browser preview check (`field-station/preview-test.cjs`)**: opens the production dashboard UI against simulated sessions and verifies Dashboard, Grid layouts (`2x2`, `focus`, `1x2`), Automation, Stream Farm, Stream Viewer, Route Scout & Bounty Board, Settings (themes `lookout`/`midnight`/`pine-contrast`/`amber-dusk` and motion modes `full`/`subtle`/`off`), **Command Palette** (`#open-command-palette`, search & execute), **Resource Monitor** (process/storage tables & *Trim RAM*), responsive layouts (`960 px` and `390 px`), local artwork, translations (`en`, `pt-BR`, `es`, `it`), and saved preferences.
  2. **Desktop bridge check (`electron/smoke-test.js`)** launches Electron twice with the same temporary profile. Both runs check the real `pokeidleClient` preload bridge, synthetic telemetry, Route Scout and Bounty Board, locale switching (`en`, `pt-BR`, `it`), per-account automation isolation, Stream Farm, diagnostics, storage, memory trimming, Grid layouts, themes, stage capture, Command Palette and Resource Monitor. The second run starts with the previous Scout tab and automation preferences.

  3. **Native Grid check (`field-station/native-test.cjs`)** starts the production app with four local sessions. It compares each attached Electron view with its account cell, checks the Command Palette snapshot and keyboard focus across resizes, replays two simultaneous socket replacements, reopens Resource Monitor three times and verifies hibernation releases all four session renderers. The preview also checks every layout and language at 960 × 620, including the Start button in the small Focus panes.

The preview repeats delayed errors and checks the replacement toast through expiry. It holds and reorders Grid captures, double-clicks Commands and Resource Monitor, navigates during a capture, tries bulk shortcuts behind a dialog and delivers a simulated restock alert over About. Check the surviving frame, selection, process and storage rows, focus and alert destination.

The desktop alert checks use the real main process handlers with a mock notification service. Run them with

```bash
node --test tests/desktop-alerts.test.js
node --test --test-name-pattern="tray restore|tray follows|notification clicks|failed restart" tests/session-navigation.test.js
```

Check the selected language and account on a capture, the fourth simulated crash in ten minutes, the RAM Guard threshold and a simulated update. Click the same account's crash alert over About. Reload should receive focus without reloading automatically. Close the fixture window and deliver a Stream Farm alert. The new shell should select the affected account and platform once. No fixture should install an update, contact a platform or change notification preferences outside the test profile.

In the preview, leave an unsaved name and theme in Settings before an alert. The title bar should return to the saved theme, then show the draft again when Settings reopens. Check that a disconnected tab says it is waiting and a signed-out platform is identified even if a different channel is earning. A language change or reconnect should clear obsolete labels. The desktop preview also exercises the CSS insets and shortcut labels for all three platforms. Real window controls, installed tray menus and OS notification delivery require separate tests on the target desktops.

Run the following focused tests for partial catalogs, late and repeated balances, watcher restart and reward confirmation before or after a balance drop. They use mock packets and synthetic confirmations.

```bash
node --test --test-name-pattern="partial catalog keeps|BalanceHistory (keeps|credits|isolates)|Lite ignores older|coalesces same-channel integrity|Lite rejects a delayed pre-click" tests/session-navigation.test.js tests/stream-farm-lite.test.js
```

For the follow-up checks run these offline groups. The first uses fake clocks, workers and rewards windows. The third uses the main-process IPC fixture.

```bash
node --test --test-name-pattern="BalanceHistory (waits|settles)|Lite (manual redemption|broker |rechecks|discards a late|cancellation after|confirmed spend|ignores a delayed|pending reward)" tests/stream-farm-lite.test.js
node --test tests/route-scout.test.js tests/pokedex-chase.test.js tests/perf-modules.test.js tests/main-hot-path-cache.test.js tests/performance.test.js
node --test --test-name-pattern="a restock queue|a pass claim stops|changing options|two reconnects" tests/session-navigation.test.js
node --test --test-name-pattern="move survives|different XP|departure route|late XP socket|late rejection of an XP|switching back to XP" tests/session-navigation.test.js
node --test --test-name-pattern="same-scene|capture honours|lowering the Chase|confirmed last ball|stock correction|late battle" tests/session-navigation.test.js tests/route-scout.test.js tests/auto-capture.test.js
node --test tests/telemetry-save.test.js
```

- A 1,000-point reward with a 500-point reserve needs 1,500 points. Delay the worker or temporary page, change the linked account or preferences before the click and hibernate on either side of submission. Count clicks, confirmed rewards and earnings separately across both accounts. Check queued debits individually and together after restart.
- Check the Scout drawer's four hourly metrics, Bounty scores, repeated spawns, partial XP totals, paused boosts and Outland exclusions. The tests use local simulation inputs.
- After ordering a potion, supply a Revive or reduce gold to 99 before acknowledging the purchase. Neither account should buy a Revive until it needs one and has 100 gold. A partial free pass confirmation should prevent another free claim. Three simulated five-minute timeouts allow just one retry on the unconfirmed account. Both premium tracks remain available.
- Switch between Chase and Auto Switch XP mid-trip. The same destination should produce one move. For different destinations, delay the field after the player state and check the second move waits. A manual diversion should pause Chase. Deliver the weekly list after arrival and check the return route still points home. Accept an XP request four seconds after dispatch, then duplicate the reply. The arrival deadline should remain at second 19.
- Repeat a tagged field snapshot with a throw pending and two queued targets gone. Verify the first throw remains unique, the removed targets leave the queue and a new scene can reuse the slot. Twenty clears over ten simulated minutes with repeated snapshots should give 120 clears/hour. Lower the Chase goal mid-queue and check that another species waits. Delay the last ball's inventory update and check that a restock or the five-second reconciliation timeout releases the wait.
- The final telemetry save runs in its own test process with a real clock. Let a routine write pause before its rename, visit a second route, quit and release the pending write. Both routes should survive. Each process using `tests/session-harness.cjs` creates a separate temporary profile.

The Dashboard shows **Trainer XP above Pokémon XP**. The game sends cumulative XP. For each bar, subtract its own `xpNivel` from both `xp` and `xpProximo`. For example, 1,000,250 XP between 1,000,000 and 1,001,000 should show 25%, with 250 / 1,000 on hover. The fill uses the unrounded fraction. The label reaches 100% only at the target. Older fixtures without a starting threshold use zero. A missing current reading or an invalid range hides just that bar. A fresh level at zero is still visible. Check both bars through partial updates, a partner change and reconnect. Run the following offline tests for XP, purchases and time windows.

```bash
node --test --test-name-pattern="active XP|session XP|Market and restock|a restock queue" tests/session-navigation.test.js
node --test tests/market-sniping.test.js tests/market-feed.test.js tests/auto-restock.test.js
node --test --test-name-pattern="starts at the watch" tests/stream-farm-lite.test.js
node --test --test-name-pattern="compact.*balance" tests/stream-farm*.test.js
```

- In the two-account purchase fixture each slot starts with 100 gold. The first needs a Revive and the second places a Market order. Delay the stock and wallet updates separately, earn another 100, replace a connection and replay a receipt from the retired socket. No live orders are sent.
- Test repeated balances, inventory corrections, explicit rejection, late quotes and failed refresh. The session range retains the extremes for each visited item and currency while the chart shows the last 60 samples. Check uneven timestamps, held units, depth and the game's seven-day average separately.
- For channel rates compare the exact start of a new watch against the preceding sample. Check the counted badge at 12 minutes and the moving 30-minute boundary with a synthetic clock.
- A compact channel balance such as `10.3K` must not replace an exact 10,360-point reading. Repeat the same exact reading and check for zero earned. Verify that a conflicting balance or a reserve increase cancels the confirmation click.

On Linux, run `npm run test:ui` inside a graphical session or via `xvfb-run -a npm run test:ui`. The test windows close automatically. A successful run prints `PASS` and exits with code `0`.

You can also validate artwork, icons, all 4 locale bundles, modular UI scripts/CSS (`electron/ui/modules/*.js`, `electron/ui/styles/*.css`), and static preview files without launching Electron:

```bash
node field-station/check.cjs
```

## Benchmark client RAM & CPU

Run the standalone client RAM and CPU benchmark from the project root:

```bash
node scripts/benchmark-client-ram.cjs [--settle-ms=180000] [--step-ms=8000] [--profile=balanced] [--out=report.json]
```

The default command uses a disposable profile under the system temporary directory and opens signed-out game pages. Omit `--use-real-profile` when testing in isolation.

For an offline UI replay and a separate synthetic Lite worker benchmark, run

```bash
node scripts/benchmark-shell.cjs work/shell-05
node scripts/benchmark-shell.cjs work/shell-expanded-05 --expanded
node scripts/benchmark-shell.cjs work/grid-05 --grid
node scripts/benchmark-shell.cjs work/guides-05 --screenshots
node scripts/benchmark-shell.cjs work/states-05 --inventory
node scripts/benchmark-shell.cjs work/roster-05 --dashboard
node scripts/benchmark-shell.cjs work/grid-05 --stages
node scripts/benchmark-shell.cjs work/routes-05 --scout
node scripts/benchmark-shell.cjs work/automation-05 --automation
node scripts/benchmark-shell.cjs work/streams-05 --streams
node scripts/benchmark-shell.cjs work/settings-05 --settings
node scripts/benchmark-shell.cjs work/feedback-05 --feedback
node scripts/benchmark-shell.cjs work/controls-05 --components
node scripts/benchmark-shell.cjs work/paint-05 --paint
node scripts/benchmark-shell.cjs work/paint-trainer-05 --paint-trainer
node scripts/benchmark-stream-farm-lite.cjs --out=work/lite-05.txt
```

The screenshots-only command captures full guide images with sample data, including all four Dashboard languages. Review them before copying to `docs/images/`.

Use separate output directories. `--stages` checks toolbar height, overflow, action names and hit targets in 60 mixed Grid states. `--scout` exercises 100 combinations of language, theme, drawer size and ranking, with 28 routes, a second partner and populated, unrolled and locked bounties. It checks overflow, paging focus and reading context and saves XP and Bounty Board examples. Each writes `inventory.json`. These synthetic reports test display and navigation. Use the calculator tests for ranking math.

The Automation check exercises 120 states with a long account and route name. Each width uses Lookout/en, Midnight/es, Pine Contrast/pt-BR and Amber Dusk/it. Inspect `inventory.json` and the off, hunting, failed and complete captures. The preview checks drafts, an alert and delayed saves. Run `node --test tests/pokedex-chase.test.js tests/session-navigation.test.js` for actual ranking decisions, cooldowns, cancellation, duplicate prevention and return to origin. The tests use mock packets and never send a real purchase, claim or hunt request.

The Stream Farm and Settings checks use the same four language and theme pairs at three widths. Use a fresh directory per command. Check the actual viewport in `inventory.json`. Offscreen Windows sizes can differ from the request by one or two pixels.

- `--streams` covers 84 states. Inspect the signed-out and verification actions, the identity above the point reserve, the first visible activity after a new event, and viewer loading, failure, retry and return. The preview suite additionally checks both channel caps and the shared limit, invalid or rejected reserves, pending saves, bonus order and keyboard focus.
- `--settings` covers 156 states. Check the long partition name and cache action, custom FPS limits, RAM Guard, the monitor across a refresh, and simulated update statuses including manual macOS updates. The preview suite delays a settings save while another edit begins and simulates a failed install request. No update is downloaded or run.
- `--feedback` checks 108 states using the same four pairs. Follow focus from Reload to recovery and back, then reject Save and Reset across two animation frames. Check the long error, unobstructed retry, preserved draft, filtered selection after End, empty results, About and Cancel. Review the English and Portuguese captures and all focus readings in `inventory.json`.

The Dashboard stress test captures 24 states. It uses four long account names, long routes and partner names, five badges, a negative profit, an unpriced expense and a rolling 40-sample RAM history. It changes XP, elapsed time and RAM across digit boundaries with the summaries closed and open. It checks row height, scroll and focus, full-text tooltips on truncated labels, number alignment and the four-row fit at the larger desktop width. The preview only simulates the badges. Inspect `inventory.json` and the paired captures for each language.

The component check captures six states per theme at three widths. It emulates reduced motion and forces CSS pointer and focus states in the isolated preview. It checks the rail caption and outline with a long account name and measures bright wordmark strokes against the same day scene with the wordmark hidden. Review native scaling and keyboard navigation separately.

The inventory captures the initial preview before applying fixtures. It adds empty and failed accounts, expanded summaries, mixed Grid panes, Bounties, dialogs, Smart Chase, 5,000 Market items, a partly filled rule, a completed rule, a failed quote, channel details, viewer errors and simulated update statuses. It uses 1280 × 800, 960 × 620 and 390 × 844 windows. Check the actual dimensions and overflow readings in `inventory.json`. Lookout uses English, Midnight uses Spanish, Pine Contrast uses Brazilian Portuguese and Amber Dusk uses Italian for the extra Dashboard, Market and monitor examples. Other screens use English. The preview exercises presentation only. The native test checks the actual view bounds and overlay pixels.

Inspect `depth-<theme>` for currency, held units, cumulative depth and a stable plot when the pointer moves. The inventory checks that the price and depth curves clear the average and limit captions and that the limit line lets pointer input reach ASK levels. Check `rules-<theme>` for fill progress, activity and disabled autobuy. The `channels-pending` capture shows a pending game confirmation and separates channels awaiting points from those already marked uncounted. The preview test also delays a reward and reverses two switch replies. Neither scenario contacts a platform.

The preview suite checks four collapsed account rows at 1280 × 800 in each language and 59 text and background color combinations per theme. The 4.5 minimum applies to these solid colors. Review text over artwork, composited layers, focus outlines, disabled states and native controls separately.

The paint replay uses separate Dashboard, expanded Dashboard and Stream Farm workloads. It alternates two XP percentages or points totals, compares the text rectangle in Electron's offscreen paint events to reference pixels, and measures receipt of the first matching frame. Each of three runs excludes ten warmups and keeps 100 samples. The clock offset uses the midpoint of the fastest of 16 round trips. The event includes offscreen compositing and delivery to the main process. It cannot measure physical display latency. Compare only like workloads across builds.

The original `--paint` Dashboard replay changes Pokémon XP. The separate `--paint-trainer` replay changes only Trainer XP between 22% and 88% on the collapsed and expanded Dashboard. Keep the two sets of timings separate.

The shell benchmark stores screenshots and three p95 runs per view in the output directory. It replays 100 timed state changes after ten warmups. The expanded run opens all four Dashboard summaries. Layout includes JavaScript and a forced layout read. The next frame is a display timing proxy. The Lite harness uses synthetic channels and reports private memory separately from client totals.

The Grid replay cycles through Focus, 1×2 and 2×2 with four simulated sessions. It checks every cell against the stage bounds and reports three p95 measurements from button click through shell layout. To compare a release, copy the same benchmark script into a separate checkout with that release's preview and UI files.

## Check native views and local game traffic

Run `npm ci` after updating the development dependencies. The native harness uses `ws` for a loopback server on a random port. Each run creates and removes a new temporary profile. The server sends a welcome packet and two synthetic XP updates per second through each game's normal WebSocket observer and IPC path. No game login, platform login or internet connection is needed for the test.

```bash
node field-station/native-test.cjs
node field-station/native-test.cjs --display=system --captures=work/native-display
node field-station/native-test.cjs --display=1 --captures=work/native-display
node field-station/native-test.cjs --display=1.25 --captures=work/native-display
node field-station/native-test.cjs --display=2 --captures=work/native-display
node field-station/native-test.cjs --lifecycle
node field-station/native-test.cjs --background-cycles
node field-station/native-test.cjs --restart-grid
node field-station/native-test.cjs --farm-cycles
node field-station/native-test.cjs --benchmark --settle-ms=15000
node field-station/native-test.cjs --grid-memory --settle-ms=25000
node field-station/native-test.cjs --grid-memory --settle-ms=25000 --skip-snapshots
node field-station/native-test.cjs --grid-memory --grid-samples=9 --settle-ms=25000
node field-station/native-test.cjs --grid-memory --grid-samples=9 --settle-ms=25000 --skip-snapshots
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --shell-heap --single-layout
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --shell-heap --skip-snapshots
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --skip-snapshots --layout-changes=10
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --skip-snapshots --layout-changes=110 --grid-rounds=3
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --single-layout --state-reads --shell-heap
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --single-layout --dashboard-control=hold
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --single-layout --dashboard-control=restore
node field-station/native-test.cjs --grid-memory --grid-samples=3 --settle-ms=25000 --single-layout --dashboard-control=restore --dashboard-motion=off
node field-station/native-test.cjs --grid-memory --single-layout --grid-samples=7 --settle-ms=5000
node field-station/native-test.cjs --grid-memory --single-layout --grid-samples=7 --settle-ms=5000 --static-page
node field-station/native-test.cjs --grid-memory --single-layout --grid-samples=7 --settle-ms=5000 --grid-trace
node field-station/native-test.cjs --soak-ms=1800000
node field-station/native-test.cjs --soak-ms=1800000 --soak-only
node field-station/native-test.cjs --soak-ms=1800000 --soak-only --static-page
node field-station/native-test.cjs --soak-only --soak-ms=2100000 --heap --quiet-ms=300000
node field-station/native-test.cjs --soak-only --soak-ms=210000 --quiet-ms=45000 --heap --cycles=3 --tick-ms=50
node field-station/native-test.cjs --soak-only --static-page --heap --soak-ms=16500 --quiet-ms=4000 --catalog-requests=70
node field-station/native-test.cjs --soak-only --static-page --heap --soak-ms=16500 --quiet-ms=4000 --catalog-requests=70 --cached-catalog
node field-station/native-test.cjs --soak-only --soak-ms=2100000 --quiet-ms=300000 --cycles=3
```

The default test opens overlapping loopback sockets on Main and Farm 2 while Farm 1 and Farm 3 keep ticking. It checks late messages, closing the active socket, incomplete and invalid welcomes, fresh recovery, reordered zones and exact battle totals. The two invalid welcome warnings are intentional. The game URL stays on loopback. Opt-in commands are exercised separately in the mock Electron tests.

On the Dashboard, the recovered accounts both start at 35% Pokémon XP. Check Trainer XP at 100% and 25%, reset Main to zero and change the two active Pokémon to 40% and 60% independently. With cumulative totals, Main should show Trainer 25% and Pokémon 60%, then 0% and 75% after a trainer level change and a partial partner update. All 24 offline roster states check that Trainer 25% stays above Pokémon 60%. Resetting the trainer level while completing the Pokémon level must preserve focus, scroll and row height.

Run `--background-cycles` separately. The test uses same-document back and forward, then a different loopback document and back and forward again. It checks the Main session boundary and three unaffected peers. Three rounds open Resource Monitor, minimize past a polling interval, restore, close, then hibernate and restart one farm. Expect three diagnostic reads and one storage read per round, no reads while hidden or closed, stable main-process listener counts and four advancing XP counters. The test quits while minimized with four games and the monitor open. The supervisor checks the Electron child exited cleanly and released all server sockets before cleanup.

The optional display pass uses Electron keyboard and mouse input on the fixture window at 1280 × 800 and 960 × 620. Leave that window focused. It activates all ten destinations with Space and with mouse events, checks the translated title bar, About, quick mute ownership and pinned Scout, then opens Scout and Commands from focused loopback game views. It checks native pane alignment as Scout expands. In Automation it tabs through the switches, changes a goal and priority during live XP updates and confirms Save leaves all opt-ins off. It checks the Settings draft through Ctrl+K or Cmd+K, Escape, theme and motion changes and live updates, then returns to Cancel with Shift+Tab.

On Farm 3 the display check tries the Grid shortcut behind About, opens Commands, presses End, filters and checks that the first result is visible. Escape must return to the About opener. In Settings the check opens Reset by keyboard, verifies initial focus on Cancel and dismisses it with Escape.

If the whole window loses focus while the expected control is selected, the harness records `FOCUS-LOSS`, restores the fixture window once and repeats the outline and hit checks without selecting a control. The display pass clears Farm 1's HTTP cache and then all four caches through the monitor. It verifies distinct localStorage markers on four loopback pages and continued XP progress. These checks use only the supervisor's temporary profile.

`system` reads the desktop scale. On Windows this option also enables minimize and close to tray in the temporary profile, exercises both and simulates a second launch to restore the window. The numeric options force the scale only for that Electron process. The optional capture directory contains shell images, excluding embedded game pixels, OS decorations and tray. Use a fresh directory for comparisons.

The display pass also tabs through all four Dashboard summaries and row actions while the local XP counters advance. It tests Scout focus return, Open tab, individual power, Hibernate farms and Start all. Run `node --test --test-name-pattern="tray restore|tray follows|notification clicks" tests/session-navigation.test.js` to check the native menu labels, restore behavior, unavailable tray and simulated clicks on game, restock and Stream Farm alerts. The preview tests alert focus and the update indicator without contacting an update service.

The lifecycle pass intentionally crashes **only the local Farm 1 renderer** and drops Farm 2 HTTP loads. It checks the five-second automatic recovery, a failed retry followed by manual reload, hibernation during an outstanding page load, each slot alone, mute and rapid Grid changes. In compact Focus with wide Scout, it starts Farm 3 by keyboard and reloads Farm 2 by mouse while Main remains selected. Crash and empty response messages are expected. Check for unexpected sends to a disposed frame in the trace.

The default Grid test checks native panes at both widths. In 1×2, both unselected panes disappear immediately. A quick return in a focused Grid must not send a hidden event to either game. After 250 ms only the selected pair stays attached. Check the four blue centers on both the first palette and the reopen after resizing. A dialog detaches panes immediately. The profile's background throttling resumes after 250 ms or sooner on return or minimize. While a dialog covers the selected panes, opening and closing it must leave the game's Ultra setting alone. FPS caps still apply. Run `node --test --test-name-pattern="Grid|applyFps" tests/session-navigation.test.js tests/perf-modules.test.js` for policy changes, timer boundaries, cancellation, overlays, hibernation and persistence.

When checking a live Grid with permission, replay Focus → 1×2 → 2×2 in the foreground, return to 2×2 and measure captures **after** the rapid clicks. Verify all four slot IDs within 150 ms. Open the palette, transfer to Resource Monitor, wait at least one second, close it and reopen the palette several times. Verify each pane has game pixels in the overlay. A nonempty image can still be solid black. Record anonymous timings and pixel counts only. The standard benchmark takes captures before the clicks.

The `--restart-grid` pass launches two Electron children in sequence with one disposable profile. It saves a reversed Farm 3 and Farm 2 pair, checks the session bounds, selects the saved Farm 1 focus and returns to 1×2. The second launch repeats the checks using the persisted layout and selectors. Both hibernate all four games.

The separate `--farm-cycles` run uses the production shell and four loopback games. Leave its window focused during keyboard input. The test process intercepts HTTPS in the temporary partitions. An intentional `ERR_FAILED` checks keyboard retry on Farm 1 Kick at 1280 × 800. At 960 × 620 it closes a held viewer load and verifies return to the same watcher. The harness then supplies synthetic channel balances and holds the rewards page open during minimize and restore. It checks the worker, viewer and broker in Resource Monitor, XP progress, polling while hidden and after close, a cancelled job, one simulated success and a timeout. It restarts each affected slot and hibernates all four at the end. No platform login or live redemption is involved.

Benchmark and soak runs require a desktop with a window manager that supports minimizing. Leave the test window in the state selected by the harness. During foreground checks the shell can render while covered by another window. The benchmark keeps the test window unfocused on Windows. The shell resumes normal background throttling for minimization, and the game views keep the selected profile's policies throughout.

- **Benchmark** samples idle Dashboard, one visible session with three hidden, four-slot Grid and minimized Dashboard. Each `SAMPLE` reports a three-second CPU interval (100% equals one logical core), renderer count and total private MB where supported. `GRID` measures 20 four-view snapshot requests after two warmups, then 100 layout clicks after ten warmups. The click includes IPC, saved preferences, native layout and a forced shell layout. Neither timing measures display presentation. Compare the medians of at least three fresh runs per build on the same machine. For older builds copy this harness into a separate checkout with the same Electron and `ws` dependencies.
- **Soak** runs the native check and keeps all four sessions connected on a minimized Dashboard for 30 minutes. It checks motion, renderer count and XP progress once per minute, prints `TICKS`, restores the window and verifies cleanup. Allow the process to finish. A local page exercises the desktop lifecycle without the rendering workload of an authenticated game.

For matched memory comparisons use the same harness on both builds with `--soak-only`. This skips the current Grid geometry assertions that the older release cannot pass. It still opens Grid, minimizes the Dashboard, checks ticks, cycles the monitor and hibernates all sessions. The `PROCESSES` lines record private MB by PID and role on Grid, each minute, after restore and after hibernation. Repeat with `--static-page` to omit the local page's JSON parsing and text replacement while keeping identical WebSocket traffic and game preload processing. Keep the Grid latency test separate from these runs.

For short Grid performance comparisons use `--benchmark --settle-ms=25000`. Each `SAMPLE.processCpu` row uses the same interval as the client total. In `GRID.layoutP95Ms`, the key is the destination. The replay always goes from 2×2 to Focus to 1×2 and back to 2×2. Compare the median of each run's overall `clickP95Ms` separately. Per-layout percentiles do not add up to the overall p95.

Run the two `--grid-memory` commands sequentially to isolate the capture workload. This diagnostic skips idle and single-view sampling and waits only 2 seconds on Grid. Compare the initial `PROCESSES` rows before attributing any difference after minimization to captures. Both runs replay 100 timed clicks, settle minimized for the requested interval and check four tick counters and hibernation. The first takes two warm-up snapshots and 20 measured snapshots. The second skips all 22 and reports a null capture p95. Reverse the order on repetition. Keep these results separate from settled performance comparisons.

For a longer look at startup, the second pair samples nine consecutive three-second intervals on Grid before the replay. Use the last Grid sample for the pre-replay comparison. `PROCESSES` separates the four game slots, shell, browser, GPU and other processes. Compare the changes through `after-replay`, `minimize-start`, `minimized`, `restored` and `hibernated`. The two immediate readings include transient allocations. Run each pair alone, with the same sample count and settling interval.

The first two `--shell-heap` controls isolate layout changes with captures off. `--single-layout` waits the same number of animation frames and makes just the last change to 1×2. Its click p95 is null. `--shell-heap` reads shell counters before and after the replay, while minimized and on either side of hibernation, without forcing garbage collection. Compare `SHELL` rows by PID with process memory. `liveNodes` counts attached elements, while Chromium's `nodes` also includes other node types and detached nodes. Heap fields are bytes. Attaching the debugger affects timing, so exclude these runs from click benchmarks. Repeat in both orders without `--shell-heap` to check the private memory difference independently.

Run the `--layout-changes` example with 1, 10 and 110 in fresh profiles, then repeat in reverse order with `--grid-rounds=3`. Each group of three rounds shares the same shell and four game processes through restore. Each new round resets to 2×2 before sampling. The replay skips early clicks while retaining the frame waits. It checks that Main and Farm 1 are attached at the end. Only 110 changes include the ten warmups and 100 timed clicks. Compare minimized shell MB within each PID and check the GPU separately. Use the final `--state-reads` example to replace the first 109 clicks with full state requests. All of these are short diagnostics and only the uninstrumented full benchmark measures settled click performance.

The `--dashboard-control` pair uses one layout change and two 28-second minimized intervals in each fresh profile. Between intervals `hold` stays minimized for three seconds and `restore` shows Dashboard for three seconds. Neither returns to Grid. Compare the GPU and shell processes separately in the two minimized `PROCESSES` rows, check all four `TICKS` counters and verify the monitor opens and hibernation leaves one renderer. Compare with `--layout-changes=1 --grid-rounds=3` to see what changes when Grid reopens.

Add `--dashboard-repeats=2` to both commands to measure two three-second gaps and three minimized intervals. Each `DASHBOARD` row identifies the next gap. Keep the profile, window size, settle time and motion setting consistent within a pair. This distinguishes the first restore from subsequent ones without restarting the games.

The control defaults to full motion. Repeat both commands with `--dashboard-motion=off` in reverse order. Only the disposable profile changes. The test verifies Dashboard motion before resuming background throttling. On Windows a covered window can become hidden at that point, even before minimization. The test checks the paused scene again while minimized. Within each interval the `settle-*` process samples are at 0, 1, 3, 5, 10, 15 and 20 seconds. Compare the last minimized samples after the full settling interval. Do not mix these measurements with settled click timings.

Run the seven-sample pair in both orders to inspect startup CPU. The short settling interval applies only after the Grid samples. In Grid memory diagnostics, `SAMPLE.packets` counts game packets reaching main during the interval and `mainThreadCpu` estimates single-thread CPU as a percentage of one logical core where Node supports the counter. Windows thread readings can be coarse. Compare separately with Electron's Browser process CPU. The static control omits page JSON parsing and text changes while keeping the observed packets.

Use the optional `--grid-trace` command separately to investigate a spike. Keep the pointer outside the window for the first run. For an input comparison, sweep it across the rail during a few Grid samples on both builds. Copy `native-grid-trace.cjs` with the harness when comparing builds. Each `GRID_THREADS` line follows its three-second sample and lists the eight busiest observed threads. Times are the spans between the first and last observed CPU timestamps on each thread. They include trace setup and teardown at the sample boundaries and can miss untraced work. On Windows, `moves` counts recorded WM_MOUSEMOVE dispatches and `moveCpuMs` measures CPU inside them. These times overlap the thread totals. The diagnostic writes no event contents, coordinates or raw trace. Keep these runs out of the performance medians.

The ordinary native test opens Resource Monitor from the palette over Grid. Check that the snapshot survives, native panes stay detached until close, the canvas releases its buffer and focus returns to the opener. The preview also exercises About backdrop dismissal, Reset cancellation, a queued close during recapture, reversed frame replies, Escape before the overlay reply and shortcut isolation. It repeats a rejected save, replaces that toast with success, then waits for expiry.

The heap probe briefly attaches to each local game page at startup and every five samples for JS, embedder and DOM counters. Add `--static-page` for the control. During the optional quiet tail the fixture stops sending XP with the sockets open. Compare `quiet-end` to `after-gc` separately. Only the latter forces a collection.

The loopback server normally returns 404 for catalog files. The production preload retries missing catalogs even on a static page and during quiet periods. Use `--cached-catalog` with `--soak-only` to seed a synthetic species and Revive in the disposable profile. The supervisor checks that neither required file was fetched. `CATALOG.catalogFetches` counts combined requests for creatures.json and items.json across all four accounts, including startup and automatic retries. It excludes optional files.

The two short catalog runs also send 70 extra extraction requests each to Main and Farm 2, one every 200 ms during active traffic. Farm 1 and Farm 3 remain on the ordinary retry schedule. Each extraction checks the cache first. Compare each process's `initial`, `minimized` and `after-gc` readings against its own starting point. Check all four tick counts and one remaining shell. The accelerated requests approximate the number of retries over 35 minutes. They do not measure long-term retention or server load. The minimal preload omits extraction and cannot run this comparison.

With `--cycles=N` the same four sockets resume after each quiet interval. Each cycle gets the specified active and quiet durations. `--heap` collects once at the end of each quiet interval. The 50 ms stress fixture requests ten times the default traffic. Use the actual counts in `TICKS` and compare at the same cadence. This accelerated check cannot establish a normal 30-minute memory plateau or a Grid latency baseline.

The last command takes about two hours at the ordinary 500 ms interval. Repeat with `--static-page` in a separate profile. Omit `--heap` for both runs to observe natural collection across three cycles. Keep the per-PID samples and compare the last five active minutes and quiet end of each cycle.

For the minimal preload control, add both `--static-page --minimal-preload` to that last command. Run one soak at a time, separately from Grid benchmarks. The supervisor makes a temporary copy under the disposable profile. A loopback-only DOM event sends the socket's raw frame through the isolated preload to the same main-process packet handler. This omits the WebSocket observer, MessagePort, game commands and catalog extraction together. The FPS and hidden trim handlers are copied from the production preload. Compare per-process growth and tick counts before attributing any difference to an individual component.

## Verify desktop controls and notification destinations

Reuse one record for plan sections 2.3 and 5.1. On each available Windows, macOS and Linux desktop, record the build, installation type, OS, window manager, display scale, window size and language. Use a disposable OS profile with synthetic data. Report blocked or unavailable OS features separately. A mock click verifies routing only.

On Windows, give a side-by-side test installation its own executable name, embedded product name, Start menu shortcut, AppUserModelID, toast activator CLSID and data directory. Verify the shortcut targets and activation registrations against the installed paths before and after the test. Renaming a copy of the executable alone can redirect the existing app's shortcut. See [Electron's Windows notification guidance](https://www.electronjs.org/docs/latest/tutorial/notifications#windows).

Check a saved notification in Notification Center after the banner closes. Record delivery, activation, visible view, focused control and number of windows separately. Electron can report both a [Windows activation](https://www.electronjs.org/docs/latest/api/notification#notificationhandleactivationcallback-windows) and a live click for the same alert. Verify one navigation. To reproduce the startup race, delay the new shell's first page load in the test copy until the second activation, then release it. Keep the main process alive and leave the normal shell startup path unchanged in the application.

| Action | Expected result |
| --- | --- |
| At 1280 × 800 and 960 × 620, drag the empty title bar, then use each available window button. Open a game tab and try the quick controls, Commands, language picker and Scout. | Only the intended drag region moves the window. Native buttons work without covering app controls. Keyboard focus and the selected account remain visible. |
| In the installed app, minimize, restore and close with the tray preferences on and off. Open Dashboard and Grid from the localized tray menu. | Visibility follows preferences and local platform conventions. Restore returns focus to the intended view without a second shell. |
| Open About over Dashboard or Grid. Hide the window and choose the same view from the tray. Repeat with the other view. | About closes, the selected rail button receives focus and any visible game panes return. A later telemetry update leaves a newly opened dialog alone. |
| With OS delivery enabled for the test profile, click an alert with the window hidden, then with About open over the target. During a fresh window launch, click two different alerts. | The latest click wins once. Check account and language against the app. A capture opens its tab, a repeated crash focuses Reload, restock selects its Automation account and a stream warning targets its account and platform. RAM Guard focuses Resource Monitor and a downloaded update focuses the update status. No click starts a purchase, reload or installation. |

If a Grid backdrop fails in the display fixture, compare `beforePalette` and `pixels` for the reported slot and width. A blue center is [34, 102, 170, 255] in the loopback page. Preserve the failing run even if a repeat passes.

## Check the 0.4.6 Stream Farm upgrade

Run `node scripts/check-stream-upgrade.cjs` from a Git checkout containing the v0.4.6 commit (`eb8aac0`). It reads the tagged configuration and farm modules from Git without switching the working tree. Each run starts six separate Electron processes in sequence using temporary directories.

The first two runs measure Lite and Browser in the release. The current code then migrates the Browser profile and saves synthetic purchase guards. It reopens twice, resets preferences on the second restart and starts again to check the saved reset. Four account partitions contain distinct test cookies for a reserved invalid domain. Check that the eight balance histories, stream preferences, automation settings and purchase guards survive while custom account names reset. The test uses local HTTPS responses, synthetic balances and simulated reward confirmations. It checks viewer and rewards diagnostics, hibernation and renderer cleanup. Private MB covers only the fixture's renderer processes after two seconds. Live platform memory, credit and authentication need separate tests.

## Preview the UI with sample sessions

```bash
npm run preview
```

Open the local URL printed in the terminal in any browser. The preview server serves the production UI (`electron/ui/`) with offline fixture data and does not require internet access. Press **Ctrl+C** to stop it.

| Action | Expected result |
| --- | --- |
| Start all sessions and then hibernate farms | Active count updates from `4 / 4` to `1 / 4`. |
| Expand a session summary | Session XP, profit, defeats, and captures appear. |
| Click the compass on an account card | Route Scout selects that slot and switches between XP/Gold/Shiny/Shard rankings and Bounties. |
| Switch Grid layout (`2×2` / `Focus` / `1×2`) | Stage layout updates cleanly across 4-pane, hero+strip, and 2-slot side-by-side modes. |
| Open Command Palette (`Ctrl+K` / `Cmd+K`) or Resource Monitor | Palette filters and executes commands; Resource Monitor shows live processes, partition storage, and *Trim RAM* / *Clear caches*. |
| Open **Channels and rewards** in Stream Farm | Check balances, rates, reserves and channel limits. Telemetry from another account preserves the open disclosure and focused input. |
| Click **Check account** or **Sign in** | The viewer opens in that account. Going back returns focus to the same platform. |
| Rename a farm in Settings or switch theme/motion | Updated name appears across tabs/cards/selectors; theme and motion attributes update live. |
| Change a name and appearance, then Cancel | All drafts and the live preview revert to the saved settings. The reset confirmation is a separate action. |
| Edit a partially filled Market rule | The total includes prior fills. Setting it to the confirmed count completes the rule. A price edit keeps it complete. Only explicitly enabling it again starts a fresh order. |
| Switch language between English, Portuguese, Spanish, and Italian | Dashboard, Stream Farm, Scout, and Settings labels update immediately across all 4 locales (`en`, `pt-BR`, `es`, `it`). |

Artwork and desktop icons are generated from [draw.py](art/draw.py); SVG glyphs live in [icons.js](../electron/ui/icons.js).
