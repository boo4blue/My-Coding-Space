// Runs the real probe scripts against fake Minecraft modules, walks every page
// and every button, and writes a report plus a model of the screens.
// Run: node tools/test-probe.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "out");
const MOCK = path.join(OUT, "mock");
const RP_NAME = "UI Probe Textures";
const RP_UUID = "b1a0c001-0000-4000-8000-000000000031";

const results = [];
const pages = [];
const check = (name, condition, detail = "") => {
  results.push({ name, pass: Boolean(condition), detail: String(detail) });
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---- 1. a copy of the scripts, pointed at the fake modules ----------------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(MOCK, { recursive: true });
for (const file of fs.readdirSync(path.join(ROOT, "tools/mock"))) {
  fs.copyFileSync(path.join(ROOT, "tools/mock", file), path.join(MOCK, file));
}
for (const [source, target] of [
  ["BP_ui23/scripts/main.js", "main23.mjs"],
  ["BP_ui24/scripts/main.js", "main24.mjs"],
]) {
  const text = fs
    .readFileSync(path.join(ROOT, source), "utf8")
    .replaceAll('from "@minecraft/server"', 'from "./server.mjs"')
    .replaceAll('from "@minecraft/server-ui"', 'from "./server-ui.mjs"');
  fs.writeFileSync(path.join(MOCK, target), text);
}

const server = await import(pathToFileURL(path.join(MOCK, "server.mjs")));
const uiMod = await import(pathToFileURL(path.join(MOCK, "server-ui.mjs")));
const { state, makePlayer } = server;
const { ui, CustomForm, setMultiButtonRow } = uiMod;

setMultiButtonRow(false);
await import(pathToFileURL(path.join(MOCK, "main23.mjs")));
await import(pathToFileURL(path.join(MOCK, "main24.mjs")));

const player = makePlayer();

// ---- 2. traffic helpers --------------------------------------------------
function drain() {
  while (state.queue.length) state.queue.shift()();
}
function nextForm(what) {
  drain();
  const pending = ui.pending;
  if (!pending) throw new Error(`no form after ${what}`);
  ui.pending = null;
  pages.push(pending.form);
  return pending;
}
async function choose(pending, index) {
  pending.resolve(pending.form.kind === "custom" ? "UserClosed" : { canceled: false, selection: index });
  await tick();
  drain();
}
async function close(pending) {
  pending.resolve(pending.form.kind === "custom" ? "UserClosed" : { canceled: true });
  await tick();
  drain();
}
const buttonsOf = (pending) => pending.form.buttons.map((button) => button.text);
const lastMessage = () => player.messages[player.messages.length - 1] ?? "";
const fire = (id) => state.handlers.scriptEvent.forEach((handler) => handler({ id, sourceEntity: player }));

// ---- 3. the run ---------------------------------------------------------
// spawn
const spawnHandler = state.handlers.playerSpawn[0];
spawnHandler({ initialSpawn: true, player });
check("spawn hint is sent", player.messages.some((line) => line.includes("UI Probe")), lastMessage());

// menu from the item
const itemUse = state.handlers.itemUse[0];
itemUse({ source: player, itemStack: { typeId: "probe:probe" } });
let page = nextForm("item use");
check("menu title", page.form.title.includes("UI Probe"), page.form.title);
check("menu has six buttons", page.form.buttons.length === 6, page.form.buttons.length);
check(
  "menu lists T1 to T5",
  ["T1", "T2", "T3", "T4", "T5"].every((tag) => buttonsOf(page).some((text) => text.includes(tag))),
  buttonsOf(page).join(" | "),
);

// T1: three icon paths
await choose(page, 0);
page = nextForm("T1 menu");
check("T1 menu has three ways", page.form.buttons.length === 4, buttonsOf(page).join(" | "));
await choose(page, 0);
page = nextForm("T1 A");
check("T1 A gives the icon argument", page.form.buttons[0].hasIconArg, page.form.buttons[0].icon);
check("T1 A path has no .png", page.form.buttons[0].icon === "textures/ui_probe/icon_a", page.form.buttons[0].icon);
await choose(page, 1);
page = nextForm("T1 menu again");
await choose(page, 1);
page = nextForm("T1 B");
check("T1 B path ends with .png", String(page.form.buttons[0].icon).endsWith(".png"), page.form.buttons[0].icon);
await choose(page, 1);
page = nextForm("T1 menu again");
await choose(page, 2);
page = nextForm("T1 C");
check("T1 C uses a vanilla icon", page.form.buttons[0].icon === "textures/items/compass", page.form.buttons[0].icon);
await choose(page, 1);
page = nextForm("T1 menu again");
await choose(page, 3);
page = nextForm("back to menu");

// T2: message form with an icon on button 2 only
await choose(page, 1);
page = nextForm("T2");
check("T2 is a message form", page.form.kind === "message", page.form.kind);
check("T2 button 1 has no icon", page.form.buttons[0].hasIconArg === false, page.form.buttons[0].icon);
check("T2 button 2 has an icon", page.form.buttons[1].hasIconArg === true, page.form.buttons[1].icon);
check("T2 icon is the png path", page.form.buttons[1].icon === "textures/ui_probe/icon_a.png", page.form.buttons[1].icon);
await choose(page, 1);
page = nextForm("back to menu");

// T3: the two line breaks
await choose(page, 2);
page = nextForm("T3 menu");
await choose(page, 0);
page = nextForm("T3a");
check("T3a label has a line break", page.form.buttons[0].text.includes("\n"), JSON.stringify(page.form.buttons[0].text));
await choose(page, 1);
page = nextForm("T3 menu again");
await choose(page, 1);
page = nextForm("T3b");
check("T3b is a custom form", page.form.kind === "custom", page.form.kind);
check("T3b label has a line break", page.form.buttons[0].text.includes("\n"), JSON.stringify(page.form.buttons[0].text));
await close(page);
page = nextForm("T3 menu from custom");
await choose(page, 2);
page = nextForm("back to menu");

// T4: three call forms, four sizes each
await choose(page, 3);
page = nextForm("T4 menu");
check("T4 menu has three call ways", page.form.buttons.length === 4, buttonsOf(page).join(" | "));

// A call that throws inside image(): the pack must say so, and come back to
// the same size page instead of leaving the player on a dead screen.
ui.failImage = true;
const imagePagesBefore = pages.filter((entry) => entry.images.length > 0).length;
await choose(page, 1);
page = nextForm("T4 way B sizes for the throw");
check("T4 throw case starts on the size page", page.form.title.includes("T4 B"), page.form.title);
await choose(page, 2);
page = nextForm("T4 way B sizes after the throw");
check(
  "T4 names the way and the size when image() throws",
  player.messages.some((line) => line.includes("image() threw") && line.includes("B 256 px")),
  lastMessage(),
);
check(
  "T4 says the error text",
  player.messages.some((line) => line.includes("image() threw") && line.includes("mock image failure")),
  lastMessage(),
);
check(
  "T4 says there is no picture",
  player.messages.some((line) => line.includes("Pictures on this page") && line.includes("none")),
  lastMessage(),
);
check(
  "T4 returns to the size page after the throw",
  page.form.title.includes("T4 B") && page.form.buttons.length === 5,
  `${page.form.title} / ${page.form.buttons.length} buttons`,
);
check("T4 shows no image on the size page", page.form.images.length === 0, page.form.images.length);
check(
  "T4 built no image page for the failed call",
  pages.filter((entry) => entry.images.length > 0).length === imagePagesBefore,
  `${pages.filter((entry) => entry.images.length > 0).length} image pages, expected ${imagePagesBefore}`,
);
await choose(page, 4);
page = nextForm("T4 menu after the throw");
check("T4 menu comes back after the throw", page.form.buttons.length === 4, page.form.buttons.length);

const wayChecks = [
  { index: 0, args: 1, pack: undefined, size: 16 },
  { index: 1, args: 2, pack: RP_NAME, size: 1024 },
  { index: 2, args: 2, pack: RP_UUID, size: 64 },
];
for (const way of wayChecks) {
  await choose(page, way.index);
  page = nextForm(`T4 way ${way.index} sizes`);
  check(`T4 way ${way.index} lists four sizes`, page.form.buttons.length === 5, buttonsOf(page).join(" | "));
  const sizeIndex = [16, 64, 256, 1024].indexOf(way.size);
  await choose(page, sizeIndex);
  page = nextForm(`T4 way ${way.index} image`);
  const image = page.form.images[0];
  check(`T4 way ${way.index} shows one image`, page.form.images.length === 1, page.form.images.length);
  check(`T4 way ${way.index} argument count is ${way.args}`, image?.args === way.args, image?.args);
  check(`T4 way ${way.index} pack value`, image?.pack === way.pack, image?.pack);
  check(
    `T4 way ${way.index} points at ${way.size} px`,
    image?.source === `textures/ui_probe/img_${way.size}.png`,
    image?.source,
  );
  check(
    `T4 way ${way.index} prints the call`,
    page.form.lines.some((line) => line.includes(way.args === 1 ? "image(path)" : "image(path,")),
    page.form.lines[0],
  );
  await close(page);
  page = nextForm(`T4 way ${way.index} sizes again`);
  await choose(page, 4);
  page = nextForm(`T4 way ${way.index} back to T4 menu`);
}
await choose(page, 3);
page = nextForm("back to menu");

// T5: the module read-out in the 2.3.0 pack
await choose(page, 4);
page = nextForm("T5");
check("T5 is a custom form", page.form.kind === "custom", page.form.kind);
check(
  "T5 says multiButtonRow is missing",
  page.form.lines.some((line) => line.includes("multiButtonRow") && line.includes("undefined")),
  page.form.lines.join(" / "),
);
check(
  "T5 names the pack version",
  page.form.lines.some((line) => line.includes("2.3.0")),
  page.form.lines[0],
);
await close(page);
page = nextForm("menu from T5");

// about page
await choose(page, 5);
drain();
check("about sends lines", player.messages.some((line) => line.includes("probe-results.md")), lastMessage());
check("about opens no form", ui.pending === null, ui.pending ? "a form was left open" : "");

// command path
fire("probe:t4");
page = nextForm("probe:t4");
check("probe:t4 opens the T4 menu", page.form.title.includes("T4"), page.form.title);
await choose(page, 3);
page = nextForm("back to menu from command");

// a form that fails must not crash the pack
ui.failNext = true;
itemUse({ source: player, itemStack: { typeId: "probe:probe" } });
await tick();
drain();
await tick();
check("a failed show is caught", player.messages.some((line) => line.includes("show() failed")), lastMessage());
check("no form is left pending after a failure", ui.pending === null, ui.pending ? "left open" : "");

// 2.4.0 side: the load mark, and the API read-out
setMultiButtonRow(true);
const markPlayer = makePlayer("Late");
state.handlers.playerSpawn.forEach((handler) => handler({ initialSpawn: true, player: markPlayer }));
check(
  "2.4.0 pack prints its mark",
  markPlayer.messages.some((line) => line.includes("PROBE 2.4.0 loaded")),
  markPlayer.messages.join(" / "),
);
state.handlers.scriptEvent.forEach((handler) => handler({ id: "probe:check24", sourceEntity: markPlayer }));
page = nextForm("probe:check24");
check("2.4.0 check is a custom form", page.form.kind === "custom", page.form.kind);
check(
  "2.4.0 reads multiButtonRow as a function",
  page.form.lines.some((line) => line.includes("multiButtonRow") && line.includes("function")),
  page.form.lines.join(" / "),
);
await close(page);
await tick();
drain();

// ---- 4. cancel every page ------------------------------------------------
// Close each page with cancel. Then check two things: which page (if any)
// stays open, and that the same path shows the same content again.
function signature(form) {
  return [
    form.title,
    form.lines.join("|"),
    form.buttons.map((button) => button.text).join("|"),
    form.images.map((image) => image.source).join("|"),
  ].join("#");
}

async function openPath(trail) {
  itemUse({ source: player, itemStack: { typeId: "probe:probe" } });
  let page = nextForm("menu for a cancel case");
  for (const index of trail) {
    await choose(page, index);
    page = nextForm(`cancel case step ${index}`);
  }
  return page;
}

// Close anything that is still open, so the next case starts on a clean slate.
async function settle() {
  await tick();
  drain();
  let guard = 0;
  while (ui.pending && guard < 12) {
    guard++;
    const pending = ui.pending;
    ui.pending = null;
    await close(pending);
  }
  await tick();
  drain();
}

const CANCELLED = [
  { path: [], name: "menu", after: "none" },
  { path: [0], name: "T1 menu", after: "none" },
  { path: [0, 0], name: "T1 A", after: "none" },
  { path: [0, 1], name: "T1 B", after: "none" },
  { path: [0, 2], name: "T1 C", after: "none" },
  { path: [1], name: "T2", after: "none" },
  { path: [2], name: "T3 menu", after: "none" },
  { path: [2, 0], name: "T3a", after: "none" },
  { path: [2, 1], name: "T3b", after: "T3 · line break" },
  { path: [3], name: "T4 menu", after: "none" },
  { path: [4], name: "T5", after: "UI Probe" },
];
const WAY_LETTERS = ["A", "B", "C"];
const SIZE_LABELS = [16, 64, 256, 1024];
for (let way = 0; way < 3; way++) {
  CANCELLED.push({ path: [3, way], name: `T4 ${WAY_LETTERS[way]} sizes`, after: "none" });
  for (let size = 0; size < 4; size++) {
    CANCELLED.push({
      path: [3, way, size],
      name: `T4 ${WAY_LETTERS[way]} ${SIZE_LABELS[size]} px`,
      after: `T4 ${WAY_LETTERS[way]}`,
    });
  }
}

const errorsBeforeCancel = player.messages.filter((line) => /failed|threw/.test(line)).length;
for (const testCase of CANCELLED) {
  const first = await openPath(testCase.path);
  const firstSignature = signature(first.form);

  await close(first);
  await tick();
  drain();
  const afterTitle = ui.pending ? ui.pending.form.title : null;
  if (testCase.after === "none") {
    check(`cancel ${testCase.name} leaves no form open`, afterTitle === null, afterTitle ?? "clear");
  } else {
    check(
      `cancel ${testCase.name} goes back to ${testCase.after}`,
      afterTitle ? afterTitle.includes(testCase.after) : false,
      afterTitle ?? "nothing opened",
    );
  }

  await settle();
  const again = await openPath(testCase.path);
  check(
    `cancel ${testCase.name} keeps its content`,
    signature(again.form) === firstSignature,
    signature(again.form),
  );
  await close(again);
  await settle();
}
check("cancel sweep covers 26 pages", CANCELLED.length === 26, CANCELLED.length);
const errorsAfterCancel = player.messages.filter((line) => /failed|threw/.test(line)).length;
check("a cancel adds no error message", errorsAfterCancel === errorsBeforeCancel, `${errorsBeforeCancel} -> ${errorsAfterCancel}`);
const afterSweep = await openPath([]);
check("the menu still works after every cancel", afterSweep.form.buttons.length === 6, afterSweep.form.buttons.length);
await close(afterSweep);
await settle();

// ---- 5. checks over every page that was built ---------------------------
check("every page has a title", pages.every((entry) => entry.title.length > 0), pages.length);
check(
  "no page has more than 256 buttons",
  pages.every((entry) => entry.buttons.length <= 256),
  Math.max(...pages.map((entry) => entry.buttons.length)),
);
check(
  "every menu page has a button",
  pages.filter((entry) => entry.kind !== "custom").every((entry) => entry.buttons.length > 0),
  pages.filter((entry) => entry.kind !== "custom" && entry.buttons.length === 0).map((entry) => entry.title).join(" | "),
);
check(
  "every image path is a real file",
  pages
    .flatMap((entry) => entry.images)
    .every((image) => fs.existsSync(path.join(ROOT, "RP", image.source))),
  pages.flatMap((entry) => entry.images).map((image) => image.source).join(" | "),
);

// ---- 6. report ----------------------------------------------------------
const failed = results.filter((entry) => !entry.pass);
const report = [
  "# Probe test report",
  "",
  `Checks: ${results.length}. Failed: ${failed.length}. Pages built: ${pages.length}.`,
  "",
  "| # | Check | Result | Detail |",
  "|---|---|---|---|",
  ...results.map(
    (entry, index) => `| ${index + 1} | ${entry.name} | ${entry.pass ? "pass" : "**FAIL**"} | ${escapeCell(entry.detail)} |`,
  ),
  "",
  "## Pages the script built",
  "",
  ...pages.map(
    (entry, index) =>
      `${index + 1}. **${escapeCell(entry.title)}** (${entry.kind}) — ${
        entry.buttons.length ? entry.buttons.map((button) => escapeCell(button.text)).join(" · ") : "no buttons"
      }`,
  ),
];
function escapeCell(text) {
  return String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
}
fs.writeFileSync(path.join(OUT, "probe-report.md"), report.join("\n") + "\n");

// An HTML model of the main screens. It is a drawing of the form data, not a
// game screenshot.
const COLORS = {
  "0": "#000", "1": "#0000aa", "2": "#00aa00", "3": "#00aaaa", "4": "#aa0000",
  "5": "#aa00aa", "6": "#ffaa00", "7": "#aaaaaa", "8": "#555555", "9": "#5555ff",
  a: "#55ff55", b: "#55ffff", c: "#ff5555", d: "#ff55ff", e: "#ffff55", f: "#ffffff",
};
function coloured(text) {
  const out = [];
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "§" && COLORS[text[i + 1]]) {
      if (open) out.push("</span>");
      out.push(`<span style="color:${COLORS[text[i + 1]]}">`);
      open = true;
      i++;
      continue;
    }
    out.push(text[i].replace("&", "&amp;").replace("<", "&lt;"));
  }
  if (open) out.push("</span>");
  return out.join("");
}
const SHOW = [
  "UI Probe · 2.3.0",
  "T1 · icon path",
  "T1 A",
  "T2 · MessageForm icon",
  "T3a · ActionForm",
  "T4 · image",
  "T4 A · one argument",
  "T4 A · 16 px",
  "T5 · module 2.4.0",
  "T5 · 2.4.0",
];
// One frame per distinct page. A page that is opened twice is drawn once.
const seen = new Set();
const shown = pages.filter((entry) => {
  if (!SHOW.some((title) => entry.title.includes(title))) return false;
  const key = [
    entry.title,
    entry.lines.join("|"),
    entry.buttons.map((button) => button.text).join("|"),
    entry.images.map((image) => image.source).join("|"),
  ].join("#");
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});
const frames = shown
  .map(
    (entry) => `<section class="phone"><h2>${coloured(entry.title)}</h2>
      <div class="body">${entry.lines.map((line) => `<p>${coloured(line)}</p>`).join("")}</div>
      <div class="buttons">${entry.buttons
        .map((button) => `<div class="button">${coloured(button.text)}${button.icon ? '<span class="icon">icon</span>' : ""}</div>`)
        .join("")}</div>
      ${entry.images.map((image) => `<div class="image">image ${image.source} · ${image.args} arg</div>`).join("")}
    </section>`,
  )
  .join("\n");
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>UI probe screens</title>
<style>
  body { margin: 0; padding: 24px; background: #15161a; color: #e8e8ee; font-family: ui-monospace, Menlo, monospace; }
  h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
  .note { color: #9aa0b0; font-size: 12px; margin: 0 0 20px; }
  .row { display: flex; flex-wrap: wrap; gap: 18px; }
  .phone { width: 260px; background: #23252c; border: 1px solid #363945; border-radius: 14px; padding: 14px; }
  .phone h2 { font-size: 13px; margin: 0 0 10px; letter-spacing: .02em; }
  .body p { margin: 0 0 6px; font-size: 11px; line-height: 1.45; white-space: pre-wrap; }
  .buttons { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
  .button { background: #6f727d; color: #101014; border-radius: 3px; padding: 7px 8px; font-size: 11px; white-space: pre-wrap; display: flex; justify-content: space-between; gap: 8px; }
  .icon { color: #1b1b1f; opacity: .65; font-size: 10px; }
  .image { margin-top: 10px; border: 1px dashed #5a5e6b; color: #9aa0b0; font-size: 10px; padding: 8px; text-align: center; }
</style></head>
<body>
  <h1>UI probe: the form pages the script builds</h1>
  <p class="note">${results.length} checks, ${failed.length} failed, ${pages.length} pages built. Model of the form data, drawn to look like a phone form. This is not a game screenshot.</p>
  <div class="row">${frames}</div>
</body></html>
`;
fs.writeFileSync(path.join(OUT, "ui-probe-pages.html"), html);

// ---- 7. print -----------------------------------------------------------
console.log(`checks: ${results.length}, failed: ${failed.length}, pages: ${pages.length}`);
for (const entry of results) {
  if (!entry.pass) console.log(`FAIL ${entry.name} :: ${entry.detail}`);
}
console.log(`report: ${path.relative(process.cwd(), path.join(OUT, "probe-report.md"))}`);
console.log(`model:  ${path.relative(process.cwd(), path.join(OUT, "ui-probe-pages.html"))}`);
if (failed.length) {
  console.error("FAIL");
  process.exit(1);
}
console.log("PASS");
