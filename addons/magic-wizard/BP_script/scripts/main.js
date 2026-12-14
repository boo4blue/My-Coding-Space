import { system, world, ItemStack } from "@minecraft/server";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const MANA_MAX = 100;
const CAST_COST = 22;
const ORBIT_MOTES = 18;
const ORBIT_RADIUS = 0.34;
const ORBIT_DISTANCE = 1.15;
const lastCast = new Map();
const stats = new Map();

function safe(label, fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[magic] ${label}: ${error}`);
    return undefined;
  }
}

function playerStats(id) {
  let s = stats.get(id);
  if (!s) {
    s = { mana: MANA_MAX };
    stats.set(id, s);
  }
  return s;
}

function heldItem(player) {
  return safe("held item", () => {
    const inventory = player.getComponent("minecraft:inventory");
    if (!inventory || !inventory.container) return undefined;
    return inventory.container.getItem(player.selectedSlotIndex);
  });
}

function showManaBar(player, s) {
  const mana = Math.round(s.mana);
  const pips = mana > 66 ? "* * *" : mana > 33 ? "* * o" : "* o o";
  player.onScreenDisplay.setActionBar(`§bMANA §f${mana}§8/${MANA_MAX}   §d${pips}`);
}

// The orbit HUD: small motes in front of the eyes, in a ring around the
// crosshair. Filled motes show the mana that is left.
function drawOrbit(player, s, tick) {
  const direction = player.getViewDirection();
  // right = up x direction
  let rx = direction.z;
  let rz = -direction.x;
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl;
  rz /= rl;
  // up = direction x right
  const ux = direction.y * rz;
  const uy = direction.z * rx - direction.x * rz;
  const uz = -direction.y * rx;
  const ul = Math.hypot(ux, uy, uz) || 1;

  const head = player.getHeadLocation();
  const bx = head.x + direction.x * ORBIT_DISTANCE;
  const by = head.y + direction.y * ORBIT_DISTANCE;
  const bz = head.z + direction.z * ORBIT_DISTANCE;

  const filled = Math.round((s.mana / MANA_MAX) * ORBIT_MOTES);
  const spin = tick * 0.05;

  for (let i = 0; i < ORBIT_MOTES; i++) {
    const a = spin + (i / ORBIT_MOTES) * Math.PI * 2 - Math.PI / 2;
    const ca = Math.cos(a) * ORBIT_RADIUS;
    const sa = Math.sin(a) * ORBIT_RADIUS;
    const location = {
      x: bx + rx * ca + (ux / ul) * sa,
      y: by + (uy / ul) * sa,
      z: bz + rz * ca + (uz / ul) * sa,
    };
    const id = i < filled ? "magic:orbit_mote" : "magic:orbit_dim";
    safe("orbit " + id, () => {
      player.dimension.spawnParticle(id, location);
    });
  }
}

function cast(player) {
  const s = playerStats(player.id);
  const now = system.currentTick;
  const last = lastCast.get(player.id) ?? -1000;
  if (now - last < 14) return;
  if (s.mana < CAST_COST) {
    player.onScreenDisplay.setActionBar("§bMANA §cnot enough");
    return;
  }
  lastCast.set(player.id, now);
  s.mana -= CAST_COST;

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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.0.6.");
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
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.0.6.");
}

// Every player with the wand in hand gets the orbit ring and the mana bar.
system.runInterval(() => {
  const tick = system.currentTick;
  for (const player of world.getAllPlayers()) {
    const s = playerStats(player.id);
    if (tick % 10 === 0 && s.mana < MANA_MAX) s.mana = Math.min(MANA_MAX, s.mana + 1);

    const item = heldItem(player);
    if (!item || item.typeId !== "magic:wand") continue;

    drawOrbit(player, s, tick);
    if (tick % 10 === 0) showManaBar(player, s);
  }
}, 2);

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
      if (event.id === "magic:mana") playerStats(player.id).mana = MANA_MAX;
    });
  },
  { namespaces: ["magic"] },
);
