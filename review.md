# Review — PokeIdle Field Station 0.2.1 bugfix pass

This document records the implementation of every issue listed in `bugfix.md`:
the 12 numbered defects plus the 6 smaller issues. It is intended to let a
second reviewer verify the changes against the code and the test suite.

## Result

- `npm test`: **165 tests, 165 passing, 0 failing** (`bugfix.md` baseline: 136).
- `npm run test:ui`: **PASS** for both the browser preview and the packaged-style
  Electron smoke test (dashboard, translations, automation panel with 11 options).
- All changes are **uncommitted**. `git status` shows 28 modified tracked files
  plus three untracked files: `bugfix.md` (the input document),
  `tests/combat-sim.test.js`, and this `review.md`.
- No existing test was weakened: tests that previously asserted the buggy
  behaviour were updated to assert the corrected behaviour.

## Summary

| # | Defect | Status | Main implementation |
| --- | --- | --- | --- |
| 1 | Partner XP copied from a generic `xp` field | Fixed | `electron/session-summary.js` |
| 2 | Telemetry stops after a mid-route partner change | Fixed | `electron/scout/field-telemetry.js` |
| 3 | Missing trainer level unlocks every route | Fixed | `electron/scout/route-evaluator.js`, `electron/main.js` |
| 4 | Route rankings always assume auto-potion | Fixed | `route-evaluator.js`, `main.js`, `ui/app.js`, locales |
| 5 | Combat uses learnset instead of equipped moves | Fixed | `electron/scout/combat-sim.js`, `auto-switch-xp.js` |
| 6 | Auto Capture treats a socket write as a finished throw | Fixed | `electron/auto-capture.js`, `main.js` |
| 7 | Auto Switch XP resends before state catches up | Fixed | `electron/main.js` |
| 8 | Catalog extraction stops retrying after three failures | Fixed | `electron/game-preload.js`, `main.js` |
| 9 | Pokémon ids compared with different types | Fixed | `state-store.js`, `main.js` |
| 10 | Auto Redeem Pass can double-send an in-flight claim | Fixed | `electron/main.js` |
| 11 | Farm mute is forgotten on restart | Fixed | `config-store.js`, `main.js` |
| 12 | macOS second launch does not reopen the window | Fixed | `electron/main.js` |
| S1 | Spawn-wave estimate rewritten every field packet | Fixed | `field-telemetry.js` |
| S2 | Extra-spawn cache ignores the bounty signature | Fixed | `main.js` |
| S3 | Restock follow-up timer is not owned by the slot | Fixed | `main.js` |
| S4 | Auto Capture wrong-game response lacks `enabled` | Fixed | `main.js` |
| S5 | Two ETAs are English-only | Fixed | `ui/app.js`, all three locales |
| S6 | Performance policy can click Ultra repeatedly | Fixed | `profile-performance-policy.js` |

---

## 1. Generic `xp` no longer credits partner XP

**Problem.** A defeat packet carrying only `xp` was applied to both the trainer
and the active partner, so the dashboard showed the same level ETA for both.

**Change.** In `electron/session-summary.js`, `recordEvents` now uses the
specific fields independently for both `morte` and `bossMorto`:

```js
trainerXp += Number(event.xpTreinador ?? event.xp ?? 0) || 0;
pokemonXp += Number(event.xpPokemon ?? 0) || 0;
```

A generic `xp` credits only the trainer. Partner XP requires `xpPokemon`.

**Regression coverage.** `tests/session-summary.test.js` now asserts
`pokemonXp === 0` and `rates.pokemonXp === 0` in the generic-`xp` test, plus a
new test, `generic xp credits only the trainer for wild and boss defeats`, that
checks both defeat shapes.

## 2. Telemetry continues after a mid-route partner change

**Problem.** `setActivePartner` finalized the visit and left `activeVisit` null.
Only `enterZone` creates a visit, and `main.js` calls that only for
`campo.init`, so clears and spawn waves stopped until the player changed maps.

**Change.** In `electron/scout/field-telemetry.js`:

- `setActivePartner` remembers the previous visit, finalizes it with the
  `extraSpawns` argument supplied by `main.js`, then immediately reopens a visit
  for the same `slug` and `layout` with the new partner key.
- The reopened visit starts a fresh `enteredAt`, `clears`, `burstHistory`,
  `pendingBurst` and `lastSpawnAt`, while copying `slotStates` so alive/dead
  bookkeeping survives the switch.
- `commitVisitWave` now returns `true`/`false`. `recordFieldTick` resets the
  wave window (`enteredAt`, burst history, pending burst, last spawn) only after
  a successful commit.

**Regression coverage.** `tests/route-scout.test.js`:

- `field telemetry reopens the same route visit after a mid-route partner change`
  verifies both the old and the new partner receive observed clears/hour.
- `field telemetry starts a new wave window after a successful commit` verifies
  a later tick does not overwrite the committed wave record.

## 3. Missing trainer level locks routes

**Problem.** Accessibility used `player.level ?? Infinity`, so a partial state
packet without `level` made every zone look unlocked. Auto Switch XP could send
a hunt change for an inaccessible route.

**Change.** In `electron/scout/route-evaluator.js`, a non-finite/missing level
is treated as `0` in all three accessibility paths:

- `simulateZonePerformance` (`route.accessible` / `zone.accessible`)
- the `evaluateRoutes` locked-zone skip
- `evaluateSingleBountySlot`

In `electron/main.js`, `applyAutoSwitchXp` returns
`{ status: 'queued', enabled: true }` until `Number(runtime.player.level)` is
finite, so it never sends a hunt change from an incomplete player snapshot.

**Regression coverage.**

- `tests/route-scout.test.js`:
  `a missing trainer level locks every route instead of unlocking them`.
- `tests/performance.test.js`:
  `Auto Switch XP waits for a trainer level before evaluating or sending`.

## 4. Auto-potion is opt-in and requires stock

**Problem.** `prepareSlotScout` passed `preferences.autoPotion: true` for every
evaluation. The simulator then used the optimistic 999-clears model even when
the game's auto-potion was off, inflating clears/hour and making dangerous
routes look safe.

**Change.**

- `electron/scout/route-evaluator.js` now defaults `autoPotion` to `false`
  (`preferences.autoPotion === true`) and exposes the effective value as
  `report.autoPotion`.
- `electron/main.js`:
  - `hasHealItemInStock(runtime)` checks the player's inventory against
    `welcome.worldRules.itemCatalog` for a `category: 'heal'` item with a
    positive count.
  - `prepareSlotScout` sets
    `autoPotion: params.autoPotion === true && hasHealItemInStock(runtime)`.
  - `resolveAutoPotionPreference(runtime)` is the single automation entry point:
    the dashboard override wins when it is on, otherwise automation follows
    `runtime.player.automation.autoPotion`. All automation callers
    (`applyAutoSwitchXp`, `dispatchAutoHealResume`, `getAutoRestockRoute`) use it.
  - `client:set-auto-potion` stores the per-account override and invalidates the
    Auto Restock/Scout caches. It re-evaluates Auto Switch XP immediately.
- `electron/ui/app.js`:
  - `autoPotion` added to `AUTOMATION_OPTION_KEYS` (default off, stored per
    account in `localStorage`).
  - Passed through `runScoutCalculation` to `client.evaluateScout`.
  - Included in `computeScoutAutoSignature`, so toggling it refreshes the
    drawer immediately.
  - Renders a `scout.badgeAutoPotion` badge and the
    `scout.footerPotionNote` footer when the report models potions.
  - On startup, `restoreAutoPotionSettings` sends every stored `true` override
    to `client:setAutoPotion` before Auto Switch XP is restored.
  - Changing the checkbox also calls `client.setAutoPotion(slotId, checked)`,
    so the same preference drives the drawer and automation.
- `electron/shell-preload.js` exposes `setAutoPotion`.
  `field-station/preview-client.js` implements it for the browser preview.
- `electron/ui/index.html` adds the `data-automation-option="autoPotion"`
  switch (the panel now has 11 options).
- All new strings exist in `en`, `es`, and `pt-BR` with identical keys. The
  label and hint now say that the switch forces the optimistic model; when it is
  off, automation follows the game's own setting.

**Regression coverage.**

- `tests/route-scout.test.js`:
  `Route Scout defaults auto-potion off and reports when it is modeled`.
- `tests/performance.test.js`:
  `Scout auto-potion is opt-in and requires a heal item in stock` (default off,
  string `"true"` rejected, no stock -> off, stock -> on, string partner id
  matched).
- `tests/performance.test.js`:
  `the dashboard auto-potion override feeds automation while unset follows the
  game` verifies override on + game off -> modeled, override off + game on ->
  modeled, both off -> not modeled.
- `tests/session-navigation.test.js`:
  `dashboard auto-potion preference is validated and scoped per account`
  exercises the IPC validation and response.
- `Auto Switch XP runs Route Scout once per input change...` asserts the
  automation call passes `autoPotion: false` by default.
- `tests/electron-client.test.js` and `main.js` smoke assertion expect
  `automationOptionCount === 11`.
- `npm run test:ui` exercises the rendered dashboard and the new switch.

## 5. Combat simulation uses equipped moves

**Problem.** `buildPartnerMoveSet` always filtered the species learnset by
level, ignoring the partner's equipped moves. Route rankings and Auto Switch XP
could therefore compute different routes than the game would actually play.

**Change.** In `electron/scout/combat-sim.js`:

- `resolveEquippedMoves` picks the first **non-empty** list among
  `partner.attacks`, `partner.moves`, `partner.golpes`. This also falls through
  an empty `attacks: []` array.
- Equipped moves are matched by name (case-insensitive; supports `name`,
  `nome`, `move`, `id`, or a bare string) against the species `attacks`
  catalog, so power, type and cooldown still come from the catalog.
- An unmatched equipped object with `power > 0` is retained as-is (for
  game-injected moves).
- The species learnset is used only when the partner has no equipped list.
- `electron/auto-switch-xp.js` uses the same non-empty fallback in
  `resolveEquippedMoveList`, so the major signature watches the moves that the
  simulator actually uses.

**Regression coverage.** New `tests/combat-sim.test.js`:
`Combat simulation prefers the partner equipped moves over the species learnset`
(one equipped move wins over three learnset moves, custom move retained,
learnset fallback still works, empty `attacks` falls through to `moves` and
`golpes`). `tests/performance.test.js` also checks the signature fallback.

## 6. Auto Capture distinguishes socket acceptance from a confirmed throw

**Problem.** `socket.send` not throwing was treated as a completed throw.
The encounter was marked processed and the ball stayed reserved even if the
game ignored the packet. The 1500 ms pacing timer also dropped the in-flight id,
so a late `bola` event could no longer confirm the throw.

**Change.** In `electron/auto-capture.js`:

- Pending entries now store
  `{ identity, ballId, slot, sent, accepted, confirmedEarly }`.
- `markAutoCaptureThrowSent` only marks that the main process queued the packet.
- `reportAutoCaptureSendResult(state, id, true)` sets `accepted` but keeps the
  entry pending. `sent: false` resolves the throw as failed.
- Confirmation is gated on `accepted`:
  - `confirmAutoCaptureThrow` is the battle-event path. It refuses to settle a
    queued throw until the socket result arrives. A `bola`/`capturado` event that
    races ahead is stored in `confirmedEarly`.
  - `updateAutoCapturePlayer` checks `pending.accepted` before confirming an
    inventory decrease. A decrease that arrives before the socket result is also
    stored in `confirmedEarly`.
  - `resolveAutoCaptureThrow(..., true)` enforces the same guard, so no caller
    can mark an unaccepted write as processed.
- When the delayed `sent: true` result arrives, `confirmedEarly` is replayed:
  the throw settles once, the reservation stays released from the inventory
  delta, and the pacing slot advances. A `sent: false` result drops the early
  confirmation.
- `findAutoCaptureThrowBySlot` returns the queued throw so the early event can
  be recorded; settlement still goes through `confirmAutoCaptureThrow`.

In `electron/main.js`:

- `dispatchAutoCaptureThrows` allows only one in-flight request and waits for
  confirmation instead of marking the throw done.
- The 5 s `AUTO_CAPTURE_CONFIRM_TIMEOUT_MS` timer resolves the throw as failed
  (releasing the reservation) and retries the corpse.
- A rejected socket result clears the awaiting state and retries after 250 ms.
- Battle events accept both `bola` and `capturado`, by event slot when present,
  otherwise by the single in-flight request.
- An inventory confirmation or an early battle event clears the awaiting
  timer/state once the accepted result settles it; `clearAutoCaptureAwaiting`
  is shared by these paths.
- `reset`/`cancel` paths release any unresolved pending throw.

**Regression coverage.** `tests/auto-capture.test.js`:

- `an accepted socket write stays pending until the throw is confirmed`
  (accepted remains pending, slot lookup works, inventory confirmation resolves
  and keeps the reservation released).
- `an inventory decrease before socket acceptance is held until the socket accepts`
  proves the unaccepted throw is not processed, then settles only after the
  accepted result.
- `a battle event before socket acceptance is held until the socket accepts`
  covers the same ordering for `bola`/`capturado`.
- `a rejected socket write drops a confirmation that arrived early`.
- `a rejected socket write releases the reservation so the same corpse can retry`.
- Existing `inventory updates release reservations for balls the server consumed`
  remains green.

## 7. Auto Switch XP waits for state instead of resending

**Problem.** After `game:hunt-select`, a 1 s timer cleared `pendingSlug` and
reapplied the same hunt change. Three quick sends started the 60 s cooldown even
when the first send succeeded and the state packet was merely late.

**Change.** In `electron/main.js`:

- `AUTO_SWITCH_XP_CONFIRM_TIMEOUT_MS = 5000` for a lost `hunt-select-result`.
- `scheduleAutoSwitchXpConfirmationTimeout` only resends if
  `pendingRequestId` still matches the request; a late state/result clears it
  first.
- `handleAutoSwitchXpHuntSelectResult` is the dedicated
  `game:hunt-select-result` path:
  - `sent: true` keeps the pending slug, clears the lost-result timer and arms
    `scheduleAutoSwitchXpAcceptedTimeout`;
  - `sent: false` clears the request and schedules the normal 1 s retry.
- `AUTO_SWITCH_XP_ACCEPTED_TIMEOUT_MS = 15_000` is the recovery for an accepted
  packet that never changes the route (for example a server-side ignore):
  - if `player.huntSlug` already equals the target, the request is cleared
    without resending (the field zone can still catch up);
  - if the target changed, the stale request is dropped;
  - otherwise the pending request is cleared and `applyAutoSwitchXp` retries
    through the existing `AUTO_SWITCH_XP_MAX_ATTEMPTS` / 60 s cooldown, so a
    silent no-op cannot leave the switch pending forever.
- Arrival requires both `player.huntSlug` and `runtime.currentZone` to agree
  (or an empty zone); a Center/PvP state keeps waiting instead of resending.
- A missing trainer level returns `queued` before evaluation/send.

**Regression coverage.** `tests/performance.test.js`:

- `Auto Switch XP waits for the field zone to follow an accepted hunt change`.
- `Auto Switch XP keeps an accepted hunt result pending and retries only a rejection`
  (wrong request ignored, accepted stays pending and arms the accepted timeout,
  rejection clears and retries).
- `Auto Switch XP recovers when an accepted hunt switch never changes the route`
  runs the 15 s timer, verifies the retry when `huntSlug` is stale, and verifies
  no resend when `huntSlug` already matches.
- Existing bounded-retry test still verifies the attempt cap and cooldown.

## 8. Catalogs retry forever with a capped backoff

**Problem.** `ensureCatalogSynced` retried only three times (2 s, 4 s, 6 s).
If `assets/creatures.json` or `assets/items.json` was not ready, Route Scout
stayed in `catalog-loading` and Auto Restock in `missing-basic-revive` for the
rest of the page session.

**Change.** In `electron/game-preload.js`:

- `catalogRetryDelayMs` produces 2 s, 4 s, 8 s, then 30 s indefinitely.
- `ensureCatalogSynced` keeps scheduling while either catalog is missing, and
  resets the counter on success.
- `catalogRetryCount` is reset on a new `welcome`, on `DOMContentLoaded`, and on
  a main-process `game:request-catalog` request.
- The `game:request-catalog` IPC listener invokes the extractor immediately.

In `electron/main.js`, `requestCatalogExtraction(runtime)` sends
`game:request-catalog`. It is called when:

- a slot view starts/finishes loading while either catalog is empty;
- Scout returns `catalog-loading`;
- Auto Restock is waiting for the base item catalog, or reports
  `missing-basic-revive`.

`game:needs-catalog` keeps reporting the real missing state until the relevant
catalog is stored.

**Regression coverage.** `tests/item-catalog.test.js`:

- `catalog sync retries with a capped backoff until both catalogs are stored`
  asserts `[2000, 4000, 8000, 30000, 30000]` and that success stops scheduling.
- The Auto Restock tests now assert that `requestCatalogExtraction` is called
  for both the loading and the genuinely-missing-Revive paths (the latter on
  every attempt, so the view is prompted again).

`tests/performance.test.js`:

- `Scout asks the game view to re-extract a missing species catalog` verifies
  the `game:request-catalog` message sent by `prepareSlotScout`.

## 9. Pokémon ids are normalized by string

**Problem.** Party ids were numeric while `activeId` could be a string (or vice
versa). `summarizePokemon` compared with `===`, the state store keyed its map by
raw id, and removals could fail to delete the old row, producing duplicate
party rows and an empty active slot.

**Change.**

- `electron/main.js`:
  - `summarizePokemon`: `activeId != null && String(pk.id) === String(activeId)`.
  - `updatePokemonListRevision`: string `activeKey`, `pokemonById` keyed by
    `String(pokemon.id)`, `pokemonListActiveId` stored as a string.
  - `prepareSlotScout` active-partner fallback uses `String(p.id) === String(activeId)`.
- `electron/scout/state-store.js`:
  - `applyUpdate` normalizes `activeId` to `String(...)`.
  - `buildPartyMap` keys every member by `String(member.id)`.
  - Delta updates and removals use `String(id)`.
  - Member payloads keep their original id, as packets may need a number.

**Regression coverage.**

- `tests/state-store.test.js`:
  `player state store keys party ids by string across full snapshots and deltas`
  (numeric full party, string update, string removal, string activeId).
- `tests/session-navigation.test.js`:
  `numeric party ids and a string activeId stay matched in the dashboard list`
  (real main-process packet handling, removal by `"15"`, active row selection).

## 10. Auto Redeem Pass does not resend an in-flight claim

**Problem.** The 60 s retry timer cleared `pending` if the pass state had not
arrived yet, then emitted another `passe.resgatar`. A slow server could receive
two claims, or reject the second and leave the client retrying.

**Change.** In `electron/main.js`:

- `AUTO_BATTLE_PASS_CONFIRM_TIMEOUT_MS = 5 * 60_000` replaces the 60 s failure
  retry for an accepted claim. The unused `AUTO_BATTLE_PASS_RETRY_MS` constant
  was removed.
- `scheduleAutoBattlePassConfirmationTimeout` only clears the pending claim if
  it is still the same `requestId`, logs the pending day and track, and retries
  once after 2 s.
- `scheduleAutoBattlePassRetry` only re-applies the planner; it no longer
  force-fails a pending claim.
- `applyAutoBattlePass` re-arms a missing timer when `pending.sent` is true, so
  a restart/re-entry does not leave a claim without a timeout.
- A rejected socket result still clears the pending claim and retries after
  2 s (existing `handleAutomationPacketResult` path).

**Regression coverage.** `tests/performance.test.js`:
`Auto Redeem Pass waits minutes for an accepted claim and retries only a lost
result` verifies the 5-minute timer, that the claim stays pending, the
`day 321 free` warning, and the 2 s retry after the confirmation timeout.
Existing `Auto Redeem Pass stops re-arming its poll timer on every state packet`
remains green.

## 11. Farm mute overrides persist in `client-config.json`

**Problem.** `muted` was derived only from `muteFarmsByDefault` at startup;
`toggle-mute` changed only the in-memory flag, so it was lost on restart.

**Change.**

- `electron/config-store.js`:
  - new `mutedBySlot: {}` default;
  - `normalizeClientConfig` keeps only boolean entries for the four known slots.
- `electron/main.js`:
  - `createInitialSlotRuntime` uses the saved boolean when present, otherwise
    `muteFarmsByDefault` for farms and `false` for Main.
  - The `toggle-mute` action writes
    `{ mutedBySlot: { ...saved.mutedBySlot, [slotId]: runtime.muted } }`
    through `configStore.update`.
  - `syncSlotMuteDefaults(config)` updates only slots without an explicit
    override and applies the audio mute immediately.
  - `client:save-config` and `client:reset-config` call
    `syncSlotMuteDefaults` with the new configuration.

**Regression coverage.** `tests/session-navigation.test.js`:
`farm mute overrides persist and survive changes to the mute-farms default`
verifies file persistence, that changing `muteFarmsByDefault` does not override
explicit slots, that untouched farms follow the new default, and that a config
reset clears overrides and reapplies defaults.

## 12. macOS second launch recreates the dashboard

**Problem.** On macOS the app stays running after the window closes, but
`second-instance` only called `showDashboardWindow`, which returns when
`mainWindow` is null.

**Change.** In `electron/main.js`, the `second-instance` listener now:

- returns if the app is not ready;
- calls `createMainWindow()` when `mainWindow` is missing or destroyed;
- otherwise calls `showDashboardWindow()` as before.

**Regression coverage.** `tests/session-navigation.test.js`:
`a second launch recreates the dashboard after the macOS window was closed`
destroys the existing window, emits `second-instance`, and verifies a new window
loads `electron/ui/index.html`.

---

## Smaller issues

### S1. Spawn-wave estimate is committed once per window

Covered by Fix 2: after a successful commit, `recordFieldTick` resets
`enteredAt`, `burstHistory`, `pendingBurst`, and `lastSpawnAt`, so the same
burst list is not re-sorted and re-written on every packet after 10 minutes.
Test: `field telemetry starts a new wave window after a successful commit`.

### S2. Extra-spawn cache compares the bounty signature

`computeSlotExtraSpawns` now builds `bountySignature` and `unlockedSlots` before
the cache-hit check and compares both, in addition to the existing zone, cycle
date, and automation identity checks. In-place `estado` mutations now invalidate
the cache without walking the spawns again.
Tests: `main-process caches bounty extra-spawn calculations until zone or bounty
state changes` and `bounty cache detects in-place automation mutations while
reusing the spawn walk`.

### S3. Restock follow-up timer belongs to the slot

`runtime.autoRestock.followUpTimer` now owns the 300 ms re-plan callback.
`clearAutoRestockTimer` clears it alongside `retryTimer`, so hibernate/reset
cannot run a stale callback against a replaced session.
Test: `Auto Restock owns and clears its follow-up timer`.

### S4. Auto Capture wrong-game response matches other automations

`client:set-auto-capture` now returns `{ status: 'wrong-game', enabled: false }`
and does not set `runtime.autoCapture.enabled`.
Test: `Auto Capture reports the wrong game with an explicit disabled flag`.

### S5. ETA formatting is localizable

`formatTtk` and `formatEtaFromPerHour` in `electron/ui/app.js` now use `t()`.
New keys exist with identical names in `en`, `es`, and `pt-BR`:
`time.underOneSecond`, `time.seconds`, `time.minutesSeconds`,
`time.minutesShort`, `time.hoursShort`, `time.daysShort`.
Test: `time-to-kill and ETA labels are resolved through the locale bundle`
asserts the exact `time.*` key and interpolation values for seconds, minutes,
hours and days. The key parity test and the browser/Electron UI smoke tests
cover the rendered strings.

### S6. Ultra toggle cannot double-click in one policy

`setUltra` in `electron/profile-performance-policy.js` now issues at most one
click per 250 ms attempt: after a click it waits, checks whether the stored
value caught up, and only then schedules another attempt. The policy revision
guard is still checked inside the delayed callback.
Test: `an asynchronous Ultra click is not repeated once the stored value catches up`.

---

## Files changed

Production code:

- `electron/auto-capture.js`
- `electron/auto-switch-xp.js`
- `electron/config-store.js`
- `electron/game-preload.js`
- `electron/main.js`
- `electron/profile-performance-policy.js`
- `electron/scout/combat-sim.js`
- `electron/scout/field-telemetry.js`
- `electron/scout/route-evaluator.js`
- `electron/scout/state-store.js`
- `electron/session-summary.js`
- `electron/shell-preload.js`
- `electron/ui/app.js`
- `electron/ui/index.html`
- `electron/ui/locales/en.json`, `es.json`, `pt-BR.json`
- `field-station/preview-client.js`

Tests:

- `tests/auto-capture.test.js`
- `tests/combat-sim.test.js` (new)
- `tests/electron-client.test.js`
- `tests/item-catalog.test.js`
- `tests/main-hot-path-cache.test.js`
- `tests/performance.test.js`
- `tests/profile-performance-policy.test.js`
- `tests/route-scout.test.js`
- `tests/session-navigation.test.js`
- `tests/session-summary.test.js`
- `tests/state-store.test.js`

Documentation:

- `review.md` (this file)

## Verification commands

```text
npm test
# tests 165 / pass 165 / fail 0

npm run test:ui
# PASS  Browser preview, controls, translations, responsive layout and original artwork
# PASS  Visible Field Station dashboard with the production Electron bridge, Scout and automation
```

## Notes and deliberate choices

- **Auto-potion is opt-in and conservative by design.** The dashboard switch
  forces the optimistic model on for both Route Scout and automation, but only
  when the player's inventory contains a heal item. When the switch is off,
  automation follows the game's own `automation.autoPotion` flag; the drawer does
  not model potions unless the switch is on. If the item catalog has not arrived
  yet, the model stays off for that evaluation rather than inflating route safety.
- **Socket acceptance is checked before a throw is settled.** Auto Capture keeps
  a thrown ball pending for up to 5 s. A battle event or the inventory decrement
  is held in `confirmedEarly` if it races ahead of the socket result, and only
  settles the throw after `sent: true`; a rejected write drops it. Otherwise the
  reservation is released and the corpse is retried.
- **Auto Switch XP waits for the route to change.** A `sent: true` result keeps
  the request pending and arms a 15 s accepted-but-no-effect timeout. If
  `huntSlug` still does not match, the request is cleared and retried through the
  normal 3-attempt/60 s cooldown; an already-matching hunt is cleared without a
  resend. A missing `sent` result is still recovered after 5 s.
- **Auto Redeem Pass now waits up to 5 minutes.** This is intentionally much
  longer than the old 60 s retry; the delay exists only to recover from a lost
  confirmation, and the log includes day and track if it happens.
- **Config reset clears mute overrides.** Explicit `mutedBySlot` entries are
  discarded by `client:reset-config` (as with every other client setting) and
  the defaults are reapplied via `syncSlotMuteDefaults`.
- **`bugfix.md` was treated as read-only input** and remains untracked.
- **No commit was created.** All changes are in the working tree.
