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
ok(scriptDep?.version === "2.0.0", "wrong @minecraft/server version");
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
  // a block shape is checked with its block below, not with the entity models
  if (file.includes(`${path.sep}models${path.sep}blocks${path.sep}`)) continue;
  for (const geometry of data["minecraft:geometry"]) {
    const id = geometry.description.identifier;
    geometries.set(id, { geometry, file });
    if (id === "geometry.magic_wand.arcane") {
      const bound = geometry.bones.find((b) => b.binding);
      ok(Boolean(bound), "wand has no bone binding, so the game draws it at the feet");
      ok(
        bound?.binding === "q.item_slot_to_bone_name(c.item_slot)",
        "wand binding must follow the item slot",
      );
      ok((bound?.pivot?.[1] ?? 0) >= 20, "wand bone pivot must be at hand height");
    }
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
const declaredAnimations = new Set();
for (const candidate of json.values()) {
  for (const key of Object.keys(candidate.animations ?? {})) declaredAnimations.add(key);
  for (const key of Object.keys(candidate.animation_controllers ?? {})) declaredAnimations.add(key);
}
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
  for (const ref of Object.values(description.animations ?? {})) {
    ok(declaredAnimations.has(ref), `attachable ${description.identifier}: missing animation ${ref}`);
  }
  // a held item draws at the feet unless it plays a hold animation
  if (description.identifier === "magic:wand") {
    ok(Boolean(description.animations?.wield), "wand attachable has no wield controller");
    ok((description.scripts?.animate ?? []).length > 0, "wand attachable does not play a hold animation");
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
ok(items.length === 14, `expected 14 items, found ${items.length}`);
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
  ok(data.format_version === "1.26.70", `${file}: item format_version must match the 26.x game`);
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
const script = files
  .filter((f) => f.startsWith(path.join(BPS, "scripts")) && f.endsWith(".js"))
  .map((f) => fs.readFileSync(f, "utf8"))
  .join("\n");
for (const [, data] of items) {
  const id = data["minecraft:item"].description.identifier;
  ok(script.includes(`"${id}"`), `script never mentions ${id}`);
}
ok(script.includes("world.afterEvents.itemUse"), "script does not cast from itemUse");
ok(script.includes('addItem'), "script does not add items to the inventory");
for (const name of ["magic_kit", "magic_rabbit"]) {
  ok(fs.existsSync(path.join(BP, `functions/${name}.mcfunction`)), `missing fallback function ${name}`);
}
// 12. the spell menu and its icons
const uiDep = bpsManifest.dependencies.find((d) => d.module_name === "@minecraft/server-ui");
ok(uiDep?.version === "2.0.0", "wrong @minecraft/server-ui version");
ok(script.includes("ActionFormData"), "script does not open the spell menu with buttons");
for (const id of ["bolt", "star", "ring", "ward"]) {
  ok(script.includes(`magic:icon_${id}`), `script does not draw the ${id} icon in the ring`);
  ok(fs.existsSync(path.join(RP, `particles/magic_icon_${id}.json`)), `missing the ${id} icon particle`);
  ok(fs.existsSync(path.join(RP, `particles/magic_icon_${id}_on.json`)), `missing the big ${id} icon particle`);
  ok(script.includes(`icon_${id}`) && script.includes(`"_on"`), `script does not switch to the big ${id} icon`);
  const png = path.join(RP, `textures/gui/spell_${id}.png`);
  ok(fs.existsSync(png), `missing the ${id} spell icon texture`);
  if (fs.existsSync(png)) {
    const [w, h] = pngSize(png);
    ok(w === 16 && h === 16, `spell icon ${id} is ${w}x${h}, expected 16x16`);
  }
}
// 13. chalk circles: ten runes, nine rings, shapes and the code language
const CHALKS = [
  "chalk_flame",
  "chalk_frost",
  "chalk_heal",
  "chalk_moon",
  "chalk_wind",
  "chalk_gravity",
  "chalk_gate",
  "chalk_spirit",
  "chalk_storm",
  "chalk_void",
];
for (const chalk of CHALKS) {
  ok(fs.existsSync(path.join(BP, `items/${chalk}.json`)), `missing the ${chalk} item`);
  ok(fs.existsSync(path.join(RP, `particles/magic_${chalk}.json`)), `missing the ${chalk} circle dust`);
  ok(script.includes(`magic:${chalk}`), `script never mentions magic:${chalk}`);
}
ok(script.includes("CIRCLES"), "script has no chalk circle list");
ok(script.includes("MAX_RINGS"), "script has no nine ring limit");
ok(script.includes("lightning_bolt"), "script has no storm rune");
ok(script.includes("magic:magic_rabbit"), "script has no spirit rune");
ok(script.includes("sealOf"), "script has no seal rules for the circles");
ok(script.includes("ringFor"), "script does not put each rune in its own ring");
// the circles must come back after a reload
ok(script.includes("setDynamicProperty"), "script never saves the circles");
ok(script.includes("getDynamicProperty"), "script never reads the circles back");
ok(script.includes("restoreCircles"), "script does not restore the circles on load");
// the code language
ok(script.includes("magic:make"), "script has no code command to build a circle");
ok(script.includes("magic:code"), "script has no command to read a circle as code");
ok(script.includes("SHAPES"), "script has no shape list");
for (const shape of ["circle", "triangle", "square", "hexagon", "star"]) {
  ok(script.includes(`"${shape}"`), `script does not know the ${shape} shape`);
}
// combos: every rune leaves a mark, two marks react, named pairs and a fallback
const marksFile = path.join(BPS, "scripts/marks.js");
ok(fs.existsSync(marksFile), "scripts/marks.js is missing");
const marksScript = fs.existsSync(marksFile) ? fs.readFileSync(marksFile, "utf8") : "";
for (const mark of ["burn", "chill", "life", "lift", "push", "pull", "port", "spawn", "shock", "dark"]) {
  ok(marksScript.includes(`${mark}: "`), `marks.js has no ${mark} mark name`);
}
const namedCombos = [...marksScript.matchAll(/"[a-z]+\+[a-z]+": \{ key: "[a-z]+", name: "([^"]+)"/g)].map((m) => m[1]);
ok(namedCombos.length === 12, `expected 12 named combos, found ${namedCombos.length}`);
for (const name of ["Firestorm", "Steam Burst", "Shatter", "Star Gate", "Bargain", "Vortex", "Storm Fire"]) {
  ok(namedCombos.includes(name), `missing the ${name} combo`);
}
ok(marksScript.includes("applyMark"), "marks.js never applies a mark");
ok(marksScript.includes("comboFor"), "marks.js has no pair lookup");
ok(marksScript.includes("MARK_TTL"), "marks.js has no mark life time");
ok(script.includes("runFallback"), "circles.js has no fallback for unnamed pairs");
ok(script.includes("runCombo"), "circles.js never runs a combo");
// a mark can carry a name, and then a pair waits for the player who holds it
ok(marksScript.includes("canReact"), "marks.js has no name gate on a pair");
ok(marksScript.includes('kind: "named"'), "marks.js never waits for a missing name");
ok(marksScript.includes("markNames"), "marks.js has no name read-out for a mark");
ok(script.includes('opts.sigil ?? ""'), "effects.js does not pass the circle name to a mark");
ok(script.includes("canReact"), "circles.js does not pass the name gate to a mark");
ok(script.includes("#${names.join"), "a combo does not show the name it used");
// every rune has one letter for the code, and the letters are all different
const runeBlock = script.slice(script.indexOf("const RUNES"), script.indexOf("const RUNE_BY_LETTER"));
const letters = [...runeBlock.matchAll(/letter: "(.)"/g)].map((m) => m[1]);
ok(letters.length === 10, `expected 10 rune letters, found ${letters.length}`);
ok(new Set(letters).size === letters.length, "two runes share a letter, so the code is ambiguous");
for (const letter of ["F", "I", "M", "O", "W", "G", "P", "S", "L", "V"]) {
  ok(letters.includes(letter), `missing the ${letter} rune letter`);
}
// every rune must carry a mark, or it can never take part in a combo
const runeMarks = [...runeBlock.matchAll(/mark: "([a-z]+)"/g)].map((m) => m[1]);
ok(runeMarks.length === 10, `expected 10 rune marks, found ${runeMarks.length}`);
ok(new Set(runeMarks).size === runeMarks.length, "two runes share a mark, so a combo is ambiguous");
const runeKeys = [...runeBlock.matchAll(/key: "([a-z]+)"/g)].map((m) => m[1]);
ok(runeKeys.length === 10, `expected 10 rune keys, found ${runeKeys.length}`);
// 14. the word layer: directions, distances, repeats and magic:say
const wordsFile = path.join(BPS, "scripts/words.js");
ok(fs.existsSync(wordsFile), "scripts/words.js is missing");
const wordsScript = fs.existsSync(wordsFile) ? fs.readFileSync(wordsFile, "utf8") : "";
for (const dir of [
  "ground",
  "sky",
  "forward",
  "backward",
  "left",
  "right",
  "up",
  "down",
  "diagonal",
  "inward",
  "outward",
  "all",
]) {
  ok(wordsScript.includes(`"${dir}"`), `words.js has no ${dir} direction`);
}
ok(wordsScript.includes("parseSentence"), "words.js has no sentence parser");
ok(wordsScript.includes("targetPoint"), "words.js cannot work out where a ring goes");
ok(wordsScript.includes("wordsOf"), "words.js cannot write a circle back out");
ok(script.includes("magic:say"), "script has no magic:say command");
ok(script.includes("magic:words"), "script has no magic:words help command");
ok(script.includes("hitPlayers"), "script has no word that also hits players");
ok(script.includes("MAX_TIMES"), "script has no limit on repeats");
ok(script.includes("mods"), "circles do not keep the words of each ring");
ok(script.includes("fx:") && script.includes("fz:"), "a circle does not remember which way you looked");
// equivalent exchange: a price word, the payment, and the warning
ok(wordsScript.includes("PRICES"), "words.js has no price table");
for (const price of ["mana", "blood", "item", "soul"]) {
  ok(wordsScript.includes(`${price}: {`), `words.js has no ${price} price`);
}
ok(wordsScript.includes("priceHelp"), "words.js has no price help text");
ok(script.includes("payPrice"), "circles never pay a price");
ok(script.includes("warnUnpaid"), "circles never say when a price cannot be paid");
ok(script.includes("magic:trade"), "script has no magic:trade command");
ok(script.includes("Offhand"), "the item price does not take the item from the off hand");
ok(script.includes("owner:"), "a circle does not remember who drew it");
// strength and size words: three strengths, four sizes, and the size scales the circle
ok(wordsScript.includes("STRENGTHS"), "words.js has no strength table");
for (const word of ["weak", "strong", "mighty"]) {
  ok(wordsScript.includes(`${word}: {`), `words.js has no ${word} strength`);
}
ok(wordsScript.includes("SIZES"), "words.js has no size table");
for (const word of ["tiny", "small", "large", "huge"]) {
  ok(wordsScript.includes(`${word}: {`), `words.js has no ${word} size`);
}
ok(wordsScript.includes("MAX_POWER"), "words.js has no power stop");
const ringFile = "BP_script/scripts/ring.js";
const ringScript = fs.existsSync(ringFile) ? fs.readFileSync(ringFile, "utf8") : "";
ok(ringScript.includes("circleSize"), "ring.js does not scale by the size word");
ok(ringScript.includes("ringRadius"), "ring.js has no scaled ring radius");
ok(script.includes("circleSize"), "circles.js never scales the circle");
ok(script.includes("STRENGTHS["), "circles.js never reads the strength word");
// EMC: a value for every item, a store, prices and the commands
const emcFile = path.join(BPS, "scripts/emc.js");
ok(fs.existsSync(emcFile), "scripts/emc.js is missing");
const emcScript = fs.existsSync(emcFile) ? fs.readFileSync(emcFile, "utf8") : "";
for (const name of ["MATERIALS", "itemEmc", "magic_emc", "SHAPE_EMC", "MANA_TO_EMC", "RING_EMC", "spendEmc"]) {
  ok(emcScript.includes(name), `emc.js has no ${name}`);
}
for (const command of ["magic:sacrifice", "magic:give", "magic:charge", "magic:prices", "magic:value"]) {
  ok(script.includes(command), `the script has no ${command} command`);
}
ok(script.includes("SHAPE_EMC[pick]"), "a shape is never paid for with EMC");
ok(wordsScript.includes("emc: {"), "words.js has no emc price");
ok(script.includes("spendEmc(owner, RING_EMC)"), "the emc price word never pays");
ok(script.includes("spell.emc"), "no spell costs EMC");
ok(script.includes("getEmc(player)"), "the action bar never shows the EMC store");
// materials and the Word Quill
for (const word of ["chalk", "ash", "salt", "ink", "bone"]) {
  ok(wordsScript.includes(`${word}: {`), `words.js has no ${word} material`);
}
ok(script.includes("materialOf"), "circles never read the material word");
ok(script.includes("material.power"), "the material never changes the power");
ok(script.includes("material.life"), "the material never changes how long a circle lasts");
ok(script.includes('"magic:quill"'), "no script knows the Word Quill");
const quillFile = path.join(BPS, "scripts/quill.js");
ok(fs.existsSync(quillFile), "scripts/quill.js is missing");
ok(fs.existsSync(path.join("tools/quill.mjs")), "tools/quill.mjs is missing");
ok(fs.existsSync(path.join(BP, "functions/magic_quill.mcfunction")), "missing the quill fallback function");
ok(script.includes("useQuill"), "the quill is never used");
// sigils: a name that a circle, a spell and the star shape can ask for
const sigilFile = path.join(BPS, "scripts/sigil.js");
ok(fs.existsSync(sigilFile), "scripts/sigil.js is missing");
const sigilScript = fs.existsSync(sigilFile) ? fs.readFileSync(sigilFile, "utf8") : "";
for (const name of ["sigilCost", "validSigil", "heldSigil", "takeSigil", "dropSigil", "showSigil"]) {
  ok(sigilScript.includes(`function ${name}`), `sigil.js has no ${name}`);
}
ok(sigilScript.includes('"magic:sigils"'), "the sigil book has no key");
ok(wordsScript.includes('startsWith("#")'), "words.js does not read a #name");
ok(script.includes("parsed.name"), "a circle never takes the name from the words");
ok(script.includes("n: circle.name"), "a circle does not save its name");
ok(script.includes("entry.n"), "a circle does not load its name back");
ok(script.includes("heldSigil(owner)"), "a named circle never checks the sigil");
ok(script.includes("heldSigil(player)"), "a spell or shape never checks the sigil");
ok(script.includes('sigil: "star"'), "Star Fall needs no sigil");
ok(script.includes("magic:sigil"), "the script has no magic:sigil command");
ok(script.includes("The star shape needs the #star sigil"), "the star shape needs no sigil");
// body and nether words: calm, follow and guard need a nether circle
const bodyFile = path.join(BPS, "scripts/body.js");
ok(fs.existsSync(bodyFile), "scripts/body.js is missing");
const bodyScript = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, "utf8") : "";
for (const name of ["bodyEffect", "runFollowers", "takeBlaze", "followers", "FOLLOW_RANGE"]) {
  ok(bodyScript.includes(name), `body.js has no ${name}`);
}
for (const word of ["calm", "follow", "guard"]) {
  ok(bodyScript.includes(`"${word}"`), `body.js does not know the ${word} word`);
  ok(wordsScript.includes(`${word}: {`), `words.js has no ${word} body word`);
}
ok(wordsScript.includes("BODIES"), "words.js has no body word table");
ok(wordsScript.includes("bodyHelp"), "words.js has no body word help");
ok(wordsScript.includes("nether: {"), "words.js has no nether material");
ok(wordsScript.includes("blaze: 1"), "the nether material costs no blaze powder");
ok(bodyScript.includes("blaze_powder"), "body.js never looks for blaze powder");
ok(script.includes("takeBlaze"), "circles.js never takes the blaze powder");
ok(script.includes("material.blaze"), "a material never costs blaze powder");
ok(script.includes("material.nether"), "circles.js never asks for the nether material");
ok(script.includes("mod.body"), "circles.js never runs a body word");
ok(script.includes("warnNether"), "a body word without nether never says why");
ok(script.includes("runFollowers"), "a follower is never moved toward the player");
ok(script.includes("magic:bodies"), "the script has no magic:bodies command");
// 16. chalk ink: the circle is drawn on the blocks, not in the air
const inkFile = path.join(BP, "blocks/chalk_mark.json");
ok(fs.existsSync(inkFile), "BP/blocks/chalk_mark.json is missing");
const ink = json.get(inkFile);
const inkDescription = ink?.["minecraft:block"]?.description;
const inkComponents = ink?.["minecraft:block"]?.components ?? {};
ok(inkDescription?.identifier === "magic:chalk_mark", "the chalk mark block needs the id magic:chalk_mark");
const inkStates = inkDescription?.states?.["magic:rune"] ?? [];
ok(inkStates.length === 10, `the chalk mark block has ${inkStates.length} rune colours, expected 10`);
ok(inkComponents["minecraft:light_dampening"] === 0, "the chalk mark must not darken the ground");
ok(inkComponents["minecraft:collision_box"] === false, "the chalk mark must not block a body");
ok(inkComponents["minecraft:selection_box"] === false, "the chalk mark must not be selectable");
ok(inkComponents["minecraft:destructible_by_mining"] === false, "only the circle may erase its chalk");
const inkGeometryId = inkComponents["minecraft:geometry"]?.identifier;
ok(Boolean(inkGeometryId), "the chalk mark has no geometry");
const inkPerms = ink?.["minecraft:block"]?.permutations ?? [];
ok(inkPerms.length === 10, `the chalk mark has ${inkPerms.length} permutations, expected 10`);
const terrain = json.get(path.join(RP, "textures/terrain_texture.json"));
ok(Boolean(terrain?.texture_data), "RP/textures/terrain_texture.json is missing");
for (const key of runeKeys) {
  ok(inkStates.includes(key), `the chalk mark block has no ${key} colour`);
  const perm = inkPerms.find((entry) => entry.condition.includes(`'${key}'`));
  ok(Boolean(perm), `the chalk mark has no permutation for ${key}`);
  const texture = perm?.components?.["minecraft:material_instances"]?.["*"]?.texture;
  ok(texture === `magic_chalk_${key}`, `${key}: the chalk mark points at ${texture}`);
  const ref = terrain?.texture_data?.[texture]?.textures;
  ok(Boolean(ref), `terrain_texture.json has no ${texture}`);
  const png = ref ? path.join(RP, ref + ".png") : "";
  ok(png && fs.existsSync(png), `${key}: missing the chalk mark tile`);
  if (png && fs.existsSync(png)) {
    const [w, h] = pngSize(png);
    ok(w === 16 && h === 16, `${key}: the chalk mark tile is ${w}x${h}, expected 16x16`);
    ok(fs.statSync(png).size > 120, `${key}: the chalk mark tile is empty`);
  }
}
const inkGeoFile = path.join(RP, "models/blocks/chalk_mark.geo.json");
ok(fs.existsSync(inkGeoFile), "the chalk mark geometry is missing");
const inkGeo = json.get(inkGeoFile)?.["minecraft:geometry"]?.[0];
ok(inkGeo?.description?.identifier === inkGeometryId, "the chalk mark points at the wrong geometry");
const inkCube = inkGeo?.bones?.[0]?.cubes?.[0];
ok(Boolean(inkCube), "the chalk mark geometry has no cube");
if (inkCube) {
  ok(inkCube.origin[1] < 1 && inkCube.size[1] <= 0.5, "the chalk mark must be a flat sheet on the ground");
  ok(inkCube.size[0] === 16 && inkCube.size[2] === 16, "the chalk mark sheet must cover one block");
  ok(inkCube.origin[0] === -8 && inkCube.origin[2] === -8, "the chalk mark sheet must sit in the middle of the block");
}
const inkScript = fs.readFileSync(path.join(BPS, "scripts/chalk.js"), "utf8");
for (const name of ["INK_ID", "queueMark", "tapCell", "drawInk", "clearInk", "getBlockFromRay", "setPermutation", "BlockPermutation"]) {
  ok(inkScript.includes(name), `chalk.js has no ${name}`);
}
ok(inkScript.includes("includePassableBlocks: false"), "chalk.js may put a mark on a plant");
ok(!script.includes("function runeMark"), "circles.js still draws the rings in the air");
ok(script.includes("k: circle.ink"), "a circle does not save its chalk marks");
ok(script.includes("entry.k"), "a circle does not load its chalk marks back");
ok(script.includes("queueMark"), "circles.js never asks for the chalk mark");
ok(script.includes("clearInk"), "circles.js never takes the chalk off the blocks");
ok(script.includes("eraseAllCircles"), "the script cannot erase every circle and its chalk");

// 17. the Chalk Book: a phone menu for the sigils, the circles and the prices
const menuFile = path.join(BPS, "scripts/menu.js");
ok(fs.existsSync(menuFile), "scripts/menu.js is missing");
const menuScript = fs.existsSync(menuFile) ? fs.readFileSync(menuFile, "utf8") : "";
for (const name of ["openChalkMenu", "openCircles", "openWhere", "openHow", "openMagic", "openPrice", "openMaterial", "openShapes", "codeOf", "PRESETS", "ActionFormData"]) {
  ok(menuScript.includes(name), `menu.js has no ${name}`);
}
const presetCount = [...menuScript.matchAll(/code: "/g)].length;
ok(presetCount === 10, `expected 10 ready-made circles, found ${presetCount}`);
for (const preset of ["Fire Ring", "Frost Trap", "Mending Circle", "Gate Ring", "Spirit Ring", "Storm Ring", "Void Ring", "Blood Pact", "Nether Guard", "EMC Well"]) {
  ok(menuScript.includes(preset), `menu.js has no ${preset} circle`);
}
// blood and equivalent exchange are gated by a value before the book draws
ok(menuScript.includes("bone"), "the book has no blood material");
ok(menuScript.includes("RING_EMC") && menuScript.includes("getEmc(player) < RING_EMC"), "the book does not check the EMC value");
ok(menuScript.includes("healthOf(player) <= 6"), "the book does not check the health for a blood price");
ok(menuScript.includes("offhandOf"), "the book does not check the off hand for the item price");
ok(menuScript.includes("BOOK_RINGS"), "the book has no ring limit");
ok(menuScript.includes("parseSentence") && menuScript.includes("makeFromCode"), "the book does not use the word rules");
ok(script.includes("magic:book"), "the script has no magic:book command");
ok(script.includes("openChalkMenu(player)"), "main.js never opens the Chalk Book");
ok(script.includes("openChalkMenu") && script.includes("RUNES[item.typeId]"), "a chalk never opens the book");

// 18. one chalk, one book: the colour picks the element, the board holds the rings
ok(menuScript.includes("heldRune"), "the book does not read the chalk in the hand");
ok(!/for \(const rune of Object\.values\(RUNES\)\)/.test(menuScript), "the book still lists every sigil");
ok(menuScript.includes("openBoard"), "the book has no circle page");
ok(
  (menuScript.match(/for \(let i = 0; i < BOOK_RINGS; i\+\+\)/g) ?? []).length >= 2,
  "the circle is not drawn over the slots",
);
ok(menuScript.includes("circleText"), "the circle is never drawn as text over the slots");
ok(menuScript.includes("tabs("), "the book has no tab row");
for (const tab of ["Circle", "Sigils", "Chalk", "Words", "Magic"]) {
  ok(menuScript.includes(tab), `the book has no ${tab} tab`);
}
ok(menuScript.includes("bagChalks"), "the book never reads the chalk in the bag");
ok(menuScript.includes("minecraft:inventory"), "the book never looks in the bag");
ok(menuScript.includes("openSigils") && menuScript.includes("openChalk"), "the sigil and chalk tabs are missing");
ok(menuScript.includes("pending.set"), "a sigil is never picked for the next slot");
ok(menuScript.includes("chosen.set"), "a chalk is never picked");
// the tab row is the first row of every page, and a slot carries its chalk icon
ok(
  (menuScript.match(/^  tabs\(player, form, actions\);$/gm) ?? []).length === 11,
  "the tab row is not the first row of every page",
);
ok(menuScript.includes("chalkIcon"), "a slot has no chalk icon");
ok(menuScript.includes("textures/items/chalk_"), "the icon is not a chalk item texture");
ok(menuScript.includes("form.button(label, icon)"), "a button never takes an icon");
for (const key of runeKeys) {
  ok(fs.existsSync(path.join(RP, `textures/items/chalk_${key}.png`)), `missing the ${key} chalk icon`);
}
ok(!menuScript.includes("§7You stand in a"), "the circle page still prints the circle under the feet");
ok(menuScript.includes("BLOOD_ID") && menuScript.includes("minecraft:bone"), "blood needs no bone");
ok(menuScript.includes("BLOOD_HEALTH"), "blood has no health cost");
ok(menuScript.includes("hasBlood"), "the book never asks for blood");
ok(menuScript.includes("book.blood"), "the blood switch does nothing");
ok(menuScript.includes("preset.code.split"), "the ready circles are not filtered to the chalk");
ok(menuScript.includes("book.shape = shap") || menuScript.includes("book.shape = shape"), "a shape is never kept in a loop");
ok(inkScript.includes("tapCell"), "chalk.js never finds the tapped block");
ok(inkScript.includes("getViewDirection"), "the tap does not follow the way you look");
ok(!inkScript.includes("queueRing"), "chalk.js still draws a ring of marks");
ok(script.includes("hit: tapCell(player)"), "a circle does not keep the tapped block");
ok(script.includes("h: circle.hit"), "a circle does not save the tapped block");
ok(script.includes("entry.h"), "a circle does not load the tapped block");
ok(!script.includes("dx: Math.cos(angle)"), "circles.js still plans marks across the area");

// 15. file count and zip check
const zipPath = path.join(ROOT, "..", "magic-wizard.mcaddon");
if (fs.existsSync(zipPath)) {
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
  ok(listing.includes("BP/manifest.json"), "zip is missing BP/manifest.json");
  ok(listing.includes("BP_script/manifest.json"), "zip is missing BP_script/manifest.json");
  ok(listing.includes("RP/manifest.json"), "zip is missing RP/manifest.json");
  ok(listing.includes("BP/blocks/chalk_mark.json"), "zip is missing the chalk mark block");
  ok(listing.includes("RP/textures/terrain_texture.json"), "zip is missing the terrain atlas");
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
