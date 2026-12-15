// Brain: the stateless harness. On wake it receives a fully built context,
// runs Observe -> Decide -> Act for at most `maxSteps` steps, and returns.
// It holds no state between wakes and never sees credentials; model calls and
// tools go through ports (in-process or across a worker-thread boundary).

import type { Person } from "../pack/schema.ts";
import type { Action, ToolResult, Turn } from "./actions.ts";
import { TURN_SHAPE } from "./actions.ts";

export interface TriggerView {
  id: string;
  type: string;
  from: string;
  fromName: string;
  channel?: string;
  subject?: string;
  body: string;
  summary: string;
}

export interface WakeInput {
  agentId: string;
  seed: string;
  now: string;
  /** Always-On tier: company identity, instructions, persona skill, profile, policy. */
  core: string;
  todayCard: string;
  /** Context Map: lazy index of what can be loaded. */
  contextMap: string;
  /** Recalled memory (verbatim + relevant + recent progress). */
  memory: string;
  /** Compacted recent session (own actions and messages). */
  session: string;
  digest: string[];
  triggers: TriggerView[];
  language: string;
  maxSteps: number;
}

export interface BrainPorts {
  think(input: WakeInput, user: string, step: number): Promise<{ value: Turn; cost_usd: number; model: string }>;
  tool(agentId: string, action: Action): Promise<ToolResult>;
}

export interface BrainOutcome {
  thoughts: string[];
  results: ToolResult[];
  steps: number;
  cost_usd: number;
  model: string;
}

export function renderTriggers(input: WakeInput): string {
  return input.triggers
    .map((t, i) =>
      [
        `#${i + 1} [${t.type}${t.channel ? ` via ${t.channel}` : ""}] from ${t.fromName} (${t.from})`,
        t.subject ? `Subject: ${t.subject}` : "",
        t.body,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

export function firstUserPrompt(input: WakeInput): string {
  return [
    `Now: ${input.now}.`,
    `## How you are today\n${input.todayCard}`,
    `## What you can look up\n${input.contextMap}`,
    input.memory ? `## Your memory\n${input.memory}` : "",
    input.session ? `## What you did recently\n${input.session}` : "",
    input.digest.length ? `## Things you noted earlier\n${input.digest.map((d) => `- ${d}`).join("\n")}` : "",
    `## New, needs your attention\n${renderTriggers(input)}`,
    `Decide what you, as this person, actually do now. Write messages in ${input.language}. ` +
      `If you would not react in reality, use ignore. Only commit to what your role allows.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const READ_TOOLS = new Set(["read_state", "recall"]);

export async function runBrain(input: WakeInput, ports: BrainPorts): Promise<BrainOutcome> {
  const out: BrainOutcome = { thoughts: [], results: [], steps: 0, cost_usd: 0, model: "" };
  let user = firstUserPrompt(input);
  for (let step = 0; step < input.maxSteps; step++) {
    out.steps++;
    const turn = await ports.think(input, user, step);
    out.cost_usd += turn.cost_usd;
    out.model = turn.model;
    out.thoughts.push(turn.value.thought);
    const reads: ToolResult[] = [];
    for (const action of turn.value.actions) {
      const r = await ports.tool(input.agentId, action);
      out.results.push(r);
      if (READ_TOOLS.has(action.tool) || !r.ok) reads.push(r);
    }
    // Continue only if the agent asked to read something or a tool was rejected
    // (a retry must have a changed condition: the results / the rejection).
    if (reads.length === 0) break;
    user =
      `${user}\n\n## Your previous step\nThought: ${turn.value.thought}\n` +
      `## Tool results\n${reads.map((r) => `- ${r.tool}: ${r.status}. ${r.detail}${r.data ? `\n${JSON.stringify(r.data).slice(0, 1500)}` : ""}`).join("\n")}\n\n` +
      `Continue. Do not repeat actions that were already applied.`;
  }
  return out;
}

/** Fixed phrases of the offline policy, in the company language (English unless it is German). */
const OFFLINE_PHRASES = {
  en: {
    chat: (who: string, body: string) => `(${who}) I read your message: "${body}". I need more details on that.`,
    fyi: (from: string, summary: string) => `FYI, this came in from ${from}: ${summary}. How do we want to handle it?`,
    ack: "Thanks for your message. I'll check internally and get back to you.",
  },
  de: {
    chat: (who: string, body: string) => `(${who}) Ich habe Ihre Nachricht gelesen: "${body}". Dazu brauche ich mehr Details.`,
    fyi: (from: string, summary: string) => `Zur Info, eingegangen von ${from}: ${summary}. Wie sollen wir vorgehen?`,
    ack: "Danke für Ihre Nachricht. Ich prüfe das intern und melde mich.",
  },
};

export function offlinePhrases(language: string) {
  return /^(de\b|de-|german|deutsch)/i.test(language.trim()) ? OFFLINE_PHRASES.de : OFFLINE_PHRASES.en;
}

/** Offline policy: a deterministic stand-in for the model so runs work without a key. */
export function offlineTurn(input: WakeInput, person: Pick<Person, "id" | "name" | "reports_to" | "role">, step: number): Turn {
  if (step > 0) return { thought: "Done for now.", actions: [] };
  const say = offlinePhrases(input.language);
  const actions: Turn["actions"] = [];
  for (const t of input.triggers) {
    if (t.type === "user.chat") {
      actions.push({ tool: "communicate", to: ["user"], channel: "chat", body: say.chat(`${person.name}, ${person.role.title}`, t.body.slice(0, 120)) });
      continue;
    }
    if (t.type === "message.sent" || t.type === "input.injected" || t.type === "feed.item") {
      const external = !t.from.startsWith("agent:") && t.from !== "kernel";
      if (external && person.reports_to) {
        actions.push({
          tool: "communicate",
          to: [person.reports_to],
          channel: "email",
          subject: `FYI: ${t.subject ?? t.summary.slice(0, 60)}`,
          body: say.fyi(t.fromName, t.summary),
        });
      } else if (t.from.startsWith("agent:")) {
        actions.push({ tool: "remember", bucket: "FACTS", text: `${t.fromName}: ${t.summary.slice(0, 200)}` });
      }
      if (external && t.channel !== "press") {
        actions.push({ tool: "communicate", to: [t.fromName], channel: "email", subject: `Re: ${t.subject ?? ""}`.trim(), body: say.ack });
      }
    }
  }
  if (actions.length === 0) actions.push({ tool: "ignore", reason: "Nothing for me to do here." });
  return { thought: `(offline) ${person.name} handles ${input.triggers.length} item(s).`, actions: actions.slice(0, 4) };
}
