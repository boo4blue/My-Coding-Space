// Arcane wand: gilded pommel, wrapped grip, twisted shaft, winged guard and a
// floating faceted crystal. Roughly 24 model units (1.5 blocks) tall.
//
// The model is drawn around y = 0 and then moved up to the hand at y = 24, so
// binding can place it in the player hand instead of at the feet.
import { Model, ring } from "../lib/geo.mjs";

function star(m, bone, [x, y, z], size, material, rotY = 0) {
  const t = size;
  m.cube(bone, [x - t, y - t * 0.16, z - t * 0.2], [t * 2, t * 0.32, t * 0.4], material, { rotation: [0, rotY, 0], pivot: [x, y, z] });
  m.cube(bone, [x - t * 0.16, y - t, z - t * 0.2], [t * 0.32, t * 2, t * 0.4], material, { rotation: [0, rotY, 0], pivot: [x, y, z] });
  m.cube(bone, [x - t * 0.4, y - t * 0.4, z - t * 0.6], [t * 0.8, t * 0.8, t * 0.7], material, { rotation: [0, 45 + rotY, 0], pivot: [x, y, z] });
}

export function buildWand() {
  const m = new Model("geometry.magic_wand.arcane", {
    visibleBounds: { width: 3, height: 3, offset: [0, 23, 0] },
    // The grip is drawn at y = 2, so move the model up to the hand at y = 24.
    offset: [0, 22, 0],
  });
  // A held model must bind to the player's hand bone, or the game draws it at
  // the origin, which is the feet.
  m.bone("root", { pivot: [0, 24, 0], binding: "q.item_slot_to_bone_name(c.item_slot)" });

  // ---- Pommel: amethyst spike and gold ferrule ---------------------------
  m.cube("root", [-0.45, -4.2, -0.45], [0.9, 0.9, 0.9], "amethyst_deep", { rotation: [0, 45, 0] });
  m.cube("root", [-0.7, -3.6, -0.7], [1.4, 1.1, 1.4], "amethyst");
  m.cube("root", [-0.95, -2.8, -0.95], [1.9, 1.0, 1.9], "amethyst_deep", { rotation: [0, 45, 0] });
  m.cube("root", [-1.0, -2.6, -1.0], [2.0, 0.35, 2.0], "gold_bright");
  ring(m, "root", {
    cx: 0, cy: -1.85, cz: 0, radius: 1.2, segments: 8, width: 0.55, height: 0.9, depth: 0.55,
    material: "gold", phase: Math.PI / 8,
  });
  ring(m, "root", {
    cx: 0, cy: -1.05, cz: 0, radius: 1.32, segments: 8, width: 0.45, height: 0.4, depth: 0.45,
    material: "gold_dark", phase: Math.PI / 8,
  });

  // ---- Grip: woven leather with a gold wire wrap -------------------------
  for (let band = 0; band < 5; band++) {
    const y = -0.55 + band * 1.1;
    ring(m, "root", {
      cx: 0, cy: y, cz: 0, radius: 1.28,
      segments: 8, width: 0.8, height: 1.0, depth: 0.55,
      material: "leather",
      phase: 0,
      twist: band % 2 ? 6 : -6,
    });
    // thin dark seam between the wraps
    ring(m, "root", {
      cx: 0, cy: y + 0.55, cz: 0, radius: 1.3,
      segments: 8, width: 0.4, height: 0.16, depth: 0.3,
      material: "leather_dark",
    });
  }
  for (let i = 0; i < 10; i++) {
    const a = i * 0.85;
    const y = -0.5 + i * 0.52;
    m.cube("root", [Math.cos(a) * 1.38 - 0.12, y, Math.sin(a) * 1.38 - 0.12], [0.24, 0.3, 0.24], "gold_bright", {
      rotation: [0, (-a * 180) / Math.PI, 0],
      pivot: [Math.cos(a) * 1.38, y, Math.sin(a) * 1.38],
    });
  }

  // ---- Shaft: twin wooden strands around a heartwood core ----------------
  for (let i = 0; i < 7; i++) {
    m.cube("root", [-0.8, 5.0 + i * 1.7, -0.8], [1.6, 1.8, 1.6], "wood_mid", { rotation: [0, i * 22, 0] });
  }
  for (let strand = 0; strand < 2; strand++) {
    for (let i = 0; i < 11; i++) {
      const a = i * 0.5 + strand * Math.PI;
      const y = 5.4 + i * 1.1;
      const x = Math.cos(a) * 0.95;
      const z = Math.sin(a) * 0.95;
      m.cube("root", [x - 0.5, y - 0.6, z - 0.5], [1.0, 1.25, 1.0], strand ? "wood_light" : "wood_dark", {
        rotation: [14, (-a * 180) / Math.PI, 0],
        pivot: [x, y, z],
      });
    }
  }
  // glowing rune rings on the shaft
  for (const y of [8.4, 12.4]) {
    ring(m, "root", {
      cx: 0, cy: y, cz: 0, radius: 1.18, segments: 8, width: 0.4, height: 0.34, depth: 0.4,
      material: "rune", phase: Math.PI / 8,
    });
  }

  // ---- Collar and winged guard ------------------------------------------
  ring(m, "root", {
    cx: 0, cy: 17.0, cz: 0, radius: 1.55, segments: 10, width: 0.85, height: 1.5, depth: 0.85,
    material: "silver",
  });
  ring(m, "root", {
    cx: 0, cy: 17.4, cz: 0, radius: 1.95, segments: 4, width: 0.55, height: 0.6, depth: 0.55,
    material: "amethyst_deep", phase: 0.32,
  });
  // solid gold socket that the crystal floats above
  m.cube("root", [-1.4, 17.9, -1.4], [2.8, 1.1, 2.8], "gold_dark", { rotation: [0, 45, 0] });
  m.cube("root", [-1.1, 18.5, -1.1], [2.2, 0.7, 2.2], "gold_bright", { rotation: [0, 45, 0] });
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const parts = [
      { r: 1.9, y: 17.4, s: 1.35, rot: 32 },
      { r: 2.55, y: 16.5, s: 0.95, rot: 58 },
    ];
    for (const p of parts) {
      const x = Math.cos(a) * p.r;
      const z = Math.sin(a) * p.r;
      m.cube("root", [x - p.s / 2, p.y - p.s / 2, z - p.s / 2], [p.s, p.s * 0.55, p.s], "gold_bright", {
        rotation: [p.rot, (-a * 180) / Math.PI, 0],
        pivot: [x, p.y, z],
      });
    }
  }

  // ---- Rune ring under the floating crystal ------------------------------
  ring(m, "root", {
    cx: 0, cy: 19.0, cz: 0, radius: 1.9, segments: 12, width: 0.95, height: 0.24, depth: 0.24,
    material: "rune",
  });

  // ---- Crystal: one clean faceted spire ----------------------------------
  const spire = [
    { y: 19.1, s: 0.8, h: 1.1, mat: "crystal_white" },
    { y: 19.8, s: 1.4, h: 1.4, mat: "crystal" },
    { y: 20.7, s: 2.0, h: 1.7, mat: "crystal_deep" },
    { y: 21.5, s: 2.4, h: 1.8, mat: "crystal" },
    { y: 22.4, s: 2.0, h: 1.5, mat: "crystal_deep" },
    { y: 23.2, s: 1.4, h: 1.3, mat: "crystal" },
    { y: 24.0, s: 0.8, h: 1.0, mat: "crystal_white" },
  ];
  for (const seg of spire) {
    m.cube("root", [-seg.s / 2, seg.y, -seg.s / 2], [seg.s, seg.h, seg.s], seg.mat, { rotation: [0, 45, 0] });
  }
  // bright cut edges on the widest band
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    m.cube("root", [dx * 1.15 - 0.12, 21.2, dz * 1.15 - 0.12], [0.24, 2.0, 0.24], "crystal_white", {
      rotation: [0, 0, 0],
    });
  }
  m.cube("root", [-0.55, 21.4, -0.55], [1.1, 1.1, 1.1], "glow_white");
  // three gems drifting beside the spire
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 1.0;
    const x = Math.cos(a) * 2.7;
    const z = Math.sin(a) * 2.7;
    m.cube("root", [x - 0.3, 20.6 + i * 1.3, z - 0.3], [0.6, 0.6, 0.6], "crystal", {
      rotation: [30, (-a * 180) / Math.PI + 45, 24],
      pivot: [x, 20.9 + i * 1.3, z],
    });
  }

  // ---- Light motes -----------------------------------------------------
  m.cube("root", [-0.35, 25.4, -0.35], [0.7, 0.7, 0.7], "glow_white", { rotation: [0, 45, 0] });
  m.cube("root", [3.1, 22.9, 0.5], [0.45, 0.45, 0.45], "moon", { rotation: [20, 45, 10] });
  m.cube("root", [-2.7, 21.7, -1.3], [0.4, 0.4, 0.4], "moon", { rotation: [-15, 45, -8] });

  return m;
}
