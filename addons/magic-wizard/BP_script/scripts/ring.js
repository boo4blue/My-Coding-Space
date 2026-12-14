// The size of a circle: ring 1 is 1 block out, and each ring adds 0.9.
export const RING_BASE = 1.0;
export const RING_GAP = 0.9;
export const MAX_RINGS = 9;

export function circleRadius(circle) {
  return RING_BASE + (circle.runes.length - 1) * RING_GAP;
}

export function ringFor(circle, distance) {
  if (distance <= RING_BASE) return 1;
  const ring = Math.ceil((distance - RING_BASE) / RING_GAP) + 1;
  return Math.min(circle.runes.length, ring);
}
