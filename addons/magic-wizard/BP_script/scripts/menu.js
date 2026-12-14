// The Chalk Book: a phone menu for the sigils, the words, the circles and the
// prices. Tap a chalk on the ground to open it.
//
// A circle is a sentence and each ring is a word in it. The book builds that
// sentence with buttons, then draws it with the normal rules, so the costs
// (blood, blaze powder, EMC) are the same as when you type the words.
import { system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { heldItem, playerStats, safe } from "./state.js";
import { circleUnder, drawRune, makeFromCode, readCode } from "./circles.js";
import { BODIES, DIRECTIONS, MATERIALS, PRICES, SIZES, STRENGTHS, parseSentence } from "./words.js";
import { RUNES, SHAPES } from "./runes.js";
import { RING_EMC, getEmc } from "./emc.js";

export const BOOK_RINGS = 9;

// One book for each player. It holds the circle that the buttons are building.
const books = new Map();

export function bookOf(player) {
  let book = books.get(player.id);
  if (!book) {
    book = { shape: "circle", name: "", rings: [] };
    books.set(player.id, book);
  }
  return book;
}

function runeOf(id) {
  return RUNES[id];
}

function ringCode(ring) {
  const parts = [ring.letter];
  if (ring.dir) parts.push(ring.dir);
  if (ring.dist !== undefined) parts.push(String(ring.dist));
  if (ring.times) parts.push("x" + ring.times);
  if (ring.hitPlayers) parts.push("and");
  if (ring.not) parts.push("not");
  if (ring.strength) parts.push(ring.strength);
  if (ring.size) parts.push(ring.size);
  if (ring.material) parts.push(ring.material);
  if (ring.body) parts.push(ring.body);
  if (ring.price) parts.push(ring.price);
  return parts.join(" ");
}

// The words that the book would type for you.
export function codeOf(book) {
  const head = [book.shape];
  if (book.name) head.push("#" + book.name);
  const rings = book.rings.map(ringCode);
  return [...head, ...rings].join(" ").trim();
}

function lastRing(book) {
  return book.rings[book.rings.length - 1];
}

function healthOf(player) {
  return safe("health", () => player.getComponent("minecraft:health")?.currentValue) ?? 20;
}

function offhandOf(player) {
  const equippable = safe("equippable", () => player.getComponent("minecraft:equippable"));
  if (!equippable) return undefined;
  return safe("offhand", () => equippable.getEquipment("Offhand"));
}

// Show a form, then run the action for the button that was tapped. The action
// runs on the next tick, so a form can open another form at once.
function pick(player, form, actions) {
  safe("book show", () =>
    form
      .show(player)
      .then((response) => {
        if (response.canceled || response.selection === undefined) return;
        const action = actions[response.selection];
        if (!action) return;
        system.run(() => safe("book action", () => action()));
      })
      .catch(() => {}),
  );
}

function addButton(form, actions, label, action) {
  form.button(label);
  actions.push(action);
}

// ---- The book -----------------------------------------------------------
export function openChalkMenu(player) {
  const book = bookOf(player);
  const item = heldItem(player);
  const rune = item ? runeOf(item.typeId) : undefined;
  const stats = playerStats(player.id);
  const circle = circleUnder(player);
  const body = [
    `§7EMC §f${getEmc(player)}  §cHealth §f${Math.round(healthOf(player))}  §bMana §f${Math.round(stats.mana)}`,
    `§7Code: §f${codeOf(book) || "nothing yet"}`,
    circle ? `§7You stand in a §f${circle.shape}§7 circle: §f${circle.runes.length} rings` : "§7Tap a sigil to add a ring.",
  ].join("\n");
  const form = new ActionFormData().title("§5The Chalk Book").body(body);
  const actions = [];
  if (rune) {
    addButton(form, actions, `§aQuick draw: ${rune.colour}${rune.name}`, () => drawRune(player, rune));
  }
  for (const rune of Object.values(RUNES)) {
    addButton(form, actions, `${rune.colour}${rune.name} §8(${rune.letter})`, () => {
      if (book.rings.length >= BOOK_RINGS) {
        player.sendMessage(`§cThe book has all ${BOOK_RINGS} rings. Draw it, or tap Clear.`);
        return;
      }
      book.rings.push({ key: rune.key, letter: rune.letter });
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§eWords: where it works", () => openWhere(player));
  addButton(form, actions, "§eWords: how hard and how wide", () => openHow(player));
  addButton(form, actions, `§eShape: ${book.shape}`, () => openShapes(player));
  addButton(form, actions, "§6Magic: material and price", () => openMagic(player));
  addButton(form, actions, "§dReady-made circles", () => openCircles(player));
  addButton(form, actions, "§7Read the circle under you", () => readCode(player));
  addButton(form, actions, "§a§lDraw this circle", () => drawBook(player));
  addButton(form, actions, "§7Clear the book", () => {
    book.rings = [];
    book.name = "";
    book.shape = "circle";
    openChalkMenu(player);
  });
  addButton(form, actions, "§8Close", () => {});
  pick(player, form, actions);
}

function drawBook(player) {
  const book = bookOf(player);
  if (!book.rings.length) {
    player.sendMessage("§7Add at least one sigil first.");
    openChalkMenu(player);
    return;
  }
  makeFromCode(player, codeOf(book));
}

// ---- Words --------------------------------------------------------------
function openWhere(player) {
  const book = bookOf(player);
  const form = new ActionFormData()
    .title("§eWhere the ring works")
    .body(`§7The last ring is §f${lastRing(book) ? lastRing(book).letter : "empty"}§7. Tap a place.`);
  const actions = [];
  for (const dir of DIRECTIONS) {
    addButton(form, actions, dir, () => {
      if (!setRing(player, book, { dir })) return;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function openHow(player) {
  const book = bookOf(player);
  const form = new ActionFormData()
    .title("§eHow hard, how wide")
    .body("§7Strength and size change the ring. A repeat makes it work more than once.");
  const actions = [];
  for (const word of Object.values(STRENGTHS)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { strength: word.key })) return;
      openChalkMenu(player);
    });
  }
  for (const word of Object.values(SIZES)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { size: word.key })) return;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "x2 §8works twice", () => {
    if (!setRing(player, book, { times: 2 })) return;
    openChalkMenu(player);
  });
  addButton(form, actions, "x3 §8works three times", () => {
    if (!setRing(player, book, { times: 3 })) return;
    openChalkMenu(player);
  });
  addButton(form, actions, "and §8also hits players", () => {
    if (!setRing(player, book, { hitPlayers: true })) return;
    openChalkMenu(player);
  });
  addButton(form, actions, "not §8wind pulls, weight pushes", () => {
    if (!setRing(player, book, { not: true })) return;
    openChalkMenu(player);
  });
  for (const word of Object.values(BODIES)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { body: word.key })) return;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function setRing(player, book, words) {
  const ring = lastRing(book);
  if (!ring) {
    player.sendMessage("§7Add a sigil first, then its words.");
    openChalkMenu(player);
    return false;
  }
  Object.assign(ring, words);
  return true;
}

// ---- The magic: materials and prices ------------------------------------
function openMagic(player) {
  const form = new ActionFormData()
    .title("§6The magic")
    .body(
      `§7Material changes the power, the life and the cost.\n§7A price makes a ring pay every time it works.\n§6EMC §f${getEmc(player)}  §cHealth §f${Math.round(healthOf(player))}`,
    );
  const actions = [];
  addButton(form, actions, "§7Material", () => openMaterial(player));
  addButton(form, actions, "§6Price", () => openPrice(player));
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function openMaterial(player) {
  const book = bookOf(player);
  const form = new ActionFormData()
    .title("§7Material")
    .body("§7The first material word decides for the whole circle. Blood is bone: it takes 4 health.");
  const actions = [];
  for (const material of Object.values(MATERIALS)) {
    const name = material.key === "bone" ? "§cblood §8(bone)" : material.key;
    addButton(form, actions, `${name} §8${material.label}`, () => {
      if (material.key === "bone" && healthOf(player) <= material.blood + 2) {
        player.sendMessage(`§cBlood needs more than ${material.blood + 2} health. You have ${Math.round(healthOf(player))}.`);
        openChalkMenu(player);
        return;
      }
      if (!setRing(player, book, { material: material.key })) return;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function openPrice(player) {
  const book = bookOf(player);
  const mana = Math.round(playerStats(player.id).mana);
  const form = new ActionFormData()
    .title("§6Price")
    .body(
      `§7A price pays for the ring every time it works, and gives more power.\n§6EMC §f${getEmc(player)}  §cHealth §f${Math.round(healthOf(player))}  §bMana §f${mana}`,
    );
  const actions = [];
  for (const price of Object.values(PRICES)) {
    addButton(form, actions, `${price.key} §8${price.label}, power x${price.power}`, () => {
      if (price.key === "emc" && getEmc(player) < RING_EMC) {
        player.sendMessage(`§cEquivalent exchange needs ${RING_EMC} EMC. You have ${getEmc(player)}.`);
        openChalkMenu(player);
        return;
      }
      if (price.key === "blood" && healthOf(player) <= 6) {
        player.sendMessage("§cBlood needs more than 6 health to draw.");
        openChalkMenu(player);
        return;
      }
      if (price.key === "mana" && mana < 6) {
        player.sendMessage("§cMana needs 6 to pay a ring. Wait for the bar to fill.");
        openChalkMenu(player);
        return;
      }
      if (price.key === "item" && !offhandOf(player)) {
        player.sendMessage("§cThe item price needs one item in your off hand.");
        openChalkMenu(player);
        return;
      }
      if (!setRing(player, book, { price: price.key })) return;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openMagic(player));
  pick(player, form, actions);
}

// ---- Ready-made circles -------------------------------------------------
// Each one is a full sentence. Tap it to load it into the book, so you can add
// more rings and words before you draw it.
export const PRESETS = [
  { name: "Fire Ring", note: "burns every mob in the circle", code: "circle F all strong" },
  { name: "Frost Trap", note: "slows every mob, wide", code: "circle I all large" },
  { name: "Mending Circle", note: "mends you on every pulse", code: "circle M all" },
  { name: "Gate Ring", note: "sends a mob to the nearest circle", code: "circle P all" },
  { name: "Spirit Ring", note: "calls magic rabbits", code: "circle S all ink" },
  { name: "Storm Ring", note: "strikes a mob with lightning", code: "circle L all" },
  { name: "Void Ring", note: "hurts and blinds", code: "circle V all" },
  { name: "Blood Pact", note: "4 health to draw, 3 health for each pulse", code: "circle F all bone blood" },
  { name: "Nether Guard", note: "1 blaze powder, mobs fight for you", code: "circle F all guard nether" },
  { name: "EMC Well", note: `${RING_EMC} EMC for each pulse, 1.2x power`, code: "circle W all emc" },
];

function openCircles(player) {
  const form = new ActionFormData()
    .title("§dReady-made circles")
    .body("§7Tap one to load it into the book. Add your own rings and words, then draw it.");
  const actions = [];
  for (const preset of PRESETS) {
    addButton(form, actions, `${preset.name}\n§8${preset.note}`, () => {
      const book = bookOf(player);
      const parsed = parseSentence(preset.code);
      if (parsed.error) {
        player.sendMessage(`§c${parsed.error}.`);
        return;
      }
      book.shape = parsed.shape ?? "circle";
      book.name = parsed.name ?? "";
      book.rings = parsed.rings.map((ring) => ({
        key: ring.rune.key,
        letter: ring.rune.letter,
        ...ring.mod,
      }));
      player.sendMessage(`§d${preset.name}§7 loaded: §f${codeOf(book)}`);
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

// ---- Shapes and help ----------------------------------------------------
export function openShapes(player) {
  const book = bookOf(player);
  const form = new ActionFormData().title("§5The shape").body(`§7Now: §f${book.shape}`);
  const actions = [];
  for (const shape of SHAPES) {
    addButton(form, actions, shape, () => {
      book.shape = shape;
      openChalkMenu(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

export function bookHelp(player) {
  player.sendMessage("§dThe Chalk Book§7: tap a chalk on the ground to open it.");
  player.sendMessage("§7Tap a sigil to add a ring. Tap Words to say where and how hard it works.");
  player.sendMessage("§7Magic holds the material (blood, nether, salt) and the price (mana, blood, item, soul, emc).");
  player.sendMessage("§7Ready-made circles load a whole sentence into the book. Add to it, then tap Draw.");
  player.sendMessage("§7The code line shows the words. §f/scriptevent magic:say§7 types them by hand.");
}
