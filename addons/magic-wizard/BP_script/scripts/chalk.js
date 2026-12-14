// Chalk ink: the finished circle is drawn on the one block you tap.
// The block keeps the colour of the first rune in a state, so the whole add-on
// needs one chalk mark block only.
import { BlockPermutation } from "@minecraft/server";
import { CIRCLES, safe } from "./state.js";

export const INK_ID = "magic:chalk_mark";
export const INK_STATE = "magic:rune";

const perms = new Map();

// A chalk mark with the colour of one rune.
function inkFor(key) {
  let perm = perms.get(key);
  if (perm) return perm;
  perm = safe("ink perm", () => BlockPermutation.resolve(INK_ID, { [INK_STATE]: key }));
  if (perm) perms.set(key, perm);
  return perm;
}

// The block the player looks at, and the empty cell on top of it. This is the
// block the chalk is used on, so the finished circle goes on that one block
// and not on the blocks around it.
export function tapCell(player) {
  const eye = safe("eye", () => player.getHeadLocation()) ?? {
    x: player.location.x,
    y: player.location.y + 1.6,
    z: player.location.z,
  };
  const view = safe("view", () => player.getViewDirection()) ?? { x: 0, y: -1, z: 0 };
  const hit = safe("tap ray", () =>
    player.dimension.getBlockFromRay(eye, view, {
      maxDistance: 8,
      includeLiquidBlocks: false,
      includePassableBlocks: false,
    }),
  );
  if (!hit || !hit.block) return undefined;
  const cell = { x: hit.block.x, y: hit.block.y + 1, z: hit.block.z };
  const above = safe("tap air", () => player.dimension.getBlock(cell));
  if (!above || !above.isAir) return undefined;
  return cell;
}

// A saved mark is a short offset from the middle of the circle, so the save
// stays small and still finds the same block after a reload.
function cellKey(circle, cell) {
  const x = Math.floor(circle.x);
  const y = Math.floor(circle.y);
  const z = Math.floor(circle.z);
  return `${cell.x - x},${cell.z - z},${cell.y - y}`;
}

function cellOf(circle, key) {
  const [dx, dz, dy] = key.split(",").map(Number);
  return { x: Math.floor(circle.x) + dx, y: Math.floor(circle.y) + dy, z: Math.floor(circle.z) + dz };
}

// Plan the one mark of a circle. It goes on the cell the player tapped, in the
// colour of the first rune.
export function queueMark(circle) {
  if (!circle.hit) return;
  circle.queue = [{ hit: circle.hit, rune: circle.runes[0]?.key ?? "flame" }];
}

// Put the mark of every circle down. Returns how many went down.
export function drawInk() {
  let placed = 0;
  for (const circle of CIRCLES) {
    if (!Array.isArray(circle.queue) || !circle.queue.length) continue;
    while (circle.queue.length) {
      const item = circle.queue.shift();
      if (!item.hit) continue;
      const key = cellKey(circle, item.hit);
      if (!Array.isArray(circle.ink)) circle.ink = [];
      if (circle.ink.includes(key)) continue;
      const block = safe("ink read", () => circle.dimension.getBlock(item.hit));
      if (!block) continue;
      if (!block.isAir && block.typeId !== INK_ID) continue;
      const perm = inkFor(item.rune);
      if (!perm) continue;
      safe("ink set", () => block.setPermutation(perm));
      circle.ink.push(key);
      placed++;
    }
    circle.queue = undefined;
  }
  return placed;
}

// Take the chalk off the block again. A cell that holds anything else now is
// left alone, so a player build is never removed.
export function clearInk(circle) {
  for (const key of circle.ink ?? []) {
    const block = safe("ink read", () => circle.dimension.getBlock(cellOf(circle, key)));
    if (!block || block.typeId !== INK_ID) continue;
    safe("ink clear", () => block.setType("minecraft:air"));
  }
  circle.ink = [];
  circle.queue = undefined;
}
