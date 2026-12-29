# Troubleshooting

## Start with logs

Open **Settings → Open data folder** and locate `logs/main.log`.

The client does not record passwords or cookies, and URL query strings are removed from log entries. Before posting logs publicly, review them for usernames, account names, URLs, and personal system paths.

For source UI verification:

```bash
npm test
npm run test:ui
node field-station/check.cjs
```

## A game session will not load

1. Click **Reload Session**.
2. Confirm the official game URL in Settings.
3. Check internet/DNS/proxy access.
4. Open the account and complete login or a cookie-consent dialog.
5. Restart the app if Chromium is stuck.

Account views reconnect with limited automatic retries and backoff. Excessive crashes stop retrying after the crash threshold.

## I am signed out

- Sign in separately in each account tab.
- Do not copy browser storage between partitions.
- If a Chromium partition was cleared, logins stored there are lost.
- For Twitch or Kick, choose **Sign in** on the affected platform in Stream Farm.

## Windows SmartScreen warning

The NSIS installer is currently unsigned. Confirm the downloaded filename, release tag, SHA-256 checksum, and GitHub provenance before continuing.

## macOS blocks the app

The macOS packages are unsigned and not notarized. Open **System Settings → Privacy & Security** and approve the app only after verifying the downloaded release.

## Linux AppImage will not run

Make it executable:

```bash
chmod +x PokeIdle-Field-Station-*.AppImage
./PokeIdle-Field-Station-*.AppImage
```

Run inside a desktop graphical session rather than an SSH-only shell.

## Electron does not install during development

```bash
npm ci
npm start
```

Check Node.js 22+ and network access to npm. Remove a partial `node_modules` installation only after confirming it is safe, then run `npm ci` again.

## Memory stays high

1. Set a balanced or Ultra Eco profile.
2. Hibernate unused farm slots.
3. Enable the hidden-slot trim pipeline.
4. Open Resource Monitor and run **Trim RAM now**.
5. Lower the Stream Farm channel limit and Lite concurrent-channel cap.
6. Enable RAM Guard or, as a final opt-in fallback, the watchdog.

## Stream Farm reports Signed out

Choose **Sign in** on the affected platform, complete sign-in and return to Stream Farm. **Check account** opens the same account viewer for a routine check.

## Stream Farm reports Not live

The platform no longer reports a live channel. Field Station briefly sets that channel aside and looks for another live partner.

## Twitch or Kick asks for security verification

Complete the official prompt through **Sign in**. Keep cookies and credentials out of logs. Only the affected watcher resumes when you return. For repeated worker crashes or 25 minutes with no points, check the activity log and select **Retry**.

## Updates fail

| Platform | Action |
| --- | --- |
| Windows | Confirm GitHub/network access and rerun **Check for updates**. |
| Linux | Use the distributed AppImage, not an extracted Electron package. |
| macOS | Download and install the newest DMG/ZIP manually. |
| Source | Source launchers do not replace installed release updater behavior. |

## Reporting a bug

Open a [GitHub Issue](https://github.com/SoletherPy/PokeIdleFieldStation/issues) with:

- operating system and version;
- app version;
- reproducible steps;
- expected vs. actual result;
- relevant screenshots without account details;
- reviewed `main.log` excerpts.

Do not report private credentials or session storage in public issues.
