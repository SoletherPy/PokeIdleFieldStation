# PokeIdle Field Station Wiki

> **Client version:** 0.5.0
>
> Field Station is a local desktop client for PokeIdle with four isolated game sessions and optional automation tools.

<div align="center">

**One window. Four isolated accounts. Route planning, performance controls, and stream rewards.**

</div>

Upgrading moves [Stream Farm](Stream-Farm) to Lite and keeps your sessions, balances, limits and reward preferences. If watching pauses, open the affected account, complete any requested verification and select **Retry**.

## Wiki languages

| Language | Starting page |
| --- | --- |
| English | This page |
| Italiano | [Italiano](Home-Italiano) |
| Español | [Español](Home-Espanol) |
| Português (Brasil) | [Português (Brasil)](Home-Portugues-Brasil) |

## Full overview

![PokeIdle Field Station dashboard](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-dashboard.png)

## Start here

1. [Installation](Installation) — install a release or run the project from source.
2. [Browser Setup](Browser-Setup) — create and sign in to each account partition.
3. [Dashboard and Layouts](Dashboard-and-Layouts) — learn the dashboard, account tabs, grid modes, and shortcuts.
4. [Automation](Automation) — configure per-account gameplay and restocking.
5. [Route Scout](Route-Scout) — evaluate XP, Gold, Shiny, Shard, and bounty routes.
6. [Stream Farm](Stream-Farm) — manage Twitch and Kick sessions, points and rewards.
7. [Performance and Memory](Performance-and-Memory) — tune profiles, hibernation, RAM Guard, and the watchdog.
8. [Settings and Updates](Settings-and-Updates) — customize appearance, tray behavior, notifications, storage, and updates.
9. [Troubleshooting](Troubleshooting) — solve login, rendering, memory, update, and crash problems.
10. [Data and Privacy](Data-and-Privacy) — review storage locations, isolation, reset behavior, and log safety.
11. [FAQ](FAQ) — find quick answers to common setup and feature questions.
12. [Localization](Localization) — understand or contribute to supported interface languages.

## What Field Station provides

| Area | Features |
| --- | --- |
| Account sessions | Main plus Farm 1–3, separate persistent Chromium partitions, independent sign-ins, staggered startup |
| Workspace | Dashboard, instant account tabs, `2×2`, `Focus`, and `1×2` grid layouts, Route Scout, Command Palette |
| Dashboard | Active-session count, memory summary, session telemetry, account actions, hibernation |
| Automation | Auto Capture, best-XP route switching, potion/Poké Ball/Revive restocking, pass redemption |
| Route Scout | Combat and reward estimates, route rankings, partner Pokémon selection, Bounty Board |
| Stream Farm | Twitch and Kick watching, channel balances, chests, redemptions, live counts |
| Performance | Performance/Balanced/Ultra Eco profiles, FPS caps, hibernation, RAM trim, cache cleanup |
| Safety controls | RAM Guard, opt-in watchdog, isolated storage, crash reload limits, notifications |
| UX | Four themes, three motion modes, living hero artwork, system tray, global shortcuts, 4 locales |
| Updates | Windows/Linux auto-update checks and macOS manual-update guidance |

## Account isolation

Main, Farm 1, Farm 2, and Farm 3 use separate persistent Chromium storage partitions. Cookies and local storage are not shared by design.

- Sign in separately for every account.
- Do not copy credentials or login database files between partitions.
- Resetting settings does not delete account logins.
- Stream Farm reuses the Twitch or Kick login from the account's own game session.

## Supported platforms

| Platform | Installation | Updates |
| --- | --- | --- |
| Windows | NSIS installer | Automatic, downloaded in the app |
| Linux | x64 AppImage | Automatic for distributed AppImages |
| macOS | x64 or arm64 DMG | Manual; macOS packages are unsigned |
| Source | Node.js 22+ and npm | Optional launcher fetch behavior |

## Safety and terms

Field Station is an unofficial desktop companion. Automation and Stream Farm may conflict with PokeIdle, Twitch, Kick, or platform rules and can be detected or restricted. Use optional automation at your own risk. Never share account cookies, credentials, logs containing personal data, or storage partitions.
