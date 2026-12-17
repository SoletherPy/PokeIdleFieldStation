# Localization

The Electron UI supports English, Brazilian Portuguese, Spanish, and Italian. English (`en`) is the canonical source language; locale bundles are JSON files in `electron/ui/locales/`.

Available locales:

- English (`en`) — source
- Brazilian Portuguese (`pt-BR`)
- Spanish (`es`)
- Italian (`it`)

All four bundles maintain 100% key parity (575 keys). The language selector remembers your choice locally. Missing translations fall back to the English source.

## Contribute a translation

1. Read the translation and pull request guidance in [CONTRIBUTING.md](CONTRIBUTING.md).
2. For a new language, open an issue first to agree on its locale code and recruit a reviewer. Use the existing locale codes exactly, including the `pt-BR` capitalization.
3. Copy `electron/ui/locales/en.json` to `electron/ui/locales/<locale>.json` and translate the values, keeping every key unchanged. Add the locale code and its native-language name to `electron/ui/locales/index.json`.
4. Translate interface text naturally and consistently. Keep product and browser names, account names supplied by users, identifiers, URLs, paths, and code unchanged.
5. Check that the new JSON parses and has exactly the same keys as `en.json`. Run `npm test` and `node field-station/check.cjs` and include the result in your pull request.

When English interface text changes, update `en.json` and all maintained locale files (`pt-BR.json`, `es.json`, `it.json`) in the same contribution. Do not hard-code translated strings in `electron/ui/app.js` or `electron/ui/modules/*.js`, or make a separate translated copy of the application.
