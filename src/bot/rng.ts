// The 6-max engine's seeded randomness, bit for bit: the per-hand seed
// (FNV-1a of the hand id), the per-action seeds, and rand 0.8.8's SmallRng
// on 64-bit targets (Xoshiro256++, seeded by `SeedableRng::seed_from_u64`'s
// default PCG32 fill, since SmallRng doesn't override it), with its `gen::<f64>()`
// and `gen_range(0..n)` for u8. The engine seeds the translation of each real
// bet size and the equity fallback's Monte Carlo this way, so the browser
// engine reads a hand exactly as the box does. Checked against golden values
// from the Rust crate (src/bot/rng.test.ts).

const M64 = (1n << 64n) - 1n;

/** FNV-1a 64 of a string's UTF-8 bytes (the box's `fnv1a` of the hand id). */
export function fnv1a64(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s)) {
    h = ((h ^ BigInt(b)) * 0x100000001b3n) & M64;
  }
  return h;
}

/** The seed of a hand's `i`-th random stream (`engine::hand_seed`). */
export function handSeed(seed: bigint, i: number): bigint {
  return seed ^ (((BigInt(i) + 1n) * 0x9e3779b97f4a7c15n) & M64);
}

const rotl = (x: bigint, k: bigint) => ((x << k) | (x >> (64n - k))) & M64;

export class SmallRng {
  private s: [bigint, bigint, bigint, bigint];

  private constructor(s: [bigint, bigint, bigint, bigint]) {
    this.s = s;
  }

  /** `SmallRng::seed_from_u64`: 8 PCG32 outputs fill the 32-byte seed. */
  static seedFromU64(seed: bigint): SmallRng {
    let state = seed & M64;
    const bytes = new DataView(new ArrayBuffer(32));
    for (let k = 0; k < 8; k++) {
      state = (state * 6364136223846793005n + 11634580027462260723n) & M64;
      const xorshifted = Number((((state >> 18n) ^ state) >> 27n) & 0xffffffffn);
      const rot = Number(state >> 59n);
      const x = ((xorshifted >>> rot) | (xorshifted << ((32 - rot) & 31))) >>> 0;
      bytes.setUint32(k * 4, x, true);
    }
    const s = [0, 1, 2, 3].map((i) => bytes.getBigUint64(i * 8, true)) as [bigint, bigint, bigint, bigint];
    if (s.every((x) => x === 0n)) return SmallRng.splitMix(0n);
    return new SmallRng(s);
  }

  /** Xoshiro256++'s own `seed_from_u64` (an all-zero seed's replacement). */
  private static splitMix(state: bigint): SmallRng {
    const s: bigint[] = [];
    for (let i = 0; i < 4; i++) {
      state = (state + 0x9e3779b97f4a7c15n) & M64;
      let z = state;
      z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
      z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
      s.push(z ^ (z >> 31n));
    }
    return new SmallRng(s as [bigint, bigint, bigint, bigint]);
  }

  nextU64(): bigint {
    const s = this.s;
    const result = (rotl((s[0] + s[3]) & M64, 23n) + s[0]) & M64;
    const t = (s[1] << 17n) & M64;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotl(s[3], 45n);
    return result;
  }

  nextU32(): number {
    return Number(this.nextU64() >> 32n);
  }

  /** `rng.gen::<f64>()`: 53 random bits in [0, 1). */
  nextF64(): number {
    return Number(this.nextU64() >> 11n) * 2 ** -53;
  }

  /** `rng.gen_range(0..n)` for u8 (sampled through u32, rand 0.8's way). */
  rangeU8(n: number): number {
    const zone = 0xffffffff - ((2 ** 32 - n) % n);
    for (;;) {
      const prod = this.nextU32() * n; // < 2^40: exact
      const hi = Math.floor(prod / 2 ** 32);
      const lo = prod - hi * 2 ** 32;
      if (lo <= zone) return hi;
    }
  }
}
