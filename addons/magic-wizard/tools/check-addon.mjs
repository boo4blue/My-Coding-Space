// Checks the pack without the game: JSON, manifests, UV bounds, links, zips.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const BP = path.join(ROOT, "BP");
const RP = path.join(ROOT, "RP");
const BPS = path.join(ROOT, "BP_script");
const errors = [];
const notes = [];
let checks = 0;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const ok = (condition, message) => {
  checks++;
  if (!condition) errors.push(message);
};

// 1. every JSON file parses
const files = [...walk(BP), ...walk(BPS), ...walk(RP)];
const json = new Map();
for (const file of files.filter((f) => f.endsWith(".json"))) {
  try {
    json.set(file, JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    errors.push(`${path.relative(ROOT, file)}: invalid JSON (${error.message})`);
  }
}

// 2. manifests
const bpManifest = json.get(path.join(BP, "manifest.json"));
const rpManifest = json.get(path.join(RP, "manifest.json"));
const bpsManifest = json.get(path.join(BPS, "manifest.json"));
for (const [name, manifest] of [["BP", bpManifest], ["RP", rpManifest], ["BP_script", bpsManifest]]) {
  ok(Boolean(manifest), `${name} manifest missing`);
  if (!manifest) continue;
  ok(manifest.format_version === 2, `${name} manifest format_version must be 2`);
  ok(Array.isArray(manifest.header.version), `${name} header.version must be an array`);
  ok(Array.isArray(manifest.header.min_engine_version), `${name} min_engine_version must be an array`);
  for (const module of manifest.modules) ok(Array.isArray(module.version), `${name} module version must be an array`);
}
const uuids = [
  bpManifest.header.uuid,
  ...bpManifest.modules.map((m) => m.uuid),
  rpManifest.header.uuid,
  ...rpManifest.modules.map((m) => m.uuid),
  bpsManifest.header.uuid,
  ...bpsManifest.modules.map((m) => m.uuid),
];
ok(new Set(uuids).size === uuids.length, "manifest UUIDs are not unique");
for (const [name, manifest] of [["BP", bpManifest], ["RP", rpManifest], ["BP_script", bpsManifest]]) {
  ok(manifest.header.name.includes("FIX"), `${name} name must say FIX so the phone user can tell it apart`);
}
// the items pack must hold no script, so a script error can never hide the items
ok(
  bpManifest.modules.every((m) => m.type === "data"),
  "BP must have no script module, or a script error hides the items",
);
ok(!bpManifest.dependencies, "BP must have no dependencies, or a missing pack hides the items");
const scriptModule = bpsManifest.modules.find((m) => m.type === "script");
ok(scriptModule && scriptModule.entry === "scripts/main.js", "script module entry is wrong");
ok(fs.existsSync(path.join(BPS, "scripts/main.js")), "BP_script/scripts/main.js is missing");
const scriptDep = bpsManifest.dependencies.find((d) => d.module_name === "@minecraft/server");
ok(scriptDep?.version === "1.13.0", "wrong @minecraft/server version");
ok(bpManifest.header.min_engine_version.join(".") === "1.21.0", "BP min_engine_version should be 1.21.0");

// 3. geometry: identifiers, UV bounds, texture size match
function pngSize(file) {
  const buf = fs.readFileSync(file);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}
const geometries = new Map();
// geometry identifier -> texture path, taken from the attachables and client entities
const textureByGeometry = new Map();
for (const [, data] of json) {
  const description = data["minecraft:attachable"]?.description ?? data["minecraft:client_entity"]?.description;
  if (!description) continue;
  for (const [name, geometryId] of Object.entries(description.geometry ?? {})) {
    const texture = description.textures?.[name] ?? description.textures?.default;
    if (texture) textureByGeometry.set(geometryId, texture);
  }
}
const itemById = new Map();
for (const [file, data] of json) {
  if (data["minecraft:item"]) itemById.set(data["minecraft:item"].description.identifier, file);
}
for (const [file, data] of json) {
  if (!file.endsWith(".geo.json")) continue;
  for (const geometry of data["minecraft:geometry"]) {
    const id = geometry.description.identifier;
    geometries.set(id, { geometry, file });
    const tw = geometry.description.texture_width;
    const th = geometry.description.texture_height;
    let cubes = 0;
    for (const bone of geometry.bones) {
      ok(typeof bone.name === "string" && bone.name.length > 0, `${id}: bone without a name`);
      for (const cube of bone.cubes ?? []) {
        cubes++;
        ok(cube.origin.length === 3 && cube.size.length === 3, `${id}: cube with bad origin/size`);
        ok(cube.size.every((v) => v > 0), `${id}: cube with zero size at ${cube.origin}`);
        for (const [face, uv] of Object.entries(cube.uv ?? {})) {
          ok(uv.uv.length === 2 && uv.uv_size.length === 2, `${id}: ${face} uv is malformed`);
          ok(uv.uv[0] >= 0 && uv.uv[1] >= 0, `${id}: ${face} uv is negative`);
          ok(uv.uv[0] + uv.uv_size[0] <= tw + 0.01, `${id}: ${face} uv is outside the texture (u)`);
          ok(uv.uv[1] + uv.uv_size[1] <= th + 0.01, `${id}: ${face} uv is outside the texture (v)`);
        }
      }
    }
    ok(cubes > 40, `${id}: only ${cubes} cubes, expected a detailed mesh`);
    const texture = textureByGeometry.get(id);
    ok(Boolean(texture), `${id}: no attachable or client entity points at this geometry`);
    if (texture) {
      const png = path.join(RP, texture + ".png");
      ok(fs.existsSync(png), `${id}: texture PNG missing at ${texture}`);
      if (fs.existsSync(png)) {
        const [w, h] = pngSize(png);
        ok(w === tw && h === th, `${id}: texture is ${w}x${h}, model expects ${tw}x${th}`);
      }
    }
  }
}
ok(geometries.size === 4, `expected 4 geometries, found ${geometries.size}`);

// 4. attachables link to items, geometries and textures
const textureFile = (ref) => path.join(RP, ref + ".png");
for (const [file, data] of json) {
  if (!file.includes(`${path.sep}attachables${path.sep}`)) continue;
  const description = data["minecraft:attachable"].description;
  ok(itemById.has(description.identifier), `attachable ${description.identifier}: no matching item`);
  for (const geometryId of Object.values(description.geometry)) {
    ok(geometries.has(geometryId), `attachable ${description.identifier}: unknown geometry ${geometryId}`);
  }
  for (const ref of Object.values(description.textures)) {
    if (ref.includes("misc/")) continue; // vanilla glint
    ok(fs.existsSync(textureFile(ref)), `attachable ${description.identifier}: missing texture ${ref}`);
  }
}

// 5. client entity links
for (const [file, data] of json) {
  if (!data["minecraft:client_entity"]) continue;
  const description = data["minecraft:client_entity"].description;
  for (const geometryId of Object.values(description.geometry)) {
    ok(geometries.has(geometryId), `${description.identifier}: unknown geometry ${geometryId}`);
  }
  for (const texture of Object.values(description.textures)) {
    ok(fs.existsSync(textureFile(texture)), `${description.identifier}: missing texture ${texture}`);
  }
  // every animation referenced must be defined
  const animations = new Set();
  for (const candidate of json.values()) {
    if (candidate.animations) for (const key of Object.keys(candidate.animations)) animations.add(key);
  }
  for (const animation of Object.values(description.animations ?? {})) {
    ok(animations.has(animation), `${description.identifier}: missing animation ${animation}`);
  }
  // particle short names must point at real files
  const particles = new Set();
  for (const candidate of json.values()) {
    if (candidate.particle_effect) particles.add(candidate.particle_effect.description.identifier);
  }
  for (const id of Object.values(description.particle_effects ?? {})) {
    ok(particles.has(id), `${description.identifier}: unknown particle ${id}`);
  }
}

// 6. behaviour entity links
for (const [file, data] of json) {
  if (!data["minecraft:entity"]) continue;
  const entity = data["minecraft:entity"];
  const loot = entity.components["minecraft:loot"]?.table;
  if (loot) ok(fs.existsSync(path.join(BP, loot)), `${entity.description.identifier}: missing loot table ${loot}`);
  const client = [...json.values()].find((c) => c["minecraft:client_entity"]?.description.identifier === entity.description.identifier);
  ok(Boolean(client), `${entity.description.identifier}: no client entity`);
}

// 7. particle textures exist and match the declared atlas size
for (const [file, data] of json) {
  if (!data.particle_effect) continue;
  const description = data.particle_effect.description;
  const texture = description.basic_render_parameters.texture;
  if (texture.includes("textures/particle/particles")) continue; // vanilla atlas
  const png = path.join(RP, texture + ".png");
  ok(fs.existsSync(png), `${description.identifier}: missing particle texture ${texture}`);
  const billboard = data.particle_effect.components["minecraft:particle_appearance_billboard"];
  if (billboard && fs.existsSync(png)) {
    const [w, h] = pngSize(png);
    const uv = billboard.uv;
    ok(w >= uv.texture_width && h >= uv.texture_height, `${description.identifier}: uv atlas is larger than the texture`);
    ok(uv.uv[0] + uv.uv_size[0] <= uv.texture_width, `${description.identifier}: uv is outside the atlas`);
  }
  ok(
    !data.particle_effect.components["minecraft:emitter_rate_manual"],
    `${description.identifier}: never use a manual emitter rate`,
  );
  if (!data.particle_effect.components["minecraft:emitter_lifetime_expression"]) {
    ok(
      Boolean(data.particle_effect.components["minecraft:emitter_lifetime_once"]),
      `${description.identifier}: a triggered emitter must use emitter_lifetime_once`,
    );
  }
}

// 8. item icons
const atlas = json.get(path.join(RP, "textures/item_texture.json"));
const items = [...json.entries()].filter(([file]) => file.includes(`${path.sep}items${path.sep}`));
ok(items.length === 3, `expected 3 items, found ${items.length}`);
for (const [file, data] of items) {
  const description = data["minecraft:item"].description;
  const components = data["minecraft:item"].components;
  ok(description.identifier.startsWith("magic:"), `${file}: identifier should use the magic namespace`);
  const icon = components["minecraft:icon"];
  const key = typeof icon === "string" ? icon : icon?.texture;
  ok(Boolean(atlas.texture_data[key]), `${file}: icon key ${key} is not in item_texture.json`);
  const ref = atlas.texture_data[key]?.textures;
  const png = path.join(RP, ref + ".png");
  ok(fs.existsSync(png), `${file}: missing icon ${ref}`);
  if (fs.existsSync(png)) {
    const [w, h] = pngSize(png);
    ok(w === 16 && h === 16, `${file}: icon is ${w}x${h}, expected 16x16`);
  }
  ok(Boolean(components["minecraft:display_name"]?.value), `${file}: no display name`);
  ok(data.format_version === "1.20.50", `${file}: item format_version must be the old, tested version`);
  // the game drops the whole item if a component is unknown, so keep to the safe set
  const allowed = new Set([
    "minecraft:icon",
    "minecraft:display_name",
    "minecraft:max_stack_size",
    "minecraft:hand_equipped",
    "minecraft:durability",
    "minecraft:wearable",
  ]);
  for (const key of Object.keys(components)) {
    ok(allowed.has(key), `${file}: ${key} is not a safe item component`);
  }
  if (components["minecraft:wearable"]) {
    const slot = components["minecraft:wearable"].slot;
    ok(
      slot === "slot.armor.head" || slot === "slot.armor.chest",
      `${file}: wearable slot ${slot} is not a helmet or chest slot`,
    );
  }
}

// 9. language keys
const lang = fs.readFileSync(path.join(RP, "texts/en_US.lang"), "utf8");
for (const [, data] of items) {
  const id = data["minecraft:item"].description.identifier;
  ok(lang.includes(`item.${id}=`), `en_US.lang: missing name for ${id}`);
}
ok(lang.includes("entity.magic:magic_rabbit.name="), "en_US.lang: missing entity name");

// 10. scripts parse
for (const file of files.filter((f) => f.endsWith(".js"))) {
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  checks++;
}

// 11. the script gives every item without a custom component
const script = fs.readFileSync(path.join(BPS, "scripts/main.js"), "utf8");
for (const [, data] of items) {
  const id = data["minecraft:item"].description.identifier;
  ok(script.includes(`"${id}"`), `script never mentions ${id}`);
}
ok(script.includes("world.afterEvents.itemUse"), "script does not cast from itemUse");
ok(script.includes('addItem'), "script does not add items to the inventory");
for (const name of ["magic_kit", "magic_rabbit"]) {
  ok(fs.existsSync(path.join(BP, `functions/${name}.mcfunction`)), `missing fallback function ${name}`);
}

// 12. file count and zip check
const zipPath = path.join(ROOT, "..", "magic-wizard.mcaddon");
if (fs.existsSync(zipPath)) {
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
  ok(listing.includes("BP/manifest.json"), "zip is missing BP/manifest.json");
  ok(listing.includes("BP_script/manifest.json"), "zip is missing BP_script/manifest.json");
  ok(listing.includes("RP/manifest.json"), "zip is missing RP/manifest.json");
  execFileSync("unzip", ["-t", zipPath], { stdio: "pipe" });
  checks++;
  notes.push(`zip: ${(fs.statSync(zipPath).size / 1024).toFixed(1)} KB`);
}

// report
const cubeCount = [...geometries.values()].reduce(
  (n, entry) => n + entry.geometry.bones.reduce((m, bone) => m + (bone.cubes?.length ?? 0), 0),
  0,
);
console.log(`checks: ${checks}, geometries: ${geometries.size}, cubes: ${cubeCount}`);
for (const note of notes) console.log(`note: ${note}`);
if (errors.length) {
  console.error(`FAIL (${errors.length})`);
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}
console.log("PASS");
