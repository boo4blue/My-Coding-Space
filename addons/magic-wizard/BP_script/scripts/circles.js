// The rune circles: rings, seals, shapes, effects, combos, saving, the code.
import { system, world } from "@minecraft/server";
import { CIRCLES, gateAt, safe, shapes } from "./state.js";
import { MARK_NAMES, applyMark, comboFor, sweepMarks } from "./marks.js";
import {
  RUNE_BY_KEY,
  RUNES,
  SEAL_NAMES,
  SHAPES,
  codeOf,
  describeRunes,
  parseRune,
  shapeRadius,
} from "./runes.js";

// A circle is one centre, one to nine rings, and a shape.
export const RING_BASE = 1.0;
export const RING_GAP = 0.9;
export const MAX_RINGS = 9;
export const MAX_CIRCLES = 4;
export const CIRCLE_LIFE = 3600;
const SAVE_KEY = "magic:circles";
const SPARK = "magic:orbit_gold";

// The mark of each rune, so a rune can find the other rune it met.
const RUNE_BY_MARK = {};
for (const rune of Object.values(RUNES)) RUNE_BY_MARK[rune.mark] = rune;

let restored = false;

// A circle is one centre and a list of runes. The first rune is ring 1, the
// second is ring 2, and so on, up to nine rings. Each ring works on the bodies
// that stand in its own band, so the order of the runes is the program.
export function circleRadius(circle) {
  return RING_BASE + (circle.runes.length - 1) * RING_GAP;
}

export function ringFor(circle, distance) {
  if (distance <= RING_BASE) return 1;
  const ring = Math.ceil((distance - RING_BASE) / RING_GAP) + 1;
  return Math.min(circle.runes.length, ring);
}

function groundBelow(dimension, x, z, y) {
  for (let dy = 0; dy <= 4; dy++) {
    const by = Math.floor(y) - dy;
    const block = safe("ground", () => dimension.getBlock({ x: Math.floor(x), y: by, z: Math.floor(z) }));
    if (!block) continue;
    if (!block.isAir && !block.isLiquid) return by + 1;
  }
  return Math.floor(y);
}

export function circleUnder(player) {
  for (const circle of CIRCLES) {
    if (circle.dimensionId !== player.dimension.id) continue;
    const dx = player.location.x - circle.x;
    const dz = player.location.z - circle.z;
    if (Math.hypot(dx, dz) <= circleRadius(circle) + 0.6) return circle;
  }
  return undefined;
}

// A seal is a rule: three or more of the same rune do one thing to the whole
// circle, and a circle made of five or more of the same rune is a grand seal.
export function sealOf(circle) {
  const counts = {};
  for (const rune of circle.runes) counts[rune.key] = (counts[rune.key] ?? 0) + 1;
  let best;
  for (const [key, count] of Object.entries(counts)) {
    if (count < 3) continue;
    if (!best || count > best.count) best = { key, count };
  }
  if (!best) return undefined;
  const allSame = circle.runes.every((rune) => rune.key === best.key);
  return { key: best.key, count: best.count, grand: allSame && circle.runes.length >= 5 };
}

// ---- Save and load ------------------------------------------------------
// The world keeps a small text value for as long as the world exists, so the
// circles are still on the ground after a reload.
export function saveCircles() {
  const data = CIRCLES.map((circle) => ({
    d: circle.dimensionId,
    x: Math.round(circle.x * 100) / 100,
    y: Math.round(circle.y * 100) / 100,
    z: Math.round(circle.z * 100) / 100,
    s: circle.shape,
    r: circle.runes.map((rune) => rune.key),
    left: Math.max(0, circle.until - system.currentTick),
  }));
  safe("save circles", () => world.setDynamicProperty(SAVE_KEY, JSON.stringify(data)));
}

export function restoreCircles() {
  let raw;
  try {
    raw = world.getDynamicProperty(SAVE_KEY);
  } catch (error) {
    // the world is not ready yet: try again on the next tick
    console.warn(`[magic] read circles: ${error}`);
    return;
  }
  restored = true;
  if (typeof raw !== "string" || !raw) return;
  const data = safe("parse circles", () => JSON.parse(raw));
  if (!Array.isArray(data)) return;
  for (const entry of data) {
    const dimension = safe("dimension " + entry.d, () => world.getDimension(entry.d));
    if (!dimension) continue;
    const runes = (entry.r ?? []).map((key) => RUNE_BY_KEY[key]).filter(Boolean).slice(0, MAX_RINGS);
    if (!runes.length) continue;
    CIRCLES.push({
      dimension,
      dimensionId: entry.d,
      x: entry.x,
      y: entry.y,
      z: entry.z,
      shape: SHAPES.includes(entry.s) ? entry.s : "circle",
      runes,
      until: system.currentTick + Math.max(200, Math.min(CIRCLE_LIFE, Number(entry.left) || 0)),
    });
  }
  while (CIRCLES.length > MAX_CIRCLES) CIRCLES.shift();
  if (CIRCLES.length) console.warn(`[magic] restored ${CIRCLES.length} circle(s)`);
}
restoreCircles();

// ---- Drawing ------------------------------------------------------------
// Each rune gets its own small mark on its ring, so the rings are easy to read.
function runeMark(rune, circle, radius, y) {
  const a0 = -Math.PI / 2;
  const dot = (a, r, effect = rune.dust) =>
    safe("mark", () =>
      circle.dimension.spawnParticle(effect, {
        x: circle.x + Math.cos(a) * r,
        y,
        z: circle.z + Math.sin(a) * r,
      }),
    );
  const key = rune.key;
  if (key === "flame") {
    dot(a0, radius * 0.96);
    dot(a0, radius * 0.9);
    dot(a0 - 0.06, radius * 0.84);
  } else if (key === "frost") {
    dot(a0 - 0.05, radius * 0.92);
    dot(a0 + 0.05, radius * 0.92);
    dot(a0, radius * 0.84);
  } else if (key === "heal") {
    dot(a0, radius * 0.94);
    dot(a0 - 0.04, radius * 0.88);
    dot(a0 + 0.04, radius * 0.88);
  } else if (key === "moon") {
    for (let k = 0; k < 4; k++) dot(a0 + (k / 4) * 0.5, radius * 0.9);
  } else if (key === "wind" || key === "gravity") {
    // an arrow on the ring: wind points out, weight points in
    const out = key === "wind" ? 1 : -1;
    for (let k = 0; k < 3; k++) dot(a0, radius + out * (0.04 + k * 0.06));
    dot(a0 - 0.07, radius + out * 0.06);
    dot(a0 + 0.07, radius + out * 0.06);
  } else if (key === "gate") {
    dot(a0 - 0.09, radius);
    dot(a0 + 0.09, radius);
    safe("gate mark", () => circle.dimension.spawnParticle("magic:orbit_cyan", { x: circle.x, y, z: circle.z }));
  } else if (key === "spirit") {
    dot(a0 - 0.05, radius * 0.94);
    dot(a0 + 0.05, radius * 0.94);
    dot(a0 - 0.1, radius * 0.86);
    dot(a0 + 0.1, radius * 0.86);
  } else if (key === "storm") {
    dot(a0, radius * 0.98);
    dot(a0 - 0.05, radius * 0.9);
    dot(a0 + 0.05, radius * 0.84);
  } else if (key === "void") {
    for (let k = 0; k < 5; k++) dot(a0 + (k / 5) * Math.PI * 2, radius * 0.9, "magic:orbit_dark");
  }
}

export function drawCircle(circle, tick) {
  const y = circle.y + 0.09;
  for (let i = 0; i < circle.runes.length; i++) {
    const rune = circle.runes[i];
    const radius = RING_BASE + i * RING_GAP;
    const spin = tick * 0.008 * (i % 2 === 0 ? 1 : -1);
    const dots = circle.shape === "circle" ? 12 : 16;
    for (let k = 0; k < dots; k++) {
      const a = spin + (k / dots) * Math.PI * 2;
      const r = radius * shapeRadius(circle.shape, a);
      safe("rune dot", () =>
        circle.dimension.spawnParticle(rune.dust, {
          x: circle.x + Math.cos(a) * r,
          y,
          z: circle.z + Math.sin(a) * r,
        }),
      );
    }
    runeMark(rune, circle, radius, y + 0.01);
  }
  safe("rune centre", () => circle.dimension.spawnParticle("magic:orbit_gold", { x: circle.x, y: y + 0.05, z: circle.z }));
}

// ---- Small helpers used by runes and combos ------------------------------
function damage(entity, amount) {
  safe("damage", () => entity.applyDamage(Math.max(1, Math.round(amount))));
}

function shove(entity, dx, dz, distance) {
  safe("shove", () => {
    const at = entity.location;
    entity.teleport({ x: at.x + dx * distance, y: at.y, z: at.z + dz * distance });
  });
}

function nearestCircle(circle, from) {
  let best;
  let bestDistance = Infinity;
  for (const other of CIRCLES) {
    if (other === circle || other.dimensionId !== circle.dimensionId) continue;
    const d = Math.hypot(other.x - from.x, other.z - from.z);
    if (d < bestDistance) {
      best = other;
      bestDistance = d;
    }
  }
  return bestDistance <= 48 ? best : undefined;
}

function bodiesNear(entity, radius) {
  return (
    safe("near bodies", () =>
      entity.dimension.getEntities({
        location: entity.location,
        maxDistance: radius,
        excludeTypes: ["minecraft:player"],
      }),
    ) ?? []
  );
}

function nearestPlayer(entity, radius) {
  let best;
  let bestDistance = Infinity;
  for (const player of world.getAllPlayers()) {
    if (player.dimension.id !== entity.dimension.id) continue;
    const d = Math.hypot(player.location.x - entity.location.x, player.location.z - entity.location.z);
    if (d < bestDistance && d <= radius) {
      best = player;
      bestDistance = d;
    }
  }
  return best;
}

function bolt(entity) {
  safe("lightning", () => entity.dimension.spawnEntity("minecraft:lightning_bolt", entity.location));
}

// ---- What one rune does to one body -------------------------------------
// power: 1 is normal, 2 is a seal, 0.5 is the fallback of an unnamed pair.
function applyRune(rune, entity, circle, tick, power) {
  const isPlayer = entity.typeId === "minecraft:player";
  const dx = entity.location.x - circle.x;
  const dz = entity.location.z - circle.z;
  const distance = Math.hypot(dx, dz) || 0.001;
  const outX = dx / distance;
  const outZ = dz / distance;

  if (rune.key === "flame") {
    if (isPlayer) return;
    damage(entity, 2 * power);
    safe("flame mark", () =>
      entity.dimension.spawnParticle("magic:chalk_flame", {
        x: entity.location.x,
        y: entity.location.y + 0.9,
        z: entity.location.z,
      }),
    );
    return;
  }
  if (rune.key === "frost") {
    if (!isPlayer) {
      safe("frost", () =>
        entity.addEffect("slowness", Math.round(30 * power), {
          amplifier: power >= 2 ? 4 : 3,
          showParticles: false,
        }),
      );
    }
    return;
  }
  if (rune.key === "heal") {
    if (!isPlayer) return;
    safe("heal 1", () => entity.addEffect("regeneration", 30, { amplifier: power >= 2 ? 1 : 0, showParticles: false }));
    safe("heal 2", () => entity.addEffect("saturation", 30, { amplifier: 0, showParticles: false }));
    return;
  }
  if (rune.key === "moon") {
    if (!isPlayer) {
      safe("moon", () =>
        entity.addEffect("levitation", Math.round(20 * power), { amplifier: 0, showParticles: false }),
      );
    }
    return;
  }
  if (rune.key === "wind") {
    // push away from the middle, but not past the edge of the circle
    if (distance > circleRadius(circle) + 1.5) return;
    shove(entity, outX, outZ, 0.42 * power);
    return;
  }
  if (rune.key === "gravity") {
    // pull toward the middle
    if (distance < 0.4) return;
    shove(entity, -outX, -outZ, 0.42 * power);
    return;
  }
  if (rune.key === "gate") {
    const last = gateAt.get(entity.id) ?? -1000;
    if (tick - last < 40) return;
    const target = nearestCircle(circle, entity.location);
    if (!target) return;
    gateAt.set(entity.id, tick);
    safe("gate", () => entity.teleport({ x: target.x, y: target.y + 0.2, z: target.z }));
    safe("gate flash", () =>
      entity.dimension.spawnParticle("magic:rune_ring", { x: target.x, y: target.y + 0.1, z: target.z }),
    );
    return;
  }
  if (rune.key === "void") {
    if (isPlayer) return;
    damage(entity, 1 * power);
    safe("void dark", () => entity.addEffect("darkness", 60, { showParticles: false }));
    safe("void blind", () => entity.addEffect("blindness", 40, { showParticles: false }));
  }
}

// ---- Combos -------------------------------------------------------------
// A body that already carries a different mark reacts instead of just taking
// the new rune. Both marks are used up.
function announce(combo, entity, other, rune) {
  const pair = `${MARK_NAMES[rune.mark] ?? rune.mark} + ${MARK_NAMES[other] ?? other}`;
  for (const player of world.getAllPlayers()) {
    if (player.dimension.id !== entity.dimension.id) continue;
    const d = Math.hypot(player.location.x - entity.location.x, player.location.z - entity.location.z);
    if (d > 18) continue;
    player.sendMessage(`§6${combo.name}§7 (${pair})`);
  }
}

function runCombo(combo, entity, other, rune, circle, tick, power) {
  const at = entity.location;
  announce(combo, entity, other, rune);
  safe("combo spark", () => entity.dimension.spawnParticle(SPARK, { x: at.x, y: at.y + 1, z: at.z }));
  safe("combo sound", () => entity.dimension.playSound("random.orb", at, { pitch: 1.7, volume: 0.7 }));

  switch (combo.key) {
    case "firestorm": {
      // burning mobs fly out of the middle and leave fire behind them
      damage(entity, 3 * power);
      const dx = at.x - circle.x;
      const dz = at.z - circle.z;
      const len = Math.hypot(dx, dz) || 1;
      shove(entity, dx / len, dz / len, 1.1 * power);
      for (let i = 0; i < 5; i++) {
        safe("firestorm", () =>
          entity.dimension.spawnParticle("magic:chalk_flame", {
            x: at.x + (Math.random() - 0.5) * 1.6,
            y: at.y + Math.random(),
            z: at.z + (Math.random() - 0.5) * 1.6,
          }),
        );
      }
      break;
    }
    case "steam": {
      // the marks cancel out and a cloud of steam hides the mobs
      for (let i = 0; i < 12; i++) {
        safe("steam", () =>
          entity.dimension.spawnParticle("magic:chalk_wind", {
            x: at.x + (Math.random() - 0.5) * 2.4,
            y: at.y + Math.random() * 1.6,
            z: at.z + (Math.random() - 0.5) * 2.4,
          }),
        );
      }
      for (const body of bodiesNear(entity, 3)) {
        safe("steam slow", () => body.addEffect("slowness", 40, { amplifier: 1, showParticles: false }));
      }
      break;
    }
    case "cinder": {
      // the fire jumps to every dark mob nearby
      damage(entity, 2 * power);
      for (const body of bodiesNear(entity, 4)) damage(body, 2 * power);
      break;
    }
    case "shatter": {
      // ice hit by storm breaks: the hardest hit in the book
      damage(entity, 8 * power);
      safe("shatter ice", () =>
        entity.dimension.spawnParticle("magic:chalk_frost", { x: at.x, y: at.y + 1, z: at.z }),
      );
      break;
    }
    case "hail": {
      // ice falls on everything below the lifted mob
      for (const body of bodiesNear(entity, 4)) {
        damage(body, 3 * power);
        safe("hail", () =>
          entity.dimension.spawnParticle("magic:chalk_frost", {
            x: body.location.x,
            y: body.location.y + 1.5,
            z: body.location.z,
          }),
        );
      }
      break;
    }
    case "crush": {
      // a floating mob is slammed down
      damage(entity, 5 * power);
      safe("crush slow", () => entity.addEffect("slowness", 40, { amplifier: 4, showParticles: false }));
      safe("crush puff", () =>
        entity.dimension.spawnParticle("magic:chalk_gravity", { x: at.x, y: at.y + 0.4, z: at.z }),
      );
      break;
    }
    case "stargate": {
      // the gate opens in the air: what is lifted falls through it
      const target = nearestCircle(circle, at);
      if (target) {
        safe("stargate", () => entity.teleport({ x: target.x, y: target.y + 0.2, z: target.z }));
        safe("stargate flash", () =>
          entity.dimension.spawnParticle("magic:rune_ring", { x: target.x, y: target.y + 0.1, z: target.z }),
        );
      } else {
        safe("stargate lift", () => entity.addEffect("levitation", 60, { amplifier: 1, showParticles: false }));
      }
      break;
    }
    case "relay": {
      // a mob that arrives through a gate is struck where it lands
      bolt(entity);
      break;
    }
    case "haunt": {
      // the spirit that answers is a dark one
      const rabbits =
        safe("haunt count", () =>
          entity.dimension.getEntities({
            location: at,
            maxDistance: 12,
            type: "magic:magic_rabbit",
          }),
        ) ?? [];
      if (rabbits.length < 4) {
        safe("haunt spawn", () => entity.dimension.spawnEntity("magic:magic_rabbit", { x: at.x, y: at.y, z: at.z }));
      } else {
        damage(entity, 2 * power);
      }
      safe("haunt puff", () => entity.dimension.spawnParticle("magic:chalk_void", { x: at.x, y: at.y + 0.6, z: at.z }));
      break;
    }
    case "bargain": {
      // the life is taken from the mob and given to you
      damage(entity, 4 * power);
      const player = nearestPlayer(entity, 16);
      if (player) {
        safe("bargain heal", () => player.addEffect("instant_health", 1, { amplifier: 1, showParticles: true }));
        safe("bargain spark", () =>
          player.dimension.spawnParticle("magic:chalk_heal", {
            x: player.location.x,
            y: player.location.y + 1,
            z: player.location.z,
          }),
        );
      }
      break;
    }
    case "vortex": {
      // nothing can leave the middle
      safe("vortex slow", () => entity.addEffect("slowness", 60, { amplifier: 3, showParticles: false }));
      const dx = at.x - circle.x;
      const dz = at.z - circle.z;
      const len = Math.hypot(dx, dz) || 1;
      if (len > 0.8) shove(entity, -dx / len, -dz / len, 0.9 * power);
      break;
    }
    case "stormfire": {
      // lightning sets the whole ring on fire
      bolt(entity);
      for (const body of bodiesNear(entity, 3)) damage(body, 3 * power);
      break;
    }
    default:
      break;
  }
}

// An unnamed pair: both marks are used up and both runes hit at half strength.
function runFallback(rune, other, entity, circle, tick) {
  applyRune(rune, entity, circle, tick, 0.5);
  const partner = RUNE_BY_MARK[other];
  if (partner) applyRune(partner, entity, circle, tick, 0.5);
  safe("fallback spark", () =>
    entity.dimension.spawnParticle("magic:chalk_wind", {
      x: entity.location.x,
      y: entity.location.y + 1,
      z: entity.location.z,
    }),
  );
}

// Every rune that touches a body leaves its mark. Two different marks react.
function runeEffect(rune, entity, circle, tick, power) {
  const outcome = applyMark(entity, rune.mark, tick);
  if (outcome.kind === "combo") {
    runCombo(outcome.combo, entity, outcome.other, rune, circle, tick, power);
    return;
  }
  if (outcome.kind === "fallback") {
    runFallback(rune, outcome.other, entity, circle, tick);
    return;
  }
  applyRune(rune, entity, circle, tick, power);
}

function bodiesIn(circle) {
  const radius = circleRadius(circle) + 0.4;
  return (
    safe("circle bodies", () =>
      circle.dimension.getEntities({
        location: { x: circle.x, y: circle.y + 0.5, z: circle.z },
        maxDistance: radius,
      }),
    ) ?? []
  );
}

// Spirit runes do their work once every two seconds, not on every body.
function spiritPulse(circle, tick) {
  if (tick % 40 !== 0) return;
  const rabbits =
    safe("spirit count", () =>
      circle.dimension.getEntities({
        location: { x: circle.x, y: circle.y + 0.5, z: circle.z },
        maxDistance: circleRadius(circle),
        type: "magic:magic_rabbit",
      }),
    ) ?? [];
  if (rabbits.length >= 3) return;
  safe("spirit summon", () =>
    circle.dimension.spawnEntity("magic:magic_rabbit", {
      x: circle.x + (Math.random() - 0.5) * 2,
      y: circle.y,
      z: circle.z + (Math.random() - 0.5) * 2,
    }),
  );
  safe("spirit puff", () =>
    circle.dimension.spawnParticle("magic:chalk_spirit", { x: circle.x, y: circle.y + 0.3, z: circle.z }),
  );
}

function stormPulse(circle, tick) {
  if (tick % 60 !== 0) return;
  const bodies = bodiesIn(circle).filter((body) => body.typeId !== "minecraft:player");
  if (!bodies.length) return;
  const target = bodies[Math.floor(Math.random() * bodies.length)];
  bolt(target);
}

// Put a rune down. If you stand in a circle, the rune is added as the next
// ring, so the circle grows. If not, a new circle starts under you.
export function drawRune(player, rune) {
  const existing = circleUnder(player);
  if (existing) {
    if (existing.runes.length >= MAX_RINGS) {
      player.sendMessage(`§cThis circle has all ${MAX_RINGS} rings. Use /scriptevent magic:erase first.`);
      return;
    }
    existing.runes.push(rune);
    existing.until = system.currentTick + CIRCLE_LIFE;
    existing.seal = undefined;
    saveCircles();
    const size = existing.runes.length;
    player.sendMessage(`${rune.colour}Ring ${size}§f: ${rune.colour}${rune.name}§f. Code: §f${codeOf(existing)}`);
    safe("chalk sound", () =>
      player.dimension.playSound(
        "random.orb",
        { x: existing.x, y: existing.y, z: existing.z },
        { pitch: 1.1, volume: 0.5 },
      ),
    );
    return;
  }

  const y = groundBelow(player.dimension, player.location.x, player.location.z, player.location.y);
  const shape = shapes.get(player.id) ?? "circle";
  const circle = {
    dimension: player.dimension,
    dimensionId: player.dimension.id,
    x: player.location.x,
    y,
    z: player.location.z,
    shape,
    runes: [rune],
    until: system.currentTick + CIRCLE_LIFE,
  };
  CIRCLES.push(circle);
  while (CIRCLES.length > MAX_CIRCLES) CIRCLES.shift();
  saveCircles();

  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2;
    safe("chalk puff", () =>
      player.dimension.spawnParticle(rune.dust, {
        x: circle.x + Math.cos(a) * RING_BASE * shapeRadius(shape, a),
        y: y + 0.1,
        z: circle.z + Math.sin(a) * RING_BASE * shapeRadius(shape, a),
      }),
    );
  }
  safe("chalk mark", () => player.dimension.spawnParticle("magic:orbit_rune", { x: circle.x, y: y + 0.1, z: circle.z }));
  player.sendMessage(
    `${rune.colour}Ring 1§f: ${rune.colour}${rune.name}§f in a ${shape}. Tap again inside it to add ring 2.`,
  );
}

// ---- The code language --------------------------------------------------
// /scriptevent magic:make star F F W  puts a star with flame, flame and wind
// under you. /scriptevent magic:code reads the circle you stand in back out.
export function makeFromCode(player, message) {
  const tokens = (message ?? "").trim().split(/[\s,]+/).filter(Boolean);
  let shape = shapes.get(player.id) ?? "circle";
  let start = 0;
  if (tokens.length && SHAPES.includes(tokens[0].toLowerCase())) {
    shape = tokens[0].toLowerCase();
    start = 1;
  }
  const runes = [];
  for (let i = start; i < tokens.length && runes.length < MAX_RINGS; i++) {
    const rune = parseRune(tokens[i]);
    if (!rune) {
      player.sendMessage(`§cI do not know the rune "${tokens[i]}".`);
      player.sendMessage(`§7Use: ${describeRunes()}`);
      return;
    }
    runes.push(rune);
  }
  if (!runes.length) {
    player.sendMessage("§dCircle code§7: type a shape and then one to nine runes.");
    player.sendMessage(`§7Shapes: §f${SHAPES.join(" ")}`);
    player.sendMessage(`§7Runes: ${describeRunes()}`);
    player.sendMessage("§7Example: §f/scriptevent magic:make star F F W");
    return;
  }

  // a code replaces the circle you stand in
  const old = circleUnder(player);
  if (old) CIRCLES.splice(CIRCLES.indexOf(old), 1);

  const y = groundBelow(player.dimension, player.location.x, player.location.z, player.location.y);
  CIRCLES.push({
    dimension: player.dimension,
    dimensionId: player.dimension.id,
    x: player.location.x,
    y,
    z: player.location.z,
    shape,
    runes,
    until: system.currentTick + CIRCLE_LIFE,
  });
  while (CIRCLES.length > MAX_CIRCLES) CIRCLES.shift();
  saveCircles();
  safe("code sound", () =>
    player.dimension.playSound(
      "beacon.activate",
      { x: player.location.x, y, z: player.location.z },
      { pitch: 1.9, volume: 0.5 },
    ),
  );
  player.sendMessage(`§d${shape} circle§f: §f${codeOf({ runes })}§7 (${runes.length} rings)`);
}

export function readCode(player) {
  const circle = circleUnder(player);
  if (!circle) {
    player.sendMessage("§7Stand inside a circle to read its code.");
    return;
  }
  const list = circle.runes.map((rune, i) => `${i + 1}:${rune.colour}${rune.letter}§7 ${rune.name}`).join("  ");
  player.sendMessage(`§d${circle.shape}§7: §f${codeOf(circle)}`);
  player.sendMessage(`§7${list}`);
  player.sendMessage(`§7Copy: §f/scriptevent magic:make ${circle.shape} ${codeOf(circle)}`);
}

export function listCircles(player) {
  if (!CIRCLES.length) {
    player.sendMessage("§7No circles on the ground.");
    return;
  }
  for (const circle of CIRCLES) {
    const seal = sealOf(circle);
    const tail = seal ? ` §6${seal.grand ? "GRAND " : ""}SEAL ${seal.key.toUpperCase()}` : "";
    player.sendMessage(
      `§d${Math.round(circle.x)} ${Math.round(circle.y)} ${Math.round(circle.z)}§7 ${circle.shape}: §f${codeOf(circle)}${tail}`,
    );
  }
}

// Draw every circle that a player can see, and run the runes twice a second.
system.runInterval(() => {
  if (!restored) restoreCircles();
  if (!CIRCLES.length) return;
  const tick = system.currentTick;
  let expired = false;
  for (let i = CIRCLES.length - 1; i >= 0; i--) {
    if (tick >= CIRCLES[i].until) {
      CIRCLES.splice(i, 1);
      expired = true;
    }
  }
  if (expired) saveCircles();
  if (tick % 400 === 0) sweepMarks(tick);

  for (const circle of CIRCLES) {
    let seen = false;
    for (const player of world.getAllPlayers()) {
      if (player.dimension.id !== circle.dimensionId) continue;
      const dx = player.location.x - circle.x;
      const dy = player.location.y - circle.y;
      const dz = player.location.z - circle.z;
      if (dx * dx + dy * dy + dz * dz < 48 * 48) {
        seen = true;
        break;
      }
    }
    if (seen && tick % 6 === 0) drawCircle(circle, tick);
    if (tick % 10 !== 0) continue;

    const bodies = bodiesIn(circle);
    const seal = sealOf(circle);
    const fresh = seal && circle.seal !== seal.key + seal.count;
    circle.seal = seal ? seal.key + seal.count : undefined;
    if (fresh) {
      const names = SEAL_NAMES[seal.key] ?? ["Seal", "GRAND SEAL"];
      safe("seal sound", () =>
        circle.dimension.playSound(
          "beacon.activate",
          { x: circle.x, y: circle.y, z: circle.z },
          { pitch: 1.5, volume: 0.8 },
        ),
      );
      for (const player of world.getAllPlayers()) {
        if (player.dimension.id !== circle.dimensionId) continue;
        player.sendMessage(`§6${seal.grand ? names[1] : "Seal: " + names[0]} §7(${seal.count} ${seal.key} runes)`);
      }
    }

    if (circle.runes.some((rune) => rune.key === "spirit")) spiritPulse(circle, tick);
    if (circle.runes.some((rune) => rune.key === "storm")) stormPulse(circle, tick);

    for (const body of bodies) {
      const distance = Math.hypot(body.location.x - circle.x, body.location.z - circle.z);
      if (distance > circleRadius(circle) + 0.4) continue;
      if (seal) {
        const rune = circle.runes.find((r) => r.key === seal.key);
        if (rune) safe("seal effect", () => runeEffect(rune, body, circle, tick, 2));
        continue;
      }
      const rune = circle.runes[ringFor(circle, distance) - 1];
      if (rune) safe("ring effect", () => runeEffect(rune, body, circle, tick, 1));
    }
  }
}, 2);
