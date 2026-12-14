// Model gateway: the only component that holds API keys. Agents ask for a
// tier; the gateway picks a model, applies the fallback chain with circuit
// breakers, validates structured output (syntax -> schema), retries once with
// the validation error, caches by (prompt, model, seed), and meters cost.

import type { Tier } from "../pack/schema.ts";
import { sha256, stableStringify } from "../util/hash.ts";
import { DEFAULT_TIERS, endpointFor, hasAnyKey, PROVIDERS, type TierMap } from "./config.ts";
import { callModel } from "./http.ts";
import { extractJson } from "./json.ts";
import type { CompletionRequest, CompletionResult, ModelRoute, Usage } from "./types.ts";

export interface Meter {
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  byPurpose: Record<string, { calls: number; cost_usd: number }>;
}

export interface GatewayOptions {
  tiers?: Partial<TierMap>;
  env?: NodeJS.ProcessEnv;
  /** "offline" never calls a provider; "live" requires a key. "auto" = live if any key is set. */
  mode?: "auto" | "offline" | "live";
  timeoutMs?: number;
  /** Hook to downgrade tiers when a run's budget is nearly spent. */
  tierOverride?: (tier: Tier, purpose: string) => Tier;
}

interface Breaker {
  failures: number;
  openUntil: number;
}

export class ModelGateway {
  readonly tiers: TierMap;
  readonly offline: boolean;
  readonly meter: Meter = { calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, byPurpose: {} };
  private cache = new Map<string, { value: unknown; usage: Usage }>();
  private breakers = new Map<string, Breaker>();
  private env: NodeJS.ProcessEnv;
  private timeoutMs: number;
  tierOverride?: (tier: Tier, purpose: string) => Tier;

  constructor(opts: GatewayOptions = {}) {
    this.tiers = { ...DEFAULT_TIERS, ...opts.tiers } as TierMap;
    this.env = opts.env ?? process.env;
    const mode = opts.mode ?? "auto";
    if (mode === "live" && !hasAnyKey(this.env)) {
      throw new Error("live mode needs an API key: set OPENCODE_API_KEY (see .env.example)");
    }
    this.offline = mode === "offline" || (mode === "auto" && !hasAnyKey(this.env));
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.tierOverride = opts.tierOverride;
  }

  private record(purpose: string, u: Usage) {
    this.meter.calls++;
    this.meter.tokens_in += u.tokens_in;
    this.meter.tokens_out += u.tokens_out;
    this.meter.cost_usd += u.cost_usd;
    const p = (this.meter.byPurpose[purpose] ??= { calls: 0, cost_usd: 0 });
    p.calls++;
    p.cost_usd += u.cost_usd;
  }

  async complete<T>(req: CompletionRequest<T>): Promise<CompletionResult<T>> {
    const tier = this.tierOverride?.(req.tier, req.purpose) ?? req.tier;
    if (this.offline) {
      const value = req.schema.parse(req.offline());
      const usage: Usage = { tokens_in: 0, tokens_out: 0, cost_usd: 0, model: "offline", cached: false };
      this.record(req.purpose, usage);
      return { value, usage, attempts: 0 };
    }

    const routes = this.tiers[tier];
    const errors: string[] = [];
    let attempts = 0;
    for (const route of routes) {
      const breakerKey = `${route.provider}/${route.model}`;
      const br = this.breakers.get(breakerKey);
      if (br && br.openUntil > Date.now()) {
        errors.push(`${breakerKey}: circuit open`);
        continue;
      }
      const cacheKey = sha256(stableStringify([route.model, req.system, req.user, req.seed ?? "", req.temperature ?? null]));
      const hit = this.cache.get(cacheKey);
      if (hit) {
        const usage = { ...hit.usage, cost_usd: 0, cached: true };
        this.record(req.purpose, usage);
        return { value: hit.value as T, usage, attempts: 0 };
      }

      let feedback = "";
      // Recovery loop: one retry, and only with a changed condition (the validation error).
      for (let attempt = 0; attempt < 2; attempt++) {
        attempts++;
        try {
          const raw = await this.callRoute(route, req, feedback);
          const usage = this.usageOf(route, raw);
          this.record(req.purpose, usage);
          let parsed: unknown;
          try {
            parsed = extractJson(raw.text);
          } catch (e) {
            feedback = `Your previous reply was not valid JSON (${(e as Error).message}). Reply with one JSON object only.`;
            continue;
          }
          const v = req.schema.safeParse(parsed);
          if (!v.success) {
            feedback = `Your previous reply failed validation: ${v.error.issues
              .slice(0, 5)
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; ")}. Fix it and reply with one JSON object only.`;
            continue;
          }
          this.breakers.delete(breakerKey);
          this.cache.set(cacheKey, { value: v.data, usage });
          return { value: v.data, usage, attempts };
        } catch (e) {
          errors.push(`${breakerKey}: ${(e as Error).message}`);
          const b = this.breakers.get(breakerKey) ?? { failures: 0, openUntil: 0 };
          b.failures++;
          if (b.failures >= 3) b.openUntil = Date.now() + 60_000;
          this.breakers.set(breakerKey, b);
          break; // transport error: move on to the next route in the chain
        }
      }
      if (feedback) errors.push(`${breakerKey}: output invalid after retry (${feedback.slice(0, 200)})`);
    }
    throw new Error(`all routes for ${tier}/${req.purpose} failed: ${errors.join(" | ")}`);
  }

  private async callRoute<T>(route: ModelRoute, req: CompletionRequest<T>, feedback: string) {
    const provider = PROVIDERS[route.provider];
    if (!provider) throw new Error(`unknown provider ${route.provider}`);
    const key = this.env[provider.apiKeyEnv];
    if (!key) throw new Error(`${provider.apiKeyEnv} not set`);
    const user = `${req.user}\n\nReply with ONE JSON object, no prose, matching:\n${req.shape}${feedback ? `\n\n${feedback}` : ""}`;
    return callModel({
      url: provider.baseUrl + endpointFor(provider, route.api),
      apiKey: key,
      api: route.api,
      model: route.model,
      system: req.system,
      user,
      temperature: route.api === "openai-responses" ? undefined : req.temperature,
      maxTokens: req.maxTokens ?? 800,
      timeoutMs: this.timeoutMs,
    });
  }

  private usageOf(route: ModelRoute, raw: { tokens_in: number; tokens_out: number; cached_in: number }): Usage {
    const fresh = Math.max(0, raw.tokens_in - raw.cached_in);
    const cost =
      (fresh * route.price.input + raw.cached_in * (route.price.cached_input ?? route.price.input) + raw.tokens_out * route.price.output) / 1e6;
    return { tokens_in: raw.tokens_in, tokens_out: raw.tokens_out, cost_usd: cost, model: `${route.provider}/${route.model}`, cached: false };
  }
}
