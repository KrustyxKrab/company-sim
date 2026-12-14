// Thin HTTP adapters for the three API styles Zen exposes. Each returns plain
// text plus token usage; JSON parsing and validation happen in the gateway.

import type { ApiStyle } from "./types.ts";

export interface RawCompletion {
  text: string;
  tokens_in: number;
  tokens_out: number;
  cached_in: number;
}

export interface RawRequest {
  url: string;
  apiKey: string;
  api: ApiStyle;
  model: string;
  system: string;
  user: string;
  temperature?: number;
  maxTokens: number;
  timeoutMs: number;
}

async function post(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 300)}`);
    (err as any).status = res.status;
    throw err;
  }
  return JSON.parse(text);
}

export async function callModel(r: RawRequest): Promise<RawCompletion> {
  const auth = { authorization: `Bearer ${r.apiKey}` };
  switch (r.api) {
    case "openai-chat": {
      const j = await post(
        r.url,
        auth,
        {
          model: r.model,
          messages: [
            { role: "system", content: r.system },
            { role: "user", content: r.user },
          ],
          temperature: r.temperature,
          max_tokens: r.maxTokens,
          response_format: { type: "json_object" },
        },
        r.timeoutMs,
      );
      return {
        text: j.choices?.[0]?.message?.content ?? "",
        tokens_in: j.usage?.prompt_tokens ?? 0,
        tokens_out: j.usage?.completion_tokens ?? 0,
        cached_in: j.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      };
    }
    case "openai-responses": {
      const j = await post(
        r.url,
        auth,
        {
          model: r.model,
          instructions: r.system,
          input: r.user,
          max_output_tokens: r.maxTokens,
          // Reasoning models spend output tokens thinking; keep it minimal for glances.
          reasoning: { effort: "minimal" },
          text: { format: { type: "json_object" } },
        },
        r.timeoutMs,
      );
      const text =
        j.output_text ??
        (j.output ?? [])
          .flatMap((o: any) => o.content ?? [])
          .filter((c: any) => c.type === "output_text")
          .map((c: any) => c.text)
          .join("");
      return {
        text,
        tokens_in: j.usage?.input_tokens ?? 0,
        tokens_out: j.usage?.output_tokens ?? 0,
        cached_in: j.usage?.input_tokens_details?.cached_tokens ?? 0,
      };
    }
    case "anthropic-messages": {
      const j = await post(
        r.url,
        { ...auth, "x-api-key": r.apiKey, "anthropic-version": "2023-06-01" },
        {
          model: r.model,
          system: [{ type: "text", text: r.system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: r.user }],
          max_tokens: r.maxTokens,
          temperature: r.temperature,
        },
        r.timeoutMs,
      );
      return {
        text: (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(""),
        tokens_in: (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0),
        tokens_out: j.usage?.output_tokens ?? 0,
        cached_in: j.usage?.cache_read_input_tokens ?? 0,
      };
    }
  }
}

export async function callEmbeddings(url: string, apiKey: string, model: string, input: string[], timeoutMs: number) {
  const j = await post(url, { authorization: `Bearer ${apiKey}` }, { model, input }, timeoutMs);
  return {
    vectors: (j.data ?? []).sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding as number[]),
    tokens: j.usage?.prompt_tokens ?? j.usage?.total_tokens ?? 0,
  };
}
