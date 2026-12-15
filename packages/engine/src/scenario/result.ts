// Run result: the machine-readable outcome of a run, for people and for the
// agents that iterate on an input (an outreach email, an offer, a policy).
//
// Built from the event log alone (the single source of truth) plus the pack
// for names and roles. Every claim carries the ids of the events it rests on,
// and `signals` turn what happened into concrete "what to change" hints,
// each with its evidence. Deterministic: the same log gives the same result.

import type { UncertaintyDraw } from "../grounding/uncertainty.ts";
import type { MessagePayload, ModelCallRecord, RoutingDecidedPayload, RoutingStageRecord, SimEvent } from "../events/types.ts";
import { agentIdOf, EventTypes } from "../events/types.ts";
import type { CompanyPack, Person } from "../pack/schema.ts";
import { OrgGraph } from "../pack/org.ts";
import { truncate } from "../util/text.ts";
import { fmtSim } from "../world/clock.ts";
import { replay } from "../world/projections.ts";
import { evaluateChecks, type CheckResult } from "./report.ts";
import type { SuccessCheck } from "./manifest.ts";

export const RESULT_SCHEMA = "company-sim.result/v1";

export type Outcome = "acted" | "noted" | "ignored" | "below_threshold" | "not_reached" | "deferred" | "absent";

export interface PersonOutcome {
  id: string;
  name: string;
  role: string;
  /** Furthest the input got with this person. */
  outcome: Outcome;
  reason?: string;
  score?: number;
  threshold?: number;
  /** A slip that changed the outcome (misread, no reply, delay). */
  slip?: RoutingStageRecord["slip"];
  addressed: boolean;
  evidence: string[];
}

export interface Concern {
  category: string;
  person: string;
  quote: string;
  event_id: string;
  /** Where it was said: a message someone sent, a private thought, or a write that collided (state.conflict). */
  basis: "message" | "thought" | "state_conflict";
}

export interface Signal {
  kind:
    | "check_failed"
    | "no_reply"
    | "not_reached"
    | "below_threshold"
    | "ignored"
    | "slipped"
    | "concern"
    | "rejected_action"
    | "escalated"
    | "positive_reply"
    | "engine_blocked"
    | "evidence_quality";
  severity: "high" | "medium" | "low";
  person?: string;
  message: string;
  /** What to change in the input (or the next run) to address it. */
  suggestion: string;
  evidence: string[];
}

export interface InputResult {
  event_id: string;
  at: string;
  kind: string;
  from: string;
  /** The colleague the input was sent in as (from: "mara"), whose answers count as replies. */
  sender_agent?: string;
  title?: string;
  to: string[];
  funnel: { addressed: number; rule_passed: number; scored_above: number; glanced: number; acted: number; noted: number; ignored: number };
  people: PersonOutcome[];
  replies: Array<{ event_id: string; from: string; at: string; subject?: string; body: string }>;
  internal_messages: Array<{ event_id: string; from: string; to: string[]; at: string; subject?: string; body: string }>;
  concerns: Concern[];
  rejected_actions: Array<{ person: string; tool: string; detail?: string; event_id: string }>;
  state_changes: Array<{ path: string; value: unknown; by: string; event_id: string }>;
}

export interface RunResult {
  schema: typeof RESULT_SCHEMA;
  world: string;
  scenario: { id?: string; task?: string; seed?: string };
  source: { events: number; head_seq: number; first_event_id?: string; last_event_id?: string };
  run: {
    status: "ended" | "in_progress";
    stop_reason?: string;
    backend?: string;
    evidence_quality: "model" | "heuristics_only" | "mixed";
    sim_start?: string;
    sim_end?: string;
    wakes: number;
    blocked: number;
    model_calls: number;
    cost_usd: number;
  };
  checks: CheckResult[];
  /** Values drawn for this run because we are unsure about them (see grounding/uncertainty.ts). */
  uncertainty?: { scale: number; draws: UncertaintyDraw[] };
  inputs: InputResult[];
  signals: Signal[];
  usage: { by_purpose: Record<string, { calls: number; cost_usd: number; failed: number }>; by_agent: Record<string, { calls: number; cost_usd: number }> };
}

/**
 * Concern lexicon (English and German). `re` is matched case-insensitively,
 * `acronyms` case-sensitively (so "it" is not "IT"). A match is a pointer to
 * read, not a verdict, and only counts in a sentence that objects, asks or
 * asks for something (see concernsIn).
 */
const CONCERNS: Array<{ category: string; re: RegExp; acronyms?: RegExp; suggestion: string }> = [
  { category: "budget", re: /\b(budget|costs?|price|pricing|expensive|afford|kosten|preis|teuer|euro)\w*|€|\bEUR\b/i, suggestion: "state the price, the payback and whose budget it comes from" },
  { category: "security_privacy", re: /\b(security|secure|privacy|gdpr|dsgvo|datenschutz|sicherheit)\w*/i, acronyms: /\b(GDPR|DSGVO)\b/, suggestion: "say where data lives and how it is secured (GDPR, hosting, access)" },
  { category: "integration_it", re: /\b(integration|integrate|interface|schnittstelle|anbindung)\w*/i, acronyms: /\b(IT|API|APIs|SAP|TOS|ERP|CRM)\b/, suggestion: "spell out what IT has to do (ideally nothing) and which systems it touches" },
  { category: "proof", re: /\b(references?|case stud|proof|pilot|referenz|nachweis|beleg)\w*/i, suggestion: "add a named reference or hard numbers from a comparable customer" },
  { category: "timing", re: /\b(later|not now|next year|no time|too busy|bad timing|später|nächstes jahr|keine zeit)\w*/i, suggestion: "tie it to something urgent for them now, or ask for a later date explicitly" },
  { category: "approval", re: /\b(approv|sign[- ]off|board|freigabe|genehmig)\w*|\bwho decides\b|\bwer entscheidet\b/i, suggestion: "name who decides and make the first step small enough for one person to approve" },
  { category: "risk", re: /\b(risk|risky|failure|downtime|safety|risiko|ausfall|sicherheitsrisiko)\w*/i, suggestion: "address the operational risk: fallback, trial scope, exit" },
  { category: "competition", re: /\b(competitor|alternative|already have|already use|vendor|wettbewerb|anbieter|haben schon)\w*/i, suggestion: "say why this beats what they already use" },
];

/** A sentence that objects, doubts, asks or asks for something. Plain statements are not concerns. */
const OBJECTION = /\?|\b(but|however|worried|worry|concern|concerned|not sure|unsure|unclear|doubt|skeptic|hesitant|too (expensive|much|early|late|risky)|can't|cannot|won't|wouldn't|problem|issue|blocker|before we|only if|unless|please send|send us|show us|need to see|need|aber|jedoch|bedenken|sorge|unklar|skeptisch|zweifel|nicht sicher|zu teuer|erst wenn|nur wenn|bitte|brauche|brauchen)\b/i;
/** A match right after one of these is not a concern ("nothing to decide", "no budget issue"). */
const NEGATION = /\b(no|not|nothing|without|never|kein\w*|nicht|nichts|ohne)\W+(\w+\W+){0,2}$/i;

/** The concerns in one person's text: per sentence, per category, the sentence as the quote. */
export function concernsIn(text: string): Array<{ category: string; quote: string }> {
  const out: Array<{ category: string; quote: string }> = [];
  const sentences = text.split(/(?<=[.!?\n])\s+/).map((x) => x.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (!OBJECTION.test(sentence)) continue;
    for (const c of CONCERNS) {
      const m = c.re.exec(sentence) ?? c.acronyms?.exec(sentence);
      if (!m) continue;
      if (NEGATION.test(sentence.slice(0, m.index))) continue;
      if (out.some((x) => x.category === c.category)) continue;
      out.push({ category: c.category, quote: truncate(sentence, 200) });
    }
  }
  return out;
}

const POSITIVE = /\b(interest|interested|happy to|let's|call|meeting|termin|gern|gerne|interessant|treffen|vorstellen|ja,)\w*/i;

/**
 * Drop the parts of `text` that quote the input (a forward, a reply with the
 * original below): any run of 5+ words also found in the input. What remains
 * is the person's own words.
 */
export function ownWords(text: string, quoted: string): string {
  const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}%]/gu, "");
  const src = quoted.split(/\s+/).map(norm).filter(Boolean);
  if (src.length < 5) return text;
  const grams = new Set<string>();
  for (let i = 0; i + 5 <= src.length; i++) grams.add(src.slice(i, i + 5).join(" "));
  const words = text.split(/\s+/).filter(Boolean);
  const keys = words.map(norm);
  const drop = new Array<boolean>(words.length).fill(false);
  for (let i = 0; i + 5 <= words.length; i++) if (grams.has(keys.slice(i, i + 5).join(" "))) for (let j = i; j < i + 5; j++) drop[j] = true;
  return words.filter((_, i) => !drop[i]).join(" ");
}

const payloadOf = <T>(e: SimEvent) => e.payload as unknown as T;

export function buildResult(o: { world: string; events: SimEvent[]; pack: CompanyPack; success?: SuccessCheck[]; scenarioId?: string; task?: string }): RunResult {
  const { events, pack } = o;
  const people = new Map(pack.people.map((p) => [p.id, p]));
  const nameOf = (actor: string) => {
    const id = agentIdOf(actor as SimEvent["source"]);
    return id ? people.get(id)?.name ?? id : actor.replace(/^external:/, "");
  };
  const byId = new Map(events.map((e) => [e.id, e]));
  const org = new OrgGraph(pack);
  const started = events.find((e) => e.type === EventTypes.worldStarted);
  const ended = [...events].reverse().find((e) => e.type === EventTypes.runEnded);
  const calls = events.filter((e) => e.type === EventTypes.modelUsage).flatMap((e) => payloadOf<{ calls: ModelCallRecord[] }>(e).calls);
  const checks = o.success ? evaluateChecks(o.success, events, replay(o.world, pack, events)) : [];

  // Correlation chains: everything caused (directly or not) by an input.
  const rootOf = (e: SimEvent): string => {
    let cur: SimEvent | undefined = e;
    const seen = new Set<string>();
    while (cur?.causation_id && byId.has(cur.causation_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.causation_id);
    }
    return cur?.correlation_id && byId.has(cur.correlation_id) ? cur.correlation_id : cur?.id ?? e.id;
  };

  const inputEvents = events.filter((e) => e.type === EventTypes.inputInjected || e.type === EventTypes.userChat);
  const inputs: InputResult[] = inputEvents.map((inp) => {
    const ip = inp.payload as Record<string, unknown>;
    const external = String(ip.external_sender ?? "user");
    // Sent in under a colleague's name: answers to that colleague are the replies. Older logs
    // have no sender_agent, so resolve the name against the pack the same way the kernel does.
    const senderAgent = typeof ip.sender_agent === "string" ? ip.sender_agent : external !== "user" ? org.resolve(external) ?? undefined : undefined;
    const from = senderAgent ? people.get(senderAgent)?.name ?? senderAgent : external;
    const chain = events.filter((e) => e.id !== inp.id && (e.correlation_id === inp.id || rootOf(e) === inp.id));
    const routings = events.filter((e) => e.type === EventTypes.routingDecided && payloadOf<RoutingDecidedPayload>(e).event_id === inp.id);
    const stagesFor = (pid: string) => routings.flatMap((r) => payloadOf<RoutingDecidedPayload>(r).stages.filter((s) => s.agent === pid).map((s) => ({ s, ev: r.id })));
    const woke = chain.filter((e) => e.type === EventTypes.agentWoke);

    const outcomes: PersonOutcome[] = pack.people
      .map((p): PersonOutcome | null => {
        const st = stagesFor(p.id);
        const addressed = inp.audience.includes(p.id);
        if (!st.length && !addressed) return null;
        const ev = [...new Set(st.map((x) => x.ev))];
        const wokeHere = woke.filter((w) => w.source === `agent:${p.id}` && (payloadOf<{ triggers: string[] }>(w).triggers ?? []).includes(inp.id));
        const base = { id: p.id, name: p.name, role: p.role.title, addressed };
        if (wokeHere.length) return { ...base, outcome: "acted", reason: payloadOf<{ reason?: string }>(wokeHere[0]!).reason, evidence: [...ev, ...wokeHere.map((w) => w.id)] };
        const glance = st.find((x) => x.s.stage === "glance")?.s;
        if (glance) {
          const outcome: Outcome = glance.decision === "act" ? "acted" : glance.decision === "note" ? "noted" : "ignored";
          return { ...base, outcome, reason: glance.reason, ...(glance.slip ? { slip: glance.slip } : {}), evidence: ev };
        }
        const score = st.find((x) => x.s.stage === "score")?.s;
        const digest = st.find((x) => x.s.stage === "digest")?.s;
        if (digest?.reason?.startsWith("absent")) return { ...base, outcome: "absent", reason: digest.reason, evidence: ev };
        if (score?.reason?.includes("deferred")) return { ...base, outcome: "deferred", reason: score.reason, evidence: ev };
        if (score && !score.passed) return { ...base, outcome: "below_threshold", score: score.score, threshold: score.threshold, reason: digest ? "noted for the daily digest" : undefined, evidence: ev };
        const rule = st.find((x) => x.s.stage === "rule")?.s;
        if (rule && !rule.passed) return { ...base, outcome: "not_reached", reason: rule.reason, evidence: ev };
        return { ...base, outcome: "not_reached", reason: "no routing record", evidence: ev };
      })
      .filter((x): x is PersonOutcome => !!x);

    const stages = routings.flatMap((r) => payloadOf<RoutingDecidedPayload>(r).stages);
    const messages = chain.filter((e) => e.type === EventTypes.messageSent);
    const msg = (e: SimEvent) => {
      const m = payloadOf<MessagePayload>(e);
      return { event_id: e.id, from: nameOf(e.source), at: fmtSim(e.ts_sim), subject: m.subject, body: m.body, to: m.to };
    };
    const isReply = (e: SimEvent) =>
      payloadOf<MessagePayload>(e).to.some((t) => t.startsWith("external:")) || (!!senderAgent && e.source !== `agent:${senderAgent}` && payloadOf<MessagePayload>(e).to.includes(senderAgent));
    const replies = messages.filter(isReply).map((e) => {
      const { to: _to, ...r } = msg(e);
      return r;
    });
    const internal = messages.filter((e) => !isReply(e)).map((e) => ({ ...msg(e), to: payloadOf<MessagePayload>(e).to.map((t) => nameOf(`agent:${t}`)) }));

    // Concerns: what people other than the sender said in reply to or about this input (its causal chain),
    // sentence by sentence, plus writes that collided with someone else's.
    const concerns: Concern[] = [];
    const inputText = `${ip.title ?? ""} ${ip.body ?? ""}`;
    for (const e of chain) {
      if (senderAgent && e.source === `agent:${senderAgent}`) continue;
      if (e.type === EventTypes.stateConflict) {
        const c = e.payload as { path?: string; by?: string | null };
        const by = c.by ? ` by ${nameOf(c.by.startsWith("agent:") ? c.by : `agent:${c.by}`)}` : "";
        concerns.push({ category: "conflict", person: nameOf(e.source), quote: `${c.path ?? "a value"} was changed${by} before their write landed`, event_id: e.id, basis: "state_conflict" });
        continue;
      }
      const basis = e.type === EventTypes.messageSent ? "message" : e.type === EventTypes.agentThought ? "thought" : null;
      if (!basis) continue;
      const raw = basis === "message" ? payloadOf<MessagePayload>(e).body : String(payloadOf<{ thought?: string }>(e).thought ?? "");
      const text = raw && ownWords(raw, inputText);
      if (!text) continue;
      for (const c of concernsIn(text)) concerns.push({ ...c, person: nameOf(e.source), event_id: e.id, basis });
    }

    const rejected = woke.flatMap((w) =>
      (payloadOf<{ actions?: Array<{ tool: string; status: string; detail?: string }> }>(w).actions ?? [])
        .filter((a) => a.status === "rejected")
        .map((a) => ({ person: nameOf(w.source), tool: a.tool, detail: a.detail, event_id: w.id })),
    );
    const changes = chain
      .filter((e) => e.type === EventTypes.statePatched)
      .map((e) => {
        const p = payloadOf<{ patch?: { path: string; value: unknown } }>(e).patch;
        return { path: p?.path ?? "?", value: p?.value, by: nameOf(e.source), event_id: e.id };
      });

    return {
      event_id: inp.id,
      at: fmtSim(inp.ts_sim),
      kind: String(ip.kind ?? (inp.type === EventTypes.userChat ? "chat" : "input")),
      from,
      ...(senderAgent ? { sender_agent: senderAgent } : {}),
      title: ip.title as string | undefined,
      to: inp.audience,
      funnel: {
        addressed: inp.audience.length,
        rule_passed: stages.filter((s) => s.stage === "rule" && s.passed).length,
        scored_above: stages.filter((s) => s.stage === "score" && s.passed).length,
        glanced: stages.filter((s) => s.stage === "glance").length,
        acted: outcomes.filter((x) => x.outcome === "acted").length,
        noted: outcomes.filter((x) => x.outcome === "noted").length,
        ignored: outcomes.filter((x) => x.outcome === "ignored").length,
      },
      people: outcomes,
      replies,
      internal_messages: internal,
      concerns,
      rejected_actions: rejected,
      state_changes: changes,
    };
  });

  const signals = deriveSignals(inputs, events, people, calls, nameOf, checks, o.success ?? []);
  const by_purpose: RunResult["usage"]["by_purpose"] = {};
  const by_agent: RunResult["usage"]["by_agent"] = {};
  for (const c of calls) {
    const p = (by_purpose[c.purpose] ??= { calls: 0, cost_usd: 0, failed: 0 });
    p.calls++;
    p.cost_usd += c.cost_usd;
    if (!c.ok) p.failed++;
    if (c.agent) {
      const a = (by_agent[c.agent] ??= { calls: 0, cost_usd: 0 });
      a.calls++;
      a.cost_usd += c.cost_usd;
    }
  }
  const backends = new Set(calls.map((c) => c.backend));
  const heuristic = (b: string) => b === "offline" || b === "heuristic";
  const evidence_quality: RunResult["run"]["evidence_quality"] =
    calls.length === 0 || [...backends].every(heuristic) ? "heuristics_only" : [...backends].some(heuristic) ? "mixed" : "model";
  const sp = (started?.payload ?? {}) as Record<string, unknown>;
  const ep = (ended?.payload ?? {}) as Record<string, unknown>;
  const last = events[events.length - 1];

  return {
    schema: RESULT_SCHEMA,
    world: o.world,
    scenario: { id: o.scenarioId ?? (sp.scenario as string | undefined), task: o.task, seed: sp.seed as string | undefined },
    source: { events: events.length, head_seq: last?.seq ?? 0, first_event_id: events[0]?.id, last_event_id: last?.id },
    run: {
      status: ended ? "ended" : "in_progress",
      stop_reason: ep.stop_reason as string | undefined,
      backend: (ep.backend as string | undefined) ?? (typeof sp.models === "string" ? sp.models : undefined),
      evidence_quality,
      sim_start: started ? fmtSim(started.ts_sim) : undefined,
      sim_end: last ? fmtSim(last.ts_sim) : undefined,
      wakes: events.filter((e) => e.type === EventTypes.agentWoke).length,
      blocked: events.filter((e) => e.type === EventTypes.agentBlocked).length,
      model_calls: calls.length,
      cost_usd: Math.round(calls.reduce((a, c) => a + c.cost_usd, 0) * 1e6) / 1e6,
    },
    checks,
    ...(sp.uncertainty ? { uncertainty: sp.uncertainty as RunResult["uncertainty"] } : {}),
    inputs,
    signals,
    usage: { by_purpose, by_agent },
  };
}

function deriveSignals(
  inputs: InputResult[],
  events: SimEvent[],
  people: Map<string, Person>,
  calls: ModelCallRecord[],
  nameOf: (actor: string) => string,
  checks: CheckResult[],
  success: SuccessCheck[],
): Signal[] {
  const out: Signal[] = [];
  checks.forEach((c, i) => {
    if (c.passed) return;
    const def = success[i];
    const agent = def?.kind === "woke" ? def.agent : undefined;
    const seen = agent ? inputs.flatMap((inp) => inp.people.filter((p) => p.id === agent)) : [];
    const why = seen.map((p) => `${p.outcome}${p.reason ? ` (${p.reason})` : ""}`).join("; ");
    const p = agent ? people.get(agent) : undefined;
    out.push({
      kind: "check_failed",
      severity: "high",
      person: p?.name,
      message: `Check failed: ${c.label}.${p ? ` ${p.name} (${p.role.title}): ${why || "never involved"}.` : ""}`,
      suggestion: p
        ? `Give ${p.name} a reason to be involved: address them, or name what they own (${[...p.subscriptions.topics, ...p.subscriptions.entities].slice(0, 5).join(", ") || p.role.title}) so the people who see it pull them in.`
        : "See the per-person outcomes and signals for where it stopped.",
      evidence: seen.flatMap((x) => x.evidence),
    });
  });
  for (const inp of inputs) {
    const external = inp.from !== "user" || inp.kind !== "chat";
    if (external && inp.replies.length === 0) {
      out.push({
        kind: "no_reply",
        severity: "high",
        message: `Nobody answered ${inp.from}${inp.title ? ` ("${inp.title}")` : ""}.`,
        suggestion: "See who it reached and why they stopped (not_reached, below_threshold, ignored, slipped signals below).",
        evidence: [inp.event_id],
      });
    }
    for (const r of inp.replies) {
      if (POSITIVE.test(r.body)) out.push({ kind: "positive_reply", severity: "low", person: r.from, message: `${r.from} replied with an opening: "${truncate(r.body, 160)}"`, suggestion: "Keep what worked; vary one element at a time against this baseline.", evidence: [r.event_id] });
    }
    for (const p of inp.people) {
      const person = people.get(p.id);
      const topics = person ? [...person.subscriptions.topics, ...person.subscriptions.entities].slice(0, 6).join(", ") : "";
      if (p.outcome === "not_reached" && (p.addressed || inp.to.length === 0)) {
        out.push({ kind: "not_reached", severity: p.addressed ? "high" : "low", person: p.name, message: `${p.name} (${p.role}) never saw it: ${p.reason}.`, suggestion: p.addressed ? "Check the address; it did not reach this person." : `Address ${p.name} directly or mention what they follow (${topics || "their role"}).`, evidence: p.evidence });
      }
      if (p.outcome === "below_threshold" && (p.addressed || person)) {
        out.push({ kind: "below_threshold", severity: p.addressed ? "high" : "medium", person: p.name, message: `It reached ${p.name} (${p.role}) but scored ${p.score} against a threshold of ${p.threshold}.`, suggestion: `Make the relevance to ${p.name} explicit in the first lines: ${topics || p.role}.`, evidence: p.evidence });
      }
      if (p.outcome === "ignored") {
        out.push({ kind: "ignored", severity: p.addressed ? "high" : "medium", person: p.name, message: `${p.name} (${p.role}) looked and ignored it: "${p.reason}"`, suggestion: `Answer that objection up front, or send it to someone it does concern.`, evidence: p.evidence });
      }
      if (p.slip && (p.slip.misread || p.slip.no_reply)) {
        out.push({ kind: "slipped", severity: "medium", person: p.name, message: `${p.name} would have acted but ${p.slip.misread ? "misread it" : "never got round to it"} (seeded human noise).`, suggestion: "A short follow-up would likely land; rerun with other seeds to see how often this happens.", evidence: p.evidence });
      }
    }
    const seen = new Set<string>();
    for (const c of inp.concerns) {
      const key = `${c.category}|${c.person}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const suggestion = CONCERNS.find((x) => x.category === c.category)?.suggestion ?? "say who owns the shared value and in which order changes land";
      const how = c.basis === "thought" ? "thought" : c.basis === "state_conflict" ? "ran into" : "raised";
      out.push({ kind: "concern", severity: "medium", person: c.person, message: `${c.person} ${how} ${c.category.replace("_", "/")}: "${c.quote}"`, suggestion: `Pre-empt it: ${suggestion}.`, evidence: [c.event_id] });
    }
    for (const r of inp.rejected_actions) {
      out.push({ kind: "rejected_action", severity: "high", person: r.person, message: `${r.person} tried ${r.tool} but it was rejected: ${r.detail ?? "not allowed"}.`, suggestion: "Make the ask fit what this person may decide alone (approval limit, scope), or name who approves.", evidence: [r.event_id] });
    }
    const escalations = inp.internal_messages.filter((m) => m.from !== "user");
    if (escalations.length) {
      out.push({ kind: "escalated", severity: "low", message: `It travelled internally: ${escalations.map((m) => `${m.from} -> ${m.to.join(", ")}`).join("; ")}.`, suggestion: "The people it was passed to are the real audience; consider addressing them directly.", evidence: escalations.map((m) => m.event_id) });
    }
  }
  const blocked = events.filter((e) => e.type === EventTypes.agentBlocked);
  if (blocked.length) out.push({ kind: "engine_blocked", severity: "high", message: `${blocked.length} wake(s) failed in the engine (${[...new Set(blocked.map((b) => nameOf(b.source)))].join(", ")}); these are not behaviour.`, suggestion: "Check model errors in model.usage events, then rerun.", evidence: blocked.map((b) => b.id) });
  const failed = calls.filter((c) => !c.ok).length;
  const heuristic = calls.length === 0 || calls.every((c) => c.backend === "offline" || c.backend === "heuristic");
  if (heuristic) out.push({ kind: "evidence_quality", severity: "high", message: "Every decision came from offline heuristics, not a model.", suggestion: "Use this run to test the machinery only; rerun with a model (your key, MCP sampling or client turns) before drawing conclusions.", evidence: [] });
  else if (failed) out.push({ kind: "evidence_quality", severity: "medium", message: `${failed} model call(s) failed.`, suggestion: "See model.usage events for the errors.", evidence: events.filter((e) => e.type === EventTypes.modelUsage && payloadOf<{ calls: ModelCallRecord[] }>(e).calls.some((c) => !c.ok)).map((e) => e.id) });
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** Compare results of runs on variants of the same input: checks, reach and signals side by side. */
export function compareResults(results: RunResult[]) {
  return results.map((r) => ({
    world: r.world,
    evidence_quality: r.run.evidence_quality,
    checks_passed: `${r.checks.filter((c) => c.passed).length}/${r.checks.length}`,
    replies: r.inputs.reduce((a, i) => a + i.replies.length, 0),
    acted: r.inputs.reduce((a, i) => a + i.funnel.acted, 0),
    ignored: r.inputs.reduce((a, i) => a + i.funnel.ignored, 0),
    concerns: [...new Set(r.inputs.flatMap((i) => i.concerns.map((c) => c.category)))],
    high_signals: r.signals.filter((s) => s.severity === "high").map((s) => s.message),
    cost_usd: r.run.cost_usd,
  }));
}
