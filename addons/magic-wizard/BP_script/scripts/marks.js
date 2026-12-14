// Marks: a small word a rune leaves on a body. Two different marks react.
// The table here is data only; circles.js holds what each combo does.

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

const marks = new Map();
const locks = new Map();

export function comboFor(a, b) {
  return COMBOS[[a, b].sort().join("+")];
}

export function comboCount() {
  return Object.keys(COMBOS).length;
}

// Drop the marks that have run out.
function held(entity, tick) {
  const set = marks.get(entity.id);
  if (!set) return {};
  for (const [key, until] of Object.entries(set)) {
    if (until <= tick) delete set[key];
  }
  return set;
}

export function markList(entity, tick) {
  return Object.keys(held(entity, tick));
}

// Put a mark on a body. If a different mark is already there, the two react:
// both are used up and the combo fires. A pair with no name uses the fallback.
export function applyMark(entity, tag, tick) {
  if ((locks.get(entity.id) ?? 0) > tick) return { kind: "locked" };
  const set = held(entity, tick);
  const other = Object.keys(set).find((key) => key !== tag);
  if (other !== undefined) {
    const combo = comboFor(tag, other);
    delete set[other];
    delete set[tag];
    marks.set(entity.id, set);
    locks.set(entity.id, tick + MARK_LOCK);
    if (combo) return { kind: "combo", combo, other };
    return { kind: "fallback", other };
  }
  const same = set[tag] !== undefined;
  set[tag] = tick + MARK_TTL;
  marks.set(entity.id, set);
  return { kind: same ? "same" : "new" };
}

export function clearMarks(entity) {
  marks.delete(entity.id);
  locks.delete(entity.id);
}

// Keep the two maps small when mobs die or walk away.
export function sweepMarks(tick) {
  for (const [id, set] of marks) {
    for (const [key, until] of Object.entries(set)) {
      if (until <= tick) delete set[key];
    }
    if (!Object.keys(set).length) marks.delete(id);
  }
  for (const [id, until] of locks) {
    if (until <= tick) locks.delete(id);
  }
}
