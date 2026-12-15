// The event envelope. Everything that happens in a world is an immutable event
// in one append-only stream per world; all state is a projection of it.
// Field names follow the design doc (ts_sim, causation_id, correlation_id ...).

import { z } from "zod";

export const SCHEMA_VERSION = 1 as const;

/** Who caused an event: the user, the kernel, a world feed, or an agent. */
export type Actor = "user" | "kernel" | "router" | `feed:${string}` | `agent:${string}`;

export const ActorSchema = z
  .string()
  .regex(/^(user|kernel|router|feed:[\w.-]+|agent:[\w.-]+)$/) as z.ZodType<Actor>;

/** Canonical event types. Plugins may add their own with a dotted namespace. */
export const EventTypes = {
  worldStarted: "world.started",
  dayStarted: "world.day_started",
  inputInjected: "input.injected",
  feedItem: "feed.item",
  userChat: "user.chat",
  messageSent: "message.sent",
  statePatched: "state.patched",
  stateConflict: "state.conflict",
  memoryWritten: "memory.written",
  routingDecided: "routing.decided",
  agentWoke: "agent.woke",
  agentThought: "agent.thought",
  agentIgnored: "agent.ignored",
  agentBlocked: "agent.blocked",
  digestRead: "agent.digest_read",
  contextRequested: "context.requested",
  profileChangeProposed: "profile.change_proposed",
  dailyState: "people.daily_state",
  runDegraded: "run.degraded",
  runEnded: "run.ended",
  /** Every model call since the previous one (purpose, tier, agent, model, tokens, cost, failures). */
  modelUsage: "model.usage",
} as const;

export type EventType = (typeof EventTypes)[keyof typeof EventTypes] | (string & {});

export interface EventMeta {
  /** USD spent producing this event (model calls), for budgets and reports. */
  cost_usd?: number;
  tokens_in?: number;
  tokens_out?: number;
  model?: string;
  /** Verification cascade results for gated writes. */
  verification?: Array<{ stage: string; ok: boolean; detail?: string }>;
  /** Noise influences that shaped this event, for explainability. */
  noise?: Record<string, unknown>;
  /** Free-form diagnostics (retries, fallbacks). */
  diagnostics?: Record<string, unknown>;
}

export interface SimEvent<P = Record<string, unknown>> {
  id: string;
  world: string;
  seq: number;
  /** Simulated time in minutes since the world epoch. */
  ts_sim: number;
  ts_wall: string;
  type: EventType;
  source: Actor;
  topics: string[];
  /** Agent ids this event is addressed to. Empty = broadcast, routed by relevance. */
  audience: string[];
  channel?: string;
  payload: P;
  causation_id?: string;
  correlation_id?: string;
  schema_version: typeof SCHEMA_VERSION;
  meta?: EventMeta;
}

/** What callers hand to the store; the store assigns id, seq and ts_wall. */
export type NewEvent<P = Record<string, unknown>> = Omit<
  SimEvent<P>,
  "id" | "seq" | "ts_wall" | "schema_version" | "world" | "topics" | "audience"
> & {
  topics?: string[];
  audience?: string[];
  id?: string;
};

export const SimEventSchema = z.object({
  id: z.string().min(1),
  world: z.string().min(1),
  seq: z.number().int().nonnegative(),
  ts_sim: z.number().nonnegative(),
  ts_wall: z.string(),
  type: z.string().min(1),
  source: ActorSchema,
  topics: z.array(z.string()),
  audience: z.array(z.string()),
  channel: z.string().optional(),
  payload: z.record(z.unknown()),
  causation_id: z.string().optional(),
  correlation_id: z.string().optional(),
  schema_version: z.literal(SCHEMA_VERSION),
  meta: z.record(z.unknown()).optional(),
});

export const agentActor = (id: string): Actor => `agent:${id}`;
export const agentIdOf = (actor: Actor): string | null =>
  actor.startsWith("agent:") ? actor.slice("agent:".length) : null;

/**
 * The person behind an event: its agent source, or for an input sent in from
 * outside under a colleague's name (e.g. from "mara"), the person it resolved
 * to when it was injected (payload.sender_agent).
 */
export const senderOf = (e: Pick<SimEvent, "source" | "payload">): string | null => {
  const id = agentIdOf(e.source);
  if (id) return id;
  const s = (e.payload as { sender_agent?: unknown } | undefined)?.sender_agent;
  return typeof s === "string" && s ? s : null;
};

// ---- Payloads of the core event types -------------------------------------

export interface MessagePayload {
  from_name?: string;
  to: string[];
  subject?: string;
  body: string;
  /** Simulated minute at which the message reaches the recipients. */
  deliver_at: number;
  /** External senders (user, feeds) are not agents; this names them. */
  external_sender?: string;
  in_reply_to?: string;
}

export interface InputPayload {
  kind: string; // email | offer | idea | policy | news | state
  title?: string;
  body: string;
  /** For kind=state: initial patches applied to company state. */
  patches?: StatePatch[];
  external_sender?: string;
}

export interface StatePatch {
  path: string;
  op: "set" | "inc" | "append";
  value: unknown;
  if_version?: number;
}

export interface StatePatchedPayload {
  patch: StatePatch;
  rationale: string;
  new_version: number;
}

export interface MemoryPayload {
  agent: string;
  bucket: "FACTS" | "DECISIONS" | "PROGRESS" | "LESSONS";
  text: string;
  verbatim?: boolean;
}

export interface RoutingStageRecord {
  agent: string;
  stage: "rule" | "score" | "glance" | "wake" | "digest";
  passed: boolean;
  score?: number;
  threshold?: number;
  decision?: "ignore" | "note" | "act";
  reason?: string;
  /** Glance: what the model decided before slips changed it, and how urgent it found it. */
  model_decision?: "ignore" | "note" | "act";
  urgency?: number;
  /** Glance: the seeded slip roll that applied (only the ones that fired). */
  slip?: { misread?: boolean; no_reply?: boolean; delay_minutes?: number };
}

/** One model call, as logged in model.usage events. */
export interface ModelCallRecord {
  purpose: string;
  tier: string;
  agent?: string;
  backend: "offline" | "byok" | "external" | "heuristic";
  model: string;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  cached: boolean;
  attempts: number;
  ok: boolean;
  error?: string;
}

export interface RoutingDecidedPayload {
  event_id: string;
  summary: string;
  stages: RoutingStageRecord[];
  woke: string[];
  noted: string[];
}

export interface DailyStatePayload {
  day: number;
  people: Record<string, { mood: number; energy: number; stress: number; absent?: string }>;
}
