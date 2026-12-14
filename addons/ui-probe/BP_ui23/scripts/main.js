// UI Probe: the five tests.
// Each test isolates one question, so a bad path in one test cannot stop another.
import { world, system } from "@minecraft/server";
import { ActionFormData, MessageFormData, CustomForm } from "@minecraft/server-ui";

const ICON_PLAIN = "textures/ui_probe/icon_a";
const ICON_PNG = "textures/ui_probe/icon_a.png";
const ICON_VANILLA = "textures/items/compass";
const SIZES = [16, 64, 256, 1024];
const ASKED = "2.3.0";
// The docs say image(src, pack) and call pack "the resource pack identifier".
// It is not clear if that is the name or the UUID, so T4 tries both.
const RP_NAME = "UI Probe Textures";
const RP_UUID = "b1a0c001-0000-4000-8000-000000000031";
const WAYS = [
  { id: "A", label: "one argument", pack: undefined },
  { id: "B", label: "pack name", pack: RP_NAME },
  { id: "C", label: "pack UUID", pack: RP_UUID },
];

function say(player, text) {
  player.sendMessage("§8[probe]§r " + text);
}

// Show a form, then run the action of the button that was tapped.
function pick(player, form, actions) {
  form
    .show(player)
    .then((response) => {
      if (response.canceled || response.selection === undefined) return;
      const action = actions[response.selection];
      if (action) system.run(() => action());
    })
    .catch((error) => say(player, "§cshow() failed: " + error));
}

function menu(player) {
  const form = new ActionFormData()
    .title("§bUI Probe §8· " + ASKED)
    .body(
      [
        "§7Five tests for the open questions.",
        "§7Tap one, look, then write the answer.",
        "§8T1 icon path · T2 message icon",
        "§8T3 line break · T4 image size · T5 2.4.0",
      ].join("\n"),
    );
  const actions = [];
  form.button("§eT1 · icon path (.png?)");
  actions.push(() => t1Menu(player));
  form.button("§eT2 · MessageForm icon");
  actions.push(() => t2(player));
  form.button("§eT3 · line break");
  actions.push(() => t3Menu(player));
  form.button("§eT4 · image size");
  actions.push(() => t4Menu(player));
  form.button("§eT5 · module 2.4.0");
  actions.push(() => t5(player));
  form.button("§8About this pack");
  actions.push(() => about(player));
  pick(player, form, actions);
}

// ---- T1: does a custom icon path need .png? ------------------------------
function t1Menu(player) {
  const form = new ActionFormData()
    .title("§bT1 · icon path")
    .body(
      [
        "§7Three buttons, three paths.",
        "§7A: §ftextures/ui_probe/icon_a",
        "§7B: §ftextures/ui_probe/icon_a.png",
        "§7C: §ftextures/items/compass",
        "",
        "§7The picture is a green diamond.",
      ].join("\n"),
    );
  const actions = [];
  form.button("§fA · no .png");
  actions.push(() => t1One(player, "A", ICON_PLAIN));
  form.button("§fB · with .png");
  actions.push(() => t1One(player, "B", ICON_PNG));
  form.button("§fC · vanilla icon");
  actions.push(() => t1One(player, "C", ICON_VANILLA));
  form.button("§8Back");
  actions.push(() => menu(player));
  pick(player, form, actions);
}

function t1One(player, tag, icon) {
  const form = new ActionFormData()
    .title("§bT1 " + tag)
    .body("§7Look at the button under this text.\n§7Does it show the green diamond?");
  let added = true;
  try {
    form.button("§fThe test button", icon);
  } catch (error) {
    added = false;
    say(player, "§cbutton() threw for " + tag + ": " + error);
  }
  form.button("§8Back");
  form
    .show(player)
    .then((response) => {
      if (response.canceled) return;
      if (!added) {
        say(player, "§c" + tag + ": the picture could not be added at all.");
      } else {
        say(player, "§7" + tag + ": write down picture or no picture.");
      }
      system.run(() => t1Menu(player));
    })
    .catch((error) => say(player, "§cshow() threw for " + tag + ": " + error));
}

// ---- T2: does a MessageForm button take an icon? -------------------------
function t2(player) {
  const form = new MessageFormData()
    .title("§bT2 · MessageForm icon")
    .body(
      "§7Button 2 gets an icon path as a second word.\n§7Does button 2 show the green diamond?\n\n§7Button 1 gets no icon.",
    );
  let result = "ok";
  try {
    form.button1("§fOne §8(no icon)");
    form.button2("§fTwo §8(icon)", ICON_PNG);
  } catch (error) {
    result = "threw: " + error;
  }
  form
    .show(player)
    .then((response) => {
      if (response.canceled) return;
      if (result === "ok") {
        say(player, "§7T2: write down picture on button 2, or no picture.");
      } else {
        say(player, "§cT2: button2() " + result);
      }
      system.run(() => menu(player));
    })
    .catch((error) => say(player, "§cT2: show() threw: " + error));
}

// ---- T3: is a second line cut? ------------------------------------------
function t3Menu(player) {
  const form = new ActionFormData()
    .title("§bT3 · line break")
    .body(
      "§7Two buttons have the same label, with a line break in it.\n§7One is in an ActionForm, one is in a CustomForm.\n§7Compare them.",
    );
  const actions = [];
  form.button("§fT3a · ActionForm");
  actions.push(() => t3Action(player));
  form.button("§fT3b · CustomForm");
  actions.push(() => t3Custom(player));
  form.button("§8Back");
  actions.push(() => menu(player));
  pick(player, form, actions);
}

function t3Action(player) {
  const form = new ActionFormData()
    .title("§bT3a · ActionForm")
    .body("§7Look at the button. Is the second line there?");
  form.button("§eLine one\n§7Line two");
  form.button("§8Back");
  form
    .show(player)
    .then((response) => {
      if (response.canceled) return;
      say(player, "§7T3a: write down two lines, one line, or one line and dots.");
      system.run(() => t3Menu(player));
    })
    .catch((error) => say(player, "§cT3a: show() threw: " + error));
}

function t3Custom(player) {
  new CustomForm(player, "§bT3b · CustomForm")
    .label("§7Look at the button. Is the second line there?")
    .button("§eLine one\n§7Line two", () => say(player, "§7T3b: the button worked."))
    .closeButton()
    .show()
    .then(() => system.run(() => t3Menu(player)))
    .catch((error) => say(player, "§cT3b: show() threw: " + error));
}

// ---- T4: how big can an image be, and which call works? -----------------
function t4Menu(player) {
  const form = new ActionFormData()
    .title("§bT4 · image")
    .body(
      [
        "§7The docs say §fimage(path, pack)§7. What works?",
        "§7Pick a way to call it, then a size.",
        "",
        "§7A: §fimage(path)",
        "§7B: §fimage(path, pack name)",
        "§7C: §fimage(path, pack UUID)",
        "",
        "§7Colours: 16 red, 64 orange, 256 green, 1024 blue.",
      ].join("\n"),
    );
  const actions = [];
  for (const way of WAYS) {
    form.button(`§f${way.id} · ${way.label}`);
    actions.push(() => t4Sizes(player, way));
  }
  form.button("§8Back");
  actions.push(() => menu(player));
  pick(player, form, actions);
}

function t4Sizes(player, way) {
  const form = new ActionFormData()
    .title(`§bT4 ${way.id} · ${way.label}`)
    .body(
      [
        `§7Call: §f${way.pack === undefined ? "image(path)" : `image(path, "${way.pack}")`}`,
        "§7Open one size three times. If a page waits, note that size.",
        "§7If the picture is missing, the call did nothing.",
      ].join("\n"),
    );
  const actions = [];
  for (const size of SIZES) {
    form.button(`§f${size} px`);
    actions.push(() => t4One(player, size, way));
  }
  form.button("§8Back");
  actions.push(() => t4Menu(player));
  pick(player, form, actions);
}

function t4One(player, size, way) {
  const path = `textures/ui_probe/img_${size}.png`;
  const form = new CustomForm(player, `§bT4 ${way.id} · ${size} px`)
    .label(`§7Way ${way.id}: §f${way.pack === undefined ? "image(path)" : `image(path, "${way.pack}")`}`)
    .label("§7Press Close. If this page waited, note this size.");

  // Both call forms are tried in the open, so a wrong one cannot fail silently.
  try {
    if (way.pack === undefined) {
      form.image(path);
    } else {
      form.image(path, way.pack);
    }
  } catch (error) {
    say(player, `§cT4 ${way.id} ${size} px: image() threw: ` + error);
    say(player, "§7Pictures on this page: §fnone§7. That is the answer for " + way.id + ".");
    system.run(() => t4Sizes(player, way));
    return;
  }

  form.closeButton();
  form
    .show()
    .then(() => {
      say(player, `§7T4 ${way.id} ${size} px closed. Picture seen? Note it.`);
      system.run(() => t4Sizes(player, way));
    })
    .catch((error) => {
      say(player, `§cT4 ${way.id} ${size} px: show() threw: ` + error);
      system.run(() => t4Sizes(player, way));
    });
}

// ---- T5: is the 2.4.0 API here? -----------------------------------------
function t5(player) {
  const form = new CustomForm(player, "§bT5 · module 2.4.0")
    .label("§7This pack asks for §f" + ASKED + "§7.")
    .label(
      "§7The second pack asks for §f2.4.0§7. If it loaded, chat said §aPROBE 2.4.0 loaded§7 at world start.",
    )
    .label("§7What this pack can see:");
  let has = "unknown";
  try {
    has = typeof form.multiButtonRow;
  } catch (error) {
    has = "threw: " + error;
  }
  form.label("§7multiButtonRow: §f" + has);
  form.label("§7If the second pack never prints, the game has no 2.4.0.");
  form.closeButton();
  form
    .show()
    .then(() => system.run(() => menu(player)))
    .catch((error) => say(player, "§cT5: show() threw: " + error));
}

function about(player) {
  say(player, "§7Pack: §fUI Probe Test Pack " + ASKED + "§7, game target 1.26.70.");
  say(player, "§7Open the menu with the §fUI Probe§7 item, or §f/probe:menu§7.");
  say(player, "§7Tests: §f/scriptevent probe:t1§7 ... §fprobe:t5");
  say(player, "§7Questions and answers: §fresearch/bedrock-ui/probe-results.md");
}

// ---- Entry points -------------------------------------------------------
world.afterEvents.itemUse.subscribe((event) => {
  if (event.itemStack?.typeId !== "probe:probe") return;
  const player = event.source;
  if (player?.typeId !== "minecraft:player") return;
  system.run(() => menu(player));
});

world.afterEvents.playerSpawn.subscribe((event) => {
  if (!event.initialSpawn) return;
  event.player.sendMessage(
    "§bUI Probe§7 ready. Use §f/function probe/give§7 to get the item, then tap it.",
  );
});

system.afterEvents.scriptEventReceive.subscribe(
  (event) => {
    const player = event.sourceEntity;
    if (!player || player.typeId !== "minecraft:player") return;
    if (event.id === "probe:menu") menu(player);
    if (event.id === "probe:t1") t1Menu(player);
    if (event.id === "probe:t2") t2(player);
    if (event.id === "probe:t3") t3Menu(player);
    if (event.id === "probe:t4") t4Menu(player);
    if (event.id === "probe:t5") t5(player);
  },
  { namespaces: ["probe"] },
);
