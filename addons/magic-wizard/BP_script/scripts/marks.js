// Marks: a small word a rune leaves on a body. Two different marks react.
// A mark can also carry a sigil name, and then it only reacts for a player who
// holds that name. When no name is involved, every pair works as it always did.

export const MARK_TTL = 160; // 8 seconds
export const MARK_LOCK = 20; // after a reaction the body takes no new mark for 1 second

export const MARK_NAMES = {
  burn: "Burn",
  chill: "Chill",
  life: "Life",
  lift: "Lift",
  push: "Push",
  pull: "Pull",
  port: "Port",
  spawn: "Spawn",
  shock: "Shock",
  dark: "Dark",
};

// The named pairs. Any other pair of marks uses the fallback.
export const COMBOS = {
  "burn+push": { key: "firestorm", name: "Firestorm" },
  "burn+chill": { key: "steam", name: "Steam Burst" },
  "burn+dark": { key: "cinder", name: "Cinder" },
  "chill+shock": { key: "shatter", name: "Shatter" },
  "chill+lift": { key: "hail", name: "Hail" },
  "lift+pull": { key: "crush", name: "Crush" },
  "lift+port": { key: "stargate", name: "Star Gate" },
  "port+shock": { key: "relay", name: "Relay" },
  "dark+spawn": { key: "haunt", name: "Haunt" },
  "dark+life": { key: "bargain", name: "Bargain" },
  "pull+push": { key: "vortex", name: "Vortex" },
  "burn+shock": { key: "stormfire", name: "Storm Fire" },
};

const marks = new Map(); // body id -> { mark: until }
const names = new Map(); // body id -> { mark: sigil name }
const locks = new Map();

export function comboFor(a, b) {
  return COMBOS[[a, b].sort().join("+")];
}

export function comboCount() {
  return Object.keys(COMBOS).length;
}

// Drop the marks that have run out, and the names that go with them.
function held(entity, tick) {
  const set = marks.get(entity.id);
  if (!set) return {};
  const tagNames = names.get(entity.id) ?? {};
  for (const [key, until] of Object.entries(set)) {
    if (until <= tick) {
      delete set[key];
      delete tagNames[key];
    }
  }
  return set;
}

export function markList(entity, tick) {
  return Object.keys(held(entity, tick));
}

// The sigil name of each mark on a body, for the read-out.
export function markNames(entity, tick) {
  held(entity, tick);
  return names.get(entity.id) ?? {};
}

// Put a mark on a body. If a different mark is already there, the two react:
// both are used up and the combo fires. A pair with no name uses the fallback.
// If either mark carries a name, canReact(name) must agree before they react.
export function applyMark(entity, tag, tick, sigil = "", canReact) {
  if ((locks.get(entity.id) ?? 0) > tick) return { kind: "locked" };
  const set = held(entity, tick);
  const tagNames = names.get(entity.id) ?? {};
  const other = Object.keys(set).find((key) => key !== tag);
  if (other !== undefined) {
    const needed = [...new Set([sigil, tagNames[other] ?? ""].filter(Boolean))];
    const allowed = needed.every((name) => (canReact ? canReact(name) : true));
    if (!allowed) {
      // the name is not held: the rune hits, and both marks stay for later
      return { kind: "named", other, names: needed };
    }
    const combo = comboFor(tag, other);
    delete set[other];
    delete set[tag];
    delete tagNames[other];
    delete tagNames[tag];
    marks.set(entity.id, set);
    names.set(entity.id, tagNames);
    locks.set(entity.id, tick + MARK_LOCK);
    if (combo) return { kind: "combo", combo, other, names: needed };
    return { kind: "fallback", other, names: needed };
  }
  const same = set[tag] !== undefined;
  set[tag] = tick + MARK_TTL;
  tagNames[tag] = sigil || "";
  marks.set(entity.id, set);
  names.set(entity.id, tagNames);
  return { kind: same ? "same" : "new" };
}

export function clearMarks(entity) {
  marks.delete(entity.id);
  names.delete(entity.id);
  locks.delete(entity.id);
}

// Keep the maps small when mobs die or walk away.
export function sweepMarks(tick) {
  for (const [id, set] of marks) {
    const tagNames = names.get(id) ?? {};
    for (const [key, until] of Object.entries(set)) {
      if (until <= tick) {
        delete set[key];
        delete tagNames[key];
      }
    }
    if (!Object.keys(set).length) {
      marks.delete(id);
      names.delete(id);
    }
  }
  for (const [id, until] of locks) {
    if (until <= tick) locks.delete(id);
  }
}
