# Account Setup

## Isolation model

Field Station starts four independent account slots:

- **Main** — primary account
- **Farm 1**
- **Farm 2**
- **Farm 3**

Each slot uses its own persistent Chromium partition. Cookies, browser storage, game logins, and Twitch/Kick linked-browser state remain separate. The same Chromium process may share engine resources, but account storage is isolated.

## First sign-in

1. Open **Dashboard**.
2. Use **Start** on Main or open the Main tab.
3. Complete PokeIdle sign-in in the game view.
4. Repeat separately for Farm 1–3.
5. Confirm that each card reports the expected session state.

The default official game URL is `https://pokeidle.io/app`. It can be changed in **Settings → Official Game URL**. Changing it reloads currently active game tabs.

## Persistent logins

Account partitions survive normal restarts and hibernation. Keep the application data folder; do not remove it while changing accounts.

- **Hibernation** unloads a renderer but preserves the login partition on disk.
- **Reload Session** creates a fresh view using the existing partition.
- **Reset settings** does not delete account partitions.
- Clearing HTTP cache does not deliberately remove saved logins.

## Linking Twitch or Kick

1. Link Twitch or Kick inside PokeIdle from the account's game view.
2. A Twitch/Kick login can carry into the Stream Farm's hidden browser for that account partition.
3. Open **Stream Farm** and enable the platform.
4. If Stream Farm says **Signed out**, choose **Show stream**, complete sign-in, and leave the player to reload.

Do not sign one account into Twitch and expect the login to appear in another account. Twitch/Kick automation is partition-specific.

## Account display names

Open **Settings → Account Display Names** to rename the labels shown in tabs, cards, selectors, and grid controls. The names are display labels only; they do not change the underlying account or partition.

## Security guidance

- Never paste credentials into issues or support messages.
- Never send `%APPDATA%`, browser partition folders, cookies, `stream-farm-state.json`, or logs containing personal data to another person.
- The built-in report log is intended to omit passwords and cookies, and logs URLs without query strings.
- [Security policy](https://github.com/SoletherPy/PokeIdleFieldStation/blob/main/SECURITY.md)
