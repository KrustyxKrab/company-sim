// Default model routing: OpenCode Zen pay-per-token, bring your own key.
// Endpoints and prices from https://opencode.ai/docs/zen (read 2026-12-14).
// Agent code only ever names a tier; swapping models is a config change.

import type { Tier } from "../pack/schema.ts";
import type { ModelRoute, ProviderConfig } from "./types.ts";

export type TierMap = Record<Tier, ModelRoute[]> & { embed: { provider: string; model: string; price: number } };

export const PROVIDERS: Record<string, ProviderConfig> = {
  zen: { id: "zen", baseUrl: "https://opencode.ai/inference", apiKeyEnv: "OPENCODE_API_KEY" },
  // Any other OpenAI-compatible endpoint can be added here and referenced in a fallback chain.
  openrouter: { id: "openrouter", baseUrl: "https://openrouter.ai/api", apiKeyEnv: "OPENROUTER_API_KEY" },
};

export const DEFAULT_TIERS: TierMap = {
  T1: [{ provider: "zen", model: "gpt-5-nano", api: "openai-responses", price: { input: 0.05, output: 0.4, cached_input: 0.005 } }],
  T2: [{ provider: "zen", model: "qwen3.5-plus", api: "anthropic-messages", price: { input: 0.2, output: 1.2, cached_input: 0.02 } }],
  T3: [{ provider: "zen", model: "kimi-k2.5", api: "openai-chat", price: { input: 0.6, output: 3.0, cached_input: 0.1 } }],
  embed: { provider: "zen", model: "qwen3-embedding-8b", price: 0.01 },
};

/** Endpoint path per API style, relative to the provider base URL. */
export function endpointFor(provider: ProviderConfig, api: ModelRoute["api"]): string {
  if (provider.id === "zen") {
    return {
      "openai-chat": "/openai/v1/chat/completions",
      "openai-responses": "/openai/v1/responses",
      "anthropic-messages": "/anthropic/v1/messages",
    }[api];
  }
  return { "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses", "anthropic-messages": "/v1/messages" }[api];
}

export function embeddingsEndpoint(provider: ProviderConfig): string {
  return provider.id === "zen" ? "/openai/v1/embeddings" : "/v1/embeddings";
}

export function hasAnyKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return Object.values(PROVIDERS).some((p) => !!env[p.apiKeyEnv]);
}
