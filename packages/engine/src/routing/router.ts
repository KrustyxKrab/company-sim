// Relevance routing cascade. Each stage is cheaper than the next and filters
// for it:  digest -> rule filter -> semantic+social score -> glance (T1) -> wake.
// Only the agent's own glance decides whether a full (T2) wake happens.

import { z } from "zod";
import type { RoutingStageRecord, SimEvent } from "../events/types.ts";
import { agentIdOf, EventTypes } from "../events/types.ts";
import type { ModelGateway } from "../models/gateway.ts";
import type { Embedder } from "../models/types.ts";
import type { OrgGraph } from "../pack/org.ts";
import type { CompanyPack, Person } from "../pack/schema.ts";
import type { NoiseDials } from "../noise/dials.ts";
import { attentionBias, describeMbti } from "../noise/mbti.ts";
import { rollSlips } from "../noise/slips.ts";
import { atWork, fmtSim, hourOf, nextWorkStart } from "../world/clock.ts";
import type { WorldState } from "../world/projections.ts";
import { tie } from "../world/projections.ts";
import { foldText, truncate } from "../util/text.ts";
import { dot } from "../util/vec.ts";
import type { Digester, EventDigest } from "./digest.ts";

export interface ScoreWeights {
  semantic: number;
  tie: number;
  authority: number;
  personality: number;
  baseThreshold: number;
}

export const DEFAULT_WEIGHTS: ScoreWeights = { semantic: 0.6, tie: 0.2, authority: 0.15, personality: 1, baseThreshold: 0.32 };

export const GlanceSchema = z.object({
  decision: z.enum(["ignore", "note", "act"]),
  urgency: z.number().min(0).max(1),
  reason: z.string().max(300),
});
export type Glance = z.infer<typeof GlanceSchema>;

export interface WakeJob {
  agent: string;
  at: number;
  triggers: string[];
  urgency: number;
  reason: string;
}

export interface RouteResult {
  digest: EventDigest | null;
  stages: RoutingStageRecord[];
  wakes: WakeJob[];
  noted: string[];
  /** Agents that were off work: re-route for them at `at`. */
  deferred: Array<{ agent: string; at: number }>;
  cost_usd: number;
}

/** Event types that go through routing at all. */
export const ROUTABLE = new Set<string>([
  EventTypes.messageSent,
  EventTypes.inputInjected,
  EventTypes.feedItem,
  EventTypes.userChat,
  EventTypes.statePatched,
  EventTypes.stateConflict,
  EventTypes.profileChangeProposed,
]);

export function interestText(p: Person, s: WorldState): string {
  const decisions = (s.people.get(p.id)?.memory ?? [])
    .filter((m) => m.bucket === "DECISIONS" || m.bucket === "PROGRESS")
    .slice(-3)
    .map((m) => m.text);
  return [p.role.title, p.role.goal, ...p.role.responsibilities, ...p.subscriptions.topics, ...p.subscriptions.entities, ...decisions].join("\n");
}

/** The compressed profile card used in glances (about the size of a ct-sim routing entry). */
export function profileCard(p: Person): string {
  return [
    `${p.name}, ${p.role.title} (team ${p.team}).`,
    `Goal: ${truncate(p.role.goal, 200)}`,
    `Cares about: ${[...p.subscriptions.topics, ...p.subscriptions.entities].join(", ") || "own area"}.`,
    `Style: ${describeMbti(p.noise.mbti).join("; ")}.`,
  ].join("\n");
}

export class Router {
  private interestCache = new Map<string, { key: string; vec: number[] }>();

  constructor(
    private readonly pack: CompanyPack,
    private readonly org: OrgGraph,
    private readonly digester: Digester,
    private readonly gateway: ModelGateway,
    private readonly embedder: Embedder,
    private readonly dials: NoiseDials,
    private readonly seed: string,
    private readonly weights: ScoreWeights = DEFAULT_WEIGHTS,
  ) {}

  private async interestVector(p: Person, s: WorldState): Promise<number[]> {
    const text = interestText(p, s);
    const c = this.interestCache.get(p.id);
    if (c && c.key === text) return c.vec;
    const { vectors } = await this.embedder.embed([text]);
    const vec = vectors[0] ?? [];
    this.interestCache.set(p.id, { key: text, vec });
    return vec;
  }

  /** Stage 1, rule filter: plain code, zero tokens. */
  ruleFilter(p: Person, e: SimEvent, d: EventDigest): { pass: boolean; direct: boolean; reason: string } {
    const src = agentIdOf(e.source);
    if (src === p.id) return { pass: false, direct: false, reason: "own event" };
    if (e.audience.includes(p.id)) return { pass: true, direct: true, reason: "addressed directly" };
    if (e.audience.length > 0) {
      // Addressed to someone else: only visible to the recipients. Gossip travels via new messages.
      return { pass: false, direct: false, reason: "addressed to others" };
    }
    const scope = p.subscriptions.scope;
    if (src) {
      if (scope.includes("manager") && this.org.manager(p.id) === src) return { pass: true, direct: false, reason: "from manager" };
      if (scope.includes("reports") && this.org.manager(src) === p.id) return { pass: true, direct: false, reason: "from a report" };
      if (scope.includes("team") && this.org.sameTeam(p.id, src)) return { pass: true, direct: false, reason: "from own team" };
    }
    const topicHit = d.topics.find((t) => p.subscriptions.topics.includes(t));
    if (topicHit) return { pass: true, direct: false, reason: `topic ${topicHit}` };
    const folded = foldText(`${d.summary} ${d.entities.join(" ")} ${d.text}`);
    const entityHit = p.subscriptions.entities.find((x) => folded.includes(foldText(x)));
    if (entityHit) return { pass: true, direct: false, reason: `watches ${entityHit}` };
    if (scope.includes("company") && (e.type === EventTypes.inputInjected || e.type === EventTypes.feedItem)) {
      return { pass: true, direct: false, reason: "company-wide news" };
    }
    return { pass: false, direct: false, reason: "no subscription matched" };
  }

  threshold(p: Person, s: WorldState): number {
    const ps = s.people.get(p.id);
    const used = (ps?.wakesToday ?? 0) / p.attention_budget;
    // Busy people miss things: thresholds rise as the attention budget runs low.
    return this.weights.baseThreshold + 0.3 * Math.max(0, used - 0.5);
  }

  async score(p: Person, e: SimEvent, d: EventDigest, s: WorldState): Promise<number> {
    const w = this.weights;
    const interest = await this.interestVector(p, s);
    const src = agentIdOf(e.source);
    const sem = d.vector.length && interest.length ? dot(d.vector, interest) : 0;
    const t = src ? tie(s, p.id, src) : 0;
    const auth = src ? this.org.authority(src) : e.source === "user" ? 0.5 : 0.3;
    const tr = p.noise.traits;
    const pers = attentionBias(p.noise.mbti, tr.curiosity, tr.neuroticism);
    const learned = d.topics.reduce((acc, topic) => acc + (s.people.get(p.id)?.topicWeights[topic] ?? 0), 0);
    return w.semantic * sem + w.tie * t + w.authority * auth + w.personality * pers + learned;
  }

  async glance(p: Person, e: SimEvent, d: EventDigest, s: WorldState, direct: boolean, score: number, thr: number, ruleReason = "") {
    const ps = s.people.get(p.id);
    const focus = (ps?.memory ?? []).filter((m) => m.bucket === "PROGRESS" || m.bucket === "DECISIONS").slice(-2).map((m) => m.text);
    const from = agentIdOf(e.source);
    const fromName = from ? this.org.person(from)?.name ?? from : e.source;
    return this.gateway.complete({
      tier: "T1",
      purpose: "glance",
      agent: p.id,
      // Stable prefix per agent for prompt caching; the event goes last.
      system:
        `You are the attention filter of one employee at ${this.pack.company.name}. ` +
        `Decide like this person would, given their role and mood, whether a new event deserves their time. ` +
        `"act" = they will deal with it now; "note" = they register it and read it later; "ignore" = not their business.\n\n` +
        profileCard(p),
      user: [
        `Time: ${fmtSim(e.ts_sim)}. Mood ${ps?.daily?.mood.toFixed(2) ?? "?"}, stress ${ps?.daily?.stress.toFixed(2) ?? "?"}, already woke ${ps?.wakesToday ?? 0}/${p.attention_budget} times today.`,
        focus.length ? `Current focus: ${focus.join(" | ")}` : "",
        `Event from ${fromName}${direct ? " addressed to you directly" : ""}: ${d.summary}`,
        direct ? `Content: ${truncate(d.text, 600)}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      shape: `{"decision": "ignore|note|act", "urgency": 0.0-1.0, "reason": "one short sentence in the person's view"}`,
      schema: GlanceSchema,
      offline: () => {
        const margin = score - thr;
        // Offline stand-in: a subscribed topic above threshold is acted on; otherwise only clear margins.
        const topical = ruleReason.startsWith("topic") || ruleReason.startsWith("watches");
        const decision: Glance["decision"] = direct || (topical && margin >= 0) || margin > 0.12 ? "act" : margin > -0.05 ? "note" : "ignore";
        return {
          decision,
          urgency: Math.max(0, Math.min(1, 0.5 + margin)),
          reason: direct ? "It is addressed to me." : decision === "act" ? "This touches my area." : "Worth knowing, not urgent.",
        };
      },
      maxTokens: 120,
      seed: `${this.seed}:${p.id}:${e.seq}`,
    });
  }

  async route(e: SimEvent, s: WorldState, only?: string[]): Promise<RouteResult> {
    const result: RouteResult = { digest: null, stages: [], wakes: [], noted: [], deferred: [], cost_usd: 0 };
    if (!ROUTABLE.has(e.type)) return result;
    const d = await this.digester.digest(e);
    if (!d) return result;
    result.digest = d;
    result.cost_usd += d.cost_usd;

    const candidates: Array<{ p: Person; direct: boolean; score: number; thr: number; why: string }> = [];
    for (const p of this.org.people) {
      if (only && !only.includes(p.id)) continue;
      const rule = this.ruleFilter(p, e, d);
      result.stages.push({ agent: p.id, stage: "rule", passed: rule.pass, reason: rule.reason });
      if (!rule.pass) continue;

      const ps = s.people.get(p.id);
      if (ps?.daily?.absent) {
        result.noted.push(p.id);
        result.stages.push({ agent: p.id, stage: "digest", passed: true, reason: `absent (${ps.daily.absent})` });
        continue;
      }
      // User chat is always answered by the person chatted with, at any time.
      if (e.type === EventTypes.userChat && rule.direct) {
        result.wakes.push({ agent: p.id, at: e.ts_sim, triggers: [e.id], urgency: 1, reason: "user chat" });
        result.stages.push({ agent: p.id, stage: "wake", passed: true, reason: "user chat" });
        continue;
      }
      // Delivery time is "now" (messages arrive after their latency), not the send time.
      const now = Math.max(s.now, e.ts_sim);
      if (!atWork(p.working_hours, now)) {
        result.deferred.push({ agent: p.id, at: nextWorkStart(p.working_hours, now) });
        result.stages.push({ agent: p.id, stage: "score", passed: false, reason: `off work at ${hourOf(now).toFixed(1)}h, deferred` });
        continue;
      }
      const sc = await this.score(p, e, d, s);
      const thr = this.threshold(p, s);
      const passed = rule.direct || sc >= thr;
      result.stages.push({ agent: p.id, stage: "score", passed, score: round(sc), threshold: round(thr) });
      if (passed) candidates.push({ p, direct: rule.direct, score: sc, thr, why: rule.reason });
      else if (sc >= thr - 0.1) {
        result.noted.push(p.id); // just below threshold: delayed via digest, never lost
        result.stages.push({ agent: p.id, stage: "digest", passed: true, reason: "just below threshold" });
      }
    }

    // Stage 4: glances run in parallel (one cheap call per candidate).
    const glances = await Promise.all(candidates.map((c) => this.glance(c.p, e, d, s, c.direct, c.score, c.thr, c.why)));
    glances.forEach((g, i) => {
      const { p } = candidates[i]!;
      result.cost_usd += g.usage.cost_usd;
      let decision = g.value.decision;
      const ps = s.people.get(p.id);
      const slip = rollSlips(p, this.seed, `e${e.seq}`, this.dials, ps?.daily);
      let reason = g.value.reason;
      const fired: { misread?: boolean; no_reply?: boolean; delay_minutes?: number } = {};
      if (slip.misread && decision !== "ignore") {
        decision = decision === "act" ? "note" : "act";
        reason += " (misread)";
        fired.misread = true;
      }
      if (decision === "act" && slip.noReply) {
        decision = "note";
        reason += " (slipped: never got round to it)";
        fired.no_reply = true;
      }
      if (decision === "act" && slip.delayMinutes) fired.delay_minutes = slip.delayMinutes;
      result.stages.push({
        agent: p.id,
        stage: "glance",
        passed: decision === "act",
        decision,
        reason,
        model_decision: g.value.decision,
        urgency: g.value.urgency,
        ...(Object.keys(fired).length ? { slip: fired } : {}),
      });
      if (decision === "act") {
        const at = Math.max(s.now, e.ts_sim) + slip.delayMinutes + Math.round((1 - g.value.urgency) * 30);
        result.wakes.push({ agent: p.id, at, triggers: [e.id], urgency: g.value.urgency, reason });
      } else if (decision === "note") result.noted.push(p.id);
    });
    return result;
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;
