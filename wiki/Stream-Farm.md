# Stream Farm

![Full Stream Farm view](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

Stream Farm watches official PokeIdle Twitch and Kick partner channels and uses account channel points for the in-game XP, Capture, and Shiny bonuses you choose.

> Twitch and Kick may detect, stop counting or restrict automation. Use Stream Farm at your own risk.

## Start watching

1. Link Twitch or Kick in PokeIdle for the intended account.
2. Start the account and enable its platform in **Stream Farm** or **Automation**.
3. For **Signed out** or a verification request, choose **Sign in** and complete the check. **Check account** opens the viewer for a routine inspection. Returning to Stream Farm closes the viewer and refreshes only that watcher.
4. Check **Earning points** for confirmed accrual. **Watching** alone means the worker is following a channel. Open **Channels and rewards** for individual rates, balances and counted status.

## Channel selection and memory

Lite uses one lightweight worker per active account and platform. Existing Browser preferences migrate automatically. Login partitions, points history, channel limits, reserves and bonus priorities stay in place.

Field Station follows official live partners, skips the linked account's own channel, rotates offline channels and considers preferred channels and balances. The farm-wide limit defaults to 12, shared in rounds across accounts and platforms. The lower of **Channels at once** and **Lite concurrency cap** applies within each platform. The Lite cap defaults to two. Zero removes that individual limit.

Lite collects Twitch chests and tracks Twitch and Kick balances. When a claim or redemption needs a full channel page, a temporary page opens for up to 45 seconds. Each account has at most one such page at a time. Resource Monitor separates Lite workers, rewards pages and interactive viewers.

## Pauses and recovery

- For platform verification, use **Sign in** on the affected account. Complete security checks yourself and return to Stream Farm. Credentials stay in the account's partition.
- After repeated worker crashes or 25 minutes with no accrual on qualifying live channels, the watcher pauses. Check the activity log and choose **Retry** when ready.
- If a reward page reports a blocking prompt, review it in the account viewer. Existing cooldowns and submitted redemptions remain in effect. A retry cannot submit the same pending redemption again.
- Hibernating the account stops its workers and cancels temporary reward jobs.

## Redemption settings

Open **Channels and rewards** under the platform you want to configure.

- **Auto Redeem** on/off;
- **Bonus priority**: XP, Capture, or Shiny;
- **Keep active** or **Stack hours**;
- maximum stack hours;
- a points reserve;
- whether to save points for the largest bonus;
- channel/watch limits;
- manual **Redeem now**;
- Lite concurrent-channel cap.

Redemption success is confirmed from the game bonus event/timer or updated balance. Failures receive cooldowns from 5 minutes up to one hour.

## Metrics

Stream Farm reports:

- points earned;
- bonus chests;
- watch time;
- redemptions;
- active bonus timers;
- per-channel points and point rate;
- `Counted` / `Not counted` status;
- farm-wide memory use;
- an activity log.
