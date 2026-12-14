// Builds every model, its texture, the chalk mark block, and a 4x preview sheet.
import fs from "node:fs";
import path from "node:path";
import { Canvas } from "./lib/png.mjs";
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
