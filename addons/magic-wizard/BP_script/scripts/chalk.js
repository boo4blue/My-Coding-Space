// Chalk ink: a circle is drawn on the blocks, not in the air.
// Each ring puts a line of chalk marks on the top of the blocks below it, so
// the drawing follows a hill, a slab or a stair. Only an empty cell takes a
// mark, so a wall or a chest is never covered.
import { BlockPermutation } from "@minecraft/server";
import { CIRCLES, safe } from "./state.js";
import { ringRadius } from "./ring.js";
import { shapeRadius } from "./runes.js";

export const INK_ID = "magic:chalk_mark";
export const INK_STATE = "magic:rune";

// How many marks go down in one step, and how far apart they sit on a ring.
const STEP = 24;
const SPACING = 1.6;
const MAX_PER_RING = 44;
const MIN_PER_RING = 6;

const perms = new Map();

// A chalk mark with the colour of one rune. The block keeps the colour in a
// state, so the whole circle needs one block type only.
function inkFor(key) {
  let perm = perms.get(key);
  if (perm) return perm;
  perm = safe("ink perm", () => BlockPermutation.resolve(INK_ID, { [INK_STATE]: key }));
  if (perm) perms.set(key, perm);
  return perm;
}

// The empty cell on the first block below a point. Passable blocks such as
// tall grass are skipped, so the chalk sits on the ground and not on a plant.
function inkCell(dimension, x, z, y) {
  const hit = safe("ink ray", () =>
    dimension.getBlockFromRay(
      { x, y: y + 0.5, z },
      { x: 0, y: -1, z: 0 },
      { maxDistance: 6, includeLiquidBlocks: false, includePassableBlocks: false },
    ),
  );
  if (!hit || !hit.block) return undefined;
  const cell = { x: hit.block.x, y: hit.block.y + 1, z: hit.block.z };
  const above = safe("ink air", () => dimension.getBlock(cell));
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

// Plan the marks of one ring. The points are worked out now; the blocks go
// down a few at a time, so a big circle is drawn over a second, not in one
// heavy tick.
export function queueRing(circle, index) {
  const rune = circle.runes[index];
  if (!rune) return;
  const radius = ringRadius(circle, index);
  const dots = Math.max(
    MIN_PER_RING,
    Math.min(MAX_PER_RING, Math.round((Math.PI * 2 * radius) / SPACING)),
  );
  if (!Array.isArray(circle.queue)) circle.queue = [];
  for (let k = 0; k < dots; k++) {
    const angle = (k / dots) * Math.PI * 2;
    const r = radius * shapeRadius(circle.shape, angle);
    circle.queue.push({ dx: Math.cos(angle) * r, dz: Math.sin(angle) * r, rune: rune.key });
  }
}

// Put down the next chalk marks of every circle. Returns how many went down.
export function drawInk() {
  let placed = 0;
  for (const circle of CIRCLES) {
    if (!Array.isArray(circle.queue) || !circle.queue.length) continue;
    for (let n = 0; n < STEP && circle.queue.length; n++) {
      const item = circle.queue.shift();
      const cell = inkCell(circle.dimension, circle.x + item.dx, circle.z + item.dz, circle.y);
      if (!cell) continue;
      const key = cellKey(circle, cell);
      if (!Array.isArray(circle.ink)) circle.ink = [];
      if (circle.ink.includes(key)) continue;
      const block = safe("ink read", () => circle.dimension.getBlock(cell));
      if (!block || !block.isAir) continue;
      const perm = inkFor(item.rune);
      if (!perm) continue;
      safe("ink set", () => block.setPermutation(perm));
      circle.ink.push(key);
      placed++;
    }
    if (!circle.queue.length) circle.queue = undefined;
  }
  return placed;
}

// Take the chalk off the blocks again. A cell that holds anything else now is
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
