# Localization

The interface supports four languages:

| Locale | Name |
| --- | --- |
| `en` | English |
| `pt-BR` | Brazilian Portuguese |
| `es` | Spanish |
| `it` | Italian |

English is the canonical source. The locale bundles contain 577 keys with exact key parity across the maintained languages.

The language selector is in the top bar and remembers its choice locally. Missing translations fall back to English.

## Contribute a translation

1. Open an issue for a new language.
2. Copy `electron/ui/locales/en.json` to `electron/ui/locales/<locale>.json`.
3. Keep every key unchanged.
4. Update `electron/ui/locales/index.json`.
5. Translate naturally while preserving product names, identifiers, URLs, paths, and code.
6. Run:

```bash
npm test
node field-station/check.cjs
npm run test:ui
```

Do not hard-code translated strings in JavaScript. When changing English UI text, update maintained locale files in the same contribution.
