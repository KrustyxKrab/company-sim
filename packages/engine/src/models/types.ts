import type { z } from "zod";
import type { Tier } from "../pack/schema.ts";

export type ApiStyle = "openai-chat" | "openai-responses" | "anthropic-messages";

export interface ModelRoute {
  provider: string; // e.g. "zen"
  model: string;
  api: ApiStyle;
  /** USD per 1M tokens. */
  price: { input: number; output: number; cached_input?: number };
}

export interface ProviderConfig {
  id: string;
  baseUrl: string;
  /** Name of the env var holding the key. Keys never leave the gateway. */
  apiKeyEnv: string;
}

export interface Usage {
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  model: string;
  cached: boolean;
}

export interface CompletionRequest<T> {
  tier: Tier;
  /** Short label for metering and traces, e.g. "glance", "wake", "summary". */
  purpose: string;
  /** Stable prefix first (company, profile) so provider prompt caching hits. */
  system: string;
  user: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  /** Human-readable JSON shape, appended to the prompt for cheap models. */
  shape: string;
  /** Deterministic stand-in used only in offline mode (no API key configured). */
  offline: () => T;
  temperature?: number;
  maxTokens?: number;
  /** Included in the cache key so different noise seeds do not share answers. */
  seed?: string;
}

export interface CompletionResult<T> {
  value: T;
  usage: Usage;
  attempts: number;
}

export interface Embedder {
  id: string;
  embed(texts: string[]): Promise<{ vectors: number[][]; usage: Usage }>;
}
