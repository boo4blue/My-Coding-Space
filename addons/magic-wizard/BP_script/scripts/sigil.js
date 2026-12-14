// Sigils: a name that a circle, a spell or a shape can ask for.
//
// A sigil is written with # in a sentence:  #forge F up 3
// You learn its name once with /scriptevent magic:sigil forge, and pay EMC for
// the letters. After that you hold it or put it down for free.
// A named circle only works while its owner holds the same sigil.
import { safe } from "./state.js";
import { getEmc, spendEmc } from "./emc.js";

const KEY = "magic:sigils";
const MAX_LETTERS = 12;

// The EMC price of a name: 100 for each letter, at least 300 and at most 1200.
export function sigilCost(name) {
  const letters = String(name ?? "").length;
  return Math.max(300, Math.min(1200, letters * 100));
}

export function validSigil(name) {
  return /^[a-z0-9]{1,12}$/.test(String(name ?? ""));
}

function load(player) {
  const raw = safe("read sigils", () => player.getDynamicProperty(KEY));
  if (typeof raw !== "string" || !raw) return { known: [], held: "" };
  const data = safe("parse sigils", () => JSON.parse(raw));
  if (!data || typeof data !== "object") return { known: [], held: "" };
  return {
    known: Array.isArray(data.known) ? data.known.filter(validSigil).slice(0, 40) : [],
    held: validSigil(data.held) ? data.held : "",
  };
}

function save(player, book) {
  safe("write sigils", () => player.setDynamicProperty(KEY, JSON.stringify(book)));
}

// The sigil the player holds now, or "" for none.
export function heldSigil(player) {
  return load(player).held;
}

export function knowsSigil(player, name) {
  return load(player).known.includes(name);
}

export function sigilList(player) {
  const book = load(player);
  return { held: book.held, known: book.known.slice() };
}

// Put a sigil down, or take it up again. A new name costs EMC once.
export function takeSigil(player, name) {
  const book = load(player);
  if (book.held === name) {
    player.sendMessage(`§7You already hold §f#${name}§7.`);
    return;
  }
  if (!book.known.includes(name)) {
    const cost = sigilCost(name);
    if (!spendEmc(player, cost)) {
      player.sendMessage(`§cA new sigil costs ${cost} EMC. You have ${getEmc(player)}.`);
      return;
    }
    book.known.push(name);
    player.sendMessage(`§dLearned §f#${name}§7 for §e${cost}§7 EMC.`);
  }
  book.held = name;
  save(player, book);
  player.sendMessage(`§dHolding §f#${name}§7. Named circles of that name answer to you.`);
  safe("sigil sound", () =>
    player.dimension.playSound(
      "beacon.power",
      { x: player.location.x, y: player.location.y + 1, z: player.location.z },
      { pitch: 1.7, volume: 0.5 },
    ),
  );
}

export function dropSigil(player) {
  const book = load(player);
  book.held = "";
  save(player, book);
  player.sendMessage("§7You hold no sigil now.");
}

// /scriptevent magic:sigil        shows the book
// /scriptevent magic:sigil forge  learns or holds #forge
export function showSigil(player, message) {
  const name = String(message ?? "").trim().toLowerCase();
  if (!name) {
    const book = load(player);
    player.sendMessage(`§dSigils§7. Holding: ${book.held ? `§f#${book.held}` : "§8none"}`);
    if (!book.known.length) {
      player.sendMessage("§7You know no sigils yet.");
    } else {
      player.sendMessage(`§7Known: §f${book.known.map((n) => "#" + n).join(" ")}`);
    }
    player.sendMessage("§7Make one with §f/scriptevent magic:sigil forge§7, and put §f#forge§7 in a circle.");
    player.sendMessage(`§7A new sigil costs 100 EMC for each letter, at least 300. Letters: 1 to ${MAX_LETTERS}.`);
    return;
  }
  if (!validSigil(name)) {
    player.sendMessage(`§cA sigil name is 1 to ${MAX_LETTERS} letters or digits, and no spaces.`);
    return;
  }
  takeSigil(player, name);
}
