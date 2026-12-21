# Stream Farm

![Full Stream Farm view](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

Stream Farm watches official PokeIdle Twitch and Kick partner channels and uses account channel points for the in-game XP, Capture, and Shiny bonuses you choose.

> ⚠️ Twitch and Kick automation can be detected or restricted under platform terms. Browser mode and Lite mode are used at the user's own risk.

## Before enabling

1. Use PokeIdle to link the account with Twitch or Kick.
2. Opening the linked game view carries that account partition's session into Stream Farm.
3. Enable Twitch or Kick in **Stream Farm** or in **Automation**.
4. Use **Show stream** if the platform reports **Signed out** and complete sign-in.
5. Return to Stream Farm and wait for live partner discovery.

Credentials remain in the account's isolated browser partition.

## Live channel selection

Stream Farm follows PokeIdle's official live partner-channel list.

- A player opens when a listed channel goes live.
- Offline channels are removed or replaced.
- Preferred channels and larger balances are prioritized when the limit is reached.
- New players open in batches of up to three.
- A live HLS player or Live badge is required before it is counted as **Watching**.
- A stale or offline channel is rested before replacement.

The Twitch/Kick live page is never your own channel. Channel limits are enforced per account and platform.

## Browser mode

Browser mode keeps a full muted hidden player open for each watched stream:

- full Chromium renderer per stream;
- typical memory: approximately 180–380 MB per stream;
- smallest rendition/160p quality guard;
- compact `960×540` viewport;
- muted playback and frame throttling;
- third-party ads and trackers blocked;
- Twitch bonus chest collection where available;
- safe dismissal of in-page cookie banners, mature-content gates, and onboarding modals.

Use **Show stream** to temporarily bring a stream player into the main window for sign-in or inspection.

## Lite mode

Lite mode is the default for both Twitch and Kick.

Instead of opening one browser renderer per stream, Lite mode uses one lightweight same-origin worker per active account and platform to:

- verify live status;
- send watch-time heartbeats;
- track balances;
- surface points-earned and bonus-chest availability;
- open a temporary redemption page only when needed.

Typical standalone worker private RAM is about 22 MB, with less than 1 MB per additional channel. One temporary full channel page is limited to approximately 45 seconds and at most one per account at a time.

Lite mode:

- defaults to a per-account/per-platform concurrent-channel cap of 2;
- supports a configurable cap;
- falls back to Browser mode for the session after anti-bot challenges or repeated worker crashes;
- falls back after 25 minutes without point accrual across live channels;
- never sends credentials outside the account browser origin context.

Use the manual **Browser / Lite** mode control to switch a platform immediately.

## Twitch

Lite mode uses Twitch web GraphQL and minute-watched heartbeats. Browser mode rewrites the HLS master playlist and checks the Twitch player for live status.

Supported behavior includes:

- integrity-gated bonus-chest claims;
- safe dismissal of cookie banners, mature-content gates, and onboarding modals;
- unrecoverable security-challenge detection with retry backoff;
- balance tracking;
- reward redemption plans;
- count and not-counted status;
- signed-out detection.

## Kick

Lite mode verifies live status with Kick channel APIs and maintains dedicated viewer watch-time presence. Browser mode handles reward panels and safe in-page overlay dismissal.

Kick's transient reward windows can open at a desktop-oriented viewport and are checked for foreground visibility so unrelated popups are not treated as reward controls.

## Popup and overlay recovery

Automated Stream Farm and transient redemption windows deny child browser popups (`window.open`) by design.

- **Safe in-page overlays**: cookie consent banners, mature-content/age gates, and onboarding or welcome modals are dismissed automatically without aborting channel-points readiness or interfering with Twitch bonus-chest collection.
- **Unrecoverable blockers**: genuine security challenges (such as Cloudflare Turnstile or CAPTCHA prompts), two-factor checks, and login gates are never auto-dismissed. Field Station reports them in Stream Farm status and the Activity Log, sends a desktop notification when enabled, and applies exponential retry backoff (from 5 minutes up to 1 hour) instead of repeatedly opening redemption windows. Use **Show stream** to complete the check manually; once resolved, the blocker state clears automatically.

## Redemption settings

For each account and platform, configure:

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
- Lite or Browser mode;
- farm-wide memory use;
- an activity log.
