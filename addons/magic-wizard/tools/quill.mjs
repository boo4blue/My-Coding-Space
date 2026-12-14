// Draws the Word Quill icon from code: a white feather with a dark nib.
import path from "node:path";
import { Canvas, hexToRgba } from "./lib/png.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUTLINE = hexToRgba("#1d1426");

const canvas = new Canvas(16, 16);

function set(x, y, hex, alpha = 1) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const c = hexToRgba(hex);
  canvas.set(x, y, [c[0], c[1], c[2], Math.round(255 * alpha)]);
}

function line(x0, y0, x1, y1, hex) {
  let dx = Math.abs(x1 - x0);
  let dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    set(x0, y0, hex);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
}

// the shaft of the feather, from the nib up to the tip
line(4, 13, 12, 3, "#f4f1ff");
line(5, 13, 12, 4, "#cfc7e6");

// the vane: short strokes on both sides of the shaft
const vane = [
  [9, 4, 6, 6],
  [10, 5, 7, 7],
  [11, 6, 8, 8],
  [8, 3, 9, 5],
  [10, 4, 13, 5],
  [11, 5, 14, 7],
  [12, 6, 14, 9],
];
for (const [x0, y0, x1, y1] of vane) line(x0, y0, x1, y1, "#e2dcff");
line(11, 3, 13, 2, "#ffffff");
line(12, 7, 13, 10, "#c8bfe6");

// the nib and the ink
set(3, 13, "#2b2138");
set(4, 14, "#2b2138");
set(3, 14, "#6b4fd6");
set(2, 14, "#9a7cff");

// a thin outline around everything that is not empty
const copy = Buffer.from(canvas.data);
const opaque = (x, y) =>
  x >= 0 && y >= 0 && x < canvas.width && y < canvas.height && copy[(y * canvas.width + x) * 4 + 3] > 0;
for (let y = 0; y < canvas.height; y++) {
  for (let x = 0; x < canvas.width; x++) {
    if (opaque(x, y)) continue;
    if (!opaque(x - 1, y) && !opaque(x + 1, y) && !opaque(x, y - 1) && !opaque(x, y + 1)) continue;
    canvas.set(x, y, [OUTLINE[0], OUTLINE[1], OUTLINE[2], 255]);
  }
}

canvas.save(path.join(ROOT, "RP/textures/items/quill.png"));
console.log("quill icon written");
