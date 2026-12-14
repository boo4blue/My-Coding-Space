import { system, world, ItemStack } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const MANA_MAX = 100;
const ORBIT_MOTES = 22;
const RUNE_MOTES = 8;
const GAUGE_MOTES = 10;
const HALO_MOTES = 6;
const SPARK_MOTES = 8;
const ORBIT_RADIUS = 0.36;
const RUNE_RADIUS = 0.5;
const GAUGE_RADIUS = 0.11;
const ICON_RADIUS = 0.21;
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
    s = { mana: MANA_MAX, spell: 0, readyAt: 0 };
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

// ---- Spells -------------------------------------------------------------
function nearby(player, radius) {
  return (
    safe("nearby", () =>
      player.dimension.getEntities({
        location: player.location,
        maxDistance: radius,
        excludeTypes: ["minecraft:player"],
      }),
    ) ?? []
  );
}

function hurt(entity, amount) {
  safe("hurt", () => entity.applyDamage(amount));
}

function slow(entity, ticks) {
  safe("slow", () => entity.addEffect("slowness", ticks, { amplifier: 1, showParticles: false }));
}

function push(entity, dx, dz, power) {
  safe("push", () => entity.applyKnockback(dx, dz, power, 0.35));
}

function bolt(player) {
  const d = player.getViewDirection();
  const head = player.getHeadLocation();
  for (let i = 1; i <= 10; i++) {
    const t = i / 10;
    safe("bolt trail", () =>
      player.dimension.spawnParticle(i % 2 ? "magic:orbit_gold" : "magic:orbit_cyan", {
        x: head.x + d.x * t * 5,
        y: head.y + d.y * t * 5,
        z: head.z + d.z * t * 5,
      }),
    );
  }
  for (const entity of nearby(player, 5.5)) {
    const spot = safe("spot", () => entity.getHeadLocation()) ?? entity.location;
    const vx = spot.x - head.x;
    const vy = spot.y - head.y;
    const vz = spot.z - head.z;
    const len = Math.hypot(vx, vy, vz) || 1;
    if ((vx / len) * d.x + (vy / len) * d.y + (vz / len) * d.z < 0.55) continue;
    hurt(entity, 6);
    push(entity, d.x, d.z, 0.7);
    safe("bolt hit", () =>
      player.dimension.spawnParticle("magic:orbit_gold", { x: spot.x, y: spot.y, z: spot.z }),
    );
  }
  safe("bolt sound", () => player.dimension.playSound("random.explode", head, { pitch: 1.9, volume: 0.4 }));
}

function starfall(player) {
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const x = player.location.x + Math.cos(a) * 2.5;
    const z = player.location.z + Math.sin(a) * 2.5;
    safe("star", () =>
      player.dimension.spawnParticle("magic:icon_star", { x, y: player.location.y + 3.4, z }),
    );
    safe("star glow", () =>
      player.dimension.spawnParticle("magic:orbit_gold", { x, y: player.location.y + 0.3, z }),
    );
  }
  for (const entity of nearby(player, 5)) {
    hurt(entity, 5);
    slow(entity, 40);
  }
  safe("star sound", () => player.dimension.playSound("random.orb", player.location, { pitch: 0.6, volume: 0.9 }));
}

function runeRing(player) {
  safe("ring", () =>
    player.dimension.spawnParticle("magic:rune_ring", {
      x: player.location.x,
      y: player.location.y + 0.08,
      z: player.location.z,
    }),
  );
  for (const entity of nearby(player, 4)) slow(entity, 80);
  safe("ring speed", () => player.addEffect("speed", 100, { amplifier: 1, showParticles: false }));
  safe("ring sound", () => player.dimension.playSound("beacon.power", player.location, { pitch: 1.7, volume: 0.6 }));
}

function ward(player) {
  safe("ward 1", () => player.addEffect("absorption", 200, { amplifier: 1, showParticles: false }));
  safe("ward 2", () => player.addEffect("resistance", 120, { amplifier: 0, showParticles: false }));
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    safe("ward mote", () =>
      player.dimension.spawnParticle("magic:orbit_mint", {
        x: player.location.x + Math.cos(a) * 0.9,
        y: player.location.y + 0.6 + Math.sin(a * 2) * 0.4,
        z: player.location.z + Math.sin(a) * 0.9,
      }),
    );
  }
  safe("ward sound", () => player.dimension.playSound("beacon.activate", player.location, { pitch: 1.3, volume: 0.6 }));
}

const SPELLS = [
  { id: "bolt", name: "Spark Bolt", cost: 18, icon: "magic:icon_bolt", run: bolt },
  { id: "star", name: "Star Fall", cost: 30, icon: "magic:icon_star", run: starfall },
  { id: "ring", name: "Rune Ring", cost: 24, icon: "magic:icon_ring", run: runeRing },
  { id: "ward", name: "Aegis Ward", cost: 26, icon: "magic:icon_ward", run: ward },
];

// ---- The orbit HUD ------------------------------------------------------
function showManaBar(player, s) {
  const mana = Math.round(s.mana);
  const spell = SPELLS[s.spell] ?? SPELLS[0];
  const marks = Math.max(0, Math.min(10, Math.round(mana / 10)));
  const colour = mana > 66 ? "§b" : mana > 33 ? "§d" : "§c";
  const bar = colour + "|".repeat(marks) + "§8" + "|".repeat(10 - marks);
  player.onScreenDisplay.setActionBar(`§dMANA §f${mana}§8/${MANA_MAX}  ${bar}  §e${spell.name}`);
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

function spot(f, right, up) {
  return {
    x: f.base[0] + f.right[0] * right + f.up[0] * up,
    y: f.base[1] + f.right[1] * right + f.up[1] * up,
    z: f.base[2] + f.right[2] * right + f.up[2] * up,
  };
}

function drawRing(player, f, { count, radius, spin, id, size = 0 }) {
  for (let i = 0; i < count; i++) {
    const r = radius + (size ? Math.sin(spin * 3 + i) * size : 0);
    const a = spin + (i / count) * Math.PI * 2 - Math.PI / 2;
    const location = spot(f, Math.cos(a) * r, Math.sin(a) * r);
    const effect = typeof id === "function" ? id(i) : id;
    safe("orbit " + effect, () => {
      player.dimension.spawnParticle(effect, location);
    });
  }
}

function drawOrbit(player, s, tick) {
  const f = frame(player);
  const spin = tick * 0.05;
  const filled = Math.round((s.mana / MANA_MAX) * ORBIT_MOTES);
  const empty = s.mana < 30 ? "magic:orbit_dark" : "magic:orbit_dim";

  // faint rune halo, turning the other way
  drawRing(player, f, { count: RUNE_MOTES, radius: RUNE_RADIUS, spin: -spin * 0.6, id: "magic:orbit_rune" });

  // main ring, one colour for each step
  drawRing(player, f, {
    count: ORBIT_MOTES,
    radius: ORBIT_RADIUS,
    spin,
    size: 0.012,
    id: (i) => (i < filled ? COLOURS[Math.floor((i / ORBIT_MOTES) * COLOURS.length) % COLOURS.length] : empty),
  });

  // small gauge inside: the mana left, from the top, clockwise
  const lit = Math.round((s.mana / MANA_MAX) * GAUGE_MOTES);
  drawRing(player, f, {
    count: GAUGE_MOTES,
    radius: GAUGE_RADIUS,
    spin: 0,
    id: (i) => (i < lit ? "magic:orbit_cyan" : "magic:orbit_dim"),
  });

  // the four spell icons inside the circle, in the same place each time
  for (let i = 0; i < SPELLS.length; i++) {
    const a = (i / SPELLS.length) * Math.PI * 2 - Math.PI / 2;
    const location = spot(f, Math.cos(a) * ICON_RADIUS, Math.sin(a) * ICON_RADIUS);
    safe("icon", () => player.dimension.spawnParticle(SPELLS[i].icon, location));
    if (i !== s.spell) continue;
    // gold halo on the chosen spell
    for (let k = 0; k < HALO_MOTES; k++) {
      const b = spin * 2.4 + (k / HALO_MOTES) * Math.PI * 2;
      const halo = spot(
        f,
        Math.cos(a) * ICON_RADIUS + Math.cos(b) * 0.055,
        Math.sin(a) * ICON_RADIUS + Math.sin(b) * 0.055,
      );
      safe("halo", () => player.dimension.spawnParticle("magic:orbit_gold", halo));
    }
  }

  // full mana: a fast crown of sparks
  if (s.mana >= MANA_MAX - 1) {
    drawRing(player, f, { count: SPARK_MOTES, radius: 0.3, spin: -spin * 2.2, id: "magic:orbit_spark" });
  }
}

// ---- Cast, menu, kit ----------------------------------------------------
function castSpell(player, index) {
  const s = playerStats(player.id);
  const spell = SPELLS[index];
  if (!spell) return;
  s.spell = index;
  const now = system.currentTick;
  if (now < s.readyAt) return;
  if (s.mana < spell.cost) {
    player.onScreenDisplay.setActionBar(`§cNot enough mana for ${spell.name}`);
    return;
  }
  s.mana -= spell.cost;
  s.readyAt = now + 12;
  const head = player.getHeadLocation();
  safe("cast spark", () =>
    player.dimension.spawnParticle("magic:spark_burst", { x: head.x, y: head.y + 0.15, z: head.z }),
  );
  safe("cast run", () => spell.run(player));
  showManaBar(player, s);
}

// A real Bedrock form: the icon buttons here can be tapped on a phone.
function openSpellMenu(player) {
  const s = playerStats(player.id);
  const form = new ActionFormData()
    .title("§5Arcane Grimoire")
    .body(`§bMana §f${Math.round(s.mana)}§8/§f${MANA_MAX}\n§7Tap a spell to cast it.`);
  for (const spell of SPELLS) {
    form.button(`${spell.name}\n§8${spell.cost} mana`, `textures/gui/spell_${spell.id}.png`);
  }
  safe("menu show", () =>
    form
      .show(player)
      .then((response) => {
        if (response.canceled || response.selection === undefined) return;
        castSpell(player, response.selection);
      })
      .catch(() => {}),
  );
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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.0.8.");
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
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.0.8.");
}

// ---- Events -------------------------------------------------------------
// Every player with the wand in hand gets the ring, the icons and the mana bar.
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

// Tap the screen with the wand to cast the chosen spell.
// Sneak and tap to open the spell menu with the four icons.
world.afterEvents.itemUse.subscribe((event) => {
  const player = event.source;
  const item = event.itemStack;
  if (!player || !item) return;
  if (player.typeId !== "minecraft:player") return;
  if (item.typeId !== "magic:wand") return;
  if (player.isSneaking) {
    openSpellMenu(player);
    return;
  }
  castSpell(player, playerStats(player.id).spell);
});

system.afterEvents.scriptEventReceive.subscribe(
  (event) => {
    const player = event.sourceEntity;
    if (!player || player.typeId !== "minecraft:player") return;
    safe("scriptevent " + event.id, () => {
      if (event.id === "magic:kit") giveKit(player);
      if (event.id === "magic:rabbit") summonRabbit(player);
      if (event.id === "magic:mana") playerStats(player.id).mana = MANA_MAX;
      if (event.id === "magic:spells") openSpellMenu(player);
      if (event.id === "magic:next") {
        const s = playerStats(player.id);
        s.spell = (s.spell + 1) % SPELLS.length;
        player.onScreenDisplay.setActionBar(`§eSpell: §f${SPELLS[s.spell].name}`);
      }
    });
  },
  { namespaces: ["magic"] },
);
