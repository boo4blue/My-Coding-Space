// Wires the add-on together: items, chalk, the wand, and the chat commands.
import { system, world, ItemStack } from "@minecraft/server";
import { COMBOS, MARK_NAMES, markList, markNames } from "./marks.js";
import { heldItem, lastTap, playerStats, safe, shapes } from "./state.js";
import { RUNES, SHAPES } from "./runes.js";
import {
  circleUnder,
  eraseAllCircles,
  eraseCircle,
  listCircles,
  makeFromCode,
  readCode,
} from "./circles.js";
import { bodyHelp, directionHelp, powerHelp, priceHelp } from "./words.js";
import { SHAPE_EMC, chargeMana, getEmc, sacrifice, showPrices, showValue, spendEmc } from "./emc.js";
import { clearPage, quillBar, quillHelp, remember, useQuill } from "./quill.js";
import { dropSigil, heldSigil, showSigil } from "./sigil.js";
import { SPELLS, castSpell, cycleSpell, drawOrbit, openSpellMenu, showManaBar } from "./hud.js";
import { bookHelp, openChalkMenu } from "./menu.js";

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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.13.0.");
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
    player.sendMessage("§eActivate Arcane Wizard Items FIX 1.13.0.");
  }
}

// /scriptevent magic:marks  shows the marks on every body near you.
function showMarks(player) {
  const bodies =
    safe("marks bodies", () => player.dimension.getEntities({ location: player.location, maxDistance: 8 })) ?? [];
  let shown = 0;
  for (const body of bodies) {
    const list = markList(body, system.currentTick);
    if (!list.length) continue;
    const name = body.typeId.replace("minecraft:", "").replace("magic:", "");
    const tags = markNames(body, system.currentTick);
    const parts = list.map((mark) => (tags[mark] ? `§e${mark}§8#${tags[mark]}` : `§e${mark}`));
    player.sendMessage(`§7${name}§f: ${parts.join(" §8+§e ")}`);
    shown++;
  }
  if (!shown) player.sendMessage("§7No body within 8 blocks carries a mark. A mark lasts 8 seconds.");
  else player.sendMessage("§7Two different marks on one body react. A name with §f#§7 only reacts for the player who holds it.");
}

// /scriptevent magic:combos  lists every named pair.
function showCombos(player) {
  const entries = Object.entries(COMBOS);
  player.sendMessage(`§dCombos§7: §f${entries.length} named pairs, all other pairs use the fallback.`);
  for (const [pair, combo] of entries) {
    const [a, b] = pair.split("+");
    player.sendMessage(`§6${combo.name}§7: §f${MARK_NAMES[a]} + ${MARK_NAMES[b]}`);
  }
}

function summonRabbit(player) {
  const spawn = { x: player.location.x + 1.5, y: player.location.y, z: player.location.z + 1.5 };
  const rabbit = safe("summon", () => player.dimension.spawnEntity("magic:magic_rabbit", spawn));
  if (rabbit) player.sendMessage("§dA magic rabbit hops out of a puff of light.");
  else player.sendMessage("§cThe magic rabbit did not load. Activate Arcane Wizard Items FIX 1.13.0.");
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
    if (item.typeId === "magic:quill") {
      player.onScreenDisplay.setActionBar(quillBar(player));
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
// Tap with chalk to open the Chalk Book. Tap with the quill to copy or write.
world.afterEvents.itemUse.subscribe((event) => {
  const player = event.source;
  const item = event.itemStack;
  if (!player || !item) return;
  if (player.typeId !== "minecraft:player") return;

  if (RUNES[item.typeId]) {
    // a chalk opens the Chalk Book. Quick draw is the first button.
    openChalkMenu(player);
    return;
  }
  if (item.typeId === "magic:quill") {
    useQuill(player);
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
      if (event.id === "magic:marks") showMarks(player);
      if (event.id === "magic:combos") showCombos(player);
      if (event.id === "magic:make" || event.id === "magic:say") {
        makeFromCode(player, event.message);
        // the quill also keeps what you write in chat, so you can write it again
        remember(player, event.message);
      }
      if (event.id === "magic:book" || event.id === "magic:menu") openChalkMenu(player);
      if (event.id === "magic:quill") quillHelp(player);
      if (event.id === "magic:sigil" || event.id === "magic:sigils") showSigil(player, event.message);
      if (event.id === "magic:unsigil") dropSigil(player);
      if (event.id === "magic:page") clearPage(player);
      if (event.id === "magic:value" || event.id === "magic:values") showValue(player);
      if (event.id === "magic:sacrifice") sacrifice(player, false);
      if (event.id === "magic:give") sacrifice(player, true);
      if (event.id === "magic:charge") chargeMana(player);
      if (event.id === "magic:prices") showPrices(player);
      if (event.id === "magic:emc") player.sendMessage(`§6EMC§f store: §e${getEmc(player)}`);
      if (event.id === "magic:trade") {
        player.sendMessage("§dEquivalent exchange§7: a price word makes the ring pay before it works.");
        player.sendMessage(priceHelp());
        player.sendMessage("§7Example: §f/scriptevent magic:say circle F blood");
      }
      if (event.id === "magic:bodies") {
        player.sendMessage("§dBody words§7: they need the §fnether§7 material, and 1 blaze powder to draw it.");
        player.sendMessage(bodyHelp());
        player.sendMessage("§7Example: §f/scriptevent magic:say circle F all calm nether");
      }
      if (event.id === "magic:help") bookHelp(player);
      if (event.id === "magic:words") {
        player.sendMessage("§dWords§7: after a rune you can put a direction, a distance, x2 or x3, and, not, a strength word, a size word and a material.");
        player.sendMessage("§7A name with §f#§7 goes at the front: §f#forge F up 3");
        player.sendMessage("§7Body words §fcalm follow guard§7 need the nether material. Try §f/scriptevent magic:bodies");
        player.sendMessage(directionHelp());
        player.sendMessage(powerHelp());
        player.sendMessage("§7Prices: §fmana blood item soul emc§7. Try §f/scriptevent magic:trade");
        player.sendMessage("§7Example: §f/scriptevent magic:say star F up 3 x2 I -4");
      }
      if (event.id === "magic:shape") {
        const pick = (event.message ?? "").trim().toLowerCase();
        if (!SHAPES.includes(pick)) {
          player.sendMessage(`§7Shapes: §f${SHAPES.join(" ")}`);
          player.sendMessage(`§7Prices: §f${SHAPES.map((s) => `${s} ${SHAPE_EMC[s] ?? 0}`).join(", ")}§7 EMC`);
          return;
        }
        if (pick === "star" && heldSigil(player) !== "star") {
          player.sendMessage("§cThe star shape needs the #star sigil. Use §f/scriptevent magic:sigil star");
          return;
        }
        const cost = SHAPE_EMC[pick] ?? 0;
        if (cost && !spendEmc(player, cost)) {
          player.sendMessage(`§cA ${pick} costs ${cost} EMC. You have ${getEmc(player)}.`);
          return;
        }
        shapes.set(player.id, pick);
        player.sendMessage(`§dYour next circle is a ${pick}.${cost ? ` §7(${cost} EMC paid)` : ""}`);
      }
      if (event.id === "magic:erase") {
        const circle = circleUnder(player);
        if (!circle) {
          player.sendMessage("§7Stand inside a circle to erase it.");
          return;
        }
        eraseCircle(circle);
        player.sendMessage("§7Circle erased. The chalk is off the blocks.");
      }
      if (event.id === "magic:clear") {
        eraseAllCircles();
        player.sendMessage("§7Every circle is gone, and the chalk is off the blocks.");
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
