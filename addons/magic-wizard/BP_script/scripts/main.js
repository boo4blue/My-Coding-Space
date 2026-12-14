import { system, world, ItemStack } from "@minecraft/server";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const MANA_MAX = 100;
const CAST_COST = 22;
const ORBIT_MOTES = 22;
const RUNE_MOTES = 10;
const SPARK_MOTES = 8;
const ORBIT_RADIUS = 0.36;
const RUNE_RADIUS = 0.5;
const ORBIT_DISTANCE = 1.15;

// Bright motes run from rose to mint around the ring.
const COLOURS = [
  "magic:orbit_rose",
  "magic:orbit_magenta",
  "magic:orbit_violet",
  "magic:orbit_blue",
  "magic:orbit_cyan",
  "magic:orbit_mint",
];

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
  const marks = Math.max(0, Math.min(10, Math.round(mana / 10)));
  const colour = mana > 66 ? "§b" : mana > 33 ? "§d" : "§c";
  const bar = colour + "|".repeat(marks) + "§8" + "|".repeat(10 - marks);
  player.onScreenDisplay.setActionBar(`§dMANA §f${mana}§8/${MANA_MAX}  ${bar}`);
}

// Frame for the ring: right and up in the plane that faces the player.
function frame(player) {
  const d = player.getViewDirection();
  let rx = d.z;
  let rz = -d.x;
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl;
  rz /= rl;
  const ux = d.y * rz;
  const uy = d.z * rx - d.x * rz;
  const uz = -d.y * rx;
  const ul = Math.hypot(ux, uy, uz) || 1;
  const head = player.getHeadLocation();
  return {
    right: [rx, 0, rz],
    up: [ux / ul, uy / ul, uz / ul],
    base: [
      head.x + d.x * ORBIT_DISTANCE,
      head.y + d.y * ORBIT_DISTANCE,
      head.z + d.z * ORBIT_DISTANCE,
    ],
  };
}

function drawRing(player, f, { count, radius, spin, id, size = 0 }) {
  for (let i = 0; i < count; i++) {
    const r = radius + (size ? Math.sin(spin * 3 + i) * size : 0);
    const a = spin + (i / count) * Math.PI * 2 - Math.PI / 2;
    const ca = Math.cos(a) * r;
    const sa = Math.sin(a) * r;
    const location = {
      x: f.base[0] + f.right[0] * ca + f.up[0] * sa,
      y: f.base[1] + f.right[1] * ca + f.up[1] * sa,
      z: f.base[2] + f.right[2] * ca + f.up[2] * sa,
    };
    const effect = typeof id === "function" ? id(i) : id;
    safe("orbit " + effect, () => {
      player.dimension.spawnParticle(effect, location);
    });
  }
}

// The orbit HUD: coloured motes in front of the eyes, a slow rune ring behind
// them and small sparks when the mana is full.
function drawOrbit(player, s, tick) {
  const f = frame(player);
  const spin = tick * 0.05;
  const filled = Math.round((s.mana / MANA_MAX) * ORBIT_MOTES);
  const empty = s.mana < 30 ? "magic:orbit_dark" : "magic:orbit_dim";

  // faint rune ring, turning the other way
  drawRing(player, f, { count: RUNE_MOTES, radius: RUNE_RADIUS, spin: -spin * 0.6, id: "magic:orbit_rune" });

  // main ring, with a colour for each step
  drawRing(player, f, {
    count: ORBIT_MOTES,
    radius: ORBIT_RADIUS,
    spin,
    size: 0.012,
    id: (i) => (i < filled ? COLOURS[Math.floor((i / ORBIT_MOTES) * COLOURS.length) % COLOURS.length] : empty),
  });

  // full mana: a fast crown of sparks
  if (s.mana >= MANA_MAX - 1) {
    drawRing(player, f, { count: SPARK_MOTES, radius: 0.3, spin: -spin * 2.2, id: "magic:orbit_spark" });
  }
}

function cast(player) {
  const s = playerStats(player.id);
  const now = system.currentTick;
  const last = lastCast.get(player.id) ?? -1000;
  if (now - last < 14) return;
  if (s.mana < CAST_COST) {
    player.onScreenDisplay.setActionBar("§cMANA too low");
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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.0.7.");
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
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.0.7.");
}

// Every player with the wand in hand gets the ring and the mana bar.
system.runInterval(() => {
  const tick = system.currentTick;
  for (const player of world.getAllPlayers()) {
    const s = playerStats(player.id);
    if (tick % 10 === 0 && s.mana < MANA_MAX) s.mana = Math.min(MANA_MAX, s.mana + 1);

    const item = heldItem(player);
    if (!item || item.typeId !== "magic:wand") continue;

    drawOrbit(player, s, tick);
    if (tick % 6 === 0) showManaBar(player, s);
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
