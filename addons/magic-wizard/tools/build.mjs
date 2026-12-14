// Builds every model, its texture, the chalk mark block, and a 4x preview sheet.
import fs from "node:fs";
import path from "node:path";
import { Canvas, hash2, hexToRgba } from "./lib/png.mjs";
import { buildWand } from "./models/wand.mjs";
import { buildHat } from "./models/hat.mjs";
import { buildGloves } from "./models/gloves.mjs";
import { buildRabbit } from "./models/rabbit.mjs";
import { RUNES } from "../BP_script/scripts/runes.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const BP = path.join(ROOT, "BP");
const RP = path.join(ROOT, "RP");
const OUT_MODELS = path.join(RP, "models/entity");
const OUT_TEXTURES = path.join(RP, "textures/entity");
const OUT_PREVIEW = path.join(ROOT, "tools/preview");

const MODELS = [
  { file: "magic_wand", build: buildWand, texture: "graphics/wand" },
  { file: "wizard_hat", build: buildHat, texture: "armor/wizard_hat" },
  { file: "magic_gloves", build: buildGloves, texture: "armor/magic_gloves" },
  { file: "magic_rabbit", build: buildRabbit, texture: "entity/magic_rabbit" },
];

const report = [];

for (const entry of MODELS) {
  const model = entry.build();
  const { geometry, canvas } = model.finish();
  const cubeCount = geometry["minecraft:geometry"][0].bones.reduce((n, b) => n + (b.cubes?.length ?? 0), 0);
  const boneCount = geometry["minecraft:geometry"][0].bones.length;

  fs.mkdirSync(OUT_MODELS, { recursive: true });
  fs.writeFileSync(path.join(OUT_MODELS, entry.file + ".geo.json"), JSON.stringify(geometry, null, 2) + "\n");
  canvas.save(path.join(RP, "textures", entry.texture + ".png"));

  // 4x nearest-neighbour preview so the pixel work is easy to check.
  const scale = 4;
  const preview = new Canvas(canvas.width * scale, canvas.height * scale);
  for (let y = 0; y < preview.height; y++) {
    for (let x = 0; x < preview.width; x++) {
      preview.set(x, y, canvas.get(Math.floor(x / scale), Math.floor(y / scale)));
    }
  }
  fs.mkdirSync(OUT_PREVIEW, { recursive: true });
  preview.save(path.join(OUT_PREVIEW, entry.file + "_texture.png"));

  report.push({
    model: entry.file,
    identifier: geometry["minecraft:geometry"][0].description.identifier,
    bones: boneCount,
    cubes: cubeCount,
    texture: `${canvas.width}x${canvas.height}`,
  });
}

fs.writeFileSync(path.join(ROOT, "tools/model-report.json"), JSON.stringify(report, null, 2) + "\n");
for (const r of report) {
  console.log(`${r.model.padEnd(14)} ${String(r.cubes).padStart(4)} boxes  ${String(r.bones).padStart(2)} bones  ${r.texture}  ${r.identifier}`);
}

// ---- The chalk mark block -----------------------------------------------
// A circle is drawn on the blocks. One flat block lies on the top of the
// block below it and keeps the colour of its rune in a state, so all ten
// runes share one block type. It has no collision and no selection box: you
// walk over the drawing, and the circle erases its own chalk.
const runeKeys = Object.values(RUNES).map((rune) => rune.key);

const INK_GEOMETRY = {
  format_version: "1.12.0",
  "minecraft:geometry": [
    {
      description: {
        identifier: "geometry.magic_chalk_mark",
        texture_width: 16,
        texture_height: 16,
        visible_bounds_width: 2,
        visible_bounds_height: 1,
        visible_bounds_offset: [0, 0.2, 0],
      },
      bones: [
        {
          name: "mark",
          pivot: [0, 0, 0],
          cubes: [
            {
              origin: [-8, 0.05, -8],
              size: [16, 0.1, 16],
              uv: Object.fromEntries(
                ["up", "down", "north", "south", "east", "west"].map((face) => [
                  face,
                  { uv: [0, 0], uv_size: [16, 16] },
                ]),
              ),
            },
          ],
        },
      ],
    },
  ],
};

const material = (key) => ({
  "*": { texture: `magic_chalk_${key}`, render_method: "alpha_test" },
});

const INK_BLOCK = {
  format_version: "1.21.0",
  "minecraft:block": {
    description: {
      identifier: "magic:chalk_mark",
      menu_category: { category: "none" },
      states: {
        "magic:rune": runeKeys,
      },
    },
    components: {
      "minecraft:geometry": { identifier: "geometry.magic_chalk_mark" },
      "minecraft:material_instances": material(runeKeys[0]),
      "minecraft:light_dampening": 0,
      "minecraft:collision_box": false,
      "minecraft:selection_box": false,
      "minecraft:destructible_by_mining": false,
      "minecraft:destructible_by_explosion": false,
    },
    permutations: runeKeys.map((key) => ({
      condition: `q.block_state('magic:rune') == '${key}'`,
      components: { "minecraft:material_instances": material(key) },
    })),
  },
};

fs.mkdirSync(path.join(BP, "blocks"), { recursive: true });
fs.mkdirSync(path.join(RP, "models/blocks"), { recursive: true });
fs.writeFileSync(path.join(BP, "blocks/chalk_mark.json"), JSON.stringify(INK_BLOCK, null, 2) + "\n");
fs.writeFileSync(path.join(RP, "models/blocks/chalk_mark.geo.json"), JSON.stringify(INK_GEOMETRY, null, 2) + "\n");
console.log(`chalk mark block: 1 block, ${runeKeys.length} rune colours`);

// ---- The chalk mark tiles -----------------------------------------------
// One 16x16 tile for each rune. The block lies flat on the ground, so the
// tile is the rune drawn in chalk, not a block side. Most pixels are clear:
// the block uses alpha_test, so only the chalk shows.
const INK_GLYPHS = {
  flame: [[4, 12, 8, 4], [8, 4, 11, 12], [6, 9, 10, 9]],
  frost: [[8, 3, 8, 13], [4, 6, 12, 10], [12, 6, 4, 10]],
  heal: [[8, 3, 8, 13], [3, 8, 12, 8]],
  moon: [[6, 3, 5, 6], [5, 6, 5, 10], [5, 10, 7, 12], [7, 12, 10, 11]],
  wind: [[4, 6, 12, 6], [4, 10, 10, 10], [6, 8, 12, 8]],
  gravity: [[8, 3, 8, 11], [5, 8, 8, 11], [11, 8, 8, 11]],
  gate: [[5, 4, 5, 12], [11, 4, 11, 12], [5, 4, 11, 4], [5, 12, 11, 12]],
  spirit: [[8, 3, 8, 13], [5, 6, 11, 6], [6, 10, 10, 10]],
  storm: [[9, 3, 6, 9], [6, 9, 9, 9], [7, 9, 6, 13]],
  void: [[4, 4, 12, 12], [12, 4, 4, 12]],
};
const INK_COLOURS = {
  flame: ["#ff7a5c", "#8f2a17"],
  frost: ["#8fdcff", "#2f7fae"],
  heal: ["#8ff09a", "#2f8a42"],
  moon: ["#ffe17a", "#b08a1f"],
  wind: ["#f2fbff", "#9fbccb"],
  gravity: ["#c9a4ff", "#6b3fb0"],
  gate: ["#7ff0e2", "#1f7f76"],
  spirit: ["#ffb0dd", "#a84f7f"],
  storm: ["#fff07a", "#b09a1f"],
  void: ["#b3a2ff", "#3d2a80"],
};

function chalkTile(segments, colour, shade) {
  const canvas = new Canvas(16, 16);
  const core = hexToRgba(colour);
  const edge = hexToRgba(shade);
  // a thin bed of dust, so the tile reads as chalk and not as a painted sign
  for (let y = 1; y < 15; y++) {
    for (let x = 1; x < 15; x++) {
      if (hash2(x, y, 7) > 0.9) canvas.set(x, y, [core[0], core[1], core[2], 70]);
    }
  }
  for (const [x0, y0, x1, y1] of segments) {
    let x = x0;
    let y = y0;
    let dx = Math.abs(x1 - x0);
    let dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      canvas.set(x, y, [core[0], core[1], core[2], 255]);
      // a broken edge is what chalk leaves on a rough block
      if (hash2(x, y, 3) > 0.35) canvas.set(x + 1, y, [edge[0], edge[1], edge[2], 160]);
      if (hash2(y, x, 5) > 0.55) canvas.set(x, y + 1, [edge[0], edge[1], edge[2], 120]);
      if (x === x1 && y === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
  }
  return canvas;
}

const atlas = {
  resource_pack_name: "arcane_wizard",
  texture_name: "atlas.terrain",
  padding: 8,
  num_mip_levels: 4,
  texture_data: {},
};
for (const key of runeKeys) {
  const segments = INK_GLYPHS[key];
  const colours = INK_COLOURS[key];
  if (!segments || !colours) throw new Error(`no chalk tile for the ${key} rune`);
  chalkTile(segments, colours[0], colours[1]).save(path.join(RP, `textures/blocks/chalk_mark_${key}.png`));
  atlas.texture_data[`magic_chalk_${key}`] = { textures: `textures/blocks/chalk_mark_${key}` };
}
fs.writeFileSync(path.join(RP, "textures/terrain_texture.json"), JSON.stringify(atlas, null, 2) + "\n");
console.log(`chalk mark tiles: ${runeKeys.length} tiles and the terrain atlas`);
