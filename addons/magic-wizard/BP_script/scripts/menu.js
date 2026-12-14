// The Chalk Book: a storage screen for the circle.
//
// The tab row sits at the top of every page. The bottom of the Circle page
// holds nine slots. Tap a sigil in the Sigils tab, then tap a slot, and the
// sigil goes into the circle. Every slot shows the picture of its chalk.
//
// Bedrock forms hold buttons and text, not real slots, so the slots are
// buttons with an icon, and the circle is drawn with text.
import { system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { heldItem, playerStats, safe } from "./state.js";
import { makeFromCode, readCode } from "./circles.js";
import { BODIES, DIRECTIONS, MATERIALS, PRICES, SIZES, STRENGTHS, parseSentence } from "./words.js";
import { RUNES, SHAPES } from "./runes.js";
import { RING_EMC, getEmc } from "./emc.js";

export const BOOK_RINGS = 9;
// A bone is the blood you draw with.
export const BLOOD_ID = "minecraft:bone";
export const BLOOD_HEALTH = 4;

// One book for each player and each chalk.
const books = new Map();
// The chalk tapped in the Chalk tab, and the sigil tapped in the Sigils tab.
const chosen = new Map();
const pending = new Map();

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

// The chalk of the book: the one tapped in the Chalk tab, or else the one in
// your hand.
function activeRune(player) {
  const id = chosen.get(player.id);
  return (id && RUNES[id]) || heldRune(player);
}

// The sigil that the next empty slot takes.
function pendingRune(player, rune) {
  const key = pending.get(player.id);
  return (key && RUNES[Object.keys(RUNES).find((id) => RUNES[id].key === key)]) || rune;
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

function runeByKey(key) {
  return Object.values(RUNES).find((rune) => rune.key === key);
}

// The picture of one chalk, taken from its item icon.
function chalkIcon(rune) {
  return `textures/items/chalk_${rune.key}`;
}

function healthOf(player) {
  return safe("health", () => player.getComponent("minecraft:health")?.currentValue) ?? 20;
}

function offhandOf(player) {
  const equippable = safe("equippable", () => player.getComponent("minecraft:equippable"));
  if (!equippable) return undefined;
  return safe("offhand", () => equippable.getEquipment("Offhand"));
}

// Every chalk in the bag, with how many.
function bagChalks(player) {
  const container = safe("bag", () => player.getComponent("minecraft:inventory")?.container);
  const found = new Map();
  if (!container) return found;
  for (let slot = 0; slot < container.size; slot++) {
    const item = safe("bag slot", () => container.getItem(slot));
    if (!item || !RUNES[item.typeId]) continue;
    found.set(item.typeId, (found.get(item.typeId) ?? 0) + item.amount);
  }
  return found;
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

// The chalk of the page and the book that belongs to it.
function bookFor(player) {
  const rune = activeRune(player);
  if (!rune) {
    player.sendMessage("§7Hold a chalk, or carry one, to open its book.");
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

function addButton(form, actions, label, action, icon) {
  if (icon) form.button(label, icon);
  else form.button(label);
  actions.push(action);
}

// The tab row. It is the first row of every page, so it is always at hand.
function tabs(player, form, actions) {
  addButton(form, actions, "§6▣ Circle", () => openBoard(player));
  addButton(form, actions, "§e✦ Sigils", () => openSigils(player));
  addButton(form, actions, "§b▤ Chalk", () => openChalk(player));
  addButton(form, actions, "§d✎ Words", () => openWords(player));
  addButton(form, actions, "§5◈ Magic", () => openMagic(player));
  addButton(form, actions, "§8Close", () => {});
}

// ---- The circle over the slots ------------------------------------------
// The rings are drawn as a list of slots at the top of the page, so the circle
// sits over the storage area.
function circleText(book) {
  const lines = [`§8──── ${book.shape}, ${book.rings.length} of ${BOOK_RINGS} rings ────`];
  for (let i = 0; i < BOOK_RINGS; i++) {
    const ring = book.rings[i];
    const cursor = i === book.pick ? "§a▸" : "§8▸";
    if (!ring) {
      lines.push(`${cursor} §8[${i + 1}] ····`);
      continue;
    }
    const rune = runeByKey(ring.key);
    const words = ringCode(ring).split(" ").slice(1).join(" ");
    lines.push(`${cursor} §8[${i + 1}] ${rune?.colour ?? ""}${rune?.name ?? ring.letter} §7${words}`);
  }
  return lines.join("\n");
}

export function openChalkMenu(player) {
  openBoard(player);
}

function openBoard(player) {
  const found = bookFor(player);
  if (!found) return;
  const { rune, book } = found;
  const sigil = pendingRune(player, rune);
  const body = [
    circleText(book),
    `§7Chalk ${rune.colour}${rune.name}  §7Sigil ${sigil.colour}${sigil.name}${book.blood ? "  §cblood" : ""}`,
    `§7Code: §f${codeOf(book)}`,
  ].join("\n");
  const form = new ActionFormData().title("§5The Chalk Book").body(body);
  const actions = [];
  tabs(player, form, actions);
  for (let i = 0; i < BOOK_RINGS; i++) {
    const ring = book.rings[i];
    if (ring) {
      const ringRune = runeByKey(ring.key) ?? rune;
      const words = ringCode(ring).split(" ").slice(1).join(" ");
      addButton(
        form,
        actions,
        `§8[${i + 1}] ${ringRune.colour}${ringRune.name}§8 ${words}`,
        () => {
          book.pick = i;
          openBoard(player);
        },
        chalkIcon(ringRune),
      );
      continue;
    }
    addButton(
      form,
      actions,
      `§8[${i + 1}] empty §7${sigil.colour}${sigil.name}`,
      () => {
        book.rings.push({ key: sigil.key, letter: sigil.letter });
        book.pick = book.rings.length - 1;
        openBoard(player);
      },
      chalkIcon(sigil),
    );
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
  addButton(form, actions, `§eShape: ${book.shape}`, () => openShapes(player));
  addButton(form, actions, book.blood ? "§cDraw with blood: §aon" : "§cDraw with blood: §7off", () =>
    toggleBlood(player),
  );
  addButton(form, actions, "§a§lPlace it on the block you look at", () => drawBook(player));
  addButton(form, actions, "§7Clear the book", () => {
    book.rings = [];
    book.pick = -1;
    book.blood = false;
    book.name = "";
    book.shape = "circle";
    openBoard(player);
  });
  pick(player, form, actions);
}

// ---- The Chalk tab: the chalk you carry --------------------------------
function openChalk(player) {
  const found = bookFor(player);
  const form = new ActionFormData().title("§bChalk").body("§7The chalk in your bag. Tap one to open its book.");
  const actions = [];
  tabs(player, form, actions);
  const bag = bagChalks(player);
  for (const [typeId, amount] of bag) {
    const rune = RUNES[typeId];
    if (!rune) continue;
    const here = found && found.rune.key === rune.key ? "§a> " : "§8  ";
    addButton(
      form,
      actions,
      `${here}${rune.colour}${rune.name} §8x${amount}`,
      () => {
        chosen.set(player.id, typeId);
        pending.set(player.id, rune.key);
        openBoard(player);
      },
      chalkIcon(rune),
    );
  }
  if (!bag.size) {
    player.sendMessage("§7No chalk in your bag. Use §f/function magic_chalk§7.");
  }
  pick(player, form, actions);
}

// ---- The Sigils tab: every sigil of the chalk --------------------------
function openSigils(player) {
  const found = bookFor(player);
  if (!found) return;
  const { rune, book } = found;
  const sigil = pendingRune(player, rune);
  const form = new ActionFormData()
    .title(`§e${rune.name} sigils`)
    .body(
      `§7Tap a sigil, then a slot on the Circle page.\n§7Now: §f${sigil.colour}${sigil.name}§7, ${book.rings.length} of ${BOOK_RINGS} rings.`,
    );
  const actions = [];
  tabs(player, form, actions);
  for (const item of Object.values(RUNES)) {
    const here = item.key === sigil.key ? "§a> " : "§8  ";
    addButton(
      form,
      actions,
      `${here}${item.colour}${item.name} §8(${item.letter})`,
      () => {
        pending.set(player.id, item.key);
        player.sendMessage(`§7The next slot takes ${item.colour}${item.name}§7.`);
        openSigils(player);
      },
      chalkIcon(item),
    );
  }
  pick(player, form, actions);
}

// ---- The Words tab -----------------------------------------------------
function openWords(player) {
  const found = bookFor(player);
  if (!found) return;
  const { rune, book } = found;
  const ring = pickedRing(book);
  const form = new ActionFormData()
    .title("§dWords")
    .body(
      ring
        ? `§7Ring ${book.pick + 1} is ${runeByKey(ring.key)?.colour ?? ""}${runeByKey(ring.key)?.name ?? ring.letter}§7. Tap a word.`
        : "§7Tap a slot on the Circle page first.",
    );
  const actions = [];
  tabs(player, form, actions);
  addButton(form, actions, "§eWhere it works", () => openWhere(player));
  addButton(form, actions, "§eHow hard and how wide", () => openHow(player));
  addButton(form, actions, "§6Material and price", () => openMagic(player));
  if (ring) {
    addButton(form, actions, `§8Words now: §f${ringCode(ring).split(" ").slice(1).join(" ") || "none"}`, () =>
      openWords(player),
    );
  }
  pick(player, form, actions);
}

// ---- Where and how hard ------------------------------------------------
function openWhere(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const form = new ActionFormData().title("§eWhere it works").body("§7Tap a place for the picked ring.");
  const actions = [];
  tabs(player, form, actions);
  for (const dir of DIRECTIONS) {
    addButton(form, actions, dir, () => {
      if (!setRing(player, book, { dir })) return;
      openWhere(player);
    });
  }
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
  tabs(player, form, actions);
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
  pick(player, form, actions);
}

function setRing(player, book, words) {
  const ring = pickedRing(book);
  if (!ring) {
    player.sendMessage("§7Tap a slot on the Circle page first.");
    openBoard(player);
    return false;
  }
  Object.assign(ring, words);
  return true;
}

// ---- The Magic tab: materials and prices -------------------------------
function openMagic(player) {
  const form = new ActionFormData()
    .title("§5The magic")
    .body(
      `§7Material changes the power, the life and the cost.\n§7A price makes a ring pay every time it works.\n§6EMC §f${getEmc(player)}  §cHealth §f${Math.round(healthOf(player))}`,
    );
  const actions = [];
  tabs(player, form, actions);
  addButton(form, actions, "§7Material", () => openMaterial(player));
  addButton(form, actions, "§6Price", () => openPrice(player));
  addButton(form, actions, "§dReady-made circles", () => openCircles(player));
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
  tabs(player, form, actions);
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
  tabs(player, form, actions);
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

// ---- Ready-made circles ------------------------------------------------
// Each one is a full sentence. The list holds the circles of the chalk of the
// page, so the flame chalk shows the fire circles.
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
  tabs(player, form, actions);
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
      openBoard(player);
    });
  }
  if (!all && list.length < PRESETS.length) {
    addButton(form, actions, "§dAll the circles", () => openCircles(player, true));
  }
  addButton(form, actions, "§8Back", () => openMagic(player));
  pick(player, form, actions);
}

// ---- The shape ---------------------------------------------------------
export function openShapes(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  const form = new ActionFormData().title("§5The shape").body(`§7Now: §f${book.shape}`);
  const actions = [];
  tabs(player, form, actions);
  for (const shape of SHAPES) {
    addButton(form, actions, shape, () => {
      book.shape = shape;
      openShapes(player);
    });
  }
  addButton(form, actions, "§8Back", () => openBoard(player));
  pick(player, form, actions);
}

function drawBook(player) {
  const found = bookFor(player);
  if (!found) return;
  const { book } = found;
  if (!book.rings.length) {
    player.sendMessage("§7Place at least one ring on the circle first.");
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
    openBoard(player);
    return;
  }
  book.blood = !book.blood;
  player.sendMessage(
    book.blood
      ? `§cBlood on. The circle takes ${BLOOD_HEALTH} health to draw.`
      : "§7Blood off. The circle uses plain chalk.",
  );
  openBoard(player);
}

export function bookHelp(player) {
  const rune = activeRune(player);
  player.sendMessage("§dThe Chalk Book§7: a storage screen for your circle.");
  player.sendMessage(
    rune
      ? `§7The Chalk tab holds your chalk. Now: ${rune.colour}${rune.name}§7.`
      : "§7Carry a chalk, then tap it in the Chalk tab.",
  );
  player.sendMessage("§7Tap a sigil in the Sigils tab, then tap an empty slot. The sigil goes into the circle.");
  player.sendMessage("§7Tap a full slot to pick it. The Words tab changes the picked ring.");
  player.sendMessage("§7The tabs sit at the top of every page. Place it puts the circle on the block you look at.");
}
