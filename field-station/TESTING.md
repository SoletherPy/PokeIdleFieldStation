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

- `npm test` runs the full Node unit, Scout, automation, Stream Farm, and Electron client suite.
- `npm run test:ui` runs two headless/windowed UI verification harnesses using temporary profiles and synthetic fixtures:
  1. **Browser preview check**: opens the production dashboard UI against simulated sessions and verifies Dashboard, Automation, Stream Farm, Stream Viewer, Route Scout, responsive layouts (960 px and 390 px), local artwork, translations (`en`, `pt-BR`, `es`), and saved preferences.
  2. **Desktop bridge check**: launches the Electron app and verifies the real `pokeidleClient` preload bridge, live telemetry, Route Scout, Bounty Board, automation toggles, and settings persistence.

On Linux, run `npm run test:ui` inside a graphical session or via `xvfb-run -a npm run test:ui`. Both windows close automatically and print `PASS` with exit code `0`.

You can also validate artwork, icons, translations, and static preview files without launching Electron:

```bash
node field-station/check.cjs
```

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
| Open Stream Farm and click **Show stream** | Opens the stream preview stage; clicking back returns to Stream Farm. |
| Rename a farm in Settings | The updated name appears in topbar tabs, account cards, and automation selectors. |
| Switch language between English, Portuguese, and Spanish | Dashboard, Stream Farm, Scout, and Settings labels update immediately. |

Artwork and desktop icons are generated from [draw.py](art/draw.py); SVG glyphs live in [icons.js](../electron/ui/icons.js).
