/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible fuzzing and shrinking.
 */
export function normalizeSeed(seed) {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return (seed >>> 0) || 1;
  }
  if (typeof seed === "string" && seed.trim().length > 0) {
    const trimmed = seed.trim();
    if (/^(0x[0-9a-f]+|\d+)$/i.test(trimmed)) {
      return (Number.parseInt(trimmed, trimmed.startsWith("0x") || trimmed.startsWith("0X") ? 16 : 10) >>> 0) || 1;
    }
    let h = 2166136261 >>> 0;
    for (let i = 0; i < trimmed.length; i++) {
      h ^= trimmed.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h || 1;
  }
  return ((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0) || 1;
}

export function createRng(seed) {
  let state = normalizeSeed(seed);
  return {
    seed: state,
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      if (max <= min) return min;
      return min + Math.floor(this.next() * (max - min + 1));
    },
    bool(p = 0.5) {
      return this.next() < p;
    },
    pick(arr) {
      return arr[Math.floor(this.next() * arr.length)];
    },
    shuffle(arr) {
      const copy = arr.slice();
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(this.next() * (i + 1));
        const tmp = copy[i];
        copy[i] = copy[j];
        copy[j] = tmp;
      }
      return copy;
    },
  };
}
