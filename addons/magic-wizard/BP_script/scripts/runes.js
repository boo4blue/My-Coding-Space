// The ten runes, their letters, the shapes, and the words the code accepts.

export const SHAPES = ["circle", "triangle", "square", "hexagon", "star"];

// mark: the word this rune leaves on a body. Two different marks make a combo.
export const RUNES = {
  "magic:chalk_flame": { key: "flame", letter: "F", mark: "burn", name: "Flame", colour: "§c", dust: "magic:chalk_flame" },
  "magic:chalk_frost": { key: "frost", letter: "I", mark: "chill", name: "Ice", colour: "§b", dust: "magic:chalk_frost" },
  "magic:chalk_heal": { key: "heal", letter: "M", mark: "life", name: "Mending", colour: "§a", dust: "magic:chalk_heal" },
  "magic:chalk_moon": { key: "moon", letter: "O", mark: "lift", name: "Moon", colour: "§6", dust: "magic:chalk_moon" },
  "magic:chalk_wind": { key: "wind", letter: "W", mark: "push", name: "Wind", colour: "§f", dust: "magic:chalk_wind" },
  "magic:chalk_gravity": { key: "gravity", letter: "G", mark: "pull", name: "Weight", colour: "§5", dust: "magic:chalk_gravity" },
  "magic:chalk_gate": { key: "gate", letter: "P", mark: "port", name: "Gate", colour: "§3", dust: "magic:chalk_gate" },
  "magic:chalk_spirit": { key: "spirit", letter: "S", mark: "spawn", name: "Spirit", colour: "§d", dust: "magic:chalk_spirit" },
  "magic:chalk_storm": { key: "storm", letter: "L", mark: "shock", name: "Storm", colour: "§e", dust: "magic:chalk_storm" },
  "magic:chalk_void": { key: "void", letter: "V", mark: "dark", name: "Void", colour: "§8", dust: "magic:chalk_void" },
};

export const RUNE_BY_LETTER = {};
export const RUNE_BY_KEY = {};
export const RUNE_BY_NAME = {};
for (const rune of Object.values(RUNES)) {
  RUNE_BY_LETTER[rune.letter] = rune;
  RUNE_BY_KEY[rune.key] = rune;
  RUNE_BY_NAME[rune.name.toLowerCase()] = rune;
  RUNE_BY_NAME[rune.key] = rune;
}
RUNE_BY_NAME.ice = RUNE_BY_KEY.frost;
RUNE_BY_NAME.frost = RUNE_BY_KEY.frost;
RUNE_BY_NAME.mend = RUNE_BY_KEY.heal;
RUNE_BY_NAME.healing = RUNE_BY_KEY.heal;
RUNE_BY_NAME.pull = RUNE_BY_KEY.gravity;
RUNE_BY_NAME.weight = RUNE_BY_KEY.gravity;
RUNE_BY_NAME.portal = RUNE_BY_KEY.gate;
RUNE_BY_NAME.gates = RUNE_BY_KEY.gate;
RUNE_BY_NAME.summon = RUNE_BY_KEY.spirit;
RUNE_BY_NAME.lightning = RUNE_BY_KEY.storm;
RUNE_BY_NAME.dark = RUNE_BY_KEY.void;

export const SEAL_NAMES = {
  flame: ["Seal of Fire", "GRAND SEAL OF FIRE"],
  frost: ["Seal of Ice", "GRAND SEAL OF ICE"],
  heal: ["Seal of Life", "GRAND SEAL OF LIFE"],
  moon: ["Seal of the Moon", "GRAND SEAL OF THE MOON"],
  wind: ["Seal of Wind", "GRAND SEAL OF WIND"],
  gravity: ["Seal of Weight", "GRAND SEAL OF WEIGHT"],
  gate: ["Seal of Gates", "GRAND SEAL OF GATES"],
  spirit: ["Seal of Spirits", "GRAND SEAL OF SPIRITS"],
  storm: ["Seal of Storms", "GRAND SEAL OF STORMS"],
  void: ["Seal of the Void", "GRAND SEAL OF THE VOID"],
};

export function codeOf(circle) {
  return circle.runes.map((rune) => rune.letter).join(" ");
}

export function describeRunes() {
  return Object.values(RUNES)
    .map((rune) => `${rune.colour}${rune.letter}§7 ${rune.name}`)
    .join("  ");
}

export function parseRune(token) {
  const upper = token.toUpperCase();
  if (upper.length === 1 && RUNE_BY_LETTER[upper]) return RUNE_BY_LETTER[upper];
  return RUNE_BY_NAME[token.toLowerCase()];
}

// A circle of radius 1 at the edge, but stretched into a shape.
export function shapeRadius(shape, angle) {
  if (shape === "square") return 1 / Math.max(Math.abs(Math.cos(angle)), Math.abs(Math.sin(angle)), 0.4);
  if (shape === "triangle" || shape === "hexagon") {
    const sides = shape === "triangle" ? 3 : 6;
    const step = (Math.PI * 2) / sides;
    const t = ((angle % step) + step) % step;
    return Math.cos(step / 2) / Math.cos(t - step / 2);
  }
  if (shape === "star") return 0.52 + 0.48 * Math.abs(Math.cos(2.5 * angle));
  return 1;
}
