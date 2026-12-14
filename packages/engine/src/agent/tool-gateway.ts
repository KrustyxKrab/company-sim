// Hands + security boundary. Validates every action (verification cascade:
// syntax/schema -> focused rules -> integration checks), stages the resulting
// events in a per-wake transaction, and returns normalised evidence.
// Nothing an agent does counts until the kernel commits the transaction.

import type { MessagePayload, NewEvent, StatePatch } from "../events/types.ts";
import { agentActor, EventTypes } from "../events/types.ts";
import type { Embedder } from "../models/types.ts";
import type { OrgGraph } from "../pack/org.ts";
import type { ChannelConfig, CompanyPack, Person } from "../pack/schema.ts";
import { Rng } from "../util/rng.ts";
import { dot } from "../util/vec.ts";
import { keywordTopics } from "../routing/digest.ts";
import type { WorldState } from "../world/projections.ts";
import { companySnapshot } from "../world/projections.ts";
import { ActionSchema, ToolContracts, type Action, type ToolResult } from "./actions.ts";

export type ApprovalMode = "watch" | "in_loop";

export interface WakeTransaction {
  agent: string;
  now: number;
  causation_id: string;
  /** Seq of the causing event: used for seeding, so forks with the same history draw the same noise. */
  causation_seq: number;
  correlation_id?: string;
  /** External senders this agent may reply to in this wake (from its triggers). */
  externals: Set<string>;
  staged: NewEvent[];
  /** Versions as seen inside this transaction (projection + staged writes). */
  versions: Map<string, number>;
}

const COMMIT_WORDS = /\b(zusage|zusagen|freigabe|freigeben|genehmig\w*|beauftrag\w*|unterschreib\w*|approve\w*|commit\w*|sign\w*|bestellen|order)\b/i;
const AMOUNT = /(\d{1,3}(?:[.\s]\d{3})+|\d+)(?:,(\d+))?\s?(k|tsd|t€|mio)?\.?\s?(€|eur|euro)(?![a-z])/gi;

/** Parse EUR amounts mentioned in text ("120.000 €", "45k EUR", "1,2 Mio EUR"). */
export function amountsInEur(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const int = (m[1] ?? "0").replace(/[.\s]/g, "");
    const frac = m[2] ?? "";
    const mult = /mio/i.test(m[3] ?? "") ? 1e6 : /k|tsd|t€/i.test(m[3] ?? "") ? 1e3 : 1;
    // "24,000 EUR" (English thousands) vs "1,2 Mio EUR" (German decimal).
    const value = frac.length === 3 && mult === 1 ? Number(int + frac) : Number(`${int}.${frac || 0}`);
    out.push(Math.round(value * mult));
  }
  return out;
}

export class ToolGateway {
  constructor(
    private readonly pack: CompanyPack,
    private readonly org: OrgGraph,
    private readonly getState: () => WorldState,
    private readonly embedder: Embedder,
    private readonly seed: string,
    private readonly approvals: ApprovalMode = "watch",
  ) {}

  begin(agent: string, now: number, causation_id: string, externals: string[], correlation_id?: string, causation_seq = 0): WakeTransaction {
    return { agent, now, causation_id, causation_seq, correlation_id, externals: new Set(externals), staged: [], versions: new Map() };
  }

  private channel(id: string): ChannelConfig {
    return this.pack.company.channels.find((c) => c.id === id) ?? { id, latency_min: [5, 60], formality: 0.5 };
  }

  private stage(tx: WakeTransaction, e: Omit<NewEvent, "ts_sim" | "source" | "causation_id">): void {
    tx.staged.push({
      ...e,
      ts_sim: tx.now,
      source: agentActor(tx.agent),
      causation_id: tx.causation_id,
      correlation_id: tx.correlation_id,
    } as NewEvent);
  }

  private reject(tool: Action["tool"], detail: string): ToolResult {
    return { tool, ok: false, status: "rejected", detail };
  }

  async execute(tx: WakeTransaction, raw: unknown): Promise<ToolResult> {
    // Stage 1-2 of the cascade: syntax and schema.
    const parsed = ActionSchema.safeParse(raw);
    if (!parsed.success) {
      const tool = (raw as { tool?: Action["tool"] })?.tool ?? "ignore";
      return this.reject(tool in ToolContracts ? tool : "ignore", `invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    const a = parsed.data;
    const me = this.org.person(tx.agent);
    if (!me) return this.reject(a.tool, "unknown agent");
    switch (a.tool) {
      case "read_state":
        return this.readState(tx, a.prefix);
      case "recall":
        return this.recall(tx, a.query);
      case "communicate":
        return this.communicate(tx, me, a);
      case "write_state":
        return this.writeState(tx, me, a);
      case "remember":
        this.stage(tx, { type: EventTypes.memoryWritten, audience: [tx.agent], payload: { agent: tx.agent, bucket: a.bucket, text: a.text, verbatim: !!a.verbatim } });
        return { tool: a.tool, ok: true, status: "applied", detail: `stored in ${a.bucket}` };
      case "request_context":
        this.stage(tx, {
          type: EventTypes.contextRequested,
          topics: keywordTopics(`${a.what} ${a.why}`, this.pack.company.topics),
          payload: { what: a.what, why: a.why },
        });
        return { tool: a.tool, ok: true, status: "applied", detail: "request logged; a colleague or the user may answer" };
      case "propose_profile_change":
        this.stage(tx, {
          type: EventTypes.profileChangeProposed,
          audience: me.reports_to ? [me.reports_to] : [],
          payload: { field: a.field, change: a.change, reason: a.reason, status: "pending_approval" },
        });
        return { tool: a.tool, ok: true, status: "pending_approval", detail: "high-risk: recorded, not applied until approved" };
      case "ignore":
        this.stage(tx, { type: EventTypes.agentIgnored, payload: { reason: a.reason } });
        return { tool: a.tool, ok: true, status: "applied", detail: "ignored" };
    }
  }

  private readState(tx: WakeTransaction, prefix: string): ToolResult {
    const snap = companySnapshot(this.getState(), prefix || undefined);
    const keys = Object.keys(snap);
    const data = Object.fromEntries(keys.slice(0, 40).map((k) => [k, snap[k]]));
    for (const k of keys) if (!tx.versions.has(k)) tx.versions.set(k, snap[k]!.version);
    return { tool: "read_state", ok: true, status: "read", detail: `${keys.length} value(s)${keys.length > 40 ? ", first 40 shown" : ""}`, data };
  }

  private async recall(tx: WakeTransaction, query: string): Promise<ToolResult> {
    const mem = this.getState().people.get(tx.agent)?.memory ?? [];
    if (mem.length === 0) return { tool: "recall", ok: true, status: "read", detail: "memory is empty", data: [] };
    const { vectors } = await this.embedder.embed([query, ...mem.map((m) => m.text)]);
    const q = vectors[0]!;
    const ranked = mem.map((m, i) => ({ m, s: dot(q, vectors[i + 1]!) })).sort((x, y) => y.s - x.s).slice(0, 5);
    return { tool: "recall", ok: true, status: "read", detail: `${ranked.length} item(s)`, data: ranked.map(({ m }) => `[${m.bucket}] ${m.text}`) };
  }

  private communicate(tx: WakeTransaction, me: Person, a: Extract<Action, { tool: "communicate" }>): ToolResult {
    const agents: string[] = [];
    const external: string[] = [];
    const unknown: string[] = [];
    for (const ref of a.to) {
      if (ref === "user" && tx.externals.has("user")) {
        external.push("user");
        continue;
      }
      const id = this.org.resolve(ref);
      if (id && id !== me.id) agents.push(id);
      else if ([...tx.externals].some((x) => x.toLowerCase() === ref.toLowerCase())) external.push(ref);
      else unknown.push(ref);
    }
    if (unknown.length) {
      return this.reject("communicate", `unknown recipient(s): ${unknown.join(", ")}. Use colleague ids from the directory or a sender you received a message from.`);
    }
    // Focused rule: nobody commits money beyond their approval limit.
    if (COMMIT_WORDS.test(a.body)) {
      const over = amountsInEur(a.body).filter((x) => x > me.role.approval_limit_eur);
      if (over.length && external.length) {
        return this.reject(
          "communicate",
          `you cannot commit ${over[0]} EUR externally: your approval limit is ${me.role.approval_limit_eur} EUR. Escalate internally first.`,
        );
      }
    }
    const ch = this.channel(a.channel);
    const rng = Rng.from(this.seed, "latency", tx.causation_seq, me.id, tx.staged.length);
    const deliver_at = Math.round(tx.now + rng.range(ch.latency_min[0], ch.latency_min[1]));
    const payload: MessagePayload = {
      from_name: me.name,
      to: [...agents, ...external.map((x) => `external:${x}`)],
      subject: a.subject,
      body: a.body,
      deliver_at,
    };
    this.stage(tx, {
      type: EventTypes.messageSent,
      channel: a.channel,
      audience: agents.length ? agents : ["@external"],
      topics: keywordTopics(`${a.subject ?? ""} ${a.body}`, this.pack.company.topics),
      payload: payload as unknown as Record<string, unknown>,
    });
    return {
      tool: "communicate",
      ok: true,
      status: "applied",
      detail: `sent via ${a.channel} to ${payload.to.join(", ")}, arrives in ${deliver_at - tx.now} min`,
    };
  }

  private writeState(tx: WakeTransaction, me: Person, a: Extract<Action, { tool: "write_state" }>): ToolResult {
    // Focused rules: scope.
    const inScope = me.state_scope.some((p) => a.path === p || a.path.startsWith(p.endsWith(".") ? p : `${p}.`));
    if (!inScope) {
      return this.reject("write_state", `path ${a.path} is outside your scope (${me.state_scope.join(", ") || "none"}). Ask the owner instead.`);
    }
    if (a.op === "inc" && typeof a.value !== "number") return this.reject("write_state", "inc needs a numeric value");
    if (/approved_eur$|budget\./.test(a.path) && typeof a.value === "number" && a.value > me.role.approval_limit_eur && me.role.approval_limit_eur > 0) {
      return this.reject("write_state", `amount ${a.value} exceeds your approval limit ${me.role.approval_limit_eur} EUR`);
    }
    // Integration check: optimistic concurrency.
    const cell = this.getState().company.get(a.path);
    const current = tx.versions.get(a.path) ?? cell?.version ?? 0;
    if (a.if_version !== undefined && a.if_version !== current) {
      this.stage(tx, { type: EventTypes.stateConflict, payload: { path: a.path, expected: a.if_version, actual: current, by: cell?.updated_by ?? null } });
      return { tool: "write_state", ok: false, status: "conflict", detail: `version conflict on ${a.path}: you saw v${a.if_version}, it is v${current} (changed by ${cell?.updated_by ?? "?"}). Re-read and decide again.` };
    }
    const patch: StatePatch = { path: a.path, op: a.op, value: a.value, if_version: a.if_version };
    const highRisk = /^(finance|budget|contracts)\./.test(a.path);
    if (highRisk && this.approvals === "in_loop") {
      this.stage(tx, { type: "approval.requested", payload: { patch, rationale: a.rationale } });
      return { tool: "write_state", ok: true, status: "pending_approval", detail: "high-risk write waits for user approval" };
    }
    tx.versions.set(a.path, current + 1);
    this.stage(tx, {
      type: EventTypes.statePatched,
      topics: keywordTopics(`${a.path} ${a.rationale}`, this.pack.company.topics),
      payload: { patch, rationale: a.rationale, new_version: current + 1 },
      meta: { verification: [{ stage: "schema", ok: true }, { stage: "scope", ok: true }, { stage: "version", ok: true }] },
    });
    return { tool: "write_state", ok: true, status: "applied", detail: `${a.path} is now v${current + 1}` };
  }
}
