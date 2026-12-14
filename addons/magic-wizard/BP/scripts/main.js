import { system, world, ItemStack } from "@minecraft/server";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const lastCast = new Map();

function safe(label, fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[magic] ${label}: ${error}`);
    return undefined;
  }
}

function cast(player) {
  const now = system.currentTick;
  const last = lastCast.get(player.id) ?? -1000;
  if (now - last < 14) return;
  lastCast.set(player.id, now);

  const dimension = player.dimension;
  const head = player.getHeadLocation();
  const feet = player.location;

  safe("spark", () => {
    dimension.spawnParticle("magic:spark_burst", { x: head.x, y: head.y + 0.15, z: head.z });
  });
  safe("ring", () => {
    dimension.spawnParticle("magic:rune_ring", { x: feet.x, y: feet.y + 0.08, z: feet.z });
  });
  safe("twinkle", () => {
    dimension.spawnParticle("magic:star_twinkle", { x: head.x, y: head.y + 0.4, z: head.z });
  });
  safe("sound", () => {
    dimension.playSound("random.orb", feet, { pitch: 1.45, volume: 0.7 });
  });
  safe("speed", () => {
    player.addEffect("speed", 60, { amplifier: 1, showParticles: false });
  });
}

function giveKit(player) {
  const inventory = player.getComponent("minecraft:inventory");
  if (!inventory || !inventory.container) {
    player.sendMessage("§cThe inventory is not ready. Try again.");
    return;
  }
  const added = [];
  const missing = [];
  for (const id of KIT) {
    const item = safe("make " + id, () => new ItemStack(id, 1));
    if (!item) {
      missing.push(id);
      continue;
    }
    const left = safe("add " + id, () => inventory.container.addItem(item));
    if (left) missing.push(id);
    else added.push(id);
  }
  if (added.length) player.sendMessage("§dKit added: §f" + added.join(", "));
  if (missing.length) {
    player.sendMessage("§cThese items did not load: §f" + missing.join(", "));
    player.sendMessage("§eCheck that the behaviour pack is active and its version is 1.0.2.");
  }
}

function summonRabbit(player) {
  const spawn = {
    x: player.location.x + 1.5,
    y: player.location.y,
    z: player.location.z + 1.5,
  };
  const rabbit = safe("summon", () => player.dimension.spawnEntity("magic:magic_rabbit", spawn));
  if (rabbit) player.sendMessage("§dA magic rabbit hops out of a puff of light.");
  else player.sendMessage("§cThe magic rabbit did not load. Check the behaviour pack.");
}

// The wand casts when a player uses it. This needs no custom item component.
world.afterEvents.itemUse.subscribe((event) => {
  const player = event.source;
  const item = event.itemStack;
  if (!player || !item) return;
  if (player.typeId !== "minecraft:player") return;
  if (item.typeId !== "magic:wand") return;
  cast(player);
});

system.afterEvents.scriptEventReceive.subscribe(
  (event) => {
    const player = event.sourceEntity;
    if (!player || player.typeId !== "minecraft:player") return;
    safe("scriptevent " + event.id, () => {
      if (event.id === "magic:kit") giveKit(player);
      if (event.id === "magic:rabbit") summonRabbit(player);
    });
  },
  { namespaces: ["magic"] },
);
