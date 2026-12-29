# Automation

![Full Automation page](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-automation.png)

All gameplay automation is configured **per account**. Select the account at the top before changing a toggle.

## Gameplay

### Auto Capture

Throws an available Poké Ball at downed wild Pokémon. The implementation keeps up to eight throws in flight with short 60 ms spacing to keep up with fast AoE clears, detects quick same-slot respawns, retries unconfirmed or still-downed bodies promptly, and stops guessing when inventory updates are ambiguous.

The Dashboard Captures metric reports thrown coverage: the number of downed bodies already attempted out of detected bodies.

### Follow best XP farming route

Selects the best accessible and defeatable XP route for the active Pokémon and retries if combat temporarily blocks switching.

The Route Scout's model also respects:

- active account team and partner Pokémon;
- route accessibility and combat estimates;
- effective auto-potion and healing item stock;
- active scenes and in-game restrictions.

### Pokédex Chase

Pokédex Chase targets **species missing from this week's Weekly Top Catch**. A species you caught last week is eligible again. Set how many distinct species to add during this run and choose **Kills/hour**, **XP/hour** or **Gold/hour** under **Catch First**. The panel shows your progress and the weekly total separately. With 211 species already recorded and a goal of 5, your run finishes at 216.

**Save goal** updates the selected account's target and priority. A stopped hunt stays off. Use **Run Pokédex Chase** to start with the values in the form. While you edit, the progress line shows the current goal. Switching accounts keeps each draft for that connection. **Stop Pokédex Chase** stops the current run even if the draft is incomplete.

Chase saves the week, starting route and initial weekly count for each account. It checks the full list on start and reconnect, then follows new weekly catches as they happen. While the list is incomplete, Chase waits before moving or throwing. Both normal and Smart Mode use the same list. Route Scout ranks unlocked routes where your partner can defeat the targets.

The week starts on **Sunday at 00:00 Brasília time (03:00 UTC)**. An unfinished run resets its progress and checks the new list, keeping the goal and original return route. If the goal was already reached, Chase finishes returning home. A completed run stays off. On upgrade, an active run with a lifetime count keeps its return route and starts counting from the current weekly total.

Chase uses Auto Capture's existing ball preferences and timing. It can try several fallen bodies of the same species at once and limits distinct targets to the remaining quota. After a successful catch, it waits for Weekly Top Catch to confirm that species. A missed throw leaves the species eligible for later encounters.

Chase stays on a route until its eligible targets are caught, the priority changes, or the route stalls. Scout refreshes and trainer level-ups alone do not interrupt a hunt. After ten minutes without a target attempt, Chase tries another route. Continued attempts can extend that window to thirty minutes. Chase respects travel and combat locks, waits for healing, pauses in protected areas and handles late arrivals in Economy mode. Three failed transitions put a route on a one-minute cooldown.

When the goal is reached or no weekly targets remain in unlocked routes, Chase returns to your starting route even if you just ran out of Poké Balls. It waits for the game to confirm arrival, then disables itself and restores Auto Capture and Auto Switch XP. A manual route change pauses Chase. Toggle Chase off and on to start a new run.

#### Smart Mode

Turn on **Smart Mode** under **Automation → Pokédex Chase** for the selected account. It starts off. You can switch it on or off during a run without losing progress or the return route. The panel shows the current boost, ranking and capture stage while hunting.

| Active boosts | How Chase picks the next route |
| --- | --- |
| Trainer XP, Pokémon XP, or both XP boosts | Easiest remaining stage first, then highest XP/hour within that stage |
| Shiny only | Easiest remaining stage first, then highest kills/hour within that stage |
| Shiny and either XP boost | Easiest remaining stage first, then saved **Catch First** within that stage |
| Neither XP nor Shiny | Easiest remaining stage first, then saved **Catch First** within that stage |

The easiest group is the first of a three-stage chain. Next come middle evolutions and the first of a two-stage chain. Final evolutions and species that never evolve come last. For a four-stage chain, the game also provides a third stage before the final evolution. On a mixed route, Chase targets only the current group, then checks all eligible routes again before moving to a harder group.

For example, if Cyndaquil, Quilava and Typhlosion are all available and missing from Weekly Top Catch, Chase targets them in that order even if Typhlosion gives the most kills per hour. Turn off Smart Mode to rank all stages together by **Catch First**.

**During a Shiny boost, Smart Mode uses Outland only when no other eligible route is available.** This also applies when XP is active. Outland has no Shiny rolls, so Chase prefers any available route outside Outland with a missing weekly species before comparing stages and hourly rates. If another route becomes available during an Outland hunt, Chase stops throwing there and moves when travel allows. A completed run returns to its starting route even if that route is in Outland.

Chase reads the game's active timers, including Weekly Top Catch rewards. Paused and expired boosts do not count. A change during travel takes effect after arrival. Smart Mode leaves your saved **Catch First**, Auto Capture ball preferences and throw timing unchanged.

### Market sniping

![Market quotes, order book and rules](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-market.png)

Market has its own **Market** entry in the sidebar and Command Palette. Select an account at the top to browse its catalog pairs by item name or numeric market item ID quoted in **Gold** or **Gems**.

Reopening Market restores your search, currency, selected item, chart and scroll position for that account. The catalog and up to 20 recently viewed order books stay in memory during the session. A green indicator marks a recent book. Amber shows its age while the client waits to refresh it. If a refresh fails, the last book stays visible with a retry button. Use the arrow keys, Page Up, Page Down, Home or End to navigate the list and Enter to open a pair.

The selected book becomes eligible for refresh after 5 seconds and the catalog prices after 30 seconds. Requests share a cooldown with rule scans, so actual updates can take longer. Leaving Market or hiding the window stops new preview requests. Enabled rules keep scanning separately and require fresh listing data for purchases. The quote cache is cleared when the game session ends.

The trading view is **read-only** while browsing: each pair displays its best ASK, session range, 7-day average (when supplied by the game), total book depth, an interactive **Price** / **Depth** chart (with 7-day average and your max-price limit overlay), and the ascending **ASK** order book with unit quantities, held units, and cumulative depth. Clicking an ASK row or depth bar only fills the **Max unit price** input; browsing, searching, switching pairs or currencies, and retrying quotes never authorize a purchase.

To automate purchases for the selected account, enter an inclusive **Max unit price** and **Total quantity**, then choose **Save rule**. Purchases require both **RMT autobuy** and the individual rule to be on. Each item and currency pair has one rule with its own switch and progress counter. If autobuy is already on, a new rule stays off until you enable it in **Saved rules**.

The target includes units already bought. If you have bought three units and change the target to five, the rule can buy two more. Setting the target to three stops the rule. Editing a completed rule keeps its purchase count. Switching the completed rule back on starts a fresh order. If a purchase or pause changes your rules while you save, check the updated progress before trying again.

**Autobuy spends in-game currency.** Each qualifying open listing buys up to the rule's remaining quantity (capped by listing stock and your available balance, up to 9,999 units per order) with price and currency locked, then automatically disables the rule once the target quantity is filled. Gold uses `gold` and player `gold`; Gems use wire currency `orb` and player `orbs`. Seller commissions are deducted from the seller and do not increase buyer cost. The client checks at most one enabled rule or preview refresh every five seconds per account (sharing polling fairly between preview quotes and rule scans), enforces a 15-second cooldown per rule after dispatch, allows only one outstanding purchase per slot, and durably records each submitted listing ID before dispatch.

Each ASK may combine several listings. At the lowest eligible price, autobuy prefers the listing with the most units. For a target of six, two offers of one and six at the same price can fill the order in one request. If the stock is split across smaller listings, the rule saves each confirmed purchase and checks fresh listings for the remainder after its cooldown.

Recent activity shows the requested and confirmed quantities. A matching purchase receipt or winning draw can confirm a purchase before the wallet refreshes. The client reserves that cost until the balance updates. When the receipt omits the listing ID, the client checks delivery of the requested item or a matching charge. With no receipt, it requires both delivery and the exact charge. Verification requests and unresolved purchases stop autobuy across restarts. Check your in-game purchase history and adjust any uncounted quantity before re-enabling it.

Both Market sniping and Pokédex Chase start off by default. Per-account settings, rule fill counts, Chase run state, and submitted listing IDs are stored in `client-config.json` and survive a settings reset. Legacy reserve-based market rules and repeat-catch Chase configs are safely disabled on upgrade. Turn automation off before signing a different game account into the same slot.

## Restocking

### Refill Potions

Keeps one potion sized for the first occupied party slot and configures PokeIdle's in-game auto-potion threshold to 20% HP.

### Refill Poké Balls

Maintains approximately an hour of balls based on detected defeats per hour while reserving funds for potions.

### Refill Revives

The client always maintains at least one basic Revive for an active account by buying one if stock is empty, even if this option is not enabled. Enabling the setting adds automatic Revive use/restock configuration.

Restock funding priority is generally potions, then Revives, then Poké Balls. If gold is insufficient, the restock plan can leave an item unchanged instead of replacing it with a poorly funded choice.

## Rewards

### Auto Redeem Pass

Claims today's free Battle Pass reward and the premium reward while a paid pass is active.

## Stream platforms

The Automation page includes platform switches for Twitch and Kick. Platform-specific options, balances, redemptions, and live status are configured on **Stream Farm**.

## Automation safety

- Automation runs only for active account sessions.
- Settings are saved locally and not copied between account partitions.
- Remote game or platform changes can invalidate a plan.
- Stop a setting immediately by disabling it on its account.
- Stream Farm and Twitch/Kick automation are third-party automation and may be detected or restricted.
