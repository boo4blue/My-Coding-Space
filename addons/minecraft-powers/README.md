# Minecraft Bedrock power add-ons

Two power add-ons for a phone. Each one downloads from a single link.

## Download

| File | What it does | Link |
|---|---|---|
| `Type_Any_Superpower_fixed.mcaddon` | 28 superpowers you turn on by typing `!power <name>` in chat. Example powers: `flash`, `titan`, `god`, `ninja`, `invisibility`, `slow_fall`. | [Download the superpower pack](https://github.com/boo4blue/My-Coding-Space/releases/download/minecraft-powers-v1.0.0/Type_Any_Superpower_fixed.mcaddon) |
| `cmdcorp_Air-v3.0.1.mcpack` | Flight helper: get the flight panel with `/cmdcorp_air:airstick`, then take elytra and fireworks, set waypoints and see a flight HUD with warnings. | [Download the Air pack](https://github.com/boo4blue/My-Coding-Space/releases/download/minecraft-powers-v1.0.0/cmdcorp_Air-v3.0.1.mcpack) |

Both files are also on the [release page](https://github.com/boo4blue/My-Coding-Space/releases/tag/minecraft-powers-v1.0.0).

## Install on a phone
1. Tap a download link.
2. Tap the file, choose **Minecraft**, and accept the import.
3. World settings: turn the pack on in **Behaviour Packs**. Add its **Resource Pack** too if the pack has one.
4. Go into the world. For the superpowers pack, open chat and type `!power list`. For the Air pack, use `/cmdcorp_air:airstick`.

## Works on
- Superpowers: Bedrock 1.21.90 and newer. Script module `@minecraft/server` 2.0.0. No experiments.
- Air: Bedrock 1.26.50 and newer. Script module `@minecraft/server` 2.10.0. 1.26.50 is the first game version with that module. Behaviour pack only, no resource pack. Chinese pack name.

The Air pack's own manifest says 1.21.90, but its script needs 2.10.0. The game checks the script version, so the real minimum is 1.26.50.

## Superpowers: what I changed
The published pack had three faults that stop it from working:
- The `@minecraft/server` dependency sat inside the script module instead of the top of the manifest.
- The module version was the text `"1.0.0"` instead of `[1, 0, 0]`.
- It called `world.afterEvents.worldInitialize`, which does not exist in the 2.x script modules. I changed it to `worldLoad`.

I also lowered the minimum game version from 1.26.40 to 1.21.90.

Tested in a fake game: `!power flash` gives speed 6, haste 2 and jump boost 2. `!power off` removes the effects. `!power list` shows the names. A bad name gives a clear message. I did not test it in a real phone game.

The fixed pack is built by `.github/workflows/powers.yml` from `source/Superpowers_BP/`. The workflow packs it, downloads the Air pack, and attaches both files to the release.

## Sources and licences
- `Type_Any_Superpower` — https://github.com/EnderDevelopment/mc-superpower-addon, release v20261209-0416. No licence file, so this copy is for your own world only. Do not publish it.
- `cmdcorp_Air` — https://github.com/cmdcorp6534/MCBE-Air, release v3.0.1. Licence AGPL-3.0.

## What is not here
GitHub has very few good superpower add-ons for Bedrock. The big popular ones (Marvel & DC, Viltrumite Reimagined, Goku Powers, Hand of God) live on CurseForge. This machine got HTTP 403 from CurseForge, so I could not download them. Get those from the website on your phone instead.
