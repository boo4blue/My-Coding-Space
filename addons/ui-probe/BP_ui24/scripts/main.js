// UI Probe 2.4.0 check.
// The manifest asks for @minecraft/server-ui 2.4.0. If the game has it, this
// file runs and prints at world start. If not, the pack does not load.
import { system, world } from "@minecraft/server";
import { CustomForm } from "@minecraft/server-ui";

const MARK = "§aPROBE 2.4.0 loaded.";

function say(player, text) {
  player.sendMessage("§8[probe 2.4.0]§r " + text);
}

// A player who joins sees the mark in chat, so a second player can confirm it.
world.afterEvents.playerSpawn.subscribe((event) => {
  if (event.initialSpawn) event.player.sendMessage(MARK);
});

// Manual check: does the 2.4.0 API show up on a form?
system.afterEvents.scriptEventReceive.subscribe(
  (event) => {
    const player = event.sourceEntity;
    if (!player || player.typeId !== "minecraft:player") return;
    if (event.id !== "probe:check24") return;
    const form = new CustomForm(player, "§bT5 · 2.4.0");
    let has = "unknown";
    try {
      has = typeof form.multiButtonRow;
    } catch (error) {
      has = "threw: " + error;
    }
    form.label("§7This pack loaded with module 2.4.0.").label("§7multiButtonRow: §f" + has).closeButton();
    form
      .show()
      .then(() => say(player, "§7The 2.4.0 form closed without error."))
      .catch((error) => say(player, "§c2.4.0 show() threw: " + error));
  },
  { namespaces: ["probe"] },
);
