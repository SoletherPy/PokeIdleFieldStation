# Automation

![Pagina Automation completa](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-automation.png)

All gameplay automation is configured **per account**. Select the account at the top before changing a toggle.

## Gameplay

### Auto Capture

Throws an available Poké Ball at downed wild Pokémon. The implementation can handle several bodies concurrently, prioritizes matching high-value situations, retries unconfirmed bodies, and stops guessing when inventory updates are ambiguous.

The Dashboard Captures metric reports thrown coverage: the number of downed bodies already attempted out of detected bodies.

### Follow best XP farming route

Selects the best accessible and defeatable XP route for the active Pokémon and retries if combat temporarily blocks switching.

The Route Scout's model also respects:

- active account team and partner Pokémon;
- route accessibility and combat estimates;
- effective auto-potion and healing item stock;
- active scenes and in-game restrictions.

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

### Auto Vote

This control is reserved for voting rewards and is currently marked **Coming soon**.

## Stream platforms

The Automation page includes platform switches for Twitch and Kick. Platform-specific options, balances, redemptions, and live status are configured on **Stream Farm**.

## Automation safety

- Automation runs only for active account sessions.
- Settings are saved locally and not copied between account partitions.
- Remote game or platform changes can invalidate a plan.
- Stop a setting immediately by disabling it on its account.
- Stream Farm and Twitch/Kick automation are third-party automation and may be detected or restricted.
