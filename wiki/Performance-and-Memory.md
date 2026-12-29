# Performance and Memory

## Performance profiles

Open **Settings → Memory & Frame Rate** to choose a profile.

| Profile | Focused behavior | Grid/Farm cap | Hidden-slot trim |
| --- | --- | --- | --- |
| Performance | No focused FPS cap | 30 FPS grid default | Light, 60-second trim delay |
| Balanced | 5 FPS when unfocused | 15 FPS grid default | 20-second critical-pressure trim |
| Ultra Eco | 1 FPS when unfocused | 5 FPS grid default | 5-second critical-pressure trim |

The profile updates the recommended FPS and trim policy. Individual FPS selectors remain available where supported.

## Hibernation

Hibernation unloads a slot's renderer and leaves its persistent login partition on disk.

- Use **Hibernate** on an idle account card.
- Use **Hibernate farms** to unload Farm 1–3.
- Hibernated slots report `0 MB` session memory.
- Start a hibernated slot again to reconnect the saved session.

## Hidden-slot trimming

Field Station detaches hidden native views and applies a short idle pipeline:

- hidden views stop being children of the native window;
- CSS and image animation can be paused;
- Chromium cache is cleared when the trim delay expires;
- critical-pressure memory notification can free more renderer memory;

The goal is lower hidden-slot RAM without disconnecting normal account storage or stopping visible game sessions.

## Resource Monitor

![Resource Monitor](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-resource-monitor.png)

Open **Resource Monitor** from the Dashboard or Settings.

It provides:

- process-by-process private, working, and CPU measurements;
- partition disk/cache usage;
- live client RAM history;
- **Trim RAM now**;
- **Clear all caches**.

Some resource values vary by operating system and Chromium process behavior.

## RAM Guard

Enable RAM Guard in Settings, set a total-RAM threshold, and select an action:

| Action | Result |
| --- | --- |
| Notify only | Sends an in-app/desktop alert |
| Trim renderer memory | Requests a memory trim |
| Hibernate Farm 1–3 | Stops hidden farm renderers |

RAM Guard includes a cooldown so an action is not repeated continuously.

## Anti-OOM Watchdog

The watchdog is opt-in and defaults off.

It monitors hidden slots that are not currently attached. A slot can be soft-reloaded only after several consecutive high-RAM checks. It skips slots with:

- open authentication popups;
- non-game URLs;
- a recent reload cooldown;
- an already reached daily reload cap.

The watchdog uses at least 60 minutes between reload checks for an account and never applies to the intentionally visible Main stage.

## Hardware acceleration

Hardware acceleration is enabled by default and requires a restart after changing. Disable it only for troubleshooting GPU-heavy behavior or a graphics-driver issue.

## Stream Farm memory

Stream Farm runs a Lite worker per active account and platform. Resource Monitor lists workers, interactive viewers and temporary reward pages separately. Lower the channel limits or hibernate an account to reduce resource use.
