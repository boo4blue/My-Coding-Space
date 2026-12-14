import { system, world, ItemStack } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const CHALK_KIT = ["magic:chalk_flame", "magic:chalk_frost", "magic:chalk_heal", "magic:chalk_moon"];
const MANA_MAX = 100;
const ORBIT_MOTES = 22;
const RUNE_MOTES = 8;
const GAUGE_MOTES = 10;
const HALO_MOTES = 8;
const SPARK_MOTES = 8;
const ORBIT_RADIUS = 0.36;
const RUNE_RADIUS = 0.5;
const GAUGE_RADIUS = 0.11;
const ICON_RADIUS = 0.22;
const ORBIT_DISTANCE = 1.15;

// Chalk circles on the ground.
const CIRCLE_RADIUS = 2;
const CIRCLE_LIFE = 1800;
const MAX_CIRCLES = 8;

// Bright motes run from rose to mint around the ring.
const COLOURS = [
  "magic:orbit_rose",
  "magic:orbit_magenta",
  "magic:orbit_violet",
  "magic:orbit_blue",
  "magic:orbit_cyan",
  "magic:orbit_mint",
];

const CHALKS = {
  "magic:chalk_flame": { type: "flame", name: "Circle of Flame", colour: "§c", dust: "magic:chalk_flame" },
  "magic:chalk_frost": { type: "frost", name: "Circle of Frost", colour: "§b", dust: "magic:chalk_frost" },
  "magic:chalk_heal": { type: "heal", name: "Circle of Mending", colour: "§a", dust: "magic:chalk_heal" },
  "magic:chalk_moon": { type: "moon", name: "Circle of the Moon", colour: "§6", dust: "magic:chalk_moon" },
};

const stats = new Map();
const lastTap = new Map();
const CIRCLES = [];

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

function slow(entity, ticks, amplifier = 1) {
  safe("slow", () => entity.addEffect("slowness", ticks, { amplifier, showParticles: false }));
}

function glow(entity, ticks) {
  safe("glow", () => entity.addEffect("glowing", ticks, { showParticles: false }));
}

function push(entity, dx, dz, power) {
  safe("push", () => entity.applyKnockback(dx, dz, power, 0.35));
}

// One round flash of one colour in front of the eyes. Every spell uses a
// different colour, so you can see at once which spell went off.
function burst(player, effect, count = 10, radius = 0.36) {
  const f = frame(player);
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    const location = spot(f, Math.cos(a) * radius, Math.sin(a) * radius);
    safe("burst", () => player.dimension.spawnParticle(effect, location));
  }
}

// 1. Spark Bolt: a gold bolt straight ahead.
function bolt(player) {
  const d = player.getViewDirection();
  const head = player.getHeadLocation();
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    safe("bolt trail", () =>
      player.dimension.spawnParticle(i % 2 ? "magic:orbit_gold" : "magic:orbit_cyan", {
        x: head.x + d.x * t * 6,
        y: head.y + d.y * t * 6,
        z: head.z + d.z * t * 6,
      }),
    );
  }
  for (const entity of nearby(player, 6)) {
    const at = safe("spot", () => entity.getHeadLocation()) ?? entity.location;
    const vx = at.x - head.x;
    const vy = at.y - head.y;
    const vz = at.z - head.z;
    const len = Math.hypot(vx, vy, vz) || 1;
    if ((vx / len) * d.x + (vy / len) * d.y + (vz / len) * d.z < 0.6) continue;
    hurt(entity, 6);
    push(entity, d.x, d.z, 0.7);
  }
}

// 2. Star Fall: stars drop around you and slow what they touch.
function starfall(player) {
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const x = player.location.x + Math.cos(a) * 2.6;
    const z = player.location.z + Math.sin(a) * 2.6;
    safe("star", () => player.dimension.spawnParticle("magic:icon_star_on", { x, y: player.location.y + 2.6, z }));
    safe("star glow", () => player.dimension.spawnParticle("magic:orbit_rose", { x, y: player.location.y + 0.3, z }));
  }
  for (const entity of nearby(player, 6)) {
    hurt(entity, 5);
    slow(entity, 60);
    glow(entity, 60);
  }
}

// 3. Rune Ring: a wide violet ring that slows mobs and speeds you up.
function runeRing(player) {
  for (let ring = 0; ring < 3; ring++) {
    safe("ring", () =>
      player.dimension.spawnParticle("magic:rune_ring", {
        x: player.location.x,
        y: player.location.y + 0.08 + ring * 0.45,
        z: player.location.z,
      }),
    );
  }
  for (const entity of nearby(player, 5)) {
    slow(entity, 100);
    glow(entity, 100);
  }
  safe("ring speed", () => player.addEffect("speed", 120, { amplifier: 1, showParticles: false }));
}

// 4. Aegis Ward: a shell of mint light around you.
function ward(player) {
  safe("ward 1", () => player.addEffect("absorption", 240, { amplifier: 2, showParticles: false }));
  safe("ward 2", () => player.addEffect("resistance", 160, { amplifier: 1, showParticles: false }));
  safe("ward 3", () => player.addEffect("regeneration", 100, { amplifier: 0, showParticles: false }));
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    safe("ward mote", () =>
      player.dimension.spawnParticle("magic:orbit_mint", {
        x: player.location.x + Math.cos(a) * 0.9,
        y: player.location.y + 0.4 + (i % 3) * 0.5,
        z: player.location.z + Math.sin(a) * 0.9,
      }),
    );
  }
}

const SPELLS = [
  { id: "bolt", name: "Spark Bolt", cost: 18, icon: "magic:icon_bolt", flash: "magic:orbit_cyan", run: bolt },
  { id: "star", name: "Star Fall", cost: 30, icon: "magic:icon_star", flash: "magic:orbit_rose", run: starfall },
  { id: "ring", name: "Rune Ring", cost: 24, icon: "magic:icon_ring", flash: "magic:orbit_violet", run: runeRing },
  { id: "ward", name: "Aegis Ward", cost: 26, icon: "magic:icon_ward", flash: "magic:orbit_mint", run: ward },
];

// ---- Chalk circles ------------------------------------------------------
// Find the first solid ground under a spot, so the circle lies on the floor.
function groundBelow(dimension, x, z, y) {
  for (let dy = 0; dy <= 4; dy++) {
    const by = Math.floor(y) - dy;
    const block = safe("ground", () => dimension.getBlock({ x: Math.floor(x), y: by, z: Math.floor(z) }));
    if (!block) continue;
    if (!block.isAir && !block.isLiquid) return by + 1;
  }
  return Math.floor(y);
}

// Draw one circle of dust on the floor, and one rune in the middle.
function drawCircle(circle, tick) {
  const dust = circle.chalk.dust;
  const y = circle.y + 0.09;
  const turn = tick * 0.01;
  for (let i = 0; i < 20; i++) {
    const a = turn + (i / 20) * Math.PI * 2;
    safe("chalk ring", () =>
      circle.dimension.spawnParticle(dust, {
        x: circle.x + Math.cos(a) * CIRCLE_RADIUS,
        y,
        z: circle.z + Math.sin(a) * CIRCLE_RADIUS,
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    const a = -turn * 1.6 + (i / 10) * Math.PI * 2;
    safe("chalk inner", () =>
      circle.dimension.spawnParticle("magic:orbit_rune", {
        x: circle.x + Math.cos(a) * (CIRCLE_RADIUS - 0.7),
        y: y + 0.03,
        z: circle.z + Math.sin(a) * (CIRCLE_RADIUS - 0.7),
      }),
    );
  }
  safe("chalk centre", () => circle.dimension.spawnParticle("magic:orbit_gold", { x: circle.x, y: y + 0.05, z: circle.z }));
}

// What a circle does to a body that stands in it.
function circleEffect(circle, entity) {
  const isPlayer = entity.typeId === "minecraft:player";
  if (circle.chalk.type === "flame") {
    if (!isPlayer) {
      hurt(entity, 2);
      safe("flame mark", () =>
        entity.dimension.spawnParticle("magic:chalk_flame", {
          x: entity.location.x,
          y: entity.location.y + 0.9,
          z: entity.location.z,
        }),
      );
    }
    return;
  }
  if (circle.chalk.type === "frost") {
    if (!isPlayer) slow(entity, 30, 3);
    return;
  }
  if (circle.chalk.type === "heal") {
    if (isPlayer) {
      safe("heal 1", () => entity.addEffect("regeneration", 30, { amplifier: 0, showParticles: false }));
      safe("heal 2", () => entity.addEffect("saturation", 30, { amplifier: 0, showParticles: false }));
    }
    return;
  }
  if (circle.chalk.type === "moon" && !isPlayer) {
    safe("moon", () => entity.addEffect("levitation", 20, { amplifier: 0, showParticles: false }));
  }
}

function drawChalkCircle(player, chalk) {
  const d = player.getViewDirection();
  const x = player.location.x + d.x * 2.2;
  const z = player.location.z + d.z * 2.2;
  const y = groundBelow(player.dimension, x, z, player.location.y);
  const circle = {
    dimension: player.dimension,
    dimensionId: player.dimension.id,
    x,
    y,
    z,
    chalk,
    until: system.currentTick + CIRCLE_LIFE,
  };
  CIRCLES.push(circle);
  while (CIRCLES.length > MAX_CIRCLES) CIRCLES.shift();

  // a puff of dust when the chalk touches the ground
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    safe("chalk puff", () =>
      player.dimension.spawnParticle(chalk.dust, {
        x: x + Math.cos(a) * CIRCLE_RADIUS,
        y: y + 0.1,
        z: z + Math.sin(a) * CIRCLE_RADIUS,
      }),
    );
  }
  safe("chalk sound", () => player.dimension.playSound("random.orb", { x, y, z }, { pitch: 1.1, volume: 0.6 }));
  player.sendMessage(`${chalk.colour}${chalk.name}§f drawn. It lasts 90 seconds.`);
  player.onScreenDisplay.setActionBar(`§fDrew the ${chalk.colour}${chalk.name}`);
}

// Redraw every circle that a player can see, and run its effect twice a second.
system.runInterval(() => {
  if (!CIRCLES.length) return;
  const tick = system.currentTick;
  for (let i = CIRCLES.length - 1; i >= 0; i--) {
    if (tick >= CIRCLES[i].until) CIRCLES.splice(i, 1);
  }
  for (const circle of CIRCLES) {
    let seen = false;
    for (const player of world.getAllPlayers()) {
      if (player.dimension.id !== circle.dimensionId) continue;
      const dx = player.location.x - circle.x;
      const dy = player.location.y - circle.y;
      const dz = player.location.z - circle.z;
      if (dx * dx + dy * dy + dz * dz < 32 * 32) {
        seen = true;
        break;
      }
    }
    if (seen && tick % 4 === 0) drawCircle(circle, tick);
    if (tick % 10 !== 0) continue;
    const bodies =
      safe("circle bodies", () =>
        circle.dimension.getEntities({
          location: { x: circle.x, y: circle.y + 0.5, z: circle.z },
          maxDistance: CIRCLE_RADIUS + 0.4,
        }),
      ) ?? [];
    for (const body of bodies) safe("circle effect", () => circleEffect(circle, body));
  }
}, 2);

// ---- The orbit HUD ------------------------------------------------------
// The bar stays up the whole time the wand is in hand, and always names the
// spell you have chosen. It is redrawn every 2 ticks, so the game cannot hide
// the name behind an item name.
function showManaBar(player, s) {
  const mana = Math.round(s.mana);
  const spell = SPELLS[s.spell] ?? SPELLS[0];
  const marks = Math.max(0, Math.min(10, Math.round(mana / 10)));
  const colour = mana > 66 ? "§b" : mana > 33 ? "§d" : "§c";
  const bar = colour + "|".repeat(marks) + "§8" + "|".repeat(10 - marks);
  player.onScreenDisplay.setActionBar(
    `§dMANA §f${mana}§8/${MANA_MAX}  ${bar}  §e${s.spell + 1}/4 §f${spell.name}`,
  );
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

  // the four spell icons: the chosen one is big and bright, the rest are small
  for (let i = 0; i < SPELLS.length; i++) {
    const spell = SPELLS[i];
    const a = (i / SPELLS.length) * Math.PI * 2 - Math.PI / 2;
    const location = spot(f, Math.cos(a) * ICON_RADIUS, Math.sin(a) * ICON_RADIUS);
    const chosen = i === s.spell;
    safe("icon", () => player.dimension.spawnParticle(chosen ? spell.icon + "_on" : spell.icon, location));
    if (!chosen) continue;
    // gold halo that turns around the chosen icon
    for (let k = 0; k < HALO_MOTES; k++) {
      const b = spin * 2.8 + (k / HALO_MOTES) * Math.PI * 2;
      const halo = spot(
        f,
        Math.cos(a) * ICON_RADIUS + Math.cos(b) * 0.085,
        Math.sin(a) * ICON_RADIUS + Math.sin(b) * 0.085,
      );
      safe("halo", () => player.dimension.spawnParticle("magic:orbit_gold", halo));
    }
  }

  // full mana: a fast crown of sparks
  if (s.mana >= MANA_MAX - 1) {
    drawRing(player, f, { count: SPARK_MOTES, radius: 0.3, spin: -spin * 2.2, id: "magic:orbit_spark" });
  }
}

// ---- Cast, cycle, menu, kit --------------------------------------------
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

  // the name of the spell flashes on the screen, so each icon is easy to tell apart
  safe("title", () =>
    player.onScreenDisplay.setTitle(`§e${spell.name}`, {
      subtitle: `§7${spell.cost} mana`,
      fadeInDuration: 0,
      stayDuration: 14,
      fadeOutDuration: 6,
    }),
  );
  burst(player, spell.flash);
  safe("cast run", () => spell.run(player));
  showManaBar(player, s);
}

// A quick second tap: step to the next spell. It costs nothing.
function cycleSpell(player) {
  const s = playerStats(player.id);
  s.spell = (s.spell + 1) % SPELLS.length;
  const spell = SPELLS[s.spell];
  safe("cycle title", () =>
    player.onScreenDisplay.setTitle(`§e${spell.name}`, {
      subtitle: `§7${s.spell + 1} of 4  -  ${spell.cost} mana  -  tap again to cast`,
      fadeInDuration: 0,
      stayDuration: 18,
      fadeOutDuration: 6,
    }),
  );
  showManaBar(player, s);
}

// A real Bedrock form: these icon buttons can be tapped on a phone.
function openSpellMenu(player) {
  const s = playerStats(player.id);
  const form = new ActionFormData()
    .title("§5Arcane Grimoire")
    .body(`§bMana §f${Math.round(s.mana)}§8/§f${MANA_MAX}\n§7Tap an icon to cast that spell.`);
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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.1.0.");
  }
}

function giveChalk(player) {
  const inventory = player.getComponent("minecraft:inventory");
  if (!inventory || !inventory.container) {
    player.sendMessage("§cThe inventory is not ready. Try again.");
    return;
  }
  const added = [];
  const missing = [];
  for (const id of CHALK_KIT) {
    const item = safe("make " + id, () => new ItemStack(id, 4));
    if (!item) {
      missing.push(id);
      continue;
    }
    const left = safe("add " + id, () => inventory.container.addItem(item));
    if (left) missing.push(id);
    else added.push(id);
  }
  if (added.length) {
    player.sendMessage("§dChalk added: §f" + added.join(", "));
    player.sendMessage("§7Hold a chalk and tap the screen to draw a circle on the floor.");
  }
  if (missing.length) {
    player.sendMessage("§cThese items did not load: §f" + missing.join(", "));
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.1.0.");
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
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.1.0.");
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
    showManaBar(player, s);
  }
}, 2);

// Tap the wand to cast the chosen spell.
// Tap twice quickly, inside a quarter of a second, to take the next spell.
// Tap with chalk to draw a circle on the floor.
world.afterEvents.itemUse.subscribe((event) => {
  const player = event.source;
  const item = event.itemStack;
  if (!player || !item) return;
  if (player.typeId !== "minecraft:player") return;

  const chalk = CHALKS[item.typeId];
  if (chalk) {
    drawChalkCircle(player, chalk);
    return;
  }
  if (item.typeId !== "magic:wand") return;

  const now = system.currentTick;
  const last = lastTap.get(player.id) ?? -100;
  if (now - last <= 5) {
    lastTap.set(player.id, -100);
    cycleSpell(player);
    return;
  }
  lastTap.set(player.id, now);
  castSpell(player, playerStats(player.id).spell);
});

system.afterEvents.scriptEventReceive.subscribe(
  (event) => {
    const player = event.sourceEntity;
    if (!player || player.typeId !== "minecraft:player") return;
    safe("scriptevent " + event.id, () => {
      if (event.id === "magic:kit") giveKit(player);
      if (event.id === "magic:chalk") giveChalk(player);
      if (event.id === "magic:rabbit") summonRabbit(player);
      if (event.id === "magic:mana") playerStats(player.id).mana = MANA_MAX;
      if (event.id === "magic:spells") openSpellMenu(player);
      if (event.id === "magic:next") cycleSpell(player);
      if (event.id === "magic:clear") {
        CIRCLES.length = 0;
        player.sendMessage("§7Every chalk circle is gone.");
      }
      // /scriptevent magic:cast 2  casts the second spell
      if (event.id === "magic:cast") {
        const pick = Number.parseInt((event.message ?? "").trim(), 10);
        if (pick >= 1 && pick <= SPELLS.length) castSpell(player, pick - 1);
      }
    });
  },
  { namespaces: ["magic"] },
);
