# Frequently Asked Questions

## Does Field Station require Node.js?

No for an installed Windows, macOS, or Linux release. Node.js 22+ and npm are required only for source development or local builds.

## Can I use more than four accounts?

No. The client has exactly four fixed slots: Main, Farm 1, Farm 2, and Farm 3.

## Are account logins shared?

No. Each slot uses a separate persistent Chromium partition.

## Does hibernation sign me out?

No. It unloads the renderer while preserving the account partition on disk.

## Which performance profile should I use?

**Balanced** is the default for a typical desktop. Choose **Ultra Eco** for low-memory or background farming and **Performance** for visual responsiveness or a strong desktop.

## Which Stream Farm mode should I use?

Lite is the default and recommended for memory efficiency. Browser mode is useful for manual sign-in, platform inspection, or automatic Lite fallback.

## Does Lite use one browser per stream?

No. Lite uses one lightweight same-origin worker per active account/platform and opens a temporary redemption page only when it needs to claim or redeem.

## Why does a channel show "Not counted"?

The platform may not credit watch time for that player, the stream page may not confirm live playback, or Twitch/Kick may have changed counting behavior. Field Station may rotate channels or rely on fallback.

## Can Route Scout control the game?

No. Route Scout is an evaluation and ranking tool. Auto XP switching is configured separately under Automation.

## Is Auto Heal available?

No separate Auto Heal toggle is used. PokeIdle's native healing and effective auto-potion model are respected, while the restock options maintain potions.

## Are updates automatic on macOS?

No. macOS packages are unsigned and require manual DMG or ZIP download. Windows and Linux AppImages can check GitHub Releases automatically.

## Why is the installer signed differently?

Windows and macOS packages are currently unsigned. Linux AppImage and GitHub release evidence do not add an operating-system code-signing identity.

## Is this project affiliated with PokeIdle?

Field Station is an unofficial companion client maintained by this repository. Use PokeIdle, Twitch, Kick, and all optional automation features according to their applicable terms.
