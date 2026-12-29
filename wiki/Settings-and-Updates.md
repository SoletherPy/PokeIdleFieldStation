# Settings and Updates

![Full Settings page](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-settings.png)

## Appearance

### Themes

Field Station includes four themes:

- Field Lookout
- Midnight OLED
- Pine High Contrast
- Amber Dusk

Themes update the shell, native titlebar overlay, controls, and highlighted surfaces.

### Motion

Choose:

- **Full motion**
- **Subtle motion**
- **Off / reduced motion**

The native OS reduced-motion preference is respected. The Lookout scene can remain automatic or be pinned to Dawn, Day, Dusk, Night, or Static.

The hero scene pauses on non-Dashboard views, while a game stage is active, while minimized, or in static/off modes.

## Desktop and tray

Configure:

- minimize to system tray;
- keep running in the tray after closing the window;
- OS quit and tray quit behavior;
- desktop notifications.

The system tray includes the active-account state and quick actions. OS shutdown or the explicit **Quit** command is never trapped as an accidental minimize.

## Notifications

Turn on desktop notifications and choose which alerts you want to receive.

- Repeated crashes that pause automatic recovery
- Stream Farm popups or verification prompts that require your attention
- Stream Farm sign-out or challenge alerts
- Insufficient gold for a basic Revive or missing item data
- An update ready to install
- Shiny catches, if you opt in

Alerts use the language selected in Field Station. A crash alert takes you to **Reload Session** on the affected account. A restock warning selects the account in **Automation**. A Stream Farm alert takes you to the account and platform that need attention. Opening the alert leaves the decision to sign in or change a setting to you. Categories have cooldowns to limit repeated alerts.

## Account storage

The Settings page lists the Main and Farm 1–3 storage partitions. Available actions include:

- opening a partition folder;
- clearing HTTP cache for a partition;
- trimming memory;
- clearing all caches;
- opening the Resource Monitor.

Clearing cache or resetting settings is separate from deleting a persistent login partition.

## Reset settings

**Reset settings** restores client preferences. It does not intentionally delete account login partitions.

## Language

Supported interface languages:

- English;
- Brazilian Portuguese;
- Spanish;
- Italian.

The language selector is saved locally. Missing keys fall back to English.

## Updates

### Windows

On startup and every six hours, the app checks GitHub Releases. Download progress and status appear in Settings. A downloaded update can be installed and the app restarted from the update control.

### Linux

Distributed AppImages check GitHub Releases and support download/install controls. Keep the AppImage on a writable local path.

### macOS

Automatic updates are disabled for unsigned packages. Download a newer DMG or ZIP manually. Replace or remount the app in Applications.

## Source launch update

The Windows and shell launchers can fast-forward a clean `main` checkout to the official origin. Set `POKEIDLE_MANAGER_SKIP_UPDATE=1` to bypass that fetch.
