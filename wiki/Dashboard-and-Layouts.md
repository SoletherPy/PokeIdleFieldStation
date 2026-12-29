# Dashboard and Layouts

## Dashboard

![Full Dashboard view](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-dashboard.png)

The dashboard combines session controls and live information:

- **Active sessions** — how many of four renderers are currently running.
- **Client memory** — shared and session renderer memory with an optional live sparkline.
- **Performance profile** — the selected profile and Grid FPS cap.
- **Account roster** — status, memory, stream state, open/start/reload/mute/Route Scout actions.
- **Start all sessions** — starts Main and all three farms.
- **Hibernate farms** — unloads idle farm renderers while keeping logins on disk.

On each connected account, **Trainer XP** appears above **Pokémon XP**. Each percentage tracks the current level. Hover over a bar for its exact values. A bar disappears if that reading is missing and returns when the game supplies it. A new level can start at 0%.

**Waiting for game data** means the game page is open but Field Station is waiting for a fresh reading. An exclamation mark beside **Stream Farm** means a platform needs attention, even if another channel is earning points. Hover over the entry for the account and platform, or open it to find the affected row.

## Account tabs

The sidebar opens Dashboard, Grid, Automation, Market, Stream Farm, Settings and the four account tabs. At compact widths, use Tab to reveal the name of each destination. Check the account name on the quick controls before acting in Grid.

Opening an account simply changes the active shell view. Its partition remains persistent.

## Grid layouts

![Full 2×2 grid view](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-grid.png)

| Layout | Behavior |
| --- | --- |
| `2×2` | Displays Main and Farms 1–3 in four panes. |
| `Focus` | One selected account receives the main pane and the rest form a strip or compact view. |
| `1×2` | Places two selected account panes side by side. |

Choose the layout in the Grid toolbar. Select the large account in **Focus** or the two accounts in **1×2**. Each pane can be opened in a full tab, started or hibernated without changing the other panes.

## Instant navigation

Native game views are retained instead of recreated whenever possible. Account switching and layout changes should be fast and do not sign out unless the underlying session reloads or crashes.

## Command Palette

Press `Ctrl+K` on Windows/Linux or `Cmd+K` on macOS to open searchable commands. It can jump to pages, start or hibernate sessions, switch layouts/themes, open monitoring tools, or trigger supported actions.

## Reload and crash recovery

- **Reload Session** immediately reloads an account.
- A crashed or disconnected view is retried with backoff.
- Automatic reload attempts stop after 3 crashes in 10 minutes.
- Connection errors may retry with a backoff up to 5 minutes.

Use **Open data folder** from Settings to find logs if recovery fails.
