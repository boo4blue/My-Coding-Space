// Body words: calm, follow and guard. They change a mob, not the ring.
// They only work in a nether circle, which is drawn with blaze powder.
import { world } from "@minecraft/server";
import { safe } from "./state.js";

export const FOLLOW_RANGE = 32;
export const FOLLOW_STEP = 2.5;
export const FOLLOW_TICKS = 20 * 60; // one minute

// mob id -> { owner: player id, until: tick }
export const followers = new Map();

function ownerOf(circle) {
  if (!circle.owner) return undefined;
  return world.getAllPlayers().find((player) => player.id === circle.owner);
}

function puff(entity, effect) {
  safe("body puff", () =>
    entity.dimension.spawnParticle(effect, {
      x: entity.location.x,
      y: entity.location.y + 1,
      z: entity.location.z,
    }),
  );
}

// calm: the mob stops fighting and mends for a while
function calm(entity) {
  safe("calm target", () => {
    entity.target = undefined;
  });
  for (const name of ["weakness", "slowness", "poison", "wither", "blindness"]) {
    safe("calm " + name, () => entity.removeEffect(name));
  }
  safe("calm heal", () => entity.addEffect("regeneration", 60, { amplifier: 0, showParticles: false }));
  puff(entity, "magic:chalk_heal");
}

// follow: the mob walks after the player who drew the circle
function follow(entity, circle, tick) {
  const owner = ownerOf(circle);
  if (!owner) return;
  followers.set(entity.id, { owner: owner.id, until: tick + FOLLOW_TICKS });
  puff(entity, "magic:orbit_mint");
}

// guard: the mob turns on the nearest monster and fights harder
function guard(entity) {
  const enemies =
    safe("guard look", () =>
      entity.dimension.getEntities({
        location: entity.location,
        maxDistance: 8,
        families: ["monster"],
      }),
    ) ?? [];
  const enemy = enemies.find((other) => other.id !== entity.id);
  if (enemy) {
    safe("guard target", () => {
      entity.target = enemy;
    });
  }
  safe("guard strength", () => entity.addEffect("strength", 100, { amplifier: 0, showParticles: false }));
  safe("guard speed", () => entity.addEffect("speed", 100, { amplifier: 1, showParticles: false }));
  puff(entity, "magic:chalk_flame");
}

export function bodyEffect(word, entity, circle, tick, opts) {
  if (entity.typeId === "minecraft:player" && !opts?.hitPlayers) return;
  if (word === "calm") calm(entity);
  if (word === "follow") follow(entity, circle, tick);
  if (word === "guard") guard(entity);
}

// Walk each follower toward its player, once a second.
export function runFollowers(tick) {
  for (const [id, entry] of followers) {
    const owner = world.getAllPlayers().find((player) => player.id === entry.owner);
    const entity = safe("follower", () => world.getEntity(id));
    const near = owner && entity && owner.dimension.id === entity.dimension.id;
    if (!near || tick >= entry.until) {
      followers.delete(id);
      continue;
    }
    const at = entity.location;
    const goal = owner.location;
    const dx = goal.x - at.x;
    const dz = goal.z - at.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= 3 || distance > FOLLOW_RANGE) continue;
    const step = Math.min(FOLLOW_STEP, distance - 2.5);
    safe("follower step", () =>
      entity.teleport({ x: at.x + (dx / distance) * step, y: at.y, z: at.z + (dz / distance) * step }),
    );
  }
}

// The nether material takes blaze powder: from the off hand first, then the bag.
export function takeBlaze(player, amount) {
  const equippable = safe("equippable", () => player.getComponent("minecraft:equippable"));
  const offhand = safe("offhand", () => equippable?.getEquipment("Offhand"));
  if (offhand?.typeId === "minecraft:blaze_powder" && offhand.amount >= amount) {
    safe("blaze offhand", () => {
      if (offhand.amount > amount) {
        offhand.amount -= amount;
        equippable.setEquipment("Offhand", offhand);
      } else {
        equippable.setEquipment("Offhand", undefined);
      }
    });
    return true;
  }
  const container = safe("bag", () => player.getComponent("minecraft:inventory")?.container);
  if (!container) return false;
  for (let slot = 0; slot < container.size; slot++) {
    const item = safe("bag slot", () => container.getItem(slot));
    if (item?.typeId !== "minecraft:blaze_powder" || item.amount < amount) continue;
    safe("blaze bag", () => {
      if (item.amount > amount) {
        item.amount -= amount;
        container.setItem(slot, item);
      } else {
        container.setItem(slot, undefined);
      }
    });
    return true;
  }
  return false;
}
