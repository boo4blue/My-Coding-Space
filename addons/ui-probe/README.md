# UI Probe — a test pack for the five open UI questions

This pack answers the five `open_questions` in `research/bedrock-ui/logic.json`. It is small on purpose: one item, one menu, five tests.

Build: `node tools/png.mjs` then `zip -r -X ../ui-probe.mcaddon BP BP_ui23 BP_ui24 RP`.

Test without the game: `node tools/test-probe.mjs`. It runs the real scripts against fake Minecraft modules, taps every button on every page, closes every page with cancel, and writes `out/probe-report.md` and a model of the screens in `out/ui-probe-pages.html`.

## What is in the file

| Pack | Type | Job |
|---|---|---|
| `BP` | data | The `probe:probe` item and `/function probe/give` |
| `BP_ui23` | script, asks `server-ui 2.3.0` | Tests T1 to T5 |
| `BP_ui24` | script, asks `server-ui 2.4.0` | Prints `PROBE 2.4.0 loaded` if the game has 2.4.0 |
| `RP` | resources | The item icon, the custom button icon, four test images |

The items pack has no script, so a script failure cannot hide the item.

## Install

1. Open `ui-probe.mcaddon` and let Minecraft import the four packs.
2. Make a new world. Turn on **Cheats**. Turn on **Activate cheats** and allow the behaviour packs.
3. Add all four packs to the world.
4. Enter the world. Chat shows `PROBE 2.4.0 loaded` if the second script pack loaded.
5. Type `/function probe/give`, then tap the **UI Probe** item.

If chat never shows the 2.4.0 line, the pack did not load. That is the answer to T5. Check the content log for the exact module error.

## The tests

| Test | Question it settles | What to look at |
|---|---|---|
| **T1** | Does a custom button icon path need `.png`? | Button A has no suffix, B has `.png`, C is vanilla. The picture is a green diamond. |
| **T2** | Does `MessageFormData` button 2 take an icon? | Button 2 gets an icon path as a second word. |
| **T3** | Does the 26.50 line cut hit `CustomForm` too? | Two buttons with the same two-line label, one per form type. |
| **T4** | How big can a `CustomForm` image be, and which call works? | 16, 64, 256 and 1024 px, called three ways: `image(path)`, `image(path, pack name)`, `image(path, pack UUID)`. |
| **T5** | Is `server-ui 2.4.0` in 1.26.70? | The chat line at world start, plus the `multiButtonRow` read-out. |

Commands: `/scriptevent probe:t1` … `/scriptevent probe:t5`, and `/scriptevent probe:check24` for the 2.4.0 pack.

## How to record an answer

Open `research/bedrock-ui/probe-results.md` and fill one line per test. Write what you saw, not what you expected.

For T4, pick a way first, then a size. Open each size three times. Write three things: which way showed a picture, any error in chat, and the largest size that opens without a stop. Do not guess from the file size: the question is about the wait, not the bytes.

The docs say `image(src, pack)`. The pack is called "the resource pack identifier", and it is not clear if that is the name or the UUID, so way C tries the UUID. A call that is wrong may show no picture and no error. The pack prints the call it used, so you can tell the two apart.

## What a result looks like

- T1: "A showed nothing, B showed the diamond, C showed the compass" → the suffix is needed.
- T2: "Button 2 showed no picture, no error" → the extra word is ignored.
- T3: "ActionForm showed one line and dots, CustomForm showed two lines" → the cut is form-specific.
- T4: "1024 waited about a second, 256 did not" → keep images at 256 or less.
- T5: "No PROBE line, `multiButtonRow: undefined`" → 2.4.0 is not in the game; stay on 2.3.0.

## After the test

1. Fill `probe-results.md`.
2. Change `logic.json`: set the answer on each question, move a settled question out of `open_questions`.
3. Change the notes file that states the old fact.
4. Rebuild the pack if a path or a label changes.

## Limits of this pack

- T4 needs a human eye. The script cannot time the client draw.
- T2 can pass on one game build and fail on another.
- The test pack asks for engine 1.26.30, so it does not run on 1.21.x.
- No game test was run here. This README was written before the first run.
