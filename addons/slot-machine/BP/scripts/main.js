// Slot Machine: spend XP levels to spin three reels for random items.
// Runs on the stable @minecraft/server 2.0.0 and @minecraft/server-ui 2.0.0 modules.
import { world, system, ItemStack, ItemTypes } from '@minecraft/server';
import { ActionFormData } from '@minecraft/server-ui';
import { COST_LEVELS, displayName, spinReels, rewardsFor, headline } from './spin.js';

// Used only if the game cannot give its own list of items.
const FALLBACK_ITEMS = [
  'minecraft:apple', 'minecraft:golden_apple', 'minecraft:bread', 'minecraft:cooked_beef',
  'minecraft:cookie', 'minecraft:carrot', 'minecraft:potato', 'minecraft:melon_slice',
  'minecraft:sweet_berries', 'minecraft:honey_bottle', 'minecraft:milk_bucket',
  'minecraft:stone', 'minecraft:cobblestone', 'minecraft:oak_planks', 'minecraft:oak_log',
  'minecraft:dirt', 'minecraft:sand', 'minecraft:gravel', 'minecraft:glass',
  'minecraft:torch', 'minecraft:crafting_table', 'minecraft:furnace', 'minecraft:chest',
  'minecraft:coal', 'minecraft:iron_ingot', 'minecraft:gold_ingot', 'minecraft:copper_ingot',
  'minecraft:iron_ore', 'minecraft:gold_ore', 'minecraft:diamond', 'minecraft:emerald',
  'minecraft:redstone', 'minecraft:lapis_lazuli', 'minecraft:quartz', 'minecraft:amethyst_shard',
  'minecraft:iron_pickaxe', 'minecraft:iron_sword', 'minecraft:iron_axe', 'minecraft:iron_shovel',
  'minecraft:diamond_pickaxe', 'minecraft:diamond_sword', 'minecraft:bow', 'minecraft:arrow',
  'minecraft:shield', 'minecraft:leather_boots', 'minecraft:iron_helmet', 'minecraft:iron_chestplate',
  'minecraft:diamond_helmet', 'minecraft:fishing_rod', 'minecraft:bucket', 'minecraft:compass',
  'minecraft:clock', 'minecraft:map', 'minecraft:book', 'minecraft:paper', 'minecraft:string',
  'minecraft:bone', 'minecraft:gunpowder', 'minecraft:ender_pearl', 'minecraft:blaze_rod',
  'minecraft:slime_ball', 'minecraft:tnt', 'minecraft:oak_sapling', 'minecraft:wheat_seeds',
  'minecraft:saddle', 'minecraft:name_tag', 'minecraft:golden_carrot', 'minecraft:pumpkin_pie',
];

// Names that make no sense as a prize.
const SKIP = new Set(['minecraft:air', 'minecraft:barrier', 'minecraft:light_block', 'minecraft:structure_void']);

const TOKEN = 'slot:token';
const POOL_PAGE = 14;

// In 2.x this is a true/false value; older builds used a method.
function playerIsValid(player) {
  if (!player) return false;
  const v = player.isValid;
  if (typeof v === 'function') return v.call(player) !== false;
  return v !== false;
}

// The pool is built while the world loads, so the first tap on a phone has
// nothing to wait for. The names come from the game itself.
const pool = [];
let poolReady = false;

function itemNames() {
  try {
    const all = ItemTypes?.getAll();
    if (Array.isArray(all) && all.length) {
      return all.map((type) => type.id).filter((id) => typeof id === 'string' && id.includes(':'));
    }
  } catch (e) {
    // Falls through to the short list.
  }
  return FALLBACK_ITEMS;
}

function buildPool() {
  if (poolReady) return;
  for (const id of itemNames()) {
    if (SKIP.has(id)) continue;
    if (id.endsWith('_double_slab')) continue;
    pool.push(id);
  }
  if (!pool.length) pool.push('minecraft:stone');
  poolReady = true;
}

/** Starts the build at world load. */
function startPoolBuild() {
  if (poolReady) return;
  system.runTimeout(() => {
    try {
      buildPool();
    } catch (e) {
      // The menu still works with the fallback list.
      if (!pool.length) pool.push(...FALLBACK_ITEMS);
      poolReady = true;
    }
  }, 1);
}

function getPool() {
  if (!poolReady) buildPool();
  return pool;
}

function addStack(player, container, id, amount) {
  const stack = new ItemStack(id, amount);
  if (container) {
    const rest = container.addItem(stack);
    if (rest) player.dimension.spawnItem(rest, player.location);
  } else {
    player.dimension.spawnItem(stack, player.location);
  }
}

function giveItem(player, id, amount) {
  let container = null;
  try {
    container = player.getComponent('minecraft:inventory')?.container ?? null;
  } catch (e) {
    container = null;
  }
  let left = Math.floor(amount);
  while (left > 0) {
    const n = Math.min(left, 64);
    try {
      addStack(player, container, id, n);
      left -= n;
    } catch (e) {
      // Tools and armour only stack to 1: give them one at a time.
      try {
        addStack(player, container, id, 1);
      } catch (e2) {
        return;
      }
      left -= 1;
    }
  }
}

function playerLevel(player) {
  try {
    return player.level;
  } catch (e) {
    return 0;
  }
}

function menuBody(player) {
  return [
    `§7XP levels: §f${playerLevel(player)}`,
    `§7One spin: §f${COST_LEVELS} levels`,
    `§7Item pool: §f${getPool().length} items`,
    '',
    '§8Type §f.slot§8 in chat to open this again.',
  ].join('\n');
}

async function showForm(form, player) {
  try {
    return await form.show(player);
  } catch (e) {
    try {
      player.sendMessage('§cCould not open the menu. Type .slot in chat to try again.');
    } catch (ignored) {
      // Player is gone.
    }
    return { canceled: true };
  }
}

async function openMenu(player) {
  const form = new ActionFormData()
    .title('§6§lSLOT MACHINE')
    .body(menuBody(player))
    .button(`§a§lSPIN\n§7costs ${COST_LEVELS} levels`)
    .button('§bITEM POOL\n§7see every item')
    .button('§8CLOSE');

  const res = await showForm(form, player);
  if (!res || res.canceled) return;
  if (res.selection === 0) spin(player);
  if (res.selection === 1) openPool(player, 0);
}

function spin(player) {
  if (!playerIsValid(player)) return;
  if (playerLevel(player) < COST_LEVELS) {
    player.sendMessage(`§cYou need ${COST_LEVELS} XP levels to spin.`);
    player.playSound('note.bass');
    return;
  }
  try {
    player.addLevels(-COST_LEVELS);
  } catch (e) {
    player.sendMessage('§cCould not take the XP. Try again.');
    return;
  }

  const list = getPool();
  const finalReels = spinReels(list);
  let step = 0;

  const run = system.runInterval(() => {
    try {
      step += 1;
      if (!playerIsValid(player)) {
        system.clearRun(run);
        return;
      }
      if (step <= 12) {
        const flick = spinReels(list).map((id) => `§e${displayName(id)}`).join(' §8| ');
        player.onScreenDisplay.setActionBar(flick);
        return;
      }
      system.clearRun(run);
      player.onScreenDisplay.setActionBar(`§6${finalReels.map((id) => displayName(id)).join(' §8| §6')}`);
      pay(player, finalReels);
    } catch (e) {
      // The player left in the middle of the spin: stop cleanly.
      system.clearRun(run);
    }
  }, 2);
}

function pay(player, reels) {
  const rewards = rewardsFor(reels);
  for (const r of rewards) giveItem(player, r.id, r.amount);
  try {
    player.playSound(rewards.some((r) => r.match > 1) ? 'random.levelup' : 'random.orb');
  } catch (e) {
    // Sound is optional.
  }
  showResult(player, reels, rewards);
}

async function showResult(player, reels, rewards) {
  const winning = rewards.find((r) => r.match > 1);
  const body = [
    `§6${reels.map((id) => displayName(id)).join('  §8|  §6')}`,
    '',
    winning ? `§e§l${headline(rewards)}` : `§f${headline(rewards)}`,
    '',
    ...rewards.map((r) => `§f${displayName(r.id)} §7x${r.amount}${r.match > 1 ? '  §eDOUBLE' : ''}`),
    '',
    `§7XP levels now: §f${playerLevel(player)}`,
  ].join('\n');

  const form = new ActionFormData()
    .title(`§6§l${reels.length} REELS`)
    .body(body)
    .button(`§a§lSPIN AGAIN\n§7costs ${COST_LEVELS} levels`)
    .button('§8CLOSE');

  const res = await showForm(form, player);
  if (!res || res.canceled) return;
  if (res.selection === 0) spin(player);
}

async function openPool(player, page) {
  const list = getPool();
  const pages = Math.max(1, Math.ceil(list.length / POOL_PAGE));
  const start = page * POOL_PAGE;
  const slice = list.slice(start, start + POOL_PAGE);

  const form = new ActionFormData()
    .title('§b§lITEM POOL')
    .body(`§7${list.length} items. Page §f${page + 1}§7 of §f${pages}§7.\n§8Every item can land on any reel.`);

  for (const id of slice) form.button(`§f${displayName(id)}`);
  if (page < pages - 1) form.button('§eNEXT PAGE');
  if (page > 0) form.button('§eBACK A PAGE');
  form.button('§8BACK');

  const res = await showForm(form, player);
  if (!res || res.canceled) return;
  const hasNext = page < pages - 1;
  const hasBack = page > 0;
  let index = res.selection;
  if (index < slice.length) return;
  if (hasNext && index === slice.length) {
    openPool(player, page + 1);
    return;
  }
  if (hasNext) index -= 1;
  if (hasBack && index === slice.length) {
    openPool(player, page - 1);
    return;
  }
  openMenu(player);
}

// Way 1: hold the Slot Ticket and use it.
world.afterEvents.itemUse.subscribe((event) => {
  if (event.itemStack?.typeId === TOKEN) openMenu(event.source);
});

// Way 2: run /scriptevent slot:open in chat.
system.afterEvents.scriptEventReceive.subscribe((event) => {
  if (event.id !== 'slot:open') return;
  const player = event.sourceEntity;
  if (player && player.typeId === 'minecraft:player') {
    system.run(() => openMenu(player));
  }
});

// Way 3: type .slot in chat.
world.beforeEvents.chatSend.subscribe((event) => {
  const text = String(event.message || '').trim().toLowerCase();
  if (text !== '.slot' && text !== '!slot') return;
  event.cancel = true;
  const player = event.sender;
  system.run(() => openMenu(player));
});

// A ticket on the first join, and a short note about the other two ways in.
world.afterEvents.playerSpawn.subscribe((event) => {
  if (!event.initialSpawn) return;
  const player = event.player;
  system.runTimeout(() => {
    try {
      const container = player.getComponent('minecraft:inventory')?.container;
      if (container) container.addItem(new ItemStack(TOKEN, 1));
      player.sendMessage('§6Use the §lSlot Ticket§r§6, or type §l.slot§r§6 in chat, to open the slot machine.');
    } catch (e) {
      // Player left, or the item is missing in this version: the chat way still works.
    }
  }, 40);
});

system.runTimeout(() => {
  try {
    world.sendMessage('§6Slot Machine ready. §7Use a Slot Ticket, or type .slot in chat.');
  } catch (e) {
    // Nothing to do.
  }
}, 60);

// Build the item pool while the world loads, so the first tap opens at once.
try {
  world.afterEvents.worldLoad?.subscribe(() => startPoolBuild());
} catch (e) {
  // Older game build: the timer below still starts the build.
}
system.runTimeout(() => startPoolBuild(), 20);
