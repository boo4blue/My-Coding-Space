// What a rune does to a body, and what two marks do together.
import { world } from "@minecraft/server";
import { CIRCLES, gateAt, safe } from "./state.js";
import { MARK_NAMES, applyMark } from "./marks.js";
import { RUNES } from "./runes.js";
import { circleRadius } from "./ring.js";

const SPARK = "magic:orbit_gold";

// The mark of each rune, so a rune can find the other rune it met.
const RUNE_BY_MARK = {};
for (const rune of Object.values(RUNES)) RUNE_BY_MARK[rune.mark] = rune;

function damage(entity, amount) {
  safe("damage", () => entity.applyDamage(Math.max(1, Math.round(amount))));
}

function shove(entity, dx, dz, distance) {
  safe("shove", () => {
    const at = entity.location;
    entity.teleport({ x: at.x + dx * distance, y: at.y, z: at.z + dz * distance });
  });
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

function bolt(entity) {
  safe("lightning", () => entity.dimension.spawnEntity("minecraft:lightning_bolt", entity.location));
}

// power: 1 is normal, 2 is a seal, 0.5 is the fallback of an unnamed pair.
// opts: hitPlayers from the word "and", flip from the word "not".
function applyRune(rune, entity, circle, tick, power, opts) {
  const isPlayer = entity.typeId === "minecraft:player";
  const skip = isPlayer && !opts.hitPlayers;
  const dx = entity.location.x - circle.x;
  const dz = entity.location.z - circle.z;
  const distance = Math.hypot(dx, dz) || 0.001;
  const outX = dx / distance;
  const outZ = dz / distance;

  if (rune.key === "flame") {
    if (skip) return;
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
    if (skip) return;
    safe("frost", () =>
      entity.addEffect("slowness", Math.round(30 * power), {
        amplifier: power >= 2 ? 4 : 3,
        showParticles: false,
      }),
    );
    return;
  }
  if (rune.key === "heal") {
    if (!isPlayer) return;
    safe("heal 1", () => entity.addEffect("regeneration", 30, { amplifier: power >= 2 ? 1 : 0, showParticles: false }));
    safe("heal 2", () => entity.addEffect("saturation", 30, { amplifier: 0, showParticles: false }));
    return;
  }
  if (rune.key === "moon") {
    if (skip) return;
    safe("moon", () =>
      entity.addEffect("levitation", Math.round(20 * power), { amplifier: 0, showParticles: false }),
    );
    return;
  }
  if (rune.key === "wind" || rune.key === "gravity") {
    // "not" turns wind into a pull and weight into a push
    const inward = (rune.key === "gravity") !== opts.flip;
    if (distance > circleRadius(circle) + 1.5) return;
    if (inward) {
      if (distance < 0.4) return;
      shove(entity, -outX, -outZ, 0.42 * power);
    } else {
      shove(entity, outX, outZ, 0.42 * power);
    }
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
    if (skip) return;
    damage(entity, 1 * power);
    safe("void dark", () => entity.addEffect("darkness", 60, { showParticles: false }));
    safe("void blind", () => entity.addEffect("blindness", 40, { showParticles: false }));
  }
}

// A body that already carries a different mark reacts instead of just taking
// the new rune. Both marks are used up.
function announce(combo, entity, other, rune, names = []) {
  const pair = `${MARK_NAMES[rune.mark] ?? rune.mark} + ${MARK_NAMES[other] ?? other}`;
  const label = names.length ? ` §8#${names.join(" #")}` : "";
  for (const player of world.getAllPlayers()) {
    if (player.dimension.id !== entity.dimension.id) continue;
    const d = Math.hypot(player.location.x - entity.location.x, player.location.z - entity.location.z);
    if (d > 18) continue;
    player.sendMessage(`§6${combo.name}§7 (${pair})${label}`);
  }
}

function runCombo(combo, entity, other, rune, circle, tick, power, names = []) {
  const at = entity.location;
  announce(combo, entity, other, rune, names);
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
function runFallback(rune, other, entity, circle, tick, opts) {
  applyRune(rune, entity, circle, tick, 0.5, opts);
  const partner = RUNE_BY_MARK[other];
  if (partner) applyRune(partner, entity, circle, tick, 0.5, opts);
  safe("fallback spark", () =>
    entity.dimension.spawnParticle("magic:chalk_wind", {
      x: entity.location.x,
      y: entity.location.y + 1,
      z: entity.location.z,
    }),
  );
}

// Every rune that touches a body leaves its mark. Two different marks react.
// A named mark only reacts for a player who holds the name. With no name in
// play, every pair reacts as it always did.
export function runeEffect(rune, entity, circle, tick, power, opts) {
  const outcome = applyMark(entity, rune.mark, tick, opts.sigil ?? "", opts.canReact);
  if (outcome.kind === "named") {
    applyRune(rune, entity, circle, tick, power, opts);
    return;
  }
  if (outcome.kind === "combo") {
    runCombo(outcome.combo, entity, outcome.other, rune, circle, tick, power, outcome.names ?? []);
    return;
  }
  if (outcome.kind === "fallback") {
    runFallback(rune, outcome.other, entity, circle, tick, opts);
    return;
  }
  applyRune(rune, entity, circle, tick, power, opts);
}

export function stormBolt(entity) {
  bolt(entity);
}
