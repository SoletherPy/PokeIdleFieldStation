# Data and Privacy

## Where data is stored

| Platform | Path |
| --- | --- |
| Windows | `%APPDATA%\PokeIdleFarmManager\` |
| macOS | `~/Library/Application Support/PokeIdleFarmManager/` |
| Linux | `~/.config/PokeIdleFarmManager/` or `$XDG_CONFIG_HOME/PokeIdleFarmManager/` |

The folder can contain settings, four Chromium storage partitions, stream state/history, logs, cache, and update state.

## Account isolation

Each account partition has separate cookies and browser storage. Field Station does not share credentials between Main and Farms 1–3.

Do not move, zip, copy, or upload a partition folder as support evidence. It can contain browser login information.

## What is local

- User preferences
- Display names
- Partition browser data
- Automation preferences
- Route Scout and Stream Farm state
- Stream point-history data
- Crash and resource-monitor data
- Logs

No management server is provided for remote administration.

## What is not collected by the app

Field Station does not promise to collect or transmit user data to SoletherPy. Network activity can still occur when a game or platform session loads, an update check runs, or Stream Farm accesses Twitch/Kick.

## Log safety

The built-in logger is designed to:

- omit passwords and cookies;
- remove URL query strings;
- keep account and platform operational events useful for troubleshooting.

Still review logs before sharing them. Account names, local paths, and platform details can be personal.

## Reset behavior

| Action | Data affected |
| --- | --- |
| Reset settings | Restores client preferences; login partitions are not intentionally deleted |
| Clear partition HTTP cache | Clears cache for that account partition; does not deliberately remove saved logins |
| Clear all caches | Clears HTTP/media/cache surfaces available to the client |
| Remove application data folder | Can delete settings, sessions, stream state, and logins |

Back up only non-sensitive data. There is no account-recovery feature for credentials stored in a deleted partition.
