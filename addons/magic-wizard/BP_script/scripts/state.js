// Shared state for the whole add-on: mana, taps, and the circles on the ground.

export const MANA_MAX = 100;

export const stats = new Map();
export const lastTap = new Map();
export const gateAt = new Map();
export const shapes = new Map();
export const CIRCLES = [];

export function safe(label, fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[magic] ${label}: ${error}`);
    return undefined;
  }
}

export function playerStats(id) {
  let s = stats.get(id);
  if (!s) {
    s = { mana: MANA_MAX, spell: 0, readyAt: 0 };
    stats.set(id, s);
  }
  return s;
}

export function heldItem(player) {
  return safe("held item", () => {
    const inventory = player.getComponent("minecraft:inventory");
    if (!inventory || !inventory.container) return undefined;
    return inventory.container.getItem(player.selectedSlotIndex);
  });
}
