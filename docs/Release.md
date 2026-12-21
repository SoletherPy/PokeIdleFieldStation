# Desktop releases

Push a tag matching the `version` in `package.json` (for example, `v0.4.4`) to build and publish one GitHub Release. A `-fix` tag suffix is also accepted for corrective rebuilds that do not change the app version (for example, `v0.4.4-fix`). Because the updater compares app versions rather than tag names, a same-version `-fix` release will not update installations already on that version; bump `package.json` to a higher version when existing users need to receive the correction, and keep `package-lock.json`, `README.md`, `wiki/Home*.md`, and `CHANGELOG.md` in sync with `package.json` (enforced by CI). Releases contain:

- Windows x64 NSIS setup executable
- Linux x64 AppImage
- Unsigned macOS x64 and arm64 DMG and ZIP packages
- Windows and Linux update metadata used by `electron-updater`

The workflow builds each platform on its native GitHub Actions runner and publishes the release only after all platform builds pass. It also runs the dependency audit and ClamAV scan, and publishes the scan reports, an SPDX SBOM, build information, and SHA-256 checksums. GitHub artifact attestations record the provenance of the installer packages and attest the SBOM.

The macOS build uses the `macos-15-intel` runner and packages both x64 and arm64 targets. Build jobs have a 120-minute execution timeout, which applies after a runner starts; hosted-runner queue delays are controlled by GitHub. If a tag-triggered run is cancelled before a runner starts, rerun **Desktop Releases** using the release tag as the workflow ref and enter the same value in `release_tag`. For example:

```text
gh workflow run release.yml --ref v0.4.4 -f release_tag=v0.4.4
```

The workflow requires the dispatch ref and release tag to match so the recorded provenance identifies the source tag being built.

## Release integrity and security evidence

Each release includes `SBOM.spdx.json`, `DEPENDENCY_AUDIT.json`, `PRODUCTION_DEPENDENCY_AUDIT.txt`, `MALWARE_SCAN.txt`, `BUILD_INFO.txt`, and `SHA256SUMS.txt`. CI test results and the build log are available from the workflow run linked in `BUILD_INFO.txt`.

Verify a downloaded package's checksum against `SHA256SUMS.txt` (for example, run `sha256sum -c SHA256SUMS.txt` in a shell with the release files in the same directory, or use `Get-FileHash .\PokeIdle-Field-Station-0.4.4-Setup.exe -Algorithm SHA256` in PowerShell and compare the hash). Verify its GitHub build attestation with GitHub CLI:

```text
gh attestation verify PokeIdle-Field-Station-0.4.4-Setup.exe --repo SoletherPy/PokeIdleFieldStation
```

Replace the example filename with the package you downloaded. The complete dependency report includes build tools as well as application dependencies. Releases are blocked on high- or critical-severity advisories in production dependencies; all findings, including development/build-tool findings, remain visible in the complete report. ClamAV's scan report records the scanner result for release packages.

These checks provide evidence about the source, dependencies, build process, and scanned files; they cannot prove software is completely free of malicious behavior. Installers remain unsigned until a code-signing certificate is configured, so attestations verify the GitHub build origin but do not replace operating-system publisher signatures.

macOS packages are unsigned and not notarized, so macOS may require users to allow the app in Privacy & Security. The packaged app does not check for or install macOS updates. Do not configure unused Apple signing secrets; a Developer ID Application certificate and notarization credentials are required before enabling signed releases and automatic updates on macOS.

## Local packaging

Run the matching command on each target operating system:

```text
npm run dist:win
npm run dist:linux
npm run dist:mac
```

The macOS DMG and ZIP are unsigned and require manual updates. The release workflow publishes them alongside the automatically updated Windows and Linux packages.
