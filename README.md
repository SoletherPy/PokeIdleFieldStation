# PokeIdle Field Station

[![CI](https://github.com/SoletherPy/PokeIdleFieldStation/actions/workflows/ci.yml/badge.svg)](https://github.com/SoletherPy/PokeIdleFieldStation/actions/workflows/ci.yml)

Field Station is the interface for PokeIdle Farm Manager. The Electron desktop client embeds four isolated sessions (**Main**, **Farm 1**, **Farm 2**, and **Farm 3**) inside one native window using separate persistent Chromium storage partitions, and includes the built-in passive **Route Scout** plus opt-in per-account automation and **Stream Farm**.

Current release: **0.4.3**. See [CHANGELOG.md](CHANGELOG.md) for release notes.

## Highlights

- Four fixed account slots: Main, Farm 1, Farm 2, and Farm 3 with 100% isolated cookies, storage, and logins
- Single-window embedded Electron desktop client with custom integrated titlebar, instant tabs, **2x2**, **Focus**, and **1x2** Grid layouts, per-slot **Hibernate** (0 MB renderer RAM when idle), and live **Resource Monitor** (process/storage breakdown, RAM sparkline, *Trim RAM now*, *Clear all caches*)
- **Performance Profiles & RAM Guard**: selectable **`performance`**, **`balanced`** (default), and **`ultra-eco`** profiles with unfocused/minimized FPS caps, hidden-slot trim pipeline, configurable **RAM Guard**, and opt-in **Anti-OOM Watchdog**
- **Themes, Motion & UX**: 4 built-in themes (`lookout`, `midnight`, `pine-contrast`, `amber-dusk`), GPU-composited **`motionMode`** (`full` / `subtle` / `off`) + living pixel-art hero (`heroCycle`), `Ctrl+K` / `Cmd+K` **Command Palette**, global + stage-forwarded shortcuts, **System Tray** (`minimizeToTray` / `closeToTray`), configurable OS notifications (including passive shiny catch), and in-app **Auto-Update** controls
- Built-in passive **Route Scout** (route rewards, combat estimates, Shiny and Shard rates, and Bounty Board comparisons) plus optional per-account **Auto Switch XP**, **Auto Capture**, **Auto Restock**, and **Auto Redeem Pass** controls
- **Stream Farm**: **Lite mode is now the default** (~22 MB per platform worker instead of one browser renderer per stream, with automatic fallback to Browser mode and manual per-platform toggle), tracks per-channel point rates (`pts/h`) and **Counted** status, collects Twitch bonus chests and redeems channel points for the in-game XP, Capture and Shiny bonuses you choose
- Active account sessions automatically maintain at least one basic Revive, buying one when the stock is empty
- Shared Chromium process for all four account sessions
- Windows, macOS, and Linux support
- English (`en`), Brazilian Portuguese (`pt-BR`), Spanish (`es`), and Italian (`it`) interface languages
- Local-only settings and account-partition data with safe settings reset

## Field Station dashboard

![Original pixel artwork from the Field Station dashboard showing the lookout above a mountain lake](electron/ui/assets/lookout.png)

The dashboard brings session controls, memory usage and account summaries into one view. Open the compass on an account card to inspect that account's Route Scout results. To try the dashboard with sample sessions in a browser, run `npm run preview` and open the local address it prints. [UI test guide](field-station/TESTING.md)

## Requirements

- Prebuilt Windows, macOS, and Linux releases: no Node.js or Git required
- Build from source: Node.js 22 or newer (with `npm`)
- Windows and Linux releases update through GitHub Releases; macOS packages need manual updates

## Install

### Windows installer

Download the latest Windows setup executable from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases) and run it. The installer creates Start Menu and desktop shortcuts; updates are handled by the app itself.
The installer is currently unsigned, so Windows may show a SmartScreen warning.

### macOS

Download the `.dmg` for Intel (`x64`) or Apple Silicon (`arm64`) from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases), open it, and move the app to Applications. These builds are unsigned; macOS may require you to allow the app in Privacy & Security. Updates must be downloaded and installed manually.

### Linux

Download the x64 `.AppImage` from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases), make it executable, then run it. The AppImage checks for updates automatically.

### Run from source

For development, clone the source repository:

```bash
git clone https://github.com/SoletherPy/PokeIdleFieldStation.git
cd PokeIdleFieldStation
```

```bash
npm ci
npm start
```

Running `npm start` opens Field Station with your existing Farm Manager logins, language and per-account preferences. From a source checkout, `Launch_Client.bat` on Windows and `sh ./launch_client.sh` on Linux or macOS open the same app.

With the desktop client open, you can use the following controls.

- Switch instantly between **Dashboard**, **Main**, **Farm 1–3**, **Grid** (`2×2`, `Focus`, `1×2`), **Automation**, **Stream Farm**, and **Settings**—or press **`Ctrl+K`** (**`Cmd+K`** on macOS) to open the **Command Palette**.
- Click **Hibernate** on any idle slot (or **Hibernate Farms**) to unload its renderer and free RAM while preserving its saved login on disk, or open **Resource Monitor** for per-process RAM, partition storage usage, and **Trim RAM now** / **Clear all caches**.
- Click **Route Scout** to open its dockable route rankings and Bounty Board for any active account.

## Stream Farm

PokeIdle rewards viewers of its official Twitch and Kick channels: channel points can be redeemed on those channels for hours of +XP, Capture and Shiny bonus. The **Stream Farm** page does this for every account:

1. Link the account's Twitch or Kick account in the game (Twitch/Kick Bonus panel). Linking inside Field Station also signs that account's partition in to Twitch/Kick.
2. Turn on the platform for the account on the Stream Farm page (or in Automation). The farm opens a hidden, muted player on a live official channel with the PokeIdle rewards enabled.
3. If a player shows **Signed out**, click **Show stream**, sign in, then go back; the farm reloads the player.
4. Choose the redemption options: bonus priority, keep active or stack hours, a reserve, and how many channels to watch at once (all live partner channels by default).

The farm follows the game's list of live partner channels: a player opens for every channel that goes live with the PokeIdle rewards, and closes or moves to another channel when one goes offline (also detected from the stream page itself). New players open three at a time. The **Farm stream limit** (default 12, across all accounts and platforms) caps memory use and is shared fairly between accounts; Twitch is reported to credit watch points for only two channels at a time per account.

The players are forced to the smallest rendition (160p) by rewriting the stream's master playlist, run in a compact `960x540` viewport with idle frame throttling and blocked third-party ad/tracker requests, and reuse disk/media cache caps. Each full browser stream typically uses about 180–380 MB of memory; the dashboard and Stream Farm views show the total, per-channel earn rate (`pts/h`), and whether a watched channel is currently **Counted** by the platform.

**Lite mode is now the default** for both Twitch and Kick (with automatic fallback to Browser mode and a manual **Browser / Lite** mode toggle per platform): instead of keeping one full browser player open per stream, Field Station runs a single lightweight same-origin worker (`~22 MB` private RAM, `<1 MB` per extra channel, with automatic post-load CDP detach) inside the account's isolated session partition to verify live status, send watch-time heartbeats, and track balances, opening a temporary full channel page (`≤ 45 s`, at most one per account at a time) only when claiming an integrity-gated chest or redeeming a PokeIdle bonus. Lite mode enforces a configurable per-account concurrent-channel cap (default 2) and automatically falls back to Browser mode for the session if an anti-bot challenge occurs or no points accrue across live watched channels for 25 minutes. Credentials never leave the account's own browser origin context. If needed, you can switch any platform back to Browser mode in one click. Both Browser mode and Lite mode are automation that Twitch or Kick may detect, stop counting, or restrict under their terms of service, and are used at your own risk.

## Automatic updates

Installed Windows and Linux AppImage releases check GitHub Releases on startup and every six hours until an update is downloaded, with in-app Settings & status controls to check manually, track download progress, and install on restart. macOS packages are unsigned and require manual updates (the UI notes manual-only updates). Releases are published together when a matching `v*` version tag is pushed.

The source launchers can fast-forward a clean `main` checkout from the official origin before starting. Set `POKEIDLE_MANAGER_SKIP_UPDATE=1` to launch the current checkout without fetching changes. Both launchers check for Electron and the updater dependency.

## Account sessions

Each account has a separate persistent Chromium partition, so cookies, logins, and local storage are isolated. Sign in to each account separately. Do not copy credentials or session data between accounts.

## Local data

Settings and account session data stay on the computer:

- Windows: `%APPDATA%\PokeIdleFarmManager\`
- macOS: `~/Library/Application Support/PokeIdleFarmManager/`
- Linux: `~/.config/PokeIdleFarmManager/` (or `$XDG_CONFIG_HOME`)

Do not remove the application's data folder if you want to retain account sessions. **Reset settings** does not delete login partitions.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Node.js is missing | Node.js is only required to run from source or build the app; use the Windows installer for normal use. |
| Electron does not install while developing | Check your network connection and run `npm install` in the project folder. |
| The installed app does not update | Windows and Linux updates are published with tagged releases; check the app's network access and the latest GitHub release. Linux updates require launching the distributed AppImage. macOS updates are manual. |
| An account view crashed or lost its connection | The client reloads it automatically (crashes up to 3 times in 10 minutes; connection errors with a backoff of up to 5 minutes). Use **Reload Session** to retry immediately. |
| Reporting a bug | Attach `logs/main.log` from the local data folder (Settings → open data folder). It does not record passwords or cookies, and URLs are logged without query strings. |

## Help and community

- Report bugs or propose features through [GitHub Issues](https://github.com/SoletherPy/PokeIdleFieldStation/issues). Do not post passwords, cookies, session data, or personal data.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
- Help translate the project through [LOCALIZATION.md](LOCALIZATION.md). Brazilian Portuguese (`pt-BR`), Spanish (`es`), Italian (`it`), and additional locales are welcome.
- Browse the setup and safety pages in the [project Wiki](https://github.com/SoletherPy/PokeIdleFieldStation/wiki); source Markdown is kept in [wiki/](wiki/).
- Report security concerns privately as described in [SECURITY.md](SECURITY.md).

## Development

Run the automated tests:

```bash
npm test
```

For the browser and native dashboard checks, run `npm run test:ui` from a graphical desktop session. Both checks use temporary profiles. [UI test guide](field-station/TESTING.md)

Build a package locally on its target platform:

```bash
npm run dist:win
npm run dist:linux
npm run dist:mac
```

macOS builds are unsigned until a Developer ID certificate is available. See [docs/Release.md](docs/Release.md). Continuous integration runs the automated checks on Windows, macOS, and Linux.

## License

Released under the [MIT License](LICENSE).
