# Installation

## Windows

1. Download the latest setup executable from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases).
2. Run the installer and launch PokeIdle Field Station from the Start Menu or desktop shortcut.
3. Sign in to each account separately. Each account has its own persistent Chromium session.

The installed app checks GitHub Releases for updates and installs them when it exits. No Node.js, Git, or launcher script is required.
The installer is currently unsigned, so Windows may show a SmartScreen warning.

## macOS

1. Download the `.dmg` matching your Mac from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases): `x64` for Intel or `arm64` for Apple Silicon.
2. Open the disk image and move PokeIdle Field Station to Applications.
3. Launch the app and sign in to each account separately.

These builds are unsigned; macOS may require you to allow the app in Privacy & Security. Updates must be downloaded and installed manually.

## Linux

1. Download the x64 `.AppImage` from [GitHub Releases](https://github.com/SoletherPy/PokeIdleFieldStation/releases).
2. Mark the file as executable in its file properties, or run `chmod +x` on the downloaded file.
3. Launch the AppImage and sign in to each account separately.

The AppImage checks GitHub Releases for updates and installs them when it exits.

## Run from source

1. Install Node.js 22 or newer.
2. Clone or download the source.
3. Run `npm install` followed by `npm start`. The `Launch_Client.bat` and `launch_client.sh` scripts are optional development launchers.
4. Open the desired account from the navigation and sign in.

The client stores settings and account sessions in the operating system's application-data directory, not in the project folder.
