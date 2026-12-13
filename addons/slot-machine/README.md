# Slot Machine

A Minecraft Bedrock add-on for phones and tablets. Spend XP levels to spin three reels for random items.

## Works with
- Minecraft Bedrock 1.21.90 and newer (current stable builds included).
- Script modules: `@minecraft/server` **2.0.0** and `@minecraft/server-ui` **2.0.0**. These are stable versions, so you do **not** need any experiment toggles on current builds.
- If your world still has **Beta APIs** switched on from an older world, that is fine too.

## Install
1. Open `slot-machine.mcaddon` on your device with Minecraft installed.
2. Tap import. Minecraft asks for both packs. Say yes.
3. World settings: turn on **Slot Machine** in Behaviour Packs and **Slot Machine Resources** in Resource Packs.
4. Load the world.

## Open the machine, three ways
1. **Slot Ticket** (custom item). Hold it and tap Use. You get one when you join.
2. **Chat**: type `.slot` (or `!slot`). Works on a phone keyboard in under a second, and works even if the custom item fails to load.
3. **Command**: `/scriptevent slot:open`.

## What happens when you join
- The **Slot Ticket** always goes in your first hotbar slot. If that slot holds an item, the item moves to the next free slot. If every slot is full, the item drops at your feet.
- Two chat lines show: one says the Slot Ticket is in hotbar slot 1, the other says how many items the pool holds.
- A title says **Tap and hold it, then tap Use**.

## If nothing happens
1. Check both packs are turned on in that world: **Slot Machine** in Behaviour Packs, **Slot Machine Resources** in Resource Packs.
2. Join the world. A green line starts with `Slot Machine is on.` That line proves the scripts run.
3. No green line? Turn on the error reader: **Settings > Creator > Content Log GUI**. Join again. The game then shows the reason on screen.
4. The usual reasons: the packs are off in that world, the game is older than 1.21.90, or another add-on uses a script module version that clashes.

## Spin
- Tap **SPIN**. It costs 3 XP levels.
- The three reels flicker above your hotbar, then the result screen shows what you won.
- **ITEM POOL** browses every item that can land, in pages of 14.

## Payout
- One item per reel.
- Two of the same: that item pays double. A pair pays 4.
- Three of the same: pays 6.
- Nothing matching: three different items, one of each.

## Change it
- Cost and payout: `BP/scripts/spin.js` (`COST_LEVELS`, `PAIR_FACTOR`, `TRIPLE_FACTOR`).
- Item pool: it is the game's own list, read with `ItemTypes.getAll()` in `BP/scripts/main.js`. Add items with an add-on and they can land on a reel. A short built-in list (`FALLBACK_ITEMS`) is used only if the game cannot give its list.
- Items that make no sense as a prize are skipped: air, barrier, light block, structure void, double slabs.

## Limits
- Bedrock forms cannot animate inside the form. The reels flicker in the action bar, not inside the menu. A spinning drum inside the screen needs a custom JSON UI screen.
- The pool is the game's own item list, so it holds every item your version has and no dead names. It is built while the world loads, so the first tap on a phone has nothing to wait for. If a menu somehow opens before that, the list is built at once.
- Tools and armour come out one at a time, because they only stack to 1. Everything else stacks to 64.
