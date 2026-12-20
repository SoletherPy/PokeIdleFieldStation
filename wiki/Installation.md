# Installation

## Requirements

| Use case | Requirement |
| --- | --- |
| Prebuilt release | No Node.js or Git |
| Source checkout | Node.js 22 or newer and npm |
| Windows/Linux updates | Internet access to GitHub Releases |
| macOS updates | Manual download from GitHub Releases |

## Windows

1. Open [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases).
2. Download the latest `PokeIdle-Field-Station-*-Setup.exe`.
3. Run the installer. It can create Start Menu and desktop shortcuts.
4. Open PokeIdle Field Station.

The installer is currently unsigned. Windows SmartScreen or antivirus software may warn that the publisher is unknown. On a matching release, verify the SHA-256 checksum and GitHub attestation as described in [Desktop releases](https://github.com/SoletherPy/PokeIdleFieldStation/blob/main/docs/Release.md).

## macOS

1. Download the DMG that matches your processor:
   - `x64` for Intel Macs
   - `arm64` for Apple Silicon
2. Open the DMG and drag PokeIdle Field Station into Applications.
3. If macOS blocks the unsigned app, open **System Settings → Privacy & Security** and choose **Open Anyway** only after confirming the downloaded file.
4. Sign in to Main and each farm separately.

The macOS app does **not** install updates automatically. Download and replace it manually. Apple signing and notarization are not currently configured.

## Linux

1. Download the latest x64 AppImage.
2. Make it executable:

```bash
chmod +x PokeIdle-Field-Station-*.AppImage
```

3. Run the AppImage:

```bash
./PokeIdle-Field-Station-*.AppImage
```

You can also mark the file executable through your desktop file manager. AppImages receive GitHub update metadata; keep the executable in place.

## Run from source

```bash
git clone https://github.com/SoletherPy/PokeIdleFieldStation.git
cd PokeIdleFieldStation
npm ci
npm start
```

Windows can use `Launch_Client.bat`; Linux and macOS can use:

```bash
sh ./launch_client.sh
```

The launchers may fast-forward a clean `main` checkout from the configured official origin. To start the current checkout without fetching changes:

```text
POKEIDLE_MANAGER_SKIP_UPDATE=1
```

The environment variable syntax is shell-specific. Source launchers also verify Electron and Electron Updater dependencies.

## Local data locations

| Platform | Data folder |
| --- | --- |
| Windows | `%APPDATA%\PokeIdleFarmManager\` |
| macOS | `~/Library/Application Support/PokeIdleFarmManager/` |
| Linux | `~/.config/PokeIdleFarmManager/` or `$XDG_CONFIG_HOME/PokeIdleFarmManager/` |

Settings, cache data, partition logins, stream state, logs, and other runtime files can exist in this folder. Do not delete it if you want to preserve saved sessions.
