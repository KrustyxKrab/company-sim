import { callEmbeddings } from "./http.ts";
import { embeddingsEndpoint, PROVIDERS, type TierMap } from "./config.ts";
import type { Embedder, Usage } from "./types.ts";
import { foldText } from "../util/text.ts";
import { hashToUint32 } from "../util/rng.ts";
import { normalize } from "../util/vec.ts";

const DIM = 384;

/**
 * Local embedder: hashed word + character-trigram features. No network, no
 * cost. Trigrams keep German compounds ("Instandhaltungsplanung" vs
 * "Instandhaltung") close, which plain word overlap does not (ct-sim lesson).
 */
export class LocalHashEmbedder implements Embedder {
  readonly id = "local-hash-384";

  async embed(texts: string[]) {
    const vectors = texts.map((t) => {
      const v = new Array<number>(DIM).fill(0);
      const words = foldText(t).split(" ").filter((w) => w.length > 2);
      for (const w of words) {
        v[hashToUint32("w", w) % DIM]! += 1;
        const padded = ` ${w} `;
        for (let i = 0; i + 3 <= padded.length; i++) v[hashToUint32("g", padded.slice(i, i + 3)) % DIM]! += 0.35;
      }
      return normalize(v);
    });
    const usage: Usage = { tokens_in: 0, tokens_out: 0, cost_usd: 0, model: this.id, cached: false };
    return { vectors, usage };
  }
}

export class RemoteEmbedder implements Embedder {
  readonly id: string;
  private cache = new Map<string, number[]>();

  constructor(private readonly tiers: TierMap, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.id = `${tiers.embed.provider}/${tiers.embed.model}`;
  }

  async embed(texts: string[]) {
    const provider = PROVIDERS[this.tiers.embed.provider];
    if (!provider) throw new Error(`unknown provider ${this.tiers.embed.provider}`);
    const key = this.env[provider.apiKeyEnv];
    if (!key) throw new Error(`${provider.apiKeyEnv} not set`);
    const missing = [...new Set(texts.filter((t) => !this.cache.has(t)))];
    let tokens = 0;
    for (let i = 0; i < missing.length; i += 64) {
      const chunk = missing.slice(i, i + 64);
      const res = await callEmbeddings(provider.baseUrl + embeddingsEndpoint(provider), key, this.tiers.embed.model, chunk, 30_000);
      tokens += res.tokens;
      chunk.forEach((t, j) => this.cache.set(t, normalize(res.vectors[j] ?? [])));
    }
    const usage: Usage = {
      tokens_in: tokens,
      tokens_out: 0,
      cost_usd: (tokens / 1e6) * this.tiers.embed.price,
      model: this.id,
      cached: missing.length === 0,
    };
    return { vectors: texts.map((t) => this.cache.get(t)!), usage };
  }
}
