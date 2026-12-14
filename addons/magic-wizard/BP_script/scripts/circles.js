// The rune circles: saving, drawing, the words of each ring, and the commands.
import { system, world } from "@minecraft/server";
import { CIRCLES, playerStats, safe, shapes } from "./state.js";
import { sweepMarks } from "./marks.js";
import { RUNE_BY_KEY, SEAL_NAMES, SHAPES, describeRunes, shapeRadius } from "./runes.js";
import {
  MATERIALS,
  MAX_POWER,
  MAX_TIMES,
  PRICES,
  STRENGTHS,
  describeRing,
  parseSentence,
  targetPoint,
  wordsOf,
} from "./words.js";
import { MAX_RINGS, RING_BASE, circleRadius, circleSize, ringFor, ringRadius } from "./ring.js";
import { runeEffect, stormBolt } from "./effects.js";
import { RING_EMC, spendEmc } from "./emc.js";
import { heldSigil } from "./sigil.js";
import { bodyEffect, runFollowers, takeBlaze } from "./body.js";

export const MAX_CIRCLES = 4;
export const CIRCLE_LIFE = 3600;
const SAVE_KEY = "magic:circles";

let restored = false;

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
    n: circle.name ?? "",
    r: circle.runes.map((rune) => rune.key),
    o: circle.owner ?? "",
    m: circle.mods ?? [],
    fx: circle.fx ?? 1,
    fz: circle.fz ?? 0,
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
      name: typeof entry.n === "string" && entry.n ? entry.n : undefined,
      owner: entry.o ?? "",
      runes,
      mods: Array.isArray(entry.m) ? entry.m.slice(0, MAX_RINGS) : [],
      fx: Number.isFinite(entry.fx) ? entry.fx : 1,
      fz: Number.isFinite(entry.fz) ? entry.fz : 0,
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
    const radius = ringRadius(circle, i);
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

// ---- Equivalent exchange ------------------------------------------------
// A price word makes the circle pay every time it works. If it cannot pay,
// the ring does nothing: no free magic.
function ownerOf(circle) {
  if (!circle.owner) return undefined;
  return world.getAllPlayers().find((player) => player.id === circle.owner);
}

function payPrice(circle, price) {
  if (price === "soul") {
    const bodies = bodiesIn(circle).filter(
      (body) => body.typeId !== "minecraft:player" && flatDistance(body, circle) <= circleRadius(circle) + 0.4,
    );
    if (!bodies.length) return 0;
    safe("soul price", () => bodies[0].applyDamage(999));
    return PRICES.soul.power;
  }

  const owner = ownerOf(circle);
  if (!owner) return 0;

  if (price === "blood") {
    const health = safe("health", () => owner.getComponent("minecraft:health")?.currentValue) ?? 20;
    if (health <= 4) return 0;
    safe("blood price", () => owner.applyDamage(3));
    return PRICES.blood.power;
  }

  if (price === "item") {
    const equippable = safe("equippable", () => owner.getComponent("minecraft:equippable"));
    if (!equippable) return 0;
    const offhand = safe("offhand", () => equippable.getEquipment("Offhand"));
    if (!offhand) return 0;
    safe("item price", () => {
      if (offhand.amount > 1) {
        offhand.amount -= 1;
        equippable.setEquipment("Offhand", offhand);
      } else {
        equippable.setEquipment("Offhand", undefined);
      }
    });
    return PRICES.item.power;
  }

  if (price === "emc") {
    // the ring runs on the store, not on the body
    if (!spendEmc(owner, RING_EMC)) return 0;
    return PRICES.emc.power;
  }

  if (price === "mana") {
    const stats = playerStats(owner.id);
    if (stats.mana < 6) return 0;
    stats.mana -= 6;
    return PRICES.mana.power;
  }

  return 0;
}

// A body word in a circle with no nether material does nothing.
function warnNether(circle, tick) {
  if (tick - (circle.netherAt ?? -1000) < 100) return;
  circle.netherAt = tick;
  for (const player of world.getAllPlayers()) {
    if (player.dimension.id !== circle.dimensionId) continue;
    if (Math.hypot(player.location.x - circle.x, player.location.z - circle.z) > circleRadius(circle) + 8) continue;
    player.sendMessage("§cThe body words need the nether material. Add §fnether§c and 1 blaze powder.");
  }
}

function warnUnpaid(circle, price, tick) {
  if (tick - (circle.warnAt ?? -1000) < 100) return;
  circle.warnAt = tick;
  for (const player of world.getAllPlayers()) {
    if (player.dimension.id !== circle.dimensionId) continue;
    if (Math.hypot(player.location.x - circle.x, player.location.z - circle.z) > circleRadius(circle) + 8) continue;
    player.sendMessage(`§cThe circle cannot pay its price (${price}). Nothing happens.`);
  }
}

// The material of the whole circle: the first material word decides.
function materialOf(circle) {
  for (const mod of circle.mods ?? []) {
    const material = MATERIALS[mod?.material];
    if (material) return material;
  }
  return MATERIALS.chalk;
}

// ---- Helpers -------------------------------------------------------------
function flatDistance(body, circle) {
  return Math.hypot(body.location.x - circle.x, body.location.z - circle.z);
}

function bodyNear(body, point, radius) {
  return Math.hypot(body.location.x - point.x, body.location.y + 0.9 - point.y, body.location.z - point.z) <= radius;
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

function faceOf(player) {
  const view = safe("view", () => player.getViewDirection()) ?? { x: 1, z: 0 };
  const length = Math.hypot(view.x, view.z) || 1;
  return { fx: view.x / length, fz: view.z / length };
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
  stormBolt(bodies[Math.floor(Math.random() * bodies.length)]);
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
    if (!existing.mods) existing.mods = [];
    existing.mods.push({});
    existing.until = system.currentTick + CIRCLE_LIFE;
    existing.seal = undefined;
    saveCircles();
    const size = existing.runes.length;
    player.sendMessage(`${rune.colour}Ring ${size}§f: ${rune.colour}${rune.name}§f. Code: §f${wordsOf(existing)}`);
    safe("chalk sound", () =>
      player.dimension.playSound(
        "random.orb",
        { x: existing.x, y: existing.y, z: existing.z },
        { pitch: 1.1, volume: 0.5 },
      ),
    );
    return;
  }

  const face = faceOf(player);
  const y = groundBelow(player.dimension, player.location.x, player.location.z, player.location.y);
  const shape = shapes.get(player.id) ?? "circle";
  const circle = {
    dimension: player.dimension,
    dimensionId: player.dimension.id,
    x: player.location.x,
    y,
    z: player.location.z,
    shape,
    fx: face.fx,
    fz: face.fz,
    owner: player.id,
    runes: [rune],
    mods: [{}],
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

// ---- The word language --------------------------------------------------
// /scriptevent magic:say star F up 3 x2 I -4 and
export function makeFromCode(player, message) {
  const parsed = parseSentence(message);
  if (parsed.error) {
    player.sendMessage(`§c${parsed.error}.`);
    player.sendMessage(`§7Runes: ${describeRunes()}`);
    player.sendMessage("§7Example: §f/scriptevent magic:say circle F up 3 x2 I -4");
    return;
  }
  if (!parsed.rings.length) {
    player.sendMessage("§dCircle words§7: a shape, then runes with words after them.");
    player.sendMessage(`§7Shapes: §f${SHAPES.join(" ")}`);
    player.sendMessage(`§7Runes: ${describeRunes()}`);
    player.sendMessage(
      "§7After a rune: §fground sky forward backward left right up down diagonal inward outward all§7, a distance §f1-9§7 or §f-1--9§7, §fx2 x3§7, §fand §7players, §fnot§7, strength §fweak strong mighty§7, size §ftiny small large huge§7, material §fchalk ash salt ink bone nether§7, body §fcalm follow guard§7, a price §fmana blood item soul emc",
    );
    player.sendMessage("§7Example: §f/scriptevent magic:say star F up 3 x2 I -4");
    return;
  }
  const rings = parsed.rings.slice(0, MAX_RINGS);
  const shape = parsed.shape ?? shapes.get(player.id) ?? "circle";
  const runes = rings.map((ring) => ring.rune);
  const mods = rings.map((ring) => ring.mod);

  // a code replaces the circle you stand in
  const old = circleUnder(player);
  if (old) CIRCLES.splice(CIRCLES.indexOf(old), 1);

  // the material decides how long the circle lasts, and what it takes to draw
  const material = materialOf({ mods });
  if (material.blood) {
    const health = safe("health", () => player.getComponent("minecraft:health")?.currentValue) ?? 20;
    if (health <= material.blood + 2) {
      player.sendMessage(`§cBone needs ${material.blood} health, and you are too hurt. Use chalk.`);
      return;
    }
    safe("material cost", () => player.applyDamage(material.blood));
  }
  // the nether material is drawn with blaze powder
  if (material.blaze && !takeBlaze(player, material.blaze)) {
    player.sendMessage(`§cNether needs ${material.blaze} blaze powder. Hold it, or keep it in your bag.`);
    return;
  }

  const face = faceOf(player);
  const y = groundBelow(player.dimension, player.location.x, player.location.z, player.location.y);
  CIRCLES.push({
    dimension: player.dimension,
    dimensionId: player.dimension.id,
    x: player.location.x,
    y,
    z: player.location.z,
    shape,
    fx: face.fx,
    fz: face.fz,
    owner: player.id,
    name: parsed.name,
    runes,
    mods,
    until: system.currentTick + CIRCLE_LIFE * material.life,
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
  player.sendMessage(`§d${shape} circle§f: §f${wordsOf({ name: parsed.name, runes, mods })}§7 (${runes.length} rings)`);
}

export function readCode(player) {
  const circle = circleUnder(player);
  if (!circle) {
    player.sendMessage("§7Stand inside a circle to read its code.");
    return;
  }
  player.sendMessage(`§d${circle.shape}§7: §f${wordsOf(circle)}`);
  for (let i = 0; i < circle.runes.length; i++) {
    player.sendMessage("§7" + describeRing(circle.runes[i], circle.mods?.[i] ?? {}, i));
  }
  player.sendMessage(`§7Copy: §f/scriptevent magic:say ${circle.shape} ${wordsOf(circle)}`);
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
      `§d${Math.round(circle.x)} ${Math.round(circle.y)} ${Math.round(circle.z)}§7 ${circle.shape}: §f${wordsOf(circle)}${tail}`,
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
  if (tick % 20 === 0) runFollowers(tick);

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
    // a named mark only reacts for the player who holds that name
    const sigilOwner = ownerOf(circle);
    const canReact = (name) => Boolean(sigilOwner) && heldSigil(sigilOwner) === name;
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

    // a named circle only answers while its owner holds the same sigil
    if (circle.name) {
      const owner = ownerOf(circle);
      if (!owner || heldSigil(owner) !== circle.name) {
        if (tick - (circle.sigilAt ?? -1000) >= 100) {
          circle.sigilAt = tick;
          for (const player of world.getAllPlayers()) {
            if (player.dimension.id !== circle.dimensionId) continue;
            if (Math.hypot(player.location.x - circle.x, player.location.z - circle.z) > circleRadius(circle) + 6) continue;
            player.sendMessage(`§7The circle waits for the sigil §f#${circle.name}§7.`);
          }
        }
        continue;
      }
    }

    if (circle.runes.some((rune) => rune.key === "spirit")) spiritPulse(circle, tick);
    if (circle.runes.some((rune) => rune.key === "storm")) stormPulse(circle, tick);

    // A seal runs its one rune on every band, and the words wait.
    if (seal) {
      const rune = circle.runes.find((r) => r.key === seal.key);
      if (!rune) continue;
      for (const body of bodies) {
        if (flatDistance(body, circle) > circleRadius(circle) + 0.4) continue;
        safe("seal effect", () =>
          runeEffect(rune, body, circle, tick, 2, { hitPlayers: false, sigil: circle.name, canReact }),
        );
      }
      continue;
    }

    // Each ring reads its own words: where it works, how hard, how often, on whom.
    for (let i = 0; i < circle.runes.length; i++) {
      const rune = circle.runes[i];
      const mod = circle.mods?.[i] ?? {};
      const times = Math.max(1, Math.min(MAX_TIMES, mod.times ?? 1));
      // the material of the circle changes the power and who it can touch
      const material = materialOf(circle);
      const opts = {
        hitPlayers: Boolean(mod.hitPlayers) && !material.noPlayers,
        flip: Boolean(mod.not),
        sigil: circle.name,
        canReact,
      };
      // strength is how hard this ring works, before the price is added
      const strength = (STRENGTHS[mod.strength]?.power ?? 1) * material.power;
      // equivalent exchange: the ring pays its price before it works
      let power = strength;
      if (mod.price) {
        const paid = payPrice(circle, mod.price);
        if (!paid) {
          warnUnpaid(circle, mod.price, tick);
          continue;
        }
        power = Math.min(MAX_POWER, strength * paid);
      }
      // size is how wide the whole circle is, so a point reaches further too
      const reach = circleSize(circle);
      const point = targetPoint(circle, mod, ringRadius(circle, i));
      let targets;
      if (point) {
        const wide = point.wide ? Math.max(2, point.wide) : 2.2;
        targets = bodies.filter((body) => bodyNear(body, point, wide * reach));
      } else if (mod.dir === "all") {
        targets = bodies.filter((body) => flatDistance(body, circle) <= circleRadius(circle) + 0.4);
      } else {
        targets = bodies.filter(
          (body) =>
            flatDistance(body, circle) <= circleRadius(circle) + 0.4 &&
            ringFor(circle, flatDistance(body, circle)) === i + 1,
        );
      }
      // body words: they change the mob, and only the nether material allows it
      if (mod.body) {
        if (!material.nether) warnNether(circle, tick);
        else
          for (const body of targets) {
            safe("body word", () => bodyEffect(mod.body, body, circle, tick, opts));
          }
      }
      for (const body of targets) {
        for (let k = 0; k < times; k++) {
          safe("ring effect", () => runeEffect(rune, body, circle, tick, power, opts));
        }
      }
    }
  }
}, 2);
