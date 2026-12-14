import { world, system } from "@minecraft/server";

// Power name -> list of effects applied every 2 seconds.
// Format: [effectId, amplifier, visible]
const POWERS = {
  super_speed: [["speed", 3, false]],
  super_jump: [["jump_boost", 3, false]],
  super_strength: [["strength", 2, false]],
  invisibility: [["invisibility", 0, false]],
  night_vision: [["night_vision", 0, false]],
  regeneration: [["regeneration", 2, false]],
  fireproof: [["fire_resistance", 0, false]],
  water_breathing: [["water_breathing", 0, false]],
  tank: [["resistance", 2, false], ["absorption", 4, false]],
  health_boost: [["health_boost", 4, false]],
  mining: [["haste", 3, false]],
  dolphin: [["dolphins_grace", 0, false]],
  slow_fall: [["slow_falling", 0, false]],
  satiation: [["saturation", 0, false]],
  hero: [["hero_of_the_village", 0, false]],
  luck: [["luck", 1, false]],
  bad_luck: [["unluck", 1, false]],
  poison_touch: [["poison", 0, true]],
  wither_aura: [["wither", 0, true]],
  glowing: [["glowing", 0, true]],
  levitation: [["levitation", 1, true]],
  hungerless: [["saturation", 1, false]],
  invisible_speed: [["speed", 2, false], ["invisibility", 0, false]],
  ninja: [["speed", 1, false], ["invisibility", 0, false], ["jump_boost", 2, false]],
  titan: [["strength", 3, false], ["resistance", 2, false], ["health_boost", 4, false], ["absorption", 4, false]],
  flash: [["speed", 6, false], ["haste", 2, false], ["jump_boost", 2, false]],
  god: [["speed", 3, false], ["strength", 4, false], ["resistance", 4, false], ["health_boost", 4, false], ["absorption", 4, false], ["regeneration", 2, false], ["fire_resistance", 0, false], ["night_vision", 0, false], ["jump_boost", 3, false]]
};

// Player id -> power name
const active = new Map();

function listPowers(player) {
  const names = Object.keys(POWERS).join(", ");
  player.sendMessage("§eAvailable powers: §f" + names);
  player.sendMessage("§7Type §a!power <name>§7 to activate, §a!power off§7 to remove.");
}

function setPower(player, power) {
  // Clear leftover effects from any previous power.
  const old = active.get(player.id);
  if (old) {
    for (const [effectId] of POWERS[old]) {
      try { player.removeEffect(effectId); } catch (e) { /* effect already gone */ }
    }
  }
  if (power === "off") {
    active.delete(player.id);
    player.sendMessage("§cSuperpower removed.");
    return;
  }
  if (!POWERS[power]) {
    player.sendMessage("§cUnknown power: §f" + power + "§c. Type §a!power list§c to see them.");
    return;
  }
  active.set(player.id, power);
  player.sendMessage("§aSuperpower activated: §f" + power.replace(/_/g, " "));
}

world.beforeEvents.chatSend.subscribe((event) => {
  const msg = event.message.trim().toLowerCase();
  if (!msg.startsWith("!power")) return;
  event.cancel = true;
  const sender = event.sender;
  const arg = msg.slice(6).trim();
  system.run(() => {
    if (arg === "" || arg === "list") {
      listPowers(sender);
    } else {
      setPower(sender, arg);
    }
  });
});

// Reapply the chosen power's effects every 2 seconds.
system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    const power = active.get(player.id);
    if (!power) continue;
    for (const [effectId, amplifier, visible] of POWERS[power]) {
      try { player.addEffect(effectId, 45, { amplifier: amplifier, showParticles: visible }); } catch (e) { /* skip invalid effect */ }
    }
  }
}, 40);

// Forget powers of players who leave.
world.afterEvents.playerLeave.subscribe((event) => {
  active.delete(event.playerId);
});

// worldInitialize is gone in @minecraft/server 2.x; worldLoad replaces it.
try {
  world.afterEvents.worldLoad?.subscribe(() => {
    console.log("[Superpowers] Type !power list in chat to see powers.");
  });
} catch (e) {
  // Older builds: nothing to log.
}
