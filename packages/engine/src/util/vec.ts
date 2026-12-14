export type Vec = number[];

export function normalize(v: readonly number[]): Vec {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  return n === 0 ? [...v] : v.map((x) => x / n);
}

/** Cosine of two L2-normalised vectors. */
export function dot(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

export function mean(vectors: readonly Vec[]): Vec {
  if (vectors.length === 0) return [];
  const out = new Array<number>(vectors[0]!.length).fill(0);
  for (const v of vectors) for (let i = 0; i < out.length; i++) out[i]! += v[i] ?? 0;
  return normalize(out.map((x) => x / vectors.length));
}
