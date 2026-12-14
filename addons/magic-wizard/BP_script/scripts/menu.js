// The Chalk Book: the menu of the chalk in your hand.
//
// Each chalk has its own colour, so each chalk has its own book. The board
// holds the rings you place. Bedrock cannot drag a button, so a tap places a
// ring, and a tap on a ring picks it for the word buttons.
import { system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { heldItem, playerStats, safe } from "./state.js";
import { circleUnder, makeFromCode, readCode } from "./circles.js";
import { BODIES, DIRECTIONS, MATERIALS, PRICES, SIZES, STRENGTHS, parseSentence } from "./words.js";
import { RUNES, SHAPES } from "./runes.js";
import { RING_EMC, getEmc } from "./emc.js";

export const BOOK_RINGS = 9;
// A bone is the blood you draw with.
export const BLOOD_ID = "minecraft:bone";
export const BLOOD_HEALTH = 4;

// One page for each player and each chalk.
const books = new Map();

export function heldRune(player) {
  const item = heldItem(player);
  return item ? RUNES[item.typeId] : undefined;
}

export function bookOf(player, rune) {
  const key = `${player.id}:${rune.key}`;
  let book = books.get(key);
  if (!book) {
    book = { shape: "circle", name: "", blood: false, rings: [], pick: -1 };
    books.set(key, book);
  }
  return book;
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

function pickedRing(book) {
  return book.rings[book.pick] ?? book.rings[book.rings.length - 1];
}

function healthOf(player) {
  return safe("health", () => player.getComponent("minecraft:health")?.currentValue) ?? 20;
}

function offhandOf(player) {
  const equippable = safe("equippable", () => player.getComponent("minecraft:equippable"));
  if (!equippable) return undefined;
  return safe("offhand", () => equippable.getEquipment("Offhand"));
}

// A bone in the bag is the blood you can draw with.
function hasBlood(player) {
  const container = safe("bag", () => player.getComponent("minecraft:inventory")?.container);
  if (!container) return false;
  for (let slot = 0; slot < container.size; slot++) {
    const item = safe("bag slot", () => container.getItem(slot));
    if (item?.typeId === BLOOD_ID) return true;
  }
  return false;
}

// The chalk in the hand and the book that belongs to it.
function bookFor(player) {
  const rune = heldRune(player);
  if (!rune) {
    player.sendMessage("§7Hold a chalk to open its book.");
    return undefined;
  }
  return { rune, book: bookOf(player, rune) };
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
  const found = bookFor(player);
  if (!found) return;
  const { rune, book } = found;
  const stats = playerStats(player.id);
  const circle = circleUnder(player);
  const body = [
    `§7${rune.colour}${rune.name}§7 chalk. ${book.rings.length ? `${book.rings.length} of ${BOOK_RINGS} rings on the board` : "the board is empty"}.`,
    `§7EMC §f${getEmc(player)}  §cHealth §f${Math.round(healthOf(player))}  §bMana §f${Math.round(stats.mana)}`,
    `§7Code: §f${codeOf(book)}`,
    book.blood ? "§cBlood on: 4 health to draw." : "",
    circle ? `§7You stand in a §f${circle.shape}§7 circle: §f${circle.runes.length} rings` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const form = new ActionFormData().title(`${rune.colour}${rune.name} chalk`).body(body);
  const actions = [];
  addButton(form, actions, `§eThe board §8${book.rings.length}/${BOOK_RINGS}`, () => openBoard(player));
  addButton(form, actions, "§eWhere the picked ring works", () => openWhere(player));
  addButton(form, actions, "§eHow hard and how wide", () => openHow(player));
  addButton(form, actions, book.blood ? "§cDraw with blood: §aon" : "§cDraw with blood: §7off", () =>
    toggleBlood(player),
  );
  addButton(form, actions, `§eShape: ${book.shape}`, () => openShapes(player));
  addButton(form, actions, "§6Material and price", () => openMagic(player));
  addButton(form, actions, "§dReady-made circles", () => openCircles(player));
  addButton(form, actions, "§7Read the circle under you", () => readCode(player));
  addButton(form, actions, "§a§lPlace it on the block you look at", () => drawBook(player));
  addButton(form, actions, "§7Clear the book", () => {
    book.rings = [];
    book.pick = -1;
    book.blood = false;
    book.name = "";
    book.shape = "circle";
    openChalkMenu(player);
  });
  addButton(form, actions, "§8Close", () => {});
  pick(player, form, actions);
}

// ---- The board ----------------------------------------------------------
// Nine cells. Tap an empty cell to place a ring, tap a ring to pick it. The
// cells are read left to right, top to bottom, and that is the ring order.
function openBoard(player) {
  const found = bookFor(player);
  if (!found) return;
  const { rune, book } = found;
  const form = new ActionFormData()
    .title("§eThe board")
    .body(
      "§7Tap an empty cell to place a ring. Tap a ring to pick it, then change its words.\n§7Bedrock cannot drag a button, so a tap does the moving.",
    );
  const actions = [];
  for (let i = 0; i < BOOK_RINGS; i++) {
    const ring = book.rings[i];
    const mark = i === book.pick ? "§a> " : "§8  ";
    if (ring) {
      const ringRune = Object.values(RUNES).find((r) => r.key === ring.key) ?? rune;
      const words = ringCode(ring).split(" ").slice(1).join(" ");
      addButton(form, actions, `${mark}§7${i + 1} ${ringRune.colour}${ringRune.name}§8 ${words}`, () => {
        book.pick = i;
        openBoard(player);
      });
      continue;
    }
    addButton(form, actions, `${mark}§8${i + 1} empty`, () => {
      book.rings.push({ key: rune.key, letter: rune.letter });
      book.pick = book.rings.length - 1;
      openBoard(player);
    });
  }
  addButton(form, actions, "§cTake the picked ring away", () => {
    if (book.pick < 0) {
      player.sendMessage("§7Tap a ring first.");
      openBoard(player);
      return;
    }
    book.rings.splice(book.pick, 1);
    book.pick = Math.min(book.pick, book.rings.length - 1);
    openBoard(player);
  });
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function drawBook(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  if (!book.rings.length) {
    player.sendMessage("§7Place at least one ring on the board.");
    openBoard(player);
    return;
  }
  if (book.blood) book.rings[0].material = "bone";
  makeFromCode(player, codeOf(book));
}

function toggleBlood(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  if (!book.blood && !hasBlood(player)) {
    player.sendMessage("§cYou need a bone to draw with blood.");
    openChalkMenu(player);
    return;
  }
  book.blood = !book.blood;
  player.sendMessage(
    book.blood
      ? `§cBlood on. The circle takes ${BLOOD_HEALTH} health to draw.`
      : "§7Blood off. The circle uses plain chalk.",
  );
  openChalkMenu(player);
}

// ---- Words --------------------------------------------------------------
function openWhere(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const ring = pickedRing(book);
  const form = new ActionFormData()
    .title("§eWhere the ring works")
    .body(ring ? `§7The picked ring is §f${ring.letter}§7. Tap a place.` : "§7Place a ring on the board first.");
  const actions = [];
  for (const dir of DIRECTIONS) {
    addButton(form, actions, dir, () => {
      if (!setRing(player, book, { dir })) return;
      openWhere(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function openHow(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const form = new ActionFormData()
    .title("§eHow hard, how wide")
    .body("§7Strength and size change the ring. A repeat makes it work more than once.");
  const actions = [];
  for (const word of Object.values(STRENGTHS)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { strength: word.key })) return;
      openHow(player);
    });
  }
  for (const word of Object.values(SIZES)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { size: word.key })) return;
      openHow(player);
    });
  }
  addButton(form, actions, "x2 §8works twice", () => {
    if (!setRing(player, book, { times: 2 })) return;
    openHow(player);
  });
  addButton(form, actions, "x3 §8works three times", () => {
    if (!setRing(player, book, { times: 3 })) return;
    openHow(player);
  });
  addButton(form, actions, "and §8also hits players", () => {
    if (!setRing(player, book, { hitPlayers: true })) return;
    openHow(player);
  });
  addButton(form, actions, "not §8wind pulls, weight pushes", () => {
    if (!setRing(player, book, { not: true })) return;
    openHow(player);
  });
  for (const word of Object.values(BODIES)) {
    addButton(form, actions, `${word.key} §8${word.label}`, () => {
      if (!setRing(player, book, { body: word.key })) return;
      openHow(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

function setRing(player, book, words) {
  const ring = pickedRing(book);
  if (!ring) {
    player.sendMessage("§7Place a ring on the board first.");
    openBoard(player);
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
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const form = new ActionFormData()
    .title("§7Material")
    .body("§7The first material word decides for the whole circle. Blood is bone: it takes 4 health.");
  const actions = [];
  for (const material of Object.values(MATERIALS)) {
    const name = material.key === "bone" ? "§cblood §8(bone)" : material.key;
    addButton(form, actions, `${name} §8${material.label}`, () => {
      if (material.key === "bone" && healthOf(player) <= material.blood + 2) {
        player.sendMessage(
          `§cBlood needs more than ${material.blood + 2} health. You have ${Math.round(healthOf(player))}.`,
        );
        openMaterial(player);
        return;
      }
      if (!setRing(player, book, { material: material.key })) return;
      openMaterial(player);
    });
  }
  addButton(form, actions, "§8Back", () => openMagic(player));
  pick(player, form, actions);
}

function openPrice(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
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
        openPrice(player);
        return;
      }
      if (price.key === "blood" && healthOf(player) <= 6) {
        player.sendMessage("§cBlood needs more than 6 health to draw.");
        openPrice(player);
        return;
      }
      if (price.key === "mana" && mana < 6) {
        player.sendMessage("§cMana needs 6 to pay a ring. Wait for the bar to fill.");
        openPrice(player);
        return;
      }
      if (price.key === "item" && !offhandOf(player)) {
        player.sendMessage("§cThe item price needs one item in your off hand.");
        openPrice(player);
        return;
      }
      if (!setRing(player, book, { price: price.key })) return;
      openPrice(player);
    });
  }
  addButton(form, actions, "§8Back", () => openMagic(player));
  pick(player, form, actions);
}

// ---- Ready-made circles -------------------------------------------------
// Each one is a full sentence. The list holds the circles of the chalk in
// your hand, so a flame chalk shows the fire circles.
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

function openCircles(player, all = false) {
  const found = bookFor(player);
  if (!found) return;
  const { rune } = found;
  const list = all ? PRESETS : PRESETS.filter((preset) => preset.code.split(" ")[1] === rune.letter);
  const form = new ActionFormData()
    .title(all ? "§dAll the circles" : `§d${rune.name} circles`)
    .body(
      list.length
        ? "§7Tap one to load it into the book. Then place it on the block you look at."
        : "§7This chalk has no ready circle. Place a ring on the board.",
    );
  const actions = [];
  for (const preset of list) {
    addButton(form, actions, `${preset.name}\n§8${preset.note}`, () => {
      const current = bookFor(player);
      if (!current) return;
      const { book } = current;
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
      book.pick = book.rings.length - 1;
      player.sendMessage(`§d${preset.name}§7 loaded: §f${codeOf(book)}`);
      openChalkMenu(player);
    });
  }
  if (!all && list.length < PRESETS.length) {
    addButton(form, actions, "§dAll the circles", () => openCircles(player, true));
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

// ---- Shapes and help ----------------------------------------------------
export function openShapes(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const form = new ActionFormData().title("§5The shape").body(`§7Now: §f${book.shape}`);
  const actions = [];
  for (const shape of SHAPES) {
    addButton(form, actions, shape, () => {
      book.shape = shape;
      openShapes(player);
    });
  }
  addButton(form, actions, "§8Back", () => openChalkMenu(player));
  pick(player, form, actions);
}

export function bookHelp(player) {
  const rune = heldRune(player);
  player.sendMessage("§dThe Chalk Book§7: each chalk has its own colour and its own book.");
  player.sendMessage(
    rune
      ? `§7You hold the ${rune.colour}${rune.name}§7 chalk, so this book places ${rune.name} rings.`
      : "§7Hold a chalk to open its book.",
  );
  player.sendMessage("§7The board holds the rings. Tap a cell to place one, tap a ring to pick it.");
  player.sendMessage("§7Tap Draw with blood to pay 4 health. You need a bone in your bag.");
  player.sendMessage("§7Place it puts the finished circle on the block you look at.");
}
