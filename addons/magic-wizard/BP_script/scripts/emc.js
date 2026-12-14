// EMC: the value of every item, the store each player keeps, and the prices.
//
// Every item has a value. The value comes from three things:
//   1. what the item is made of (the material rules below),
//   2. what it can do (durability, and food it gives),
//   3. its own name, which gives a small extra so no two kinds share a number.
// The value never changes, so the same item is always worth the same.
import { world } from "@minecraft/server";
import { heldItem, playerStats, safe } from "./state.js";

const OBJECTIVE = "magic_emc";

// ---- What an item is worth ----------------------------------------------
// The first rule that matches the item id sets the base value. Rare first.
const MATERIALS = [
  [/dragon_egg/, 150000],
  [/nether_star/, 100000],
  [/beacon/, 80000],
  [/netherite_block/, 360000],
  [/diamond_block/, 54000],
  [/emerald_block/, 45000],
  [/gold_block/, 22500],
  [/iron_block/, 3600],
  [/copper_block/, 1800],
  [/lapis_block/, 4500],
  [/redstone_block/, 1080],
  [/coal_block/, 540],
  [/quartz_block/, 1200],
  [/amethyst_block/, 8100],
  [/netherite/, 40000],
  [/elytra/, 25000],
  [/echo_shard/, 20000],
  [/enchanted_golden_apple/, 15000],
  [/ancient_debris/, 12000],
  [/totem_of_undying/, 12000],
  [/heart_of_the_sea/, 9000],
  [/(spawner|trial_spawner)/, 8000],
  [/diamond/, 6000],
  [/emerald/, 5000],
  [/(trident|turtle_helmet)/, 5000],
  [/spawn_egg/, 4000],
  [/(gold_ingot|gold_nugget|golden_)/, 4000],
  [/(golden_apple|enchanting_table)/, 3000],
  [/(shulker|respawn_anchor)/, 2500],
  [/(enchanted_book|anvil)/, 1200],
  [/(amethyst_shard|lodestone)/, 900],
  [/shield/, 800],
  [/crossbow/, 600],
  [/lapis/, 500],
  [/(rabbit_foot|phantom_membrane|goat_horn|name_tag|saddle)/, 500],
  [/(iron_ingot|iron_nugget|iron_door|iron_bars|iron_trapdoor|iron_block)/, 400],
  [/(blaze_rod|ghast_tear|nautilus_shell|end_crystal)/, 400],
  [/(potion|splash_potion|lingering_potion)/, 300],
  [/(bucket|sponge|quartz|phantom|bow|fishing_rod|compass|clock|spyglass)/, 300],
  [/(copper_ingot|minecart|brick|paper)/, 250],
  [/(ender_eye|ender_pearl|prismarine|ender_chest)/, 200],
  [/(redstone|obsidian|flint_and_steel|shears|brush|map|disc)/, 150],
  [/(coal|charcoal|glowstone|book|sweet_berries|trial_key)/, 60],
  [/(cooked_|baked_|bread|pumpkin_pie|cake|cookie|stew|soup)/, 45],
  [/(raw_|beef|porkchop|chicken|mutton|rabbit|salmon|cod|tropical_fish|egg|milk)/, 25],
  [/(apple|carrot|potato|beetroot|melon|pumpkin|chorus_fruit|honey)/, 15],
  [/(wool|carpet|dye|leather|string|bone|feather|gunpowder|slime_ball)/, 12],
  [/(wheat|seeds|sugar|bamboo|stick|torch|glass|brick|nether_wart)/, 6],
  [/(boat|chest|crafting_table|furnace|smoker|barrel|bookshelf|bed|door|ladder)/, 20],
  [/(log|planks|wood|stem|hyphae)/, 10],
  [/(stone|cobble|dirt|sand|gravel|clay|deepslate|tuff|basalt|blackstone|netherrack|end_stone)/, 2],
];

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

// The base value of an item id, before its own traits and its name.
export function baseValue(id) {
  const name = String(id ?? "").toLowerCase();
  for (const [pattern, value] of MATERIALS) {
    if (pattern.test(name)) return value;
  }
  return 1;
}

// The value of one item in the hand. The same item always gives the same value.
export function itemEmc(itemStack) {
  if (!itemStack) return 0;
  const id = String(itemStack.typeId ?? "");
  const base = baseValue(id);
  const durability = safe("durability", () => itemStack.getComponent("minecraft:durability")?.maxDurability) ?? 0;
  const food = safe("food", () => itemStack.getComponent("minecraft:food")?.nutrition) ?? 0;
  const own = hash(id) % 60;
  return Math.max(1, Math.round(base + durability / 8 + food * 10 + own));
}

export function valueOfId(id) {
  return itemEmc({ typeId: id });
}

// ---- The store ----------------------------------------------------------
// The scoreboard keeps the number, so it is still there after a reload.
function objective() {
  const board = world.scoreboard;
  if (!board) return undefined;
  return safe("objective", () => board.getObjective(OBJECTIVE) ?? board.addObjective(OBJECTIVE, "EMC"));
}

export function getEmc(player) {
  const obj = objective();
  if (!obj) return 0;
  return safe("get emc", () => obj.getScore(player) ?? 0) ?? 0;
}

export function setEmc(player, value) {
  const obj = objective();
  if (!obj) return;
  safe("set emc", () => obj.setScore(player, Math.max(0, Math.round(value))));
}

export function addEmc(player, amount) {
  if (!amount) return;
  setEmc(player, getEmc(player) + amount);
}

export function spendEmc(player, amount) {
  const have = getEmc(player);
  if (have < amount) return false;
  setEmc(player, have - amount);
  return true;
}

// ---- Prices -------------------------------------------------------------
// A ring with the emc price pays this once a second.
export const RING_EMC = 100;
// A shape is paid for once, when you ask for it.
export const SHAPE_EMC = { circle: 0, square: 40, hexagon: 80, octagon: 150, star: 300 };
// Mana goes into the store at this rate.
export const MANA_TO_EMC = 2;

// ---- Commands -----------------------------------------------------------
function nameOf(itemStack) {
  const id = String(itemStack.typeId ?? "").replace("minecraft:", "").replace(/_/g, " ");
  return itemStack.nameTag ? itemStack.nameTag : id;
}

export function showValue(player) {
  const item = heldItem(player);
  const store = getEmc(player);
  if (!item) {
    player.sendMessage(`§6EMC§f store: §e${store}`);
    player.sendMessage("§7Hold an item to see what it is worth.");
    return;
  }
  player.sendMessage(`§f${nameOf(item)}§7: §e${itemEmc(item)}§7 EMC each.`);
  player.sendMessage(`§7In your hand: §f${item.amount}§7, so §e${itemEmc(item) * item.amount}§7 in all.`);
  player.sendMessage(`§6EMC§f store: §e${store}`);
}

// Sacrifice one item, or the whole stack when whole is true.
export function sacrifice(player, whole) {
  const item = heldItem(player);
  if (!item) {
    player.sendMessage("§7Hold the item you want to sacrifice.");
    return;
  }
  const container = safe("container", () => player.getComponent("minecraft:inventory")?.container);
  if (!container) {
    player.sendMessage("§cThe inventory is not ready. Try again.");
    return;
  }
  const slot = player.selectedSlotIndex;
  const each = itemEmc(item);
  const amount = whole ? item.amount : 1;
  const total = each * amount;
  const label = nameOf(item);
  safe("take item", () => {
    if (whole || item.amount <= 1) container.setItem(slot, undefined);
    else {
      item.amount -= 1;
      container.setItem(slot, item);
    }
  });
  addEmc(player, total);
  player.sendMessage(`§6+${total} EMC§7 for ${amount} x §f${label}§7. Store: §e${getEmc(player)}`);
  safe("sacrifice puff", () =>
    player.dimension.spawnParticle("magic:chalk_void", { x: player.location.x, y: player.location.y + 1, z: player.location.z }),
  );
}

// Pour mana into the store. One mana is worth MANA_TO_EMC.
export function chargeMana(player) {
  const s = playerStats(player.id);
  const amount = Math.floor(s.mana);
  if (amount < 1) {
    player.sendMessage("§7No mana to give. Wait for it to come back.");
    return;
  }
  s.mana -= amount;
  const gained = amount * MANA_TO_EMC;
  addEmc(player, gained);
  player.sendMessage(`§6+${gained} EMC§7 from §f${amount}§7 mana. Store: §e${getEmc(player)}`);
}

export function showPrices(player) {
  const shapes = Object.entries(SHAPE_EMC)
    .map(([shape, cost]) => `${shape} ${cost}`)
    .join(", ");
  player.sendMessage(`§dEMC prices§7. Your store: §e${getEmc(player)}`);
  player.sendMessage(`§7Shapes: §f${shapes}`);
  player.sendMessage(`§7A ring with §femc§7 pays §e${RING_EMC}§7 EMC a second.`);
  player.sendMessage(`§7Spells: §fStar Fall 400, Rune Ring 200, Aegis Ward 600§7. Spark Bolt is free.`);
  player.sendMessage(`§7Mana: §e1§7 mana gives §e${MANA_TO_EMC}§7 EMC. Use §f/scriptevent magic:charge`);
  player.sendMessage("§7Get EMC: §f/scriptevent magic:sacrifice§7 for one item, §fmagic:give§7 for the stack.");
}
