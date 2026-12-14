// Wizard hat in armor head space (head bone pivot at y = 24, head top at y = 32).
// Wide wavy brim, tall bent cone, buckled band, jewels and gold studs.
import { Model, ring } from "../lib/geo.mjs";

function star(m, bone, pos, size, material, rotY) {
  const [x, y, z] = pos;
  const t = size;
  m.cube(bone, [x - t, y - t * 0.17, z - 0.24], [t * 2, t * 0.34, 0.48], material, { rotation: [0, rotY, 0], pivot: [x, y, z] });
  m.cube(bone, [x - t * 0.17, y - t, z - 0.24], [t * 0.34, t * 2, 0.48], material, { rotation: [0, rotY, 0], pivot: [x, y, z] });
  m.cube(bone, [x - t * 0.36, y - t * 0.36, z - 0.36], [t * 0.72, t * 0.72, 0.55], material, { rotation: [0, 45 + rotY, 0], pivot: [x, y, z] });
}

export function buildHat() {
  const m = new Model("geometry.wizard_hat.arcane", {
    visibleBounds: { width: 3, height: 4, offset: [0, 2, 0] },
  });
  m.bone("head", { pivot: [0, 24, 0] });
  const TOP = 32;

  // ---- Brim: cloth layers, gold piping, gems ---------------------------
  const segs = 32;
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const wave = Math.sin(a * 3) * 0.5 + Math.sin(a * 5 + 1) * 0.18;
    const r = 8.3 + Math.sin(a * 4) * 0.3;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const w = ((2 * Math.PI * r) / segs) * 1.2;
    m.cube("head", [x - w / 2, TOP + wave - 0.3, z - 1.9], [w, 0.6, 3.8], i % 2 ? "velvet" : "velvet_star", {
      rotation: [Math.sin(a * 3) * -5, (-a * 180) / Math.PI, 0],
      pivot: [x, TOP + wave, z],
    });
    m.cube("head", [x - w / 2, TOP + wave - 0.68, z - 1.75], [w, 0.32, 3.5], "velvet_dark", {
      rotation: [Math.sin(a * 3) * -5, (-a * 180) / Math.PI, 0],
      pivot: [x, TOP + wave, z],
    });
    m.cube("head", [x - 0.4, TOP + wave - 0.38, z - 0.4], [0.8, 0.75, 0.8], "gold_dark", {
      rotation: [0, (-a * 180) / Math.PI, 0], pivot: [x, TOP, z],
    });
    const ix = Math.cos(a) * 5.6;
    const iz = Math.sin(a) * 5.6;
    m.cube("head", [ix - 0.26, TOP + wave - 0.18, iz - 1.55], [0.52, 0.32, 3.1], "gold", {
      rotation: [0, (-a * 180) / Math.PI, 0], pivot: [ix, TOP, iz],
    });
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + 0.39;
    const x = Math.cos(a) * 7.05;
    const z = Math.sin(a) * 7.05;
    m.cube("head", [x - 0.3, TOP + Math.sin(a * 3) * 0.5 + 0.1, z - 0.3], [0.62, 0.62, 0.62], i % 2 ? "amethyst" : "crystal", {
      rotation: [0, (-a * 180) / Math.PI + 45, 0], pivot: [x, TOP, z],
    });
  }

  // ---- Cone: sixteen fine tiers, bending backwards ---------------------
  const tiers = [];
  let r = 6.2;
  for (let t = 0; t < 16; t++) {
    tiers.push({ y: TOP + 0.4 + t * 1.5, r, bz: 0.055 * Math.pow(t, 1.8) });
    r *= 0.895;
  }
  const facets = 18;
  for (let t = 0; t < tiers.length; t++) {
    const tier = tiers[t];
    const w = ((2 * Math.PI * tier.r) / facets) * 1.22;
    for (let i = 0; i < facets; i++) {
      const a = (i / facets) * Math.PI * 2;
      const x = Math.cos(a) * tier.r;
      const z = Math.sin(a) * tier.r + tier.bz;
      const shade = (i * 7 + t * 5) % 6 === 0 ? "velvet_star" : "velvet";
      m.cube("head", [x - w / 2, tier.y, z - 0.62], [w, 1.82, 1.24], shade, {
        rotation: [0, (-a * 180) / Math.PI, 0],
        pivot: [x, tier.y, z],
      });
    }
  }

  // ---- Band, edging and buckle ----------------------------------------
  ring(m, "head", {
    cx: 0, cy: TOP + 1.6, cz: 0.02, radius: 6.55, segments: 18, width: 1.0, height: 2.9, depth: 0.8,
    material: "leather",
  });
  for (const y of [TOP + 0.35, TOP + 2.95]) {
    ring(m, "head", {
      cx: 0, cy: y, cz: 0.02, radius: 6.62, segments: 18, width: 0.5, height: 0.45, depth: 0.5,
      material: "gold",
    });
  }
  const bz = -6.75;
  m.cube("head", [-2.3, TOP + 0.85, bz], [4.6, 0.5, 0.5], "gold_bright");
  m.cube("head", [-2.3, TOP + 2.85, bz], [4.6, 0.5, 0.5], "gold_bright");
  m.cube("head", [-2.55, TOP + 0.85, bz], [0.5, 2.5, 0.5], "gold_bright");
  m.cube("head", [2.05, TOP + 0.85, bz], [0.5, 2.5, 0.5], "gold_bright");
  m.cube("head", [-1.25, TOP + 1.2, bz - 0.1], [2.5, 1.7, 0.5], "amethyst", { rotation: [0, 0, 45] });
  m.cube("head", [-0.5, TOP + 1.95, bz - 0.25], [1.0, 0.9, 0.35], "glow_white", { rotation: [0, 0, 45] });
  for (let i = 0; i < 6; i++) {
    const a = -1.8 + i * 0.72;
    const x = Math.sin(a) * 6.6;
    const z = -Math.cos(a) * 6.6;
    m.cube("head", [x - 0.32, TOP + 1.55, z - 0.32], [0.65, 0.65, 0.65], i % 2 ? "crystal" : "amethyst", {
      rotation: [0, (-a * 180) / Math.PI + 45, 0], pivot: [x, TOP + 1.9, z],
    });
  }

  // ---- Jewels, proud of the cloth --------------------------------------
  const decor = [
    { t: 3, a: 0.3, s: 1.7, mat: "amethyst" },
    { t: 7, a: 2.5, s: 1.4, mat: "crystal" },
    { t: 10, a: 4.5, s: 1.1, mat: "amethyst" },
    { t: 13, a: 1.2, s: 0.85, mat: "crystal" },
  ];
  for (const d of decor) {
    const tier = tiers[d.t];
    const x = Math.cos(d.a) * (tier.r + 0.4);
    const z = Math.sin(d.a) * (tier.r + 0.4) + tier.bz;
    const y = tier.y + 0.95;
    m.cube("head", [x - d.s / 2 - 0.2, y - d.s / 2 - 0.2, z - 0.28], [d.s + 0.4, d.s + 0.4, 0.56], "gold", {
      rotation: [0, (-d.a * 180) / Math.PI, 45], pivot: [x, y, z],
    });
    m.cube("head", [x - d.s / 2, y - d.s / 2, z - 0.44], [d.s, d.s, 0.56], d.mat, {
      rotation: [0, (-d.a * 180) / Math.PI, 45], pivot: [x, y, z],
    });
  }

  // ---- Small gold studs between the jewels -----------------------------
  const studs = [
    { t: 1, a: -0.55 }, { t: 2, a: 0.5 }, { t: 4, a: -0.35 },
    { t: 6, a: 0.4 }, { t: 8, a: -0.15 }, { t: 11, a: 0.2 },
  ];
  for (const st of studs) {
    const tier = tiers[st.t];
    const x = Math.cos(st.a) * (tier.r + 0.45);
    const z = Math.sin(st.a) * (tier.r + 0.45) + tier.bz;
    m.cube("head", [x - 0.32, tier.y + 0.9, z - 0.3], [0.64, 0.64, 0.6], "gold_bright", {
      rotation: [0, (-st.a * 180) / Math.PI, 45], pivot: [x, tier.y + 0.9, z],
    });
  }

  // ---- Hooked tip and star finial -------------------------------------
  const tipTop = TOP + 0.4 + 15 * 1.5;
  const tipBz = 0.055 * Math.pow(15, 1.8);
  const tip = [
    { x: 0.1, y: tipTop + 0.5, z: tipBz + 0.1, s: 1.55, r: 14 },
    { x: 0.35, y: tipTop + 1.3, z: tipBz + 0.75, s: 1.45, r: 32 },
    { x: 0.9, y: tipTop + 1.9, z: tipBz + 1.55, s: 1.35, r: 50 },
    { x: 1.6, y: tipTop + 2.2, z: tipBz + 2.45, s: 1.2, r: 68 },
    { x: 2.4, y: tipTop + 2.2, z: tipBz + 3.35, s: 1.05, r: 86 },
    { x: 3.2, y: tipTop + 1.9, z: tipBz + 4.2, s: 0.9, r: 104 },
    { x: 3.8, y: tipTop + 1.4, z: tipBz + 4.9, s: 0.75, r: 122 },
  ];
  for (const p of tip) {
    m.cube("head", [p.x - p.s / 2, p.y - p.s / 2, p.z - p.s / 2], [p.s, p.s, p.s], "velvet", {
      rotation: [p.r, 0, 0], pivot: [p.x, p.y, p.z],
    });
  }
  m.cube("head", [3.7, tipTop + 0.75, tipBz + 5.15], [0.95, 0.95, 0.95], "gold", { rotation: [0, 45, 0] });
  star(m, "head", [3.8, tipTop + 2.4, tipBz + 5.6], 0.55, "moon", 45);

  return m;
}
