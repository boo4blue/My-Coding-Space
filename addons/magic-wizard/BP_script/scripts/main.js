// Wires the add-on together: items, chalk, the wand, and the chat commands.
import { system, world, ItemStack } from "@minecraft/server";
import { CIRCLES, heldItem, lastTap, playerStats, safe, shapes } from "./state.js";
import { RUNES, SHAPES } from "./runes.js";
import { circleUnder, drawRune, listCircles, makeFromCode, readCode, saveCircles } from "./circles.js";
import { SPELLS, castSpell, cycleSpell, drawOrbit, openSpellMenu, showManaBar } from "./hud.js";

const KIT = ["magic:wand", "magic:hat", "magic:gloves"];
const CHALK_KIT = [
  "magic:chalk_flame",
  "magic:chalk_frost",
  "magic:chalk_heal",
  "magic:chalk_moon",
  "magic:chalk_wind",
  "magic:chalk_gravity",
  "magic:chalk_gate",
  "magic:chalk_spirit",
  "magic:chalk_storm",
  "magic:chalk_void",
];
const MANA_MAX = 100;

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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.3.0.");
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
    const item = safe("make " + id, () => new ItemStack(id, 8));
    if (!item) {
      missing.push(id);
      continue;
    }
    const left = safe("add " + id, () => inventory.container.addItem(item));
    if (left) missing.push(id);
    else added.push(id);
  }
  if (added.length) {
    player.sendMessage(`§dChalk added: §f${added.length} kinds.`);
    player.sendMessage("§7Tap a chalk to start a circle, tap inside it to add a ring.");
  }
  if (missing.length) {
    player.sendMessage("§cThese items did not load: §f" + missing.join(", "));
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.3.0.");
  }
}

function summonRabbit(player) {
  const spawn = { x: player.location.x + 1.5, y: player.location.y, z: player.location.z + 1.5 };
  const rabbit = safe("summon", () => player.dimension.spawnEntity("magic:magic_rabbit", spawn));
  if (rabbit) player.sendMessage("§dA magic rabbit hops out of a puff of light.");
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.3.0.");
}

// Every player with the wand in hand gets the ring, the icons and the mana bar.
// A player with chalk in hand and a circle under the feet sees its code.
system.runInterval(() => {
  const tick = system.currentTick;
  for (const player of world.getAllPlayers()) {
    const s = playerStats(player.id);
    if (tick % 10 === 0 && s.mana < MANA_MAX) s.mana = Math.min(MANA_MAX, s.mana + 1);

    const item = heldItem(player);
    if (!item) continue;

    if (item.typeId === "magic:wand") {
      drawOrbit(player, s, tick);
      showManaBar(player, s);
      continue;
    }
    if (RUNES[item.typeId]) {
      const circle = circleUnder(player);
      if (circle) {
        player.onScreenDisplay.setActionBar(
          `§d${circle.shape}§8  ${circle.runes.map((rune) => rune.colour + rune.letter).join("§8 ")}`,
        );
      }
    }
  }
}, 2);

// Tap the wand to cast the chosen spell.
// Tap twice quickly, inside a quarter of a second, to take the next spell.
// Tap with chalk to put a rune down.
world.afterEvents.itemUse.subscribe((event) => {
  const player = event.source;
  const item = event.itemStack;
  if (!player || !item) return;
  if (player.typeId !== "minecraft:player") return;

  const rune = RUNES[item.typeId];
  if (rune) {
    drawRune(player, rune);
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
      if (event.id === "magic:circles") listCircles(player);
      if (event.id === "magic:code") readCode(player);
      if (event.id === "magic:make") makeFromCode(player, event.message);
      if (event.id === "magic:shape") {
        const pick = (event.message ?? "").trim().toLowerCase();
        if (!SHAPES.includes(pick)) {
          player.sendMessage(`§7Shapes: §f${SHAPES.join(" ")}`);
          return;
        }
        shapes.set(player.id, pick);
        player.sendMessage(`§dYour next circle is a ${pick}.`);
      }
      if (event.id === "magic:erase") {
        const circle = circleUnder(player);
        if (!circle) {
          player.sendMessage("§7Stand inside a circle to erase it.");
          return;
        }
        CIRCLES.splice(CIRCLES.indexOf(circle), 1);
        saveCircles();
        player.sendMessage("§7Circle erased.");
      }
      if (event.id === "magic:clear") {
        CIRCLES.length = 0;
        saveCircles();
        player.sendMessage("§7Every circle is gone.");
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
