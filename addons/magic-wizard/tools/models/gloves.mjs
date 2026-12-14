// Magic gloves: runed bracers and articulated gauntlets on both hands.
import { Model, ring } from "../lib/geo.mjs";

function buildHand(m, s) {
  const cx = 6 * s; // arm centre: -6 right, +6 left
  const bone = s < 0 ? "rightArm" : "leftArm";
  m.bone(bone, { pivot: [5 * s, 22, 0] });

  // ---- Cuff: a flared leather bell with gold edge -----------------------
  ring(m, bone, {
    cx, cy: 13.2, cz: 0, radius: 2.45, segments: 8, width: 0.95, height: 1.3, depth: 0.7,
    material: "leather", phase: Math.PI / 8,
  });
  ring(m, bone, {
    cx, cy: 14.9, cz: 0, radius: 2.72, segments: 8, width: 1.0, height: 2.0, depth: 0.7,
    material: "leather", phase: Math.PI / 8,
  });
  ring(m, bone, {
    cx, cy: 13.95, cz: 0, radius: 2.78, segments: 8, width: 0.45, height: 0.22, depth: 0.4,
    material: "leather_dark", phase: Math.PI / 8,
  });
  ring(m, bone, {
    cx, cy: 15.85, cz: 0, radius: 2.78, segments: 8, width: 0.45, height: 0.22, depth: 0.4,
    material: "leather_dark", phase: Math.PI / 8,
  });
  ring(m, bone, {
    cx, cy: 15.6, cz: 0, radius: 2.95, segments: 8, width: 1.0, height: 0.5, depth: 0.65,
    material: "gold", phase: Math.PI / 8,
  });
  ring(m, bone, {
    cx, cy: 12.45, cz: 0, radius: 2.6, segments: 8, width: 0.75, height: 0.45, depth: 0.5,
    material: "gold_dark", phase: Math.PI / 8,
  });

  // ---- Forearm bracer with runes ---------------------------------------
  ring(m, bone, {
    cx, cy: 17.1, cz: 0, radius: 2.55, segments: 8, width: 0.95, height: 1.6, depth: 0.75,
    material: "leather", phase: 0,
  });
  ring(m, bone, {
    cx, cy: 17.7, cz: 0, radius: 2.65, segments: 8, width: 0.55, height: 0.45, depth: 0.55,
    material: "rune", phase: Math.PI / 8,
  });
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const x = cx + Math.cos(a) * 2.75;
    const z = Math.sin(a) * 2.75;
    m.cube(bone, [x - 0.35, 16.2, z - 0.35], [0.7, 1.0, 0.7], "crystal", {
      rotation: [0, (-a * 180) / Math.PI, 0], pivot: [x, 16.7, z],
    });
  }

  // ---- Hand shell -------------------------------------------------------
  m.cube(bone, [cx - 2.15, 9.9, -2.5], [4.3, 3.4, 0.65], "leather");
  m.cube(bone, [cx - 2.15, 9.9, 1.9], [4.3, 3.4, 0.65], "leather_dark");
  m.cube(bone, [cx - 2.5, 9.9, -2.2], [0.65, 3.4, 4.3], "leather");
  m.cube(bone, [cx + 1.85, 9.9, -2.2], [0.65, 3.4, 4.3], "leather");
  // tapered wrist plates joining hand to cuff
  m.cube(bone, [cx - 1.9, 12.9, -2.2], [3.8, 0.9, 0.55], "gold_dark");
  m.cube(bone, [cx - 1.9, 12.9, 1.75], [3.8, 0.9, 0.55], "gold_dark");
  // knuckle plate
  m.cube(bone, [cx - 2.2, 12.0, -2.85], [4.4, 1.6, 0.55], "gold_dark");
  m.cube(bone, [cx - 2.2, 12.2, -3.05], [4.4, 0.4, 0.4], "gold_bright");

  // ---- Fingers: four plus a thumb, three segments each -----------------
  const fingerX = [-1.75, -0.6, 0.55, 1.7];
  const fingerLen = [1.45, 1.55, 1.5, 1.3];
  for (let f = 0; f < 4; f++) {
    const fx = cx + fingerX[f];
    let y = 9.9;
    const startZ = -1.35;
    for (let seg = 0; seg < 3; seg++) {
      const h = seg === 0 ? 1.55 : fingerLen[f] * (seg === 1 ? 1.0 : 0.85);
      const taper = seg === 2 ? 0.85 : 1.0;
      const z = startZ - seg * 0.22;
      m.cube(bone, [fx - taper / 2, y - h, z - 0.5], [taper, h, 1.0], seg === 2 ? "leather_dark" : "leather", {
        rotation: [6 + seg * 6, 0, 0], pivot: [fx, y, z],
      });
      if (seg === 1) {
        m.cube(bone, [fx - 0.24, y - h + 0.1, z - 0.62], [0.48, 0.35, 0.32], "rune");
      }
      y -= h;
    }
    m.cube(bone, [fx - 0.2, y - 0.35, startZ - 0.9], [0.4, 0.5, 0.45], "gold_bright");
  }
  // thumb on the inner side
  const inner = cx - s * 2.45;
  let ty = 11.2;
  for (let seg = 0; seg < 3; seg++) {
    const h = 1.15 - seg * 0.15;
    m.cube(bone, [inner - 0.32 + s * seg * 0.22, ty - h, -0.95 + seg * 0.45], [0.68, h, 0.9], "leather", {
      rotation: [0, 0, s * (-12 - seg * 8)], pivot: [inner, ty, -0.6],
    });
    ty -= 1.0;
  }
  m.cube(bone, [inner - 0.22 + s * 0.5, ty + 0.1, 0.35], [0.45, 0.55, 0.5], "gold_bright");

  // ---- Gems, studs and palm runes --------------------------------------
  for (let i = 0; i < 3; i++) {
    const x = cx + (i - 1) * 1.15;
    m.cube(bone, [x - 0.4, 12.55, -3.0], [0.8, 0.8, 0.5], i === 1 ? "crystal_white" : "amethyst", {
      rotation: [0, 0, 45], pivot: [x, 12.95, -3.0],
    });
  }
  m.cube(bone, [cx - 0.7, 14.3, -2.75], [1.4, 1.4, 0.7], "amethyst_deep", { rotation: [0, 0, 45] });
  m.cube(bone, [cx - 0.45, 14.55, -2.95], [0.9, 0.9, 0.4], "glow_white", { rotation: [0, 0, 45] });
  m.cube(bone, [cx - 1.6, 10.3, 2.25], [3.2, 2.6, 0.25], "rune");
  m.cube(bone, [cx - 1.1, 10.7, 2.4], [2.2, 1.8, 0.2], "velvet_dark");

  // ---- Star studs around the cuff --------------------------------------
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const x = cx + Math.cos(a) * 2.9;
    const z = Math.sin(a) * 2.9;
    m.cube(bone, [x - 0.6, 13.55, z - 0.6], [1.2, 0.3, 0.4], "moon", {
      rotation: [0, (-a * 180) / Math.PI, 0], pivot: [x, 13.7, z],
    });
    m.cube(bone, [x - 0.2, 13.25, z - 0.2], [0.4, 0.9, 0.4], "moon", {
      rotation: [0, (-a * 180) / Math.PI, 0], pivot: [x, 13.7, z],
    });
  }
}

export function buildGloves() {
  const m = new Model("geometry.magic_gloves.arcane", {
    visibleBounds: { width: 3, height: 3, offset: [0, 1.5, 0] },
  });
  m.bone("root", { pivot: [0, 0, 0] });
  buildHand(m, -1);
  buildHand(m, 1);
  return m;
}
