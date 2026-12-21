# Route Scout

![Full Route Scout view](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-route-scout.png)

Route Scout is a passive planning tool. It evaluates routes using the active account's live game state and compares XP, Gold, Shiny, and Shard outcomes.

## Open Route Scout

- Click **Route Scout** in the top bar.
- Click the compass control on an account card.
- Lock the selected account if you want Route Scout to ignore later account-tab changes.

The dockable panel can be resized or widened. `Close Route Scout` returns to the workspace.

## Partner Pokémon

Choose the partner Pokémon to model. Scout reads team statistics and can account for:

- level;
- HP, Attack, Defense, Special Attack, Special Defense, and Speed;
- route difficulty;
- active potions and healing stock;
- route accessibility;
- combat defeat estimates.

## Route categories

| Category | Purpose |
| --- | --- |
| XP | Rank routes by estimated active-Pokémon XP per hour. |
| Gold | Rank routes by estimated gold yield. |
| Shiny | Rank routes by encounter opportunities and expected shiny rate. |
| Shards | Rank routes by shard yield where data is available. |
| Bounties | Compare routes and live Bounty Board opportunities. |

The Shards tab is disabled when the current data set has no available result.

## Filters

- **Accessible routes only** — hide routes the selected team cannot reach or defeat.
- **All / Kanto / Johto** — filter by region.
- Ranked rows show reward rate, clears per hour, clear time, and route metadata.

## Bounty Board

The **Bounties** view compares route candidates against active bounty objectives. Route and bounty data are evaluated locally from the client's telemetry and catalog data.

## Automatic refresh

Route Scout refreshes as relevant game state changes, especially:

- partner Pokémon;
- team;
- route and scene state;
- effective auto-potion setting;
- potion and healing stock;
- automation configuration.
