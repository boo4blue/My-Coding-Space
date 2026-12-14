// The size of a circle: ring 1 is 1 block out, and each ring adds 0.9.
// A size word scales all of it: large is one and a half times as wide.
export const RING_BASE = 1.0;
export const RING_GAP = 0.9;
export const MAX_RINGS = 9;

// The first size word in the circle decides how wide it is.
const SCALES = { tiny: 0.6, small: 0.8, large: 1.5, huge: 2 };

export function circleSize(circle) {
  for (const mod of circle.mods ?? []) {
    const scale = SCALES[mod?.size];
    if (scale) return scale;
  }
  return 1;
}

export function ringRadius(circle, index) {
  return (RING_BASE + index * RING_GAP) * circleSize(circle);
}

export function circleRadius(circle) {
  return ringRadius(circle, circle.runes.length - 1);
}

// The ring a body stands on. The maths runs in the unscaled circle, so a
// large circle has wide bands and still nine rings.
export function ringFor(circle, distance) {
  const near = distance / circleSize(circle);
  if (near <= RING_BASE) return 1;
  const ring = Math.ceil((near - RING_BASE) / RING_GAP) + 1;
  return Math.min(circle.runes.length, ring);
}
