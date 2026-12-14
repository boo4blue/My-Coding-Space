# 02 — Data-driven UI (`CustomForm`, `MessageBox`)

The newer form system in `@minecraft/server-ui`. It replaces the three classic forms with one class, adds pictures, and can change while it is open.

**Status in 1.26.70:** stable. It does **not** need an experiment toggle.

## Version gate

| Game | module | Feature |
|---|---|---|
| 26.30 | 2.1.0 | `CustomForm`, `MessageBox`, `Observable*`, `uiManager`, close reasons |
| 26.50 | 2.2.0 | `CustomForm.image`, image options |
| 26.60 | 2.3.0 | `MessageBox.button1WithOptions`, `button2WithOptions` |
| 26.70 | 2.3.0 stable (2.4.0 is a release candidate) | `multiButtonRow`, `button3WithOptions` |

Rule: ask for the lowest version that has what you use.

```json
"dependencies": [
  { "module_name": "@minecraft/server", "version": "2.0.0" },
  { "module_name": "@minecraft/server-ui", "version": "2.1.0" }
]
```

## The shape of a CustomForm

The player goes in the constructor, not in `show()`.

```js
import { CustomForm } from "@minecraft/server-ui";

new CustomForm(player, "Game Settings")
  .closeButton()
  .spacer()
  .label("General")
  .divider()
  .textField("Name", name)
  .dropdown("Difficulty", difficulty, [
    { label: "Easy", value: 0 },
    { label: "Normal", value: 1 },
  ])
  .toggle("Music", music)
  .slider("Volume", volume, 0, 100, { step: 5 })
  .button("Apply", () => apply())
  .show()
  .then((reason) => { /* DataDrivenScreenClosedReason */ })
  .catch((error) => console.error(error));
```

Controls: `label`, `header`, `divider`, `spacer`, `image`, `button`, `multiButtonRow` (2.4.0), `closeButton`, `textField`, `slider`, `toggle`, `dropdown`.

Limits that stay the same as forms:

- One vertical column. No absolute position, no columns, no custom size.
- Modal. It does not open over the inventory, chat or another screen.
- The player cannot move while it is open.

## The reason DDUI exists: live values

A classic form is a photograph. A `CustomForm` is a window.

```js
import { CustomForm, ObservableNumber, ObservableString } from "@minecraft/server-ui";
import { system, TicksPerSecond } from "@minecraft/server";

const count = new ObservableString("Scanning...");

const id = system.runInterval(() => {
  const list = player.dimension.getEntities({ location: player.location, maxDistance: 20 });
  count.setData(`Found ${list.length} entities`);
}, TicksPerSecond * 2);

new CustomForm(player, "Nearby")
  .label(count)
  .closeButton()
  .show()
  .then(() => system.clearRun(id))     // always clear
  .catch(() => system.clearRun(id));
```

Three rules for Observables:

1. **`clientWritable: true`** only for values the player changes (text field, slider, toggle, dropdown).
2. **`setData()` from the server** for values your code changes. The form updates at once.
3. **Clear the interval** in both `then()` and `catch()`. The promise resolves on close, but a timer keeps running.

## Buttons that stay open

A DDUI button callback runs **at once**, and the form stays open. That allows a multi-action screen: press three buttons in a row, then close.

```js
new CustomForm(player, "Spawn kit")
  .button("Give chalk", () => giveChalk(player))
  .button("Give quill", () => giveQuill(player), { tooltip: "A writing tool" })
  .closeButton()
  .show();
```

Why this matters for UX: the player does not lose the screen after each tap. Use it for a shop or a kit, not for a step-by-step wizard.

## Show, hide, disable

```js
.button("Advanced", () => openAdvanced(player), {
  visible: showAdvanced,   // ObservableBoolean, clientWritable
  disabled: isLocked,      // ObservableBoolean
  tooltip: "Open the advanced page",
})
```

This is the one way to make a button that is visible but not pressable. Classic forms have no disabled state, so there you must check the condition in code and reply with a message.

## Reading the close

```js
.show().then((reason) => {
  if (reason === DataDrivenScreenClosedReason.UserBusy) {
    player.sendMessage("§7You were busy. Try again.");
  }
});
```

`CustomForm` returns a reason, not a response object. Values come from the Observables, so read them with `getData()`.

## Picture in a form

```js
new CustomForm(player, "Flame chalk")
  .image("textures/items/chalk_flame")
  .label("§7Burns every mob in the ring.")
  .button("Place", () => place(player))
  .closeButton()
  .show();
```

- The image is a texture path from the resource pack.
- A PNG is fine. A GIF loads very slowly. Do not use a GIF for a menu.
- The image is a **row in the column**, not a background. It still cannot sit behind the buttons.
- The pack must be active, or the row shows nothing.

## MessageBox

```js
import { MessageBox } from "@minecraft/server-ui";

new MessageBox(player, "Erase the circle?")
  .body("The chalk comes off the block. This cannot be undone.")
  .button1("Erase")
  .button2("Keep", "Close and keep the circle")
  .show()
  .then((response) => {
    if (response.selection === 1) erase(player);
  });
```

- Selection is 1 for button1, 2 for button2 (not 0 and 1 like the old MessageForm). Check this in your code, it is the most common bug when you migrate.
- `undefined` means the player closed it.
- 2.3.0 adds options to each button; 2.4.0 adds a third button.

## Migrating from the classic forms

| Classic | DDUI |
|---|---|
| `new ActionFormData()` | `new CustomForm(player, title)` |
| `new ModalFormData()` | `new CustomForm(player, title)` |
| `new MessageFormData()` | `new MessageBox(player, title)` |
| `.show(player)` | `.show()` |
| `.button("text")` | `.button("text", () => {})` |
| `response.selection` | the button's own callback |
| `response.formValues[0]` | `observable.getData()` |

What you lose: the simple `await form.show(player)` pattern with one response object.

What you gain: pictures, disabled buttons, live labels, no reopen for each tap.

## When to use DDUI and when not

Use it when:

- the form must show a picture,
- the value changes while the form is open,
- a button must be disabled with a reason,
- the player must press several buttons in a row.

Stay on the classic forms when:

- the pack must also run on a game older than 26.30,
- the menu is simple and stable,
- you want the smallest possible risk.

## Honest limits

- Still a vertical dialog. No canvas.
- Still modal. No HUD, no overlay, no world anchoring.
- New API, few code examples in the wild. Test each control on the phone before release.
- No game test was run for this note.
