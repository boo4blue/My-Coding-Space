# 04 — UX patterns for a phone-first Bedrock menu

The layer gives the canvas (or the lack of it). The patterns decide if the screen is usable.

## Rule 0: the player is on a phone, standing still

A form stops the player. The player cannot walk, cannot fight and cannot see the world. So:

- The first page must be short.
- The common action must be one or two taps away.
- Every page must have an exit that does not undo work.

## Pattern: tab row

Use five tabs or fewer. Put the row in the same place on every page.

- First row: the thumb reaches it and the content grows downward.
- Last row: the eye finds the content first.
- Pick one and keep it. A row that moves between pages makes the player search.

Why five: a sixth tab plus content does not fit a portrait phone without scrolling.

## Pattern: one page, one decision

A page asks one question. A page that asks three is three pages on a phone.

| Page | Question |
|---|---|
| List page | Which one? |
| Detail page | What do you want to do with it? |
| Confirm page | Are you sure? |

## Pattern: state first, screen second

Keep the truth in one object per player. Build the page from that object.

```js
const books = new Map();                 // player id -> state

function page(player) {
  const book = books.get(player.id);     // read state
  const form = new ActionFormData().title(book.name).body(bodyOf(book));
  // build buttons from book
  form.show(player).then(handle).catch(report);
}
```

Why: a form is a snapshot. The next page is a new form. If the state lives only in the form, a cancel loses it.

Also: never trust the answer to tell you the state. Read your own object.

## Pattern: label = current value

A button is also a read-out. Put the value in the label, so the player sees the result without a new screen.

```js
.button(`§eShape: ${book.shape}`)
.button(`§cBlood: ${book.blood ? "§aon" : "§7off"}`)
.button(`§8[${i + 1}] ${ring ? name(ring) : "empty"}`)
```

Why: it removes a whole class of "what is it now?" pages.

## Pattern: icon per row

An icon makes a row findable at a glance and lets the label stay short. Use a 16x16 PNG from the pack, or a vanilla texture.

Why a short label is better: a long label on a phone gets cut, and a second line can be cut too (26.50 bug).

## Pattern: cost before the tap

Show the price on the button, then check it in code.

```js
.button(`§6Buy §8(${cost} EMC)`, ...)
```

If the player cannot pay, say the number in a message. Do not place first and warn after: there is no undo.

With DDUI the button can also be `disabled` while the cost is too high, with a `tooltip` that says why. That is better than a message.

## Pattern: result without a new form

| Result | Channel | Why |
|---|---|---|
| "Placed." | actionbar or a sound | Short, no wait |
| "Not enough EMC." | chat message | The player must read it |
| A new total | the button label on the next page | One tap, one truth |
| A big moment | title | It is the loudest channel |
| A lasting value | scoreboard sidebar | It stays while the player plays |

Do not reopen a form only to say "done". Every form is a new screen.

## Pattern: confirm a destructive action

Two steps:

1. A page with the action.
2. A page that names the loss: "Erase the circle? The chalk comes off the block."

Why: a mis-tap on a phone is common, and the game cannot undo a placed block or a spent item.

## Pattern: no dead button

A button that does nothing, or that replies "you cannot do that", is a bug in the design.

- Show the reason in the label or the body before the tap.
- Or hide the button when it does not apply.
- Or disable it with DDUI.

## Pattern: the limit is part of the design

Every system has a limit: nine rings, ten chalks, 256 buttons, one actionbar line. Show the limit as a number in the page (`3 of 9`), so the player plans instead of guessing.

## Pattern: keep the old way working

A new screen must not remove the old command. A player who cannot find the button can still type the command.

Why: the form can fail (busy, wrong item, old pack). The command is the fallback.

## Pattern: feedback on each tap

A tap that changes nothing visible feels broken. After each tap, at least one of these must change: the label, the body, the title, a sound, a particle.

## The phone test

Before release, look at the screen and answer:

1. Can the player reach the main action with a thumb, one-handed?
2. Does every page fit without scrolling?
3. Is the exit visible on every page?
4. Does every label fit on one line?
5. Does a wrong tap cost the player something?
6. Can the player still play if the resource pack is off?

If one answer is "no", the design is not done.

## Anti-patterns

| Anti-pattern | Why it fails | Do this |
|---|---|---|
| A form per screen state | Long waits, lost place | One page, rebuild from state |
| Ten tabs | Scrolling, thumb cannot reach | Five tabs, pages |
| A button that says "OK" only | Wastes a screen | Show the result in place |
| A price shown after the tap | No undo | Cost in the label, check in code |
| Color as the only signal | Color-blind players, small screens | Color plus a word |
| A picture as the only label | The pack may be off | Picture plus a short word |
| Deep nesting | Five taps to a common task | Flat tabs, one level |
