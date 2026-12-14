// Bedrock geometry builder with automatic UV atlas and matching texture paint.
import { Canvas, hexToRgba, hash2, mix, scale } from "./png.mjs";

export const MATERIALS = {
  // Wood
  wood_dark: { color: "#55351c", style: "wood" },
  wood_mid: { color: "#7a4d29", style: "wood" },
  wood_light: { color: "#9a6a3c", style: "wood" },
  // Metals
  gold: { color: "#e0ad3a", style: "metal" },
  gold_bright: { color: "#ffe08a", style: "metal" },
  gold_dark: { color: "#a8791f", style: "metal" },
  silver: { color: "#d3dbe4", style: "metal" },
  silver_dark: { color: "#94a0ad", style: "metal" },
  // Gems and magic
  crystal: { color: "#6ff0ff", style: "crystal" },
  crystal_deep: { color: "#2aa8e0", style: "crystal" },
  crystal_white: { color: "#f2feff", style: "crystal" },
  amethyst: { color: "#b57bf5", style: "crystal" },
  amethyst_deep: { color: "#7a45cf", style: "crystal" },
  rune: { color: "#7cffd8", style: "rune" },
  rune_pink: { color: "#ff9ae8", style: "rune" },
  glow_white: { color: "#fffdf0", style: "crystal" },
  // Cloth and leather
  velvet: { color: "#3b3388", style: "velvet" },
  velvet_dark: { color: "#26215e", style: "velvet" },
  velvet_star: { color: "#554bbd", style: "velvet" },
  leather: { color: "#8a5530", style: "leather" },
  leather_dark: { color: "#59301a", style: "leather" },
  // Fur
  fur_white: { color: "#f7f4ff", style: "fur" },
  fur_grey: { color: "#ded8ee", style: "fur" },
  fur_lilac: { color: "#cbbbef", style: "fur" },
  fur_shadow: { color: "#a89ac9", style: "fur" },
  ear_pink: { color: "#f4aacb", style: "fur" },
  // Face
  eye_amber: { color: "#2b1030", style: "crystal" },
  eye_glow: { color: "#7ff5ff", style: "crystal" },
  nose_pink: { color: "#e88aa9", style: "fur" },
  whisker: { color: "#ffffff", style: "metal" },
  // Accents
  ink: { color: "#211a33", style: "velvet" },
  moon: { color: "#ffe9a8", style: "metal" },
};

const FACE_SHADE = { up: 1.16, down: 0.78, north: 0.94, south: 1.02, east: 1.08, west: 0.88 };

function packRect(sizes, width, height) {
  // Shelf packer. Rect list: {w,h,key}. Returns map key -> {x,y} or null.
  const pad = 1;
  let x = pad;
  let y = pad;
  let rowH = 0;
  const placed = new Map();
  for (const r of sizes) {
    if (r.w + pad * 2 > width) return null;
    if (x + r.w + pad > width) {
      x = pad;
      y += rowH + pad;
      rowH = 0;
    }
    if (y + r.h + pad > height) return null;
    placed.set(r.key, { x, y });
    x += r.w + pad;
    rowH = Math.max(rowH, r.h);
  }
  return placed;
}

function paintFace(canvas, rect, material, face) {
  const { color, style } = material;
  const base = hexToRgba(color);
  const shade = FACE_SHADE[face] ?? 1;
  const { x, y, w, h } = rect;
  const seed = Math.round(x * 31 + y * 17 + w * 7 + h * 3);
  canvas.fill(x, y, w, h, (lx, ly, fw, fh, gx, gy) => {
    let c = scale(base, shade);
    const n = hash2(gx, gy, seed) - 0.5;
    switch (style) {
      case "wood": {
        const grain = Math.sin((ly + n * 1.2) * 2.3 + seed * 0.13) * 0.5 + 0.5;
        c = scale(c, 0.9 + grain * 0.18 + n * 0.05);
        if (ly === 0) c = scale(c, 1.12);
        break;
      }
      case "metal": {
        c = scale(c, 0.95 + n * 0.05);
        if (ly === 0 || lx === 0) c = scale(c, 1.22);
        else if (ly === fh - 1 || lx === fw - 1) c = scale(c, 0.78);
        // rivet
        if (fw >= 4 && fh >= 4 && lx === Math.floor(fw / 2) && ly === Math.floor(fh / 2)) {
          c = mix(c, [255, 252, 230, 255], 0.55);
        }
        if (fw >= 6 && fh >= 6 && lx === 1 && ly === 1) c = scale(c, 0.86);
        break;
      }
      case "crystal": {
        const t = ly / Math.max(1, fh - 1);
        c = mix(scale(c, 1.16), scale(c, 0.84), t);
        // bright diagonal facet
        if (fw >= 3 && fh >= 3 && Math.abs(lx / (fw - 1) - ly / (fh - 1)) < 0.28) {
          c = mix(c, [255, 255, 255, 255], 0.42);
        }
        if (hash2(gx * 5, gy * 7, seed + 9) > 0.93) c = mix(c, [255, 255, 255, 255], 0.65);
        if (lx === 0 || ly === 0) c = scale(c, 1.12);
        if (lx === fw - 1 || ly === fh - 1) c = scale(c, 0.9);
        break;
      }
      case "rune": {
        c = scale(c, 0.9 + n * 0.06);
        const cx = (fw - 1) / 2;
        const cy = (fh - 1) / 2;
        const d = Math.hypot(lx - cx, ly - cy);
        const ring = Math.min(cx, cy) * 0.78;
        if (Math.abs(d - ring) < 0.7) c = mix(c, [255, 255, 255, 255], 0.6);
        if (d < 0.6) c = mix(c, [255, 255, 255, 255], 0.5);
        break;
      }
      case "velvet": {
        c = mix(c, scale(c, 0.7), ly / Math.max(1, fh - 1));
        c = scale(c, ((lx + ly) % 2 ? 0.95 : 1.04) * (0.95 + n * 0.08));
        break;
      }
      case "leather": {
        c = scale(c, 0.92 + n * 0.14);
        if (fw > 3 && fh > 3 && ((lx === 0 || lx === fw - 1) && (ly === 0 || ly === fh - 1))) {
          c = mix(c, [235, 215, 180, 255], 0.4);
        } else if (fw > 5 && fh > 5 && (ly === 2 || ly === fh - 3) && lx % 2 === 1) {
          c = mix(c, [240, 222, 190, 255], 0.3);
        }
        break;
      }
      case "fur": {
        const clump = hash2(Math.floor(lx / 2), Math.floor(ly / 2), seed + 3);
        const strand = hash2(lx, Math.floor(ly / 2), seed + 7);
        c = scale(c, 0.9 + clump * 0.14 + strand * 0.06);
        if (fh > 3 && ly === 0) c = scale(c, 1.08);
        break;
      }
      default:
        c = scale(c, 0.94 + n * 0.1);
    }
    return c;
  });
}

export class Model {
  constructor(identifier, options = {}) {
    this.identifier = identifier;
    this.textureWidth = options.textureWidth ?? 128;
    this.textureHeight = options.textureHeight ?? 128;
    // Pixels per model unit in the atlas. 2 gives crisp trim, grain and facets.
    this.uvScale = options.uvScale ?? 2;
    this.visibleBounds = options.visibleBounds ?? { width: 4, height: 4, offset: [0, 1, 0] };
    // Moves every cube after building. A held model must sit at the hand height
    // (y = 24) in player space, but it is easier to draw around y = 0.
    this.offset = options.offset ?? [0, 0, 0];
    this.bones = new Map();
    this.cubes = [];
    this.boneOrder = [];
    this.bone("root", { pivot: [0, 0, 0] });
  }

  bone(name, { pivot = [0, 0, 0], parent, rotation, locators, neverRender, binding } = {}) {
    if (!this.bones.has(name)) {
      this.bones.set(name, { name, pivot, parent, rotation, locators, neverRender, binding, cubes: [] });
      this.boneOrder.push(name);
    } else {
      const existing = this.bones.get(name);
      if (locators) Object.assign(existing.locators ??= {}, locators);
      if (binding) existing.binding = binding;
      if (pivot) existing.pivot = pivot;
    }
    return this;
  }

  cube(bone, origin, size, material, options = {}) {
    if (!this.bones.has(bone)) this.bone(bone);
    const cube = {
      bone,
      origin: origin.map((v) => round2(v)),
      size: size.map((v) => round2(Math.max(v, 0.05))),
      material: material in MATERIALS ? MATERIALS[material] : { color: material, style: "smooth" },
      materialName: material,
      rotation: options.rotation,
      pivot: options.pivot,
      inflate: options.inflate,
    };
    this.cubes.push(cube);
    return cube;
  }

  // Unwrapped size of a cube's texture rectangle (Minecraft box UV layout).
  static faceLayout(w, h, d) {
    return {
      east: { ox: 0, oy: d, w: d, h: h },
      north: { ox: d, oy: d, w: w, h: h },
      up: { ox: d, oy: 0, w: w, h: d },
      down: { ox: d + w, oy: 0, w: w, h: d },
      west: { ox: d + w, oy: d, w: d, h: h },
      south: { ox: 2 * d + w, oy: d, w: w, h: h },
    };
  }

  finish() {
    const k = this.uvScale;
    const rects = this.cubes.map((c, i) => {
      const [w, h, d] = c.size;
      return { key: i, w: Math.ceil(2 * (w + d) * k), h: Math.ceil((h + d) * k) };
    });

    let size = 64;
    let placed = null;
    while (size <= 1024) {
      placed = packRect(rects, size, size);
      if (placed) break;
      size *= 2;
    }
    if (!placed) throw new Error("Texture atlas too small for " + this.identifier);
    const canvas = new Canvas(size, size);
    const geometryCubes = [];

    const shift = this.offset;
    this.cubes.forEach((cube, i) => {
      const [w, h, d] = cube.size;
      const cell = placed.get(i);
      const base = Model.faceLayout(w, h, d);
      const layout = {};
      for (const [face, f] of Object.entries(base)) {
        layout[face] = { ox: f.ox * k, oy: f.oy * k, w: f.w * k, h: f.h * k };
      }
      const uv = {};
      for (const face of ["north", "south", "east", "west", "up", "down"]) {
        const f = layout[face];
        const rect = { x: cell.x + f.ox, y: cell.y + f.oy, w: f.w, h: f.h };
        if (rect.w + rect.x > size || rect.h + rect.y > size) {
          throw new Error(`UV out of atlas for ${this.identifier} ${face}`);
        }
        uv[face] = {
          uv: [round2(rect.x), round2(rect.y)],
          uv_size: [round2(Math.max(f.w, 0.05)), round2(Math.max(f.h, 0.05))],
        };
        if (rect.w > 0 && rect.h > 0) paintFace(canvas, rect, cube.material, face);
      }

      const out = { origin: cube.origin.map((v, axis) => round2(v + shift[axis])), size: cube.size, uv };
      if (cube.rotation) {
        out.rotation = cube.rotation;
        const pivot = cube.pivot ?? [cube.origin[0] + w / 2, cube.origin[1] + h / 2, cube.origin[2] + d / 2];
        out.pivot = pivot.map((v, axis) => round2(v + shift[axis]));
      }
      if (cube.inflate) out.inflate = cube.inflate;
      geometryCubes.push(out);
      this.bones.get(cube.bone).cubes.push(out);
    });

    const bones = this.boneOrder.map((name) => {
      const b = this.bones.get(name);
      const out = { name: b.name, pivot: b.pivot };
      if (b.binding) out.binding = b.binding;
      if (b.parent) out.parent = b.parent;
      if (b.rotation) out.rotation = b.rotation;
      if (b.locators) out.locators = b.locators;
      if (b.neverRender) out.neverRender = true;
      if (b.cubes.length) out.cubes = b.cubes;
      return out;
    });

    const json = {
      format_version: "1.16.0",
      "minecraft:geometry": [
        {
          description: {
            identifier: this.identifier,
            texture_width: canvas.width,
            texture_height: canvas.height,
            visible_bounds_width: this.visibleBounds.width,
            visible_bounds_height: this.visibleBounds.height,
            visible_bounds_offset: this.visibleBounds.offset,
          },
          bones,
        },
      ],
    };

    return { geometry: json, canvas };
  }
}

export function round2(v) {
  return Math.round(v * 100) / 100;
}

export function deg(d) {
  return (d * Math.PI) / 180;
}

// Ring of boxes around a vertical axis: one box per segment.
export function ring(model, bone, opts) {
  const {
    cx = 0, cy = 0, cz = 0, radius = 1, segments = 8, width = 1, height = 1, depth = 1,
    material, tilt = 0, twist = 0, phase = 0, yStep = 0,
  } = opts;
  for (let i = 0; i < segments; i++) {
    const a = phase + (i / segments) * Math.PI * 2;
    const x = cx + Math.cos(a) * radius;
    const z = cz + Math.sin(a) * radius;
    model.cube(
      bone,
      [x - width / 2, cy + i * yStep - height / 2, z - depth / 2],
      [width, height, depth],
      material,
      { rotation: [tilt, (-a * 180) / Math.PI + twist, 0], pivot: [x, cy + i * yStep, z] },
    );
  }
}
