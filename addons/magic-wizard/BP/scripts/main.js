import { system, ItemStack } from "@minecraft/server";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const lastCast = new Map();

function safe(label, fn) {
  try {
    fn();
  } catch (error) {
    console.warn(`[magic] ${label}: ${error}`);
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
  if (!inventory) return;
  for (const id of KIT) {
    safe("give " + id, () => {
      inventory.container.addItem(new ItemStack(id, 1));
    });
  }
  player.sendMessage("The arcane kit appears in your inventory.");
}

function summonRabbit(player) {
  const spawn = {
    x: player.location.x + 1.5,
    y: player.location.y,
    z: player.location.z + 1.5,
  };
  safe("summon", () => {
    player.dimension.spawnEntity("magic:magic_rabbit", spawn);
  });
  player.sendMessage("A magic rabbit hops out of a puff of light.");
}

system.beforeEvents.startup.subscribe((event) => {
  event.itemComponentRegistry.registerCustomComponent("magic:cast", {
    onUse: ({ source }) => {
      if (!source || source.typeId !== "minecraft:player") return;
      cast(source);
    },
  });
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
