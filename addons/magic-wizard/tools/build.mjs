// Builds every model, its geometry file and its texture.
import fs from "node:fs";
import path from "node:path";
import { Canvas } from "./lib/png.mjs";
import { buildWand } from "./models/wand.mjs";
import { buildHat } from "./models/hat.mjs";
import { buildGloves } from "./models/gloves.mjs";
import { buildRabbit } from "./models/rabbit.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const RP = path.join(ROOT, "RP");
const OUT_MODELS = path.join(RP, "models/entity");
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
