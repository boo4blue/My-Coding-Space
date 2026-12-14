# 03 — JSON-UI (resource pack)

The only layer that changes the **look** of the game. Also the least safe layer.

## What JSON-UI is

The game draws every screen from JSON files in `RP/ui/`. A resource pack can change those files. So a pack can change how the HUD, the inventory, a chest or the form screen looks.

Three facts decide all the rest:

1. A pack **cannot make a new screen.** It changes a screen the engine already opens. That screen is the **host**.
2. A pack **cannot be told by a script to open a screen.** The script can only put text and numbers into a channel the host already reads.
3. JSON-UI **has no version.** A game update can change a vanilla screen and break your patch.

## Files

| File | Role |
|---|---|
| `RP/ui/_ui_defs.json` | The list of your new UI files. A file not in this list is ignored. |
| `RP/ui/hud_screen.json` | The in-game HUD, the hotbar, the title, the actionbar |
| `RP/ui/server_form.json` | The one screen that every script form opens |
| `RP/ui/chest_screen.json` | The chest and container screen |
| `RP/ui/inventory_screen.json` | The player inventory |
| `RP/ui/npc_interact_screen.json` | The NPC dialogue |
| `RP/ui/ui_common.json` | Shared templates |

Vanilla files merge with your file: you declare only the controls you change.

## Controls

`panel`, `stack_panel`, `grid`, `label`, `image`, `button`, `toggle`, `slider`, `input`, `scrollbar_box`, `factory`, `custom`, `screen`.

- `image` takes a texture path from the pack root. It accepts `uv`, `uv_size` and `nineslice_size`. This is how a pack shows its own picture on the HUD.
- `grid` repeats one template over a collection. It is how a chest-like layout is made.
- `factory` makes a control for each child. The title and the chat work this way.

Bindings (`#name`) connect engine data to a property. Variables (`$name`) pass values into a template. `modifications` (`insert_back`, `insert_front`) add a control to a vanilla panel without copying it.

## Hosts and channels: the design decision

| Host | How a script opens it | Channel | Live update | Input |
|---|---|---|---|---|
| Action form | `ActionFormData` | title, body, button text and icon | No, reopen | Button press |
| Modal form | `ModalFormData` | title, row labels, defaults | No | Fields |
| Chest screen | a container | the slot items and the title | **Yes** | Slot moves |
| NPC dialogue | `dialogue open` | dialogue text and button names | No | Button |
| HUD title | `setTitle` | `#hud_title_text_string` | Re-sent each time | Hover/scroll only |
| HUD actionbar | `setActionBar` | `$actionbar_text` | Re-sent each time | None |
| Chat | `sendMessage` | one control per message | Yes, new line | None |

Rule: pick the host by the interaction you need. A menu is a form. A live read-out is the HUD or a chest. A notice is chat.

## The title-prefix trick

This is the only way to get a custom layout **for your form**. You cannot add a screen, but you can replace what the form screen draws when your form is open.

Script side:

```js
new ActionFormData().title("myui:main").body("Body").button("OK").show(player);
```

Pack side, in `server_form.json`:

1. Add your own panel with `modifications` (do not redeclare the screen).
2. Show it only when `#title_text` starts with your prefix.
3. Hide the vanilla panel when the prefix is there, or both panels draw on top of each other.

Why a long prefix: another pack may use the same trick. A short or common prefix makes the two packs fight. Use 8 or more characters and keep it in one place in your code.

Why the vanilla panel must be hidden: the form screen is one screen for every form in the world. Without the hide condition the player sees the normal list and your panel together.

## A custom HUD image

1. Put the PNG in `RP/textures/...`.
2. Add an `image` control to your own panel.
3. Mount that panel on the screen background slot, not inside the vanilla HUD root.
4. Toggle the panel with a value you can send from the script (title prefix, scoreboard, actionbar).

Why the background slot: when the player hides the HUD, the vanilla root panel goes away. A layer mounted outside it can stay.

Why a channel is needed: JSON-UI has no logic of its own. It only reacts to a value the engine gives it.

## What JSON-UI is good for

- A custom HUD bar, icon or corner note.
- A different form layout: a grid of icons, a picture, a chest look.
- A themed inventory or chest skin.
- A better look for the NPC dialogue.

## Hard no

- A new screen that a script opens.
- A screen fixed to a block or an entity in the world. UI is in screen space.
- A style change to a screen that moved to Ore UI (play screen, settings, permissions, achievements). Ore UI is hard-coded.
- A read-only chest. There is no lock mode; a refilled slot can duplicate an item.
- A safe contract. There is no version number to ask for.

## Status and risk

- The JSON-UI docs on Microsoft Learn are thin (four reference pages). The useful detail is community work: the Bedrock Wiki and the Bedrock research site (https://wiki.mcbe.dev/en/json-ui).
- The Bedrock Wiki states that JSON-UI is being replaced by Ore UI, and that Ore UI cannot be changed by packs.
- Mojang's cooperative add-on guide asks packs **not** to override `ui/` files, because two packs that change one screen override each other.
- The HUD, inventory, chest and form screen were still JSON-UI in 1.26.x, but each update is a risk.

Decision rule: use JSON-UI only when the look is the feature. Keep the pack usable without it.

## Check before release

1. The game still opens the screen: no missing control, no binding loop. (26.70 logs these as content-log errors.)
2. Another pack is installed: does a second form still draw normally?
3. The player removes the resource pack: does the menu still work with text only?
4. The pack is used in a world with a player-title mod or a second add-on that calls `setTitle`.
5. Touch and gamepad both reach every control.

No game test was run for this note. All of it is from docs and community reports.
