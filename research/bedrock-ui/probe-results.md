# Probe results

Fill this after you run `addons/ui-probe`. One line per test. Write what you saw.

Game version: __________  Device: __________  Date: __________

| Test | Question | What you saw | Answer |
|---|---|---|---|
| T1 | Does a custom button icon path need `.png`? | | |
| T2 | Does a `MessageFormData` button take an icon? | | |
| T3 | Does the line cut hit `CustomForm` too? | | |
| T4 | Largest image that opens with no wait | | |
| T5 | Is `server-ui 2.4.0` in this game? | | |

## T1 · icon path

Three buttons: A `textures/ui_probe/icon_a`, B `textures/ui_probe/icon_a.png`, C `textures/items/compass`.

- A: picture / no picture / error
- B: picture / no picture / error
- C: picture / no picture / error

## T2 · message form icon

Button 1 has no icon. Button 2 gets the icon path as a second word.

- Button 2: picture / no picture / error text: ______________________

## T3 · line break

Both buttons say "Line one" then "Line two".

- ActionForm button: two lines / one line / one line and dots
- CustomForm button: two lines / one line / one line and dots

## T4 · image call and size

Pick a way first, then a size. Write the picture and the wait for each cell.

Ways: A `image(path)`, B `image(path, "UI Probe Textures")`, C `image(path, <pack uuid>)`.

| Size | A picture? | A wait? | B picture? | B wait? | C picture? | C wait? |
|---|---|---|---|---|---|---|
| 16 px | | | | | | |
| 64 px | | | | | | |
| 256 px | | | | | | |
| 1024 px | | | | | | |

Chat errors, if any: ______________________

## T5 · module 2.4.0

- Chat at world start shows `PROBE 2.4.0 loaded`: yes / no
- Content log error, if any: ______________________
- `multiButtonRow` in the 2.3.0 pack: ______________________

## What to change in the notes after the test

1. `logic.json`: set the answer on the question, remove it from `open_questions`.
2. The note that states the old rule: `01-forms.md`, `02-ddui.md`, `03-json-ui.md` or `README.md`.
3. `README.md` version table, if T5 shows a different module version.
