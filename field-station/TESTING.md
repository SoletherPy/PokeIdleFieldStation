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
- `npm run test:ui` runs two headless/windowed UI verification harnesses using temporary profiles and synthetic fixtures:
  1. **Browser preview check (`field-station/preview-test.cjs`)**: opens the production dashboard UI against simulated sessions and verifies Dashboard, Grid layouts (`2x2`, `focus`, `1x2`), Automation, Stream Farm, Stream Viewer, Route Scout & Bounty Board, Settings (themes `lookout`/`midnight`/`pine-contrast`/`amber-dusk` and motion modes `full`/`subtle`/`off`), **Command Palette** (`#open-command-palette`, search & execute), **Resource Monitor** (process/storage tables & *Trim RAM*), responsive layouts (`960 px` and `390 px`), local artwork, translations (`en`, `pt-BR`, `es`, `it`), and saved preferences.
  2. **Desktop bridge check (`electron/smoke-test.js`)**: launches the Electron app and verifies the real `pokeidleClient` preload bridge, live telemetry, Route Scout & Bounty Board, all 4 locales (`en`, `pt-BR`, `es`, `it`), per-account automation isolation, Stream Farm, `0.4.0` IPC bridge methods (`getDiagnostics`, `getStorageUsage`, `trimMemory`, `setGridLayout`, `setThemeOverlay`, `captureStageFrame`), Command Palette, and Resource Monitor.

On Linux, run `npm run test:ui` inside a graphical session or via `xvfb-run -a npm run test:ui`. Both windows close automatically and print `PASS` with exit code `0`.

You can also validate artwork, icons, all 4 locale bundles, modular UI scripts/CSS (`electron/ui/modules/*.js`, `electron/ui/styles/*.css`), and static preview files without launching Electron:

```bash
node field-station/check.cjs
```

## Benchmark client RAM & CPU

Run the standalone client RAM and CPU benchmark from the project root:

```bash
node scripts/benchmark-client-ram.cjs [--settle-ms=180000] [--step-ms=8000] [--profile=balanced] [--out=report.json]
```

**Safety:** `scripts/benchmark-client-ram.cjs` always enforces a fresh disposable `--user-data-dir` inside `os.tmpdir()` (cleaned up deterministically on exit), never touches `%APPDATA%\PokeIdleFarmManager` or any running client instance, and never reads, stores, or logs cookies or tokens.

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
| Open Stream Farm and click **Show stream** | Opens the stream preview stage; clicking back returns to Stream Farm. |
| Rename a farm in Settings or switch theme/motion | Updated name appears across tabs/cards/selectors; theme and motion attributes update live. |
| Switch language between English, Portuguese, Spanish, and Italian | Dashboard, Stream Farm, Scout, and Settings labels update immediately across all 4 locales (`en`, `pt-BR`, `es`, `it`). |

Artwork and desktop icons are generated from [draw.py](art/draw.py); SVG glyphs live in [icons.js](../electron/ui/icons.js).
