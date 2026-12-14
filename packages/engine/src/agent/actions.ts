// The agent tool set from the whiteboard, as typed actions. Every action goes
// through the tool gateway; agents never write state or send messages directly.

import { z } from "zod";

export const ToolContracts = {
  read_state: { risk: "low", desc: "Read company state values whose path starts with prefix." },
  recall: { risk: "low", desc: "Search your own memory." },
  communicate: { risk: "medium", desc: "Send a message to colleagues (by id), the user, or an external sender you received mail from." },
  write_state: { risk: "medium", desc: "Change a company state value you own. Use if_version from read_state to avoid overwriting others." },
  remember: { risk: "low", desc: "Store something in your memory: FACTS, DECISIONS (with reason), PROGRESS, LESSONS." },
  request_context: { risk: "low", desc: "Say what information you are missing and why, instead of guessing." },
  propose_profile_change: { risk: "high", desc: "Propose a change to your own profile (learning). Needs approval." },
  ignore: { risk: "low", desc: "Consciously decide not to act; give the reason." },
} as const;

export type ToolName = keyof typeof ToolContracts;

const Str = (max: number) => z.string().min(1).max(max);

export const ActionSchema = z.discriminatedUnion("tool", [
  z.object({ tool: z.literal("read_state"), prefix: z.string().max(120).default("") }),
  z.object({ tool: z.literal("recall"), query: Str(300) }),
  z.object({
    tool: z.literal("communicate"),
    to: z.array(Str(80)).min(1).max(8),
    channel: z.enum(["email", "chat", "meeting"]).default("email"),
    subject: z.string().max(200).optional(),
    body: Str(4000),
  }),
  z.object({
    tool: z.literal("write_state"),
    path: Str(120),
    op: z.enum(["set", "inc", "append"]).default("set"),
    value: z.union([z.string(), z.number(), z.boolean()]),
    if_version: z.number().int().nonnegative().optional(),
    rationale: Str(500),
  }),
  z.object({
    tool: z.literal("remember"),
    bucket: z.enum(["FACTS", "DECISIONS", "PROGRESS", "LESSONS"]),
    text: Str(600),
    verbatim: z.boolean().optional(),
  }),
  z.object({ tool: z.literal("request_context"), what: Str(300), why: Str(300) }),
  z.object({ tool: z.literal("propose_profile_change"), field: Str(80), change: Str(400), reason: Str(400) }),
  z.object({ tool: z.literal("ignore"), reason: Str(300) }),
]);
export type Action = z.infer<typeof ActionSchema>;

export const TurnSchema = z.object({
  /** Private reasoning in the person's voice. Logged, never sent. */
  thought: z.string().max(1500),
  actions: z.array(ActionSchema).max(6),
});
export type Turn = z.infer<typeof TurnSchema>;

export const TURN_SHAPE = `{
  "thought": "your private thinking, 1-3 sentences, in your own voice",
  "actions": [
    {"tool": "communicate", "to": ["<person id> | user | <external sender name>"], "channel": "email|chat|meeting", "subject": "...", "body": "..."},
    {"tool": "write_state", "path": "...", "op": "set|inc|append", "value": "...", "if_version": 0, "rationale": "..."},
    {"tool": "read_state", "prefix": "..."},
    {"tool": "recall", "query": "..."},
    {"tool": "remember", "bucket": "FACTS|DECISIONS|PROGRESS|LESSONS", "text": "...", "verbatim": false},
    {"tool": "request_context", "what": "...", "why": "..."},
    {"tool": "propose_profile_change", "field": "...", "change": "...", "reason": "..."},
    {"tool": "ignore", "reason": "..."}
  ]
}
Use 0-4 actions. read_state and recall results come back in a follow-up step; others take effect immediately.`;

/** Normalised tool result with evidence instead of a bare "ok". */
export interface ToolResult {
  tool: ToolName;
  ok: boolean;
  status: "applied" | "rejected" | "conflict" | "pending_approval" | "read";
  detail: string;
  event_id?: string;
  data?: unknown;
}
