// The word layer. A ring is a rune plus a few words around it:
//   F up 3 x2      flame, upward, 3 blocks, twice
//   I -4 and       ice, 4 blocks back through the middle, and it hits players
//   #forge F up 3  a circle named forge
// Words only change where and how hard a ring works, never what it is.
import { SHAPES, parseRune } from "./runes.js";

export const DIRECTIONS = [
  "ground",
  "sky",
  "forward",
  "backward",
  "left",
  "right",
  "up",
  "down",
  "diagonal",
  "inward",
  "outward",
  "all",
];

export const DIRECTION_HELP = {
  ground: "on the floor at the middle",
  sky: "in the air above the middle",
  forward: "in the way you looked when you drew it",
  backward: "behind the middle",
  left: "to your left",
  right: "to your right",
  up: "straight above the middle",
  down: "straight below the middle",
  diagonal: "forward and to the right",
  inward: "pushes and pulls toward the middle",
  outward: "pushes and pulls away from the middle",
  all: "the whole circle, every ring",
};

export const MAX_TIMES = 3;

// Strength is how hard one ring works. The price multiplies it.
export const STRENGTHS = {
  weak: { key: "weak", power: 0.5, label: "half power" },
  strong: { key: "strong", power: 2, label: "twice the power" },
  mighty: { key: "mighty", power: 3, label: "three times the power" },
};

// Size is how wide the whole circle is. The first size word in the circle wins.
export const SIZES = {
  tiny: { key: "tiny", scale: 0.6, label: "a small circle" },
  small: { key: "small", scale: 0.8, label: "a tighter circle" },
  large: { key: "large", scale: 1.5, label: "a wider circle" },
  huge: { key: "huge", scale: 2, label: "a very wide circle" },
};

// The material the circle is drawn with. The first material word wins.
// chalk is the normal way; the rest trade power, life or a wound for it.
export const MATERIALS = {
  chalk: { key: "chalk", power: 1, life: 1, blood: 0, noPlayers: false, label: "plain chalk, the normal way" },
  ash: { key: "ash", power: 0.75, life: 1, blood: 0, noPlayers: false, label: "weaker, but it asks nothing" },
  salt: { key: "salt", power: 1.4, life: 0.5, blood: 0, noPlayers: true, label: "strong on mobs, never on players" },
  ink: { key: "ink", power: 1, life: 2, blood: 0, noPlayers: false, label: "lasts twice as long" },
  bone: { key: "bone", power: 1.5, life: 1, blood: 4, noPlayers: false, label: "strong, and takes 4 health to draw" },
  nether: {
    key: "nether",
    power: 1.5,
    life: 0.5,
    blood: 0,
    blaze: 1,
    nether: true,
    noPlayers: false,
    label: "strong, and takes 1 blaze powder to draw",
  },
};

export function materialHelp() {
  return Object.values(MATERIALS)
    .map((word) => `§f${word.key}§7 ${word.label}`)
    .join("\n");
}

// Power stops here, so one ring cannot flatten a village in a second.
export const MAX_POWER = 6;

// Body words change what a ring does to a mob. They need the nether material.
export const BODIES = {
  calm: { key: "calm", label: "the mob stops fighting and mends" },
  follow: { key: "follow", label: "the mob walks after you" },
  guard: { key: "guard", label: "the mob fights the monsters near it" },
};

export function bodyHelp() {
  return Object.values(BODIES)
    .map((word) => `§f${word.key}§7 ${word.label}`)
    .join("\n");
}

export function powerHelp() {
  const lines = Object.values(STRENGTHS).map((word) => `§f${word.key}§7 ${word.label}`);
  lines.push(...Object.values(SIZES).map((word) => `§f${word.key}§7 ${word.label}`));
  return lines.join("\n");
}

// Equivalent exchange: a price word makes the circle pay before it works.
// More value taken, more power given.
export const PRICES = {
  mana: { key: "mana", power: 1, label: "6 mana" },
  blood: { key: "blood", power: 2, label: "3 of your health" },
  item: { key: "item", power: 1.5, label: "1 item from your off hand" },
  soul: { key: "soul", power: 3, label: "the life of one mob in the circle" },
  emc: { key: "emc", power: 1.2, label: "100 EMC from your store" },
};

export function priceHelp() {
  return Object.values(PRICES)
    .map((price) => `§f${price.key}§7 ${price.label}, power x${price.power}`)
    .join("\n");
}

export function directionHelp() {
  return DIRECTIONS.map((word) => `§f${word}§7 ${DIRECTION_HELP[word]}`).join("\n");
}

// Read a sentence into rings. Each ring is a rune plus the words that follow it.
export function parseSentence(message) {
  const tokens = (message ?? "").trim().split(/[\s,]+/).filter(Boolean);
  let shape;
  let start = 0;
  if (tokens.length && SHAPES.includes(tokens[0].toLowerCase())) {
    shape = tokens[0].toLowerCase();
    start = 1;
  }
  const rings = [];
  let sigil;
  const last = () => rings[rings.length - 1];
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    const rune = parseRune(token);
    if (rune) {
      rings.push({ rune, mod: {} });
      continue;
    }
    if (token.startsWith("#")) {
      // a named sigil: the whole circle answers to this name
      const name = lower.slice(1);
      if (!/^[a-z0-9]{1,12}$/.test(name)) {
        return { shape, rings: [], error: "a sigil name is 1 to 12 letters or digits" };
      }
      sigil = name;
      continue;
    }
    if (!last()) return { shape, rings: [], error: `"${token}" needs a rune before it` };
    if (DIRECTIONS.includes(lower)) {
      last().mod.dir = lower;
      continue;
    }
    if (/^-?\d+$/.test(token)) {
      const value = Number(token);
      if (value === 0 || Math.abs(value) > 9) {
        return { shape, rings: [], error: "a distance is 1 to 9, or -1 to -9" };
      }
      last().mod.dist = value;
      continue;
    }
    if (/^x[1-9]$/i.test(lower)) {
      const value = Number(lower.slice(1));
      if (value > MAX_TIMES) return { shape, rings: [], error: `a repeat stops at x${MAX_TIMES}` };
      last().mod.times = value;
      continue;
    }
    if (lower === "and") {
      // the ring also works on players, not only on mobs
      last().mod.hitPlayers = true;
      continue;
    }
    if (lower === "not") {
      // wind pulls, weight pushes
      last().mod.not = true;
      continue;
    }
    if (STRENGTHS[lower]) {
      last().mod.strength = STRENGTHS[lower].key;
      continue;
    }
    if (SIZES[lower]) {
      // the size word belongs to the whole circle, not to one ring
      last().mod.size = SIZES[lower].key;
      continue;
    }
    if (MATERIALS[lower]) {
      // the material belongs to the whole circle, like the size word
      last().mod.material = MATERIALS[lower].key;
      continue;
    }
    if (BODIES[lower]) {
      // a body word changes the mob, and needs the nether material
      last().mod.body = BODIES[lower].key;
      continue;
    }
    if (PRICES[lower]) {
      // the ring is paid for, and pays more power because of it
      if (last().mod.price) return { shape, rings: [], error: "one price for each rune" };
      last().mod.price = PRICES[lower].key;
      continue;
    }
    return { shape, rings: [], error: `I do not know the word "${token}"` };
  }
  return { shape, rings, name: sigil, error: undefined };
}

// The circle written as words, for the chat and for the copy line.
export function wordsOf(circle) {
  const head = circle.name ? `#${circle.name} ` : "";
  return head + circle.runes
    .map((rune, i) => {
      const mod = circle.mods?.[i] ?? {};
      let text = rune.letter;
      if (mod.dir) text += " " + mod.dir;
      if (mod.dist !== undefined) text += " " + mod.dist;
      if (mod.times) text += " x" + mod.times;
      if (mod.hitPlayers) text += " and";
      if (mod.not) text += " not";
      if (mod.strength) text += " " + mod.strength;
      if (mod.size) text += " " + mod.size;
      if (mod.material) text += " " + mod.material;
      if (mod.body) text += " " + mod.body;
      if (mod.price) text += " " + mod.price;
      return text;
    })
    .join(" ");
}

// Where a ring works. No point means "the band of floor this ring covers".
export function targetPoint(circle, mod, fallback) {
  const dir = mod.dir;
  if (!dir || dir === "all" || dir === "inward" || dir === "outward") return undefined;
  const d = mod.dist ?? fallback;
  const fx = circle.fx ?? 1;
  const fz = circle.fz ?? 0;
  const rx = -fz;
  const rz = fx;
  const at = (dx, dz) => ({ x: circle.x + dx, y: circle.y + 1, z: circle.z + dz });

  if (dir === "forward") return at(fx * d, fz * d);
  if (dir === "backward") return at(-fx * d, -fz * d);
  if (dir === "right") return at(rx * d, rz * d);
  if (dir === "left") return at(-rx * d, -rz * d);
  if (dir === "diagonal") return at(((fx + rx) * d) / Math.SQRT2, ((fz + rz) * d) / Math.SQRT2);
  if (dir === "ground") return { x: circle.x, y: circle.y + 0.2, z: circle.z, wide: Math.abs(d) };
  if (dir === "sky") return { x: circle.x, y: circle.y + 2 + Math.abs(d), z: circle.z, wide: Math.abs(d) };
  if (dir === "up") return { x: circle.x, y: circle.y + d, z: circle.z };
  if (dir === "down") return { x: circle.x, y: circle.y - d, z: circle.z };
  return undefined;
}

// The words on one ring, for the read-out in chat.
export function describeRing(rune, mod, index) {
  const parts = [`${index + 1}: §f${rune.letter}§7 ${rune.name}`];
  if (mod.dir) parts.push(`§e${mod.dir}`);
  if (mod.dist !== undefined) parts.push(`§e${mod.dist}`);
  if (mod.times) parts.push(`§ex${mod.times}`);
  if (mod.hitPlayers) parts.push("§eand");
  if (mod.not) parts.push("§enot");
  if (mod.strength) parts.push(`§e${mod.strength}`);
  if (mod.size) parts.push(`§e${mod.size}`);
  if (mod.material) parts.push(`§e${mod.material}`);
  if (mod.body) parts.push(`§a${mod.body}`);
  if (mod.price) parts.push(`§6${mod.price}`);
  return parts.join("§7 ");
}
