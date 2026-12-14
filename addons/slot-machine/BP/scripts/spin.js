// Plain slot logic: no Minecraft imports here, so it can be tested on its own.

export const REELS = 3;
export const COST_LEVELS = 3;
export const PAIR_FACTOR = 2;   // two of a kind pays this many times the pair
export const TRIPLE_FACTOR = 2; // three of a kind pays this many times the triple

/** "minecraft:redstone_block" -> "Redstone Block" */
export function displayName(id) {
  const bare = id.includes(':') ? id.split(':')[1] : id;
  return bare
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Three random picks from the pool. */
export function spinReels(pool, rand = Math.random, reels = REELS) {
  const out = [];
  for (let i = 0; i < reels; i += 1) {
    out.push(pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))]);
  }
  return out;
}

/**
 * What the player gets from one spin.
 * One item per reel. Two of a kind doubles that item. Three of a kind doubles it too.
 */
export function rewardsFor(reels) {
  const counts = new Map();
  for (const id of reels) counts.set(id, (counts.get(id) || 0) + 1);

  return [...counts.entries()].map(([id, match]) => {
    const base = match;
    const factor = match >= 3 ? TRIPLE_FACTOR : match === 2 ? PAIR_FACTOR : 1;
    return { id, match, base, amount: base * factor };
  });
}

/** Splits an amount into stacks that a container can hold. */
export function splitStacks(amount, maxStack = 64) {
  const size = Math.max(1, Math.floor(maxStack));
  const parts = [];
  let left = Math.floor(amount);
  while (left > 0) {
    const take = Math.min(left, size);
    parts.push(take);
    left -= take;
  }
  return parts;
}

/** A short headline for a spin: "PAIR! Redstone x4" or "DIAMOND". */
export function headline(rewards) {
  const best = rewards.reduce((a, b) => (b.amount > a.amount ? b : a), rewards[0]);
  if (!best) return 'NOTHING';
  if (best.match >= 3) return `TRIPLE! ${displayName(best.id)} x${best.amount}`;
  if (best.match === 2) return `PAIR! ${displayName(best.id)} x${best.amount}`;
  return `${displayName(best.id)} x${best.amount}`;
}
