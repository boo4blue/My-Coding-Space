// Checks the probe pack without the game: manifests, paths, images, tests.
// Run: node tools/check-probe.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const errors = [];
const notes = [];
let checks = 0;

const ok = (condition, message) => {
  checks++;
  if (!condition) errors.push(message);
};

const read = (relative) => fs.readFileSync(path.join(ROOT, relative), "utf8");
const exists = (relative) => fs.existsSync(path.join(ROOT, relative));

// 1. the four packs and their manifests
const PACKS = ["BP", "BP_ui23", "BP_ui24", "RP"];
const manifests = new Map();
const uuids = [];
for (const pack of PACKS) {
  const file = `${pack}/manifest.json`;
  ok(exists(file), `${file} is missing`);
  if (!exists(file)) continue;
  let data;
  try {
    data = JSON.parse(read(file));
  } catch (error) {
    errors.push(`${file}: invalid JSON (${error.message})`);
    continue;
  }
  manifests.set(pack, data);
  ok(data.format_version === 2, `${pack}: format_version must be 2`);
  ok(Array.isArray(data.header?.version), `${pack}: header.version must be an array`);
  ok(String(data.header?.name ?? "").length > 0, `${pack}: header.name is empty`);
  uuids.push(data.header.uuid, ...(data.modules ?? []).map((module) => module.uuid));
}
ok(uuids.length > 0 && new Set(uuids).size === uuids.length, "the manifest UUIDs are not unique");

// 2. the module versions: this is the T5 question, so the two packs must differ
const ui23 = manifests.get("BP_ui23")?.dependencies?.find((d) => d.module_name === "@minecraft/server-ui");
const ui24 = manifests.get("BP_ui24")?.dependencies?.find((d) => d.module_name === "@minecraft/server-ui");
ok(ui23?.version === "2.3.0", `BP_ui23 must ask for server-ui 2.3.0, found ${ui23?.version}`);
ok(ui24?.version === "2.4.0", `BP_ui24 must ask for server-ui 2.4.0, found ${ui24?.version}`);
for (const pack of ["BP_ui23", "BP_ui24"]) {
  const entry = manifests.get(pack)?.modules?.find((m) => m.type === "script")?.entry;
  ok(entry === "scripts/main.js", `${pack}: script entry must be scripts/main.js`);
  ok(exists(`${pack}/scripts/main.js`), `${pack}: scripts/main.js is missing`);
}
// the items pack holds no script, so a script error cannot hide the item
ok(
  (manifests.get("BP")?.modules ?? []).every((m) => m.type === "data"),
  "BP must hold no script module",
);

// 3. the item and its icon
const itemFile = "BP/items/probe_item.json";
ok(exists(itemFile), `${itemFile} is missing`);
if (exists(itemFile)) {
  const item = JSON.parse(read(itemFile));
  const description = item["minecraft:item"].description;
  const components = item["minecraft:item"].components;
  ok(description.identifier === "probe:probe", "the item id must be probe:probe");
  ok(item.format_version === "1.26.70", "the item format_version must be 1.26.70");
  ok(typeof components["minecraft:icon"] === "string", "the item needs an icon key");
  const atlas = JSON.parse(read("RP/textures/item_texture.json"));
  const ref = atlas.texture_data[components["minecraft:icon"]]?.textures;
  ok(Boolean(ref), `item_texture.json has no ${components["minecraft:icon"]}`);
  ok(ref && exists(`RP/${ref}.png`), `the item icon PNG is missing at ${ref}`);
  const lang = read("RP/texts/en_US.lang");
  ok(lang.includes("item.probe:probe="), "en_US.lang has no name for probe:probe");
}

// 4. every texture the tests use is in the pack and is a real PNG
function pngSize(relative) {
  const buffer = fs.readFileSync(path.join(ROOT, relative));
  const signature = buffer.subarray(0, 8).toString("hex");
  if (signature !== "89504e470d0a1a0a") return undefined;
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
}
const IMAGES = { img_16: 16, img_64: 64, img_256: 256, img_1024: 1024 };
for (const [name, size] of Object.entries(IMAGES)) {
  const file = `RP/textures/ui_probe/${name}.png`;
  ok(exists(file), `${file} is missing (run node tools/png.mjs)`);
  if (!exists(file)) continue;
  const dims = pngSize(file);
  ok(dims && dims[0] === size && dims[1] === size, `${file} must be ${size}x${size}, found ${dims}`);
}
const icon = pngSize("RP/textures/ui_probe/icon_a.png");
ok(icon && icon[0] === 16 && icon[1] === 16, "the custom button icon must be 16x16");
const itemIcon = pngSize("RP/textures/items/probe_item.png");
ok(itemIcon && itemIcon[0] === 16 && itemIcon[1] === 16, "the item icon must be 16x16");

// 5. the scripts contain every test, so no test can silently disappear
const testScript = exists("BP_ui23/scripts/main.js") ? read("BP_ui23/scripts/main.js") : "";
for (const marker of ["t1Menu", "t2", "t3Menu", "t4Menu", "t5"]) {
  ok(testScript.includes(`function ${marker}`), `BP_ui23 has no ${marker} test`);
}
for (const literal of [
  "textures/ui_probe/icon_a",
  "textures/ui_probe/icon_a.png",
  "textures/items/compass",
  "MessageFormData",
  "CustomForm",
  "ActionFormData",
  "multiButtonRow",
  "img_${size}.png",
  "form.image(path)",
  "form.image(path, way.pack)",
  "image() threw",
]) {
  ok(testScript.includes(literal), `BP_ui23 has no test for ${literal}`);
}
// T4 must try the two call forms, and the UUID way must name the real pack
const rpManifest = JSON.parse(read("RP/manifest.json"));
ok(testScript.includes(rpManifest.header.uuid), "the T4 UUID way does not use the RP manifest uuid");
ok((testScript.match(/form\.image\(/g) ?? []).length >= 2, "T4 does not try both image calls");
ok(testScript.includes("way.pack === undefined"), "T4 does not branch on the pack argument");
ok(testScript.includes("world.afterEvents.itemUse"), "BP_ui23 never opens the menu from the item");
ok(testScript.includes("probe:menu"), "BP_ui23 has no probe:menu command");
for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
  ok(testScript.includes(`probe:${id}`), `BP_ui23 has no probe:${id} command`);
}
// the tests must answer the five open questions in the notes, when the notes
// are in the same copy. The repo may hold the pack without the research folder.
const notesFile = path.resolve(ROOT, "../../research/bedrock-ui/logic.json");
if (fs.existsSync(notesFile)) {
  const logic = JSON.parse(fs.readFileSync(notesFile, "utf8"));
  ok(logic.open_questions.length === 5, `the notes hold ${logic.open_questions.length} open questions, not 5`);
  for (const question of logic.open_questions) {
    ok(Boolean(question.test), `${question.id} has no test instruction`);
  }
} else {
  notes.push("notes not in this copy: the five question check was skipped");
}
const check24 = exists("BP_ui24/scripts/main.js") ? read("BP_ui24/scripts/main.js") : "";
ok(check24.includes("PROBE 2.4.0 loaded"), "BP_ui24 never prints its load mark");
ok(check24.includes("multiButtonRow"), "BP_ui24 never checks multiButtonRow");

// 6. the zip, when it is built
const zipPath = path.join(ROOT, "..", "ui-probe.mcaddon");
if (fs.existsSync(zipPath)) {
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
  for (const pack of PACKS) {
    ok(listing.includes(`${pack}/manifest.json`), `the zip is missing ${pack}/manifest.json`);
  }
  for (const file of [
    "BP/items/probe_item.json",
    "RP/textures/ui_probe/icon_a.png",
    "RP/textures/ui_probe/img_1024.png",
  ]) {
    ok(listing.includes(file), `the zip is missing ${file}`);
  }
  execFileSync("unzip", ["-t", zipPath], { stdio: "pipe" });
  checks++;
  notes.push(`zip: ${(fs.statSync(zipPath).size / 1024).toFixed(1)} KB`);
}

console.log(`checks: ${checks}`);
for (const note of notes) console.log(`note: ${note}`);
if (errors.length) {
  console.error(`FAIL (${errors.length})`);
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}
console.log("PASS");
