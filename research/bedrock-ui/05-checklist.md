# 05 — Build and review checklist

Run this before you publish a menu.

## 1. Choose the layer

- [ ] The need is written in one sentence: "the player must pick X" or "the player must see Y".
- [ ] The layer is chosen from the four that exist (forms, DDUI, JSON-UI, text channel).
- [ ] No part of the design needs free layout, an overlay, or a screen in the world.
- [ ] If JSON-UI is used, the reason is a look or a HUD image, not a new screen.

## 2. Script form checks

- [ ] The form is opened from an after event, a command, or `system.run` — never a before event.
- [ ] Every `show()` has `.then()` and `.catch()`.
- [ ] Every `.then()` returns early when `response.canceled`.
- [ ] The form never has zero buttons and never zero controls.
- [ ] Button labels are one line.
- [ ] The action list and the button order match, or the code uses inline callbacks (DDUI).
- [ ] A second tap cannot run the same action twice (a busy flag, or `system.run` plus a check).
- [ ] `UserBusy` gives a short message, not a retry loop.

## 3. DDUI checks

- [ ] The manifest asks for a module version the target game has (2.1.0 for 26.30, 2.2.0 for images).
- [ ] `clientWritable: true` only for controls the player changes.
- [ ] Every interval that feeds an Observable is cleared in `then()` and `catch()`.
- [ ] Disabled buttons have a tooltip that says why.
- [ ] `MessageBox` selection is read as 1 and 2, not 0 and 1.
- [ ] Images are small PNGs, not GIFs.

## 4. JSON-UI checks

- [ ] Each new file is listed in `_ui_defs.json`.
- [ ] Vanilla panels are changed with `modifications`, not copied.
- [ ] The form prefix is 8 or more characters and lives in one constant.
- [ ] The vanilla form panel is hidden when the prefix is present, and your panel is hidden when it is not.
- [ ] The custom HUD layer is mounted outside the vanilla HUD root.
- [ ] A second add-on with a form still works in the same world.
- [ ] The screen still opens on the current game version, with no content-log error.
- [ ] The pack is usable with the resource pack removed.

## 5. Text channel checks

- [ ] The actionbar line is short (about 40 characters).
- [ ] The title is not used where a message would do.
- [ ] Chat is used for notices that must stack, not for a status that replaces itself.
- [ ] The sidebar shows short labels, not a sentence.
- [ ] A container that updates live cannot duplicate an item (no refill while the player holds the item).

## 6. Phone and accessibility checks

- [ ] Each page fits a portrait phone without scrolling (about 4 to 6 rows).
- [ ] The main action is one or two taps from the first page.
- [ ] The exit is visible on every page.
- [ ] No information is carried by color alone.
- [ ] No information is carried by an icon alone.
- [ ] Touch and gamepad both reach every control.
- [ ] A destructive action has a second step.

## 7. Content checks

- [ ] Every price, limit and count appears before the action, not after.
- [ ] The old command still works.
- [ ] Every error path sends one short sentence the player can act on.
- [ ] No message says "error" without saying what to do.

## 8. Verification, in order

1. `node --check` each script.
2. Parse every JSON file.
3. Check each icon and texture path exists in the pack.
4. Build the pack and open it in the game.
5. On a phone: open each page, tap each tab, close with the back key, tap again.
6. With chat open: confirm the form does not open or shows the busy message.
7. With the resource pack off: confirm the menu still works.

Steps 1 to 3 are notes on a screen. Steps 4 to 7 need the game. Do not report a screen as working before step 5.

## 9. What to write in the release notes

- Which layer the screen uses.
- What the player taps first.
- The one limit that changes the design.
- That the screen was or was not tested in the game.

Honest notes stop the same bug report twice.
