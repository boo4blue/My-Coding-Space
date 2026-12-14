# Arcane Wizard

A Minecraft Bedrock add-on with detailed magic models: an arcane wand, a wizard
hat, magic gloves, a magic rabbit and four magic particle effects.

Download: [magic-wizard.mcaddon](https://github.com/boo4blue/My-Coding-Space/releases/download/magic-wizard-v1.0.0/magic-wizard.mcaddon)

## What is inside

| Model | Geometry | Boxes | Texture | Used by |
|---|---|---|---|---|
| Arcane wand | `geometry.magic_wand.arcane` | 209 | 128x128 | `magic:wand` (held item) |
| Wizard hat | `geometry.wizard_hat.arcane` | 515 | 256x256 | `magic:hat` (helmet slot) |
| Magic gloves | `geometry.magic_gloves.arcane` | 230 | 128x128 | `magic:gloves` (chest slot) |
| Magic rabbit | `geometry.magic_rabbit.arcane` | 180 | 256x256 | `magic:magic_rabbit` (entity) |

Every box has its own UV cell, packed automatically into one texture per model,
so the models have trim, rivets, grain, facets and fur strokes instead of flat
colour.

Particles: `magic:spark_burst`, `magic:mote_swirl`, `magic:rune_ring`,
`magic:star_twinkle`.

## Install on a phone

1. Tap the `.mcaddon` link and open it with Minecraft. This imports version
   1.0.2, which replaces version 1.0.0.
2. In the world, turn on **Cheats**, then activate **Arcane Wizard Pack** under
   Behaviour Packs and **Arcane Wizard Models** under Resource Packs. Check that
   the pack version says 1.0.2.
3. Enter the world.

## Get the items

- `/scriptevent magic:kit` puts the wand, hat and gloves in your inventory.
- `/scriptevent magic:rabbit` summons a magic rabbit next to you.
- If the script does not load: `/function magic_kit` and `/function magic_rabbit`.
- Or run `/give @s magic:wand`, `/give @s magic:hat` and `/give @s magic:gloves`.
- Or find the items in the creative inventory, and the rabbit spawn egg with
  the other eggs.

Use the wand to cast: it makes a spark burst, a rune ring at your feet and a
short speed boost. The cast comes from the `itemUse` event, so the items need no
custom component.

## Things to know

- Bedrock has no hand armour slot, so the gloves use the **chest** slot. The
  attachable hides the chestplate layer while they are worn.
- The hat uses the **helmet** slot and hides the vanilla head layer.
- The wand is a held-item attachable, so it appears in your hand as a 3D model
  and keeps its 16x16 inventory icon.
- The item files use `format_version` 1.21.10 and only components the game
  knows. An unknown component makes the game drop the whole item.
- The models were checked with a software renderer in `tools/preview/`, not in
  the game. Look at the wand in the hand and the hat and gloves on a player
  first, because attachable placement is the part a renderer cannot test.

## Rebuild

```bash
cd addons/magic-wizard
node tools/build.mjs        # geometry + textures from tools/models/*.mjs
node tools/textures.mjs     # item icons + particle textures
node tools/preview.mjs      # PNG previews in tools/preview/
node tools/check-addon.mjs  # JSON, UV bounds, links, zip
```

The models are generated from code, so a change to a number in
`tools/models/*.mjs` and a rebuild gives a new `.geo.json` and texture.

## Layout

```text
BP/  items/ entities/ loot_tables/ scripts/ functions/
RP/  models/entity/ textures/{entity,armor,graphics,items,particle}
     attachables/ entity/ animations/ render_controllers/ particles/
```
