// Draws the 16x16 item icons, spell icons and the particle textures from code.
import fs from "node:fs";
import path from "node:path";
import { Canvas, hexToRgba, mix } from "./lib/png.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUTLINE = hexToRgba("#1d1426");

function pen(canvas) {
  const set = (x, y, hex, alpha = 1) => {
    const c = hexToRgba(hex);
    canvas.set(x, y, [c[0], c[1], c[2], Math.round(255 * alpha)]);
  };
  const rect = (x, y, w, h, hex) => {
    for (let iy = 0; iy < h; iy++) for (let ix = 0; ix < w; ix++) set(x + ix, y + iy, hex);
  };
  const line = (x0, y0, x1, y1, hex) => {
    let dx = Math.abs(x1 - x0);
    let dy = -Math.abs(y1 - y0);
    let sx = x0 < x1 ? 1 : -1;
    let sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      set(x0, y0, hex);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  };
  const diamond = (cx, cy, r, hex) => {
    for (let y = -r; y <= r; y++) {
      for (let x = -r; x <= r; x++) {
        if (Math.abs(x) + Math.abs(y) <= r) set(cx + x, cy + y, hex);
      }
    }
  };
  const outline = () => {
    const w = canvas.width;
    const h = canvas.height;
    const copy = Buffer.from(canvas.data);
    const opaque = (x, y) => x >= 0 && y >= 0 && x < w && y < h && copy[(y * w + x) * 4 + 3] > 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (opaque(x, y)) continue;
        if (opaque(x - 1, y) || opaque(x + 1, y) || opaque(x, y - 1) || opaque(x, y + 1)) {
          canvas.set(x, y, OUTLINE);
        }
      }
    }
  };
  return { set, rect, line, diamond, outline };
}

// ---- Item icons ---------------------------------------------------------
function wandIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  // shadowed shaft with a lit edge
  p.line(3, 13, 10, 6, "#7a4d29");
  p.line(4, 13, 11, 6, "#9a6a3c");
  p.line(3, 12, 10, 5, "#55351c");
  // grip
  p.set(4, 12, "#e0ad3a");
  p.set(5, 11, "#e0ad3a");
  p.set(6, 10, "#e0ad3a");
  p.set(3, 13, "#b57bf5");
  p.set(4, 14, "#7a45cf");
  // guard
  p.set(10, 6, "#ffe08a");
  p.set(11, 5, "#ffe08a");
  p.set(9, 6, "#a8791f");
  // crystal
  p.diamond(12, 4, 1, "#4fd8ff");
  p.set(12, 4, "#f2feff");
  p.set(12, 3, "#9df0ff");
  p.set(11, 5, "#2aa8e0");
  // sparkles
  p.set(14, 2, "#ffe08a");
  p.set(9, 2, "#f2feff");
  p.set(13, 7, "#9df0ff");
  p.outline();
  return c;
}

function hatIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  // brim
  p.rect(1, 12, 14, 2, "#3b3388");
  p.rect(2, 12, 12, 1, "#554bbd");
  p.rect(1, 13, 14, 1, "#26215e");
  // cone
  for (let y = 1; y <= 11; y++) {
    const half = Math.floor((y - 1) * 0.45) + 1;
    p.rect(8 - half, y, half * 2, 1, "#3b3388");
    p.set(8 - half, y, "#554bbd");
    if (y % 3 === 0) p.set(8 + half - 1, y, "#26215e");
  }
  // band and buckle
  p.rect(4, 9, 8, 2, "#59301a");
  p.rect(4, 9, 8, 1, "#8a5530");
  p.rect(6, 9, 4, 2, "#e0ad3a");
  p.set(7, 10, "#ffe08a");
  p.set(8, 10, "#ffe08a");
  // jewel and moon stitch
  p.set(8, 4, "#b57bf5");
  p.set(8, 3, "#f2feff");
  p.set(11, 6, "#ffe08a");
  p.set(11, 7, "#ffe08a");
  p.set(10, 8, "#ffe08a");
  // brim gems
  p.set(3, 12, "#4fd8ff");
  p.set(12, 12, "#b57bf5");
  p.outline();
  return c;
}

function gloveIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  // cuff
  p.rect(4, 2, 8, 3, "#59301a");
  p.rect(4, 2, 8, 1, "#e0ad3a");
  p.rect(4, 4, 8, 1, "#a8791f");
  // palm
  p.rect(3, 5, 10, 6, "#8a5530");
  p.rect(3, 5, 10, 1, "#59301a");
  p.rect(4, 6, 8, 4, "#8a5530");
  p.set(3, 6, "#8a5530");
  // fingers
  for (const x of [3, 5, 7, 9]) {
    p.rect(x, 11, 1, 3, "#8a5530");
    p.set(x, 14, "#e0ad3a");
  }
  p.rect(11, 11, 1, 3, "#8a5530");
  p.set(11, 14, "#e0ad3a");
  // thumb
  p.rect(1, 6, 2, 3, "#8a5530");
  p.set(1, 9, "#59301a");
  // gem and runes
  p.diamond(8, 7, 1, "#b57bf5");
  p.set(8, 7, "#f2feff");
  p.set(6, 8, "#7cffd8");
  p.set(10, 8, "#7cffd8");
  p.set(8, 3, "#4fd8ff");
  p.outline();
  return c;
}

// ---- Particle textures --------------------------------------------------
function sparkSheet() {
  const c = new Canvas(64, 16);
  const frames = [
    { len: 3, alpha: 1.0, ring: false },
    { len: 5, alpha: 1.0, ring: false },
    { len: 6, alpha: 0.9, ring: true },
    { len: 2, alpha: 0.75, ring: true },
  ];
  frames.forEach((frame, index) => {
    const ox = index * 16;
    const cy = 8;
    for (let r = 0; r < frame.len; r++) {
      const alpha = Math.round(255 * frame.alpha * (1 - r / (frame.len + 1)));
      c.set(ox + 7, cy - r, [255, 255, 255, alpha]);
      c.set(ox + 7, cy + r, [255, 255, 255, alpha]);
      c.set(ox + cy - r, cy, [255, 255, 255, alpha]);
      c.set(ox + cy + r, cy, [255, 255, 255, alpha]);
      c.set(ox + 7 - r, cy, [255, 255, 255, alpha]);
      c.set(ox + 7 + r, cy, [255, 255, 255, alpha]);
    }
    c.set(ox + 7, cy, [255, 255, 255, 255]);
    if (frame.ring) {
      for (let a = 0; a < 360; a += 45) {
        const rad = (a * Math.PI) / 180;
        const x = ox + 7 + Math.round(Math.cos(rad) * 6);
        const y = cy + Math.round(Math.sin(rad) * 6);
        c.set(x, y, [220, 245, 255, Math.round(200 * frame.alpha)]);
      }
    }
  });
  return c;
}

function moteTexture() {
  const c = new Canvas(16, 16);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const d = Math.hypot(x - 7.5, y - 7.5);
      const alpha = Math.max(0, 1 - d / 6.5);
      const v = Math.round(255 * alpha * alpha);
      c.set(x, y, [255, 255, 255, v]);
    }
  }
  return c;
}

function runeTexture() {
  const c = new Canvas(16, 16);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const d = Math.hypot(x - 7.5, y - 7.5);
      if (d > 7.4) continue;
      const band = Math.abs(d - 5.6) < 0.9;
      const inner = Math.abs(d - 2.6) < 0.7;
      const tick = (x === 7 || x === 8) && (y <= 2 || y >= 13);
      const tick2 = (y === 7 || y === 8) && (x <= 2 || x >= 13);
      const value = band || inner || tick || tick2 ? 255 : 0;
      c.set(x, y, [255, 255, 255, value]);
    }
  }
  return c;
}

function starTexture() {
  const c = new Canvas(16, 16);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const dx = Math.abs(x - 7.5);
      const dy = Math.abs(y - 7.5);
      const armX = dx <= 0.6 && dy <= 7;
      const armY = dy <= 0.6 && dx <= 7;
      const core = Math.hypot(dx, dy) < 2.2;
      const diag = Math.hypot(dx, dy) < 4.2 && Math.abs(dx - dy) < 0.8;
      const alpha = core ? 255 : armX || armY ? 220 : diag ? 120 : 0;
      c.set(x, y, [255, 255, 255, alpha]);
    }
  }
  return c;
}

// ---- Spell icons -------------------------------------------------------
function boltIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  // a bolt: a gold top part, a jag on the left, then an orange tail
  const rows = [
    [1, 3, 10, 13],
    [4, 5, 9, 12],
    [6, 7, 8, 12],
    [8, 8, 4, 11],
    [9, 10, 5, 10],
    [11, 12, 4, 8],
    [13, 14, 3, 7],
    [15, 15, 2, 5],
  ];
  for (const [y0, y1, x0, x1] of rows) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        p.set(x, y, x === x0 ? "#fff2c0" : y < 8 ? "#ffc93a" : "#ff8a17");
      }
    }
  }
  p.set(12, 2, "#ffffff");
  p.set(10, 3, "#fffbe0");
  return c;
}

function starIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const dx = Math.abs(x - 7.5);
      const dy = Math.abs(y - 7.5);
      const d = Math.hypot(dx, dy);
      const armX = dx <= 0.7 && dy <= 6.5;
      const armY = dy <= 0.7 && dx <= 6.5;
      const core = d < 2.6;
      const diag = d < 5.2 && Math.abs(dx - dy) < 0.8;
      if (!(armX || armY || core || diag)) continue;
      const hex = core ? "#fffbe0" : d < 4 ? "#ffd24a" : "#e8a11f";
      p.set(x, y, hex);
    }
  }
  return c;
}

function ringIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const d = Math.hypot(x - 7.5, y - 7.5);
      if (d > 7.2) continue;
      const band = Math.abs(d - 5.4) < 0.95;
      const inner = Math.abs(d - 2.4) < 0.75;
      const tick = (x === 7 || x === 8) && (y <= 2 || y >= 13);
      const tick2 = (y === 7 || y === 8) && (x <= 2 || x >= 13);
      if (!(band || inner || tick || tick2)) continue;
      p.set(x, y, inner ? "#f0dcff" : band ? "#a86cf0" : "#d9b8ff");
    }
  }
  return c;
}

function wardIcon() {
  const c = new Canvas(16, 16);
  const p = pen(c);
  for (let y = 2; y <= 13; y++) {
    const hw = y <= 7 ? 4 : Math.max(1, 5 - (y - 7));
    for (let x = 8 - hw; x < 8 + hw; x++) {
      const edge = x === 8 - hw || x === 8 + hw - 1 || y === 2;
      p.set(x, y, edge ? "#c8fcff" : "#2fa8d8");
    }
  }
  p.set(7, 6, "#eafeff");
  p.set(8, 6, "#eafeff");
  p.set(7, 7, "#b6f6ff");
  p.set(8, 7, "#b6f6ff");
  p.set(12, 3, "#7cffd8");
  p.set(3, 4, "#7cffd8");
  return c;
}

// ---- Chalk icons --------------------------------------------------------
function chalkIcon(colour, shade, dust) {
  const c = new Canvas(16, 16);
  const p = pen(c);
  // a short white stick with a coloured tip
  p.line(4, 12, 9, 7, "#f6f2ff");
  p.line(5, 13, 10, 8, "#cdc4e2");
  p.rect(9, 5, 4, 3, colour);
  p.set(11, 5, dust);
  p.set(9, 7, shade);
  // a little dust on the ground
  p.set(3, 14, colour);
  p.set(6, 14, dust);
  p.set(12, 13, colour);
  p.outline();
  return c;
}

// ---- Write everything ---------------------------------------------------
const icons = [
  { file: "magic_wand", canvas: wandIcon() },
  { file: "wizard_hat", canvas: hatIcon() },
  { file: "magic_gloves", canvas: gloveIcon() },
];
for (const icon of icons) icon.canvas.save(path.join(ROOT, "RP/textures/items", icon.file + ".png"));

const spellIcons = [
  { file: "spell_bolt", canvas: boltIcon() },
  { file: "spell_star", canvas: starIcon() },
  { file: "spell_ring", canvas: ringIcon() },
  { file: "spell_ward", canvas: wardIcon() },
];
fs.mkdirSync(path.join(ROOT, "RP/textures/gui"), { recursive: true });
// a dark outline makes every spell icon stand out on a bright sky
for (const icon of spellIcons) pen(icon.canvas).outline();
for (const icon of spellIcons) icon.canvas.save(path.join(ROOT, "RP/textures/gui", icon.file + ".png"));

const chalkIcons = [
  { file: "chalk_flame", canvas: chalkIcon("#ff5a3c", "#c2331f", "#ffb199") },
  { file: "chalk_frost", canvas: chalkIcon("#5ac8ff", "#2f8fd6", "#c2ecff") },
  { file: "chalk_heal", canvas: chalkIcon("#59e06a", "#2f9a45", "#ccffd2") },
  { file: "chalk_moon", canvas: chalkIcon("#ffd24a", "#c99a1f", "#fff2c0") },
  { file: "chalk_wind", canvas: chalkIcon("#e6f9ff", "#9fbccb", "#ffffff") },
  { file: "chalk_gravity", canvas: chalkIcon("#a86cf0", "#6b3fb0", "#e0c8ff") },
  { file: "chalk_gate", canvas: chalkIcon("#35d0c0", "#1f8a80", "#bffff6") },
  { file: "chalk_spirit", canvas: chalkIcon("#ff8fd0", "#c25a94", "#ffd6ef") },
  { file: "chalk_storm", canvas: chalkIcon("#ffe14a", "#c2a11f", "#fff6c2") },
  { file: "chalk_void", canvas: chalkIcon("#7a5cff", "#3d2a80", "#d6ccff") },
];
for (const icon of chalkIcons) icon.canvas.save(path.join(ROOT, "RP/textures/items", icon.file + ".png"));

sparkSheet().save(path.join(ROOT, "RP/textures/particle/magic_spark.png"));
moteTexture().save(path.join(ROOT, "RP/textures/particle/magic_mote.png"));
runeTexture().save(path.join(ROOT, "RP/textures/particle/magic_rune.png"));
starTexture().save(path.join(ROOT, "RP/textures/particle/magic_star.png"));

// 8x preview of the icons so they are easy to check
for (const icon of icons) {
  const preview = new Canvas(128, 128);
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      const src = icon.canvas.get(Math.floor(x / 8), Math.floor(y / 8));
      preview.set(x, y, src[3] === 0 ? [30, 30, 46, 255] : src);
    }
  }
  preview.save(path.join(ROOT, "tools/preview/icon_" + icon.file + ".png"));
}
// 8x preview of the spell icons too
for (const icon of spellIcons) {
  const preview = new Canvas(128, 128);
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      const src = icon.canvas.get(Math.floor(x / 8), Math.floor(y / 8));
      preview.set(x, y, src[3] === 0 ? [16, 11, 30, 255] : src);
    }
  }
  preview.save(path.join(ROOT, "tools/preview/spell_" + icon.file + ".png"));
}
console.log("wrote 3 item icons, 4 spell icons, 10 chalk icons and 4 particle textures");
