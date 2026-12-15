# Desktop releases

Push a tag matching the `version` in `package.json` (for example, `v0.2.0`) to build and publish one GitHub Release containing:

- Windows x64 NSIS setup executable
- Linux x64 AppImage
- Unsigned macOS x64 and arm64 DMG and ZIP packages
- Windows and Linux update metadata used by `electron-updater`

The workflow builds each platform on its native GitHub Actions runner and publishes the release only after all platform builds pass.

The macOS build uses the `macos-15-intel` runner and packages both x64 and arm64 targets. Build jobs have a 120-minute execution timeout, which applies after a runner starts; hosted-runner queue delays are controlled by GitHub. If a tag-triggered run is cancelled before a runner starts, manually run **Desktop Releases** from the default branch and enter the existing version tag in the `release_tag` field.

macOS packages are unsigned and not notarized, so macOS may require users to allow the app in Privacy & Security. The packaged app does not check for or install macOS updates. Do not configure unused Apple signing secrets; a Developer ID Application certificate and notarization credentials are required before enabling signed releases and automatic updates on macOS.

## Local packaging

Run the matching command on each target operating system:

```text
npm run dist:win
npm run dist:linux
npm run dist:mac
```

The macOS DMG and ZIP are unsigned and require manual updates. The release workflow publishes them alongside the automatically updated Windows and Linux packages.
