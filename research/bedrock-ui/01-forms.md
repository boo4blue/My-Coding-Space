# 01 — Script forms (`@minecraft/server-ui`)

The default way to make a menu in a Bedrock add-on. One behaviour pack, one script file, no resource pack.

## What a form is

A form is a **dialog**. The game draws it. The player cannot move, and the game pauses that player's play while the form is open. The script sends the content, the game sends back one answer.

Three classes:

| Class | Shape | Answer |
|---|---|---|
| `ActionFormData` | Title, body, a column of buttons | `selection` = button number, from 0 |
| `MessageFormData` | Title, body, two buttons | `selection` = 0 for button1, 1 for button2 |
| `ModalFormData` | Title, a column of inputs | `formValues` = list in control order |

From module 2.0.0 (game 1.21.90) all three also take `header()`, `label()` and `divider()`. `ActionFormData` keeps `button(text, iconPath)`.

## The control table

| You need | Use | Note |
|---|---|---|
| A menu of choices | ActionForm | One column. Order is the only layout. |
| A picture in a row | ActionForm button icon | A texture path, one 16x16 image |
| A long text | ActionForm body or Modal `label` | `\n` makes a new line |
| A yes/no question | MessageForm, or MessageBox | Put "Cancel" on button1 |
| Free text | ModalForm text field | The player types on the phone keyboard |
| A number in a range | ModalForm slider | Returns a number |
| One of many values | ModalForm dropdown | Returns an index, not a label |
| A switch | ModalForm toggle | Returns a boolean |
| A picture in the body | **Not possible** | Use DDUI (`02-ddui.md`) or JSON-UI (`03-json-ui.md`) |

## The smallest working form

```js
import { ActionFormData } from "@minecraft/server-ui";
import { system } from "@minecraft/server";

function openMenu(player) {
  const form = new ActionFormData()
    .title("§5My menu")
    .body("Pick one.")
    .button("§aStart", "textures/items/compass")
    .button("§7Close");

  form.show(player)
    .then((response) => {
      if (response.canceled) return;          // the player closed it
      if (response.selection === 0) system.run(() => start(player));
    })
    .catch((error) => console.error(error));  // never leave a form without a catch
}
```

Why each part is there:

- `system.run` — a form cannot open inside the promise of another form in the same tick on every version. Defer one tick.
- `response.canceled` — the promise resolves on close too. Without this guard, the code acts on a form the player closed.
- `.catch` — a bad icon path or a bad entity throws. Without the catch you never see it.

## The five rules that prevent the common bugs

1. **Open only when the player is free.** Chat, a chest, the inventory and another form all block it. The engine returns `canceled` with `cancelationReason` = `UserBusy`.
2. **Never open from a before event.** `show()` throws in restricted execution. Use an after event (`world.afterEvents.itemUse`) or `system.run`.
3. **Never show an empty form.** No buttons in an ActionForm, or no controls in a ModalForm, hangs the promise on old versions and shows an error card on new ones.
4. **Keep a button label to one line.** Since 26.50 a label with `\n` shows the first line plus "…". Move the second line to the body.
5. **Do not plan more than 256 buttons.** The wiki reports breakage above that. A phone is uncomfortable above about 12 rows anyway.

## Reading the answer

```js
// ActionForm
const { selection } = response;               // 0, 1, 2 ...

// MessageForm
if (response.selection === 1) doIt();         // button2 = yes

// ModalForm: values come in control order
const [name, colour, size, on] = response.formValues;
// dropdown -> index, slider -> number, toggle -> boolean, textField -> string
```

`formValues` can hold `undefined` from 2.0.0 (a control may not send a value). Test before you use a value.

## Icons on buttons

```js
form.button("§eFire", "textures/items/chalk_flame");
```

- The path starts at the pack root and has no file extension on the Microsoft form (community reports differ: see `OPEN-01` in `logic.json`).
- A vanilla texture also works, for example `textures/items/compass`.
- A missing texture does not always throw. The button can show no icon and the form still opens, so check the file exists in your build step.
- One icon per row is the closest thing to a real GUI this layer has. Use it.

## Phone sizing

A phone in portrait shows about 4 to 6 form rows before the player must scroll.

- One page, one decision.
- A tab row of five buttons plus six content rows is the practical maximum.
- Keep the tab row in the same place on every page, first or last, so the thumb learns it.
- Put a count in the label (`§8x12`) instead of a second line.

## Paging a long list

```js
const PAGE = 8;
function openList(player, page = 0) {
  const items = listFor(player);
  const start = page * PAGE;
  const form = new ActionFormData().title("§bList").body(`§7Page ${page + 1} of ${Math.ceil(items.length / PAGE)}`);
  const actions = [];
  for (const item of items.slice(start, start + PAGE)) {
    form.button(item.label, item.icon);
    actions.push(() => pick(player, item));
  }
  if (start > 0) { form.button("§8◀ Back"); actions.push(() => openList(player, page - 1)); }
  if (start + PAGE < items.length) { form.button("§8More ▶"); actions.push(() => openList(player, page + 1)); }
  form.show(player).then((r) => {
    if (r.canceled || r.selection === undefined) return;
    system.run(() => actions[r.selection]?.());
  }).catch(() => {});
}
```

Why: the action list keeps the button order and the code order the same. A `switch` on the index breaks as soon as you add a conditional button.

## A form cannot be the whole UX

A form is a snapshot. Use these with it:

| Need | Channel |
|---|---|
| "Placed." | actionbar or a sound |
| A value that stays | scoreboard sidebar |
| A big moment | title |
| A marker in the world | particle, entity, or a flat custom block |

See `04-patterns.md`.

## Worked case: the Chalk Book

The magic add-on in this repo has a nine-slot circle editor in a form. Why it is built this way:

- The form has five tabs, so each page stays short on a phone.
- The nine slots are nine buttons with a chalk icon each. An empty slot shows the sigil that will go in.
- The circle is drawn as text above the slots, because a form cannot draw a shape.
- The state lives in a JavaScript object per player. Each tap changes the object and reopens the page.
- The result goes to a message, not to a second form.
- The price, the health and the EMC are checked **before** the ring is placed, so the button never lies.

That is the full set of tricks this layer offers: order, labels, icons, tabs, pages, and a state object.

## What it still cannot do

- A drag-and-drop inventory grid.
- A picture behind the rows.
- A screen that stays open while the player walks.
- A real overlay on the inventory.
- A button with a custom size or position.

If the design needs any of these, it needs a different layer, and often a smaller design.
