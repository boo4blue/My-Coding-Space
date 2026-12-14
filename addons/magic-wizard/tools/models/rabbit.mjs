// Magic rabbit: fluffy arcanist rabbit with a velvet cape and crystal circlet.
import { Model, ring } from "../lib/geo.mjs";

export function buildRabbit() {
  const m = new Model("geometry.magic_rabbit.arcane", {
    visibleBounds: { width: 3, height: 3, offset: [0, 1, 0] },
  });
  m.bone("root", { pivot: [0, 0, 0] });
  m.bone("body", { pivot: [0, 5, 2], parent: "root" });

  // ---- Torso: dense fur shell -----------------------------------------
  m.cube("body", [-3.0, 2.8, -2.6], [6.0, 7.4, 10.4], "fur_white");
  m.cube("body", [-2.4, 3.2, -3.4], [4.8, 5.6, 2.0], "fur_grey");
  m.cube("body", [-2.2, 2.6, 5.4], [4.4, 6.2, 3.0], "fur_lilac");
  // fur tufts around the body
  const tufts = [
    [-3.5, 4.0, -1.0, 1.6, 2.4, 2.2, "fur_white", 6],
    [2.0, 4.2, 0.6, 1.7, 2.6, 2.4, "fur_white", -5],
    [-3.4, 7.4, 2.6, 1.6, 2.2, 2.6, "fur_grey", 8],
    [2.0, 7.0, 4.4, 1.6, 2.0, 2.2, "fur_lilac", -7],
    [-2.8, 8.6, -0.4, 2.2, 1.6, 3.0, "fur_white", 4],
    [0.8, 8.4, 1.2, 2.2, 1.6, 3.2, "fur_grey", -4],
    [-2.6, 2.4, 3.2, 2.0, 1.4, 2.4, "fur_lilac", 3],
    [0.7, 2.5, 6.6, 2.0, 1.4, 2.0, "fur_white", -3],
    [-3.1, 6.0, 6.4, 1.5, 2.0, 2.0, "fur_grey", 9],
    [1.7, 6.2, 7.4, 1.5, 1.8, 1.8, "fur_white", -9],
  ];
  for (const [x, y, z, w, h, d, mat, rot] of tufts) {
    m.cube("body", [x, y, z], [w, h, d], mat, { rotation: [rot * 0.4, rot, 0], pivot: [x + w / 2, y + h / 2, z + d / 2] });
  }
  // star markings on the fur
  for (const [x, y, z] of [[-3.45, 6.2, 1.2], [1.9, 5.0, 2.4], [-1.2, 9.9, 2.6]]) {
    m.cube("body", [x, y, z], [1.1, 0.9, 0.35], "glow_white", { rotation: [0, 45, 0] });
  }

  // ---- Head ------------------------------------------------------------
  m.bone("head", { pivot: [0, 10, -2], parent: "body" });
  m.cube("head", [-3.2, 10.2, -9.6], [6.4, 6.2, 6.8], "fur_white");
  // rounded corners
  const chamfer = [
    [-3.6, 11.0, -8.4, 0.7, 3.4, 4.0, "fur_grey"],
    [2.9, 11.0, -8.4, 0.7, 3.4, 4.0, "fur_grey"],
    [-2.6, 16.0, -8.8, 5.2, 0.8, 5.2, "fur_white"],
    [-2.4, 9.8, -8.4, 4.8, 0.8, 4.4, "fur_lilac"],
    [-3.4, 12.6, -7.0, 0.6, 2.4, 2.4, "fur_white"],
    [2.8, 12.6, -7.0, 0.6, 2.4, 2.4, "fur_white"],
  ];
  for (const [x, y, z, w, h, d, mat] of chamfer) m.cube("head", [x, y, z], [w, h, d], mat);

  // muzzle and nose
  m.cube("head", [-1.7, 10.6, -11.2], [3.4, 2.6, 2.2], "fur_grey");
  m.cube("head", [-1.0, 10.3, -11.9], [2.0, 1.4, 1.0], "fur_lilac");
  m.cube("head", [-0.6, 11.3, -12.2], [1.2, 0.9, 0.8], "nose_pink");
  m.cube("head", [-0.35, 10.9, -12.4], [0.7, 0.35, 0.3], "ink");
  m.cube("head", [-1.5, 9.9, -12.0], [1.5, 0.25, 0.4], "ink");
  m.cube("head", [0.0, 9.9, -12.0], [1.5, 0.25, 0.4], "ink");

  // glowing eyes with sockets and dark rims
  for (const s of [-1, 1]) {
    const ex = s * 1.75;
    m.cube("head", [ex - 1.05, 12.1, -10.2], [2.1, 2.2, 0.55], "eye_amber");
    m.cube("head", [ex - 0.85, 12.3, -10.45], [1.7, 1.9, 0.5], "eye_glow");
    m.cube("head", [ex - 0.55, 12.5, -10.65], [1.1, 1.5, 0.35], "glow_white");
    m.cube("head", [ex - 0.2, 13.0, -10.75], [0.4, 0.6, 0.25], "ink");
    // dark rim above and below the eye
    m.cube("head", [ex - 1.0, 14.15, -10.3], [2.0, 0.35, 0.6], "ink");
    m.cube("head", [ex - 1.0, 11.9, -10.3], [2.0, 0.3, 0.55], "ink");
    // brow
    m.cube("head", [ex - 1.05, 14.4, -10.3], [2.1, 0.5, 0.6], "fur_grey", {
      rotation: [0, 0, s * -8], pivot: [ex, 14.6, -10.3],
    });
    // cheek tufts
    for (let i = 0; i < 3; i++) {
      m.cube("head", [s * 2.6 + (s > 0 ? 0 : -1.4), 11.0 + i * 1.2, -10.2 + i * 0.3], [1.4, 0.9, 1.2], i % 2 ? "fur_white" : "fur_shadow", {
        rotation: [0, s * -25, s * (10 - i * 6)], pivot: [s * 3.0, 11.5 + i, -9.6],
      });
    }
    // whiskers
    for (let i = 0; i < 3; i++) {
      m.cube("head", [s * 1.4, 11.0 + i * 0.55, -11.9], [2.9, 0.16, 0.16], "whisker", {
        rotation: [0, s * (18 - i * 12), s * (12 - i * 10)], pivot: [s * 1.4, 11.0 + i * 0.55, -11.9],
      });
    }
  }

  // ---- Ears ------------------------------------------------------------
  for (const s of [-1, 1]) {
    const bone = s < 0 ? "ear_right" : "ear_left";
    m.bone(bone, { pivot: [s * 2.1, 15.8, -5.4], parent: "head" });
    const base = [s * 2.1, 15.4, -6.2];
    const segs = [
      { y: 0, w: 2.3, h: 4.2, z: 0, r: -6 },
      { y: 4.0, w: 2.15, h: 3.8, z: 0.5, r: -4 },
      { y: 7.6, w: 1.8, h: 3.4, z: 1.2, r: 3 },
      { y: 10.8, w: 1.4, h: 2.8, z: 2.1, r: 10 },
      { y: 13.4, w: 0.95, h: 2.0, z: 3.1, r: 18 },
    ];
    for (const seg of segs) {
      m.cube(bone, [base[0] - seg.w / 2, base[1] + seg.y, base[2] + seg.z - 0.55], [seg.w, seg.h, 1.15], "fur_white", {
        rotation: [seg.r, 0, s * -4], pivot: [base[0], base[1] + seg.y, base[2] + seg.z],
      });
      m.cube(bone, [base[0] - seg.w / 2 + 0.4, base[1] + seg.y + 0.5, base[2] + seg.z - 0.68], [seg.w - 0.8, seg.h - 0.9, 0.3], "ear_pink", {
        rotation: [seg.r, 0, s * -4], pivot: [base[0], base[1] + seg.y, base[2] + seg.z],
      });
    }
    // tuft at the tip
    m.cube(bone, [base[0] - 0.7, base[1] + 15.2, base[2] + 3.9], [1.4, 1.5, 1.0], "fur_lilac", { rotation: [22, 0, s * 12] });
    m.cube(bone, [base[0] - 0.35, base[1] + 16.4, base[2] + 4.6], [0.8, 1.2, 0.7], "glow_white", { rotation: [30, 0, s * 16] });
  }

  // ---- Front legs and paws --------------------------------------------
  for (const s of [-1, 1]) {
    const bone = s < 0 ? "front_leg_right" : "front_leg_left";
    const x = s * 2.1;
    m.bone(bone, { pivot: [x, 6.4, -1.6], parent: "body" });
    m.cube(bone, [x - 0.95, 4.6, -3.0], [1.9, 3.6, 2.2], "fur_white");
    m.cube(bone, [x - 0.9, 1.8, -3.1], [1.8, 3.0, 2.0], "fur_grey");
    m.cube(bone, [x - 1.0, 0.2, -4.4], [2.0, 1.3, 3.4], "fur_white");
    for (let t = 0; t < 3; t++) {
      m.cube(bone, [x - 1.0 + t * 0.7, 0.1, -4.8], [0.55, 0.9, 0.9], "fur_shadow");
    }
    m.cube(bone, [x - 1.05, 4.2, -3.2], [2.1, 0.5, 2.3], "gold_dark");
  }

  // ---- Rear legs -------------------------------------------------------
  for (const s of [-1, 1]) {
    const bone = s < 0 ? "rear_leg_right" : "rear_leg_left";
    const x = s * 2.9;
    m.bone(bone, { pivot: [x, 5.2, 4.4], parent: "body" });
    m.cube(bone, [x - 1.4, 3.0, 1.6], [2.8, 4.6, 5.2], "fur_white");
    m.cube(bone, [x - 1.1, 2.2, 1.0], [2.2, 3.2, 3.4], "fur_lilac");
    m.cube(bone, [x - 1.25, 0.1, 1.0], [2.5, 1.5, 5.6], "fur_white");
    m.cube(bone, [x - 1.15, 0.05, 5.0], [2.3, 1.2, 1.6], "fur_grey");
    for (let t = 0; t < 3; t++) {
      m.cube(bone, [x - 1.0 + t * 0.75, 0.0, 6.4], [0.6, 0.9, 0.8], "fur_shadow");
    }
    m.cube(bone, [x - 1.35, 4.0, 2.2], [2.7, 0.5, 4.2], "gold_dark");
  }

  // ---- Tail ------------------------------------------------------------
  m.bone("tail", { pivot: [0, 5.4, 8.6], parent: "body" });
  m.cube("tail", [-1.6, 4.2, 8.4], [3.2, 3.0, 2.4], "fur_lilac");
  m.cube("tail", [-1.25, 4.5, 10.2], [2.5, 2.4, 1.6], "fur_white");
  m.cube("tail", [-0.9, 4.9, 11.3], [1.8, 1.7, 1.1], "fur_white");
  m.cube("tail", [-0.55, 5.2, 12.0], [1.1, 1.1, 0.8], "glow_white");

  // ---- Cape and collar -------------------------------------------------
  m.bone("cape", { pivot: [0, 9.4, 4.0], parent: "body" });
  for (let i = 0; i < 10; i++) {
    const a = -1.15 + (i / 9) * 2.3;
    const x = Math.sin(a) * 4.6;
    const z = 4.2 + Math.cos(a) * 4.6;
    const w = 1.35;
    m.cube("cape", [x - w / 2, 1.6, z - 0.35], [w, 7.6, 0.7], i % 2 ? "velvet" : "velvet_star", {
      rotation: [0, (-a * 180) / Math.PI, Math.sin(a) * 5], pivot: [x, 9.4, z],
    });
    m.cube("cape", [x - w / 2, 0.9, z - 0.3], [w, 1.0, 0.6], "gold_dark", {
      rotation: [0, (-a * 180) / Math.PI, Math.sin(a) * 5], pivot: [x, 9.4, z],
    });
  }
  ring(m, "body", {
    cx: 0, cy: 9.6, cz: -2.2, radius: 3.4, segments: 10, width: 0.9, height: 1.1, depth: 0.6,
    material: "velvet_dark",
  });
  m.cube("body", [-1.1, 8.4, -4.4], [2.2, 1.4, 0.5], "velvet_dark");
  m.cube("body", [-0.7, 8.6, -4.7], [1.4, 1.0, 0.35], "gold_bright", { rotation: [0, 0, 45] });

  // ---- Circlet and forehead horn --------------------------------------
  ring(m, "head", {
    cx: 0, cy: 15.9, cz: -6.2, radius: 3.9, segments: 10, width: 0.7, height: 0.7, depth: 0.5,
    material: "gold",
  });
  for (let i = 0; i < 5; i++) {
    const a = -1.1 + (i / 4) * 2.2;
    const x = Math.sin(a) * 3.95;
    const z = -6.2 - Math.cos(a) * 3.95;
    m.cube("head", [x - 0.42, 15.6, z - 0.42], [0.85, 1.0, 0.7], i === 2 ? "glow_white" : (i % 2 ? "amethyst" : "crystal"), {
      rotation: [0, (-a * 180) / Math.PI, 45], pivot: [x, 16.1, z],
    });
  }
  // small spiral horn, banded and tipped with crystal
  const horn = [
    { y: 16.0, z: -8.8, s: 1.15, rot: 12 },
    { y: 17.3, z: -9.1, s: 0.95, rot: 22 },
    { y: 18.4, z: -9.4, s: 0.75, rot: 32 },
    { y: 19.3, z: -9.7, s: 0.55, rot: 42 },
  ];
  for (const h of horn) {
    m.cube("head", [-h.s / 2, h.y, h.z - h.s / 2], [h.s, h.s * 1.4, h.s], "silver", { rotation: [h.rot, 0, 0], pivot: [0, h.y, h.z] });
    m.cube("head", [-h.s / 2 - 0.08, h.y + 0.1, h.z - h.s / 2 - 0.08], [h.s + 0.16, 0.28, h.s + 0.16], "gold", { rotation: [h.rot, 0, 0], pivot: [0, h.y, h.z] });
  }
  m.cube("head", [-0.3, 20.1, -10.0], [0.6, 0.9, 0.6], "crystal", { rotation: [45, 45, 0], pivot: [0, 20.1, -10.0] });
  // crescent mark on the forehead
  for (const [x, y, z] of [[-0.9, 15.2, -9.75], [0.0, 15.5, -9.8], [0.9, 15.2, -9.75]]) {
    m.cube("head", [x - 0.32, y - 0.32, z - 0.15], [0.64, 0.64, 0.3], "moon", { rotation: [0, 45, 0], pivot: [x, y, z] });
  }

  // ---- Pendant on the chest -------------------------------------------
  for (let i = 0; i < 5; i++) {
    const x = i % 2 ? 0.15 : -0.15;
    m.cube("body", [x - 0.15, 8.0 - i * 0.5, -4.55], [0.3, 0.55, 0.3], "gold_dark");
  }
  m.cube("body", [-0.6, 4.8, -4.7], [1.2, 1.6, 0.7], "gold");
  m.cube("body", [-0.4, 5.0, -5.0], [0.8, 1.1, 0.5], "crystal");
  m.cube("body", [-0.2, 5.3, -5.2], [0.4, 0.5, 0.3], "glow_white");

  // Locators for particle effects
  m.bone("head", { locators: { horn_tip: [0, 21, -9.4], nose: [0, 11, -12.6] } });
  m.bone("ear_left", { locators: { ear_tip: [2.1, 32.4, -2.2] } });
  m.bone("body", { locators: { chest_gem: [0, 5.6, -5.2] } });

  return m;
}
