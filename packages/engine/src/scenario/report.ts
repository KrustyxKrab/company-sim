// Run report + Change Receipt. Deterministic: built from the event log only,
// so every claim links back to an event id. (A T3 narrative evaluator can be
// layered on top; it must cite these same event ids.)

import type { MessagePayload, RoutingDecidedPayload, SimEvent } from "../events/types.ts";
import { agentIdOf, EventTypes } from "../events/types.ts";
import type { Meter } from "../models/gateway.ts";
import type { OrgGraph } from "../pack/org.ts";
import { fmtSim } from "../world/clock.ts";
import type { RunStats } from "../world/kernel.ts";
import type { WorldState } from "../world/projections.ts";
import { truncate } from "../util/text.ts";
import type { Scenario, SuccessCheck } from "./manifest.ts";

export interface CheckResult {
  label: string;
  passed: boolean;
  evidence: string[];
}

export function evaluateChecks(checks: SuccessCheck[], events: SimEvent[], s: WorldState): CheckResult[] {
  return checks.map((c) => {
    switch (c.kind) {
      case "reply_to_sender": {
        const hits = events.filter((e) => {
          if (e.type !== EventTypes.messageSent) return false;
          const to = (e.payload as unknown as MessagePayload).to;
          return to.some((t) => t.startsWith("external:") && (!c.sender || t.toLowerCase().includes(c.sender.toLowerCase())));
        });
        return { label: c.label ?? `reply to ${c.sender ?? "external sender"}`, passed: hits.length > 0, evidence: hits.map((e) => e.id) };
      }
      case "woke": {
        const hits = events.filter((e) => e.type === EventTypes.agentWoke && e.source === `agent:${c.agent}`);
        return { label: c.label ?? `${c.agent} reacted`, passed: hits.length > 0, evidence: hits.map((e) => e.id) };
      }
      case "message_mentions": {
        const re = new RegExp(c.pattern, "i");
        const hits = events.filter((e) => e.type === EventTypes.messageSent && re.test(String((e.payload as unknown as MessagePayload).body)));
        return { label: c.label ?? `a message mentions /${c.pattern}/`, passed: hits.length > 0, evidence: hits.map((e) => e.id) };
      }
      case "state": {
        const cell = s.company.get(c.path);
        const v = cell?.value;
        const passed =
          c.op === "exists" ? v !== undefined
          : c.op === "eq" ? JSON.stringify(v) === JSON.stringify(c.value)
          : c.op === "gte" ? Number(v) >= Number(c.value)
          : c.op === "lte" ? Number(v) <= Number(c.value)
          : String(v ?? "").toLowerCase().includes(String(c.value).toLowerCase());
        return { label: c.label ?? `state ${c.path} ${c.op} ${JSON.stringify(c.value ?? "")}`, passed, evidence: cell ? [`${c.path}=v${cell.version}`] : [] };
      }
    }
  });
}

const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);

export function buildReport(scn: Scenario, events: SimEvent[], s: WorldState, org: OrgGraph, stats: RunStats, meter: Meter, offline: boolean, backend?: string): { markdown: string; checks: CheckResult[] } {
  const checks = evaluateChecks(scn.success, events, s);
  const name = (actor: string) => {
    const id = agentIdOf(actor as SimEvent["source"]);
    return id ? org.person(id)?.name ?? id : actor;
  };
  const messages = events.filter((e) => e.type === EventTypes.messageSent);
  const routing = events.filter((e) => e.type === EventTypes.routingDecided);
  const ignoredReasons: string[] = [];
  for (const r of routing) {
    const p = r.payload as unknown as RoutingDecidedPayload;
    for (const st of p.stages) if (st.stage === "glance" && st.decision !== "act") ignoredReasons.push(`${org.person(st.agent)?.name ?? st.agent} (${st.decision}): ${st.reason} [${p.event_id}]`);
  }
  const blocked = events.filter((e) => e.type === EventTypes.agentBlocked);
  const people = org.people.length;
  const wakeRatio = stats.routed ? stats.woke / (stats.routed * people) : 0;
  const glanceRatio = stats.routed ? stats.glanced / (stats.routed * people) : 0;

  const md = [
    `# Run report: ${scn.title}`,
    ``,
    `Scenario \`${scn.id}\`, seed ${scn.seed}, humanness ${scn.dials.humanness}, runtime ${scn.runtime}${offline ? ", **offline mode (heuristics, no LLM calls)**" : backend ? `, models: ${backend}` : ""}.`,
    scn.task ? `Task: ${scn.task.trim()}` : null,
    ``,
    `## Outcome`,
    checks.length ? checks.map((c) => `- ${c.passed ? "PASS" : "FAIL"}: ${c.label}${c.evidence.length ? ` (evidence: ${c.evidence.slice(0, 3).join(", ")})` : ""}`).join("\n") : "- No success criteria defined.",
    `- Stopped because: ${stats.stopReason}`,
    ``,
    `## Routing funnel`,
    `| Stage | Count | Share of agent x event pairs |`,
    `|---|---|---|`,
    `| Events routed | ${stats.routed} | |`,
    `| Passed rule filter | ${stats.rulePassed} | ${pct(stats.rulePassed, stats.routed * people)} |`,
    `| Passed score | ${stats.scorePassed} | ${pct(stats.scorePassed, stats.routed * people)} |`,
    `| Glanced (T1) | ${stats.glanced} | ${pct(stats.glanced, stats.routed * people)} |`,
    `| Woke (T2) | ${stats.woke} | ${pct(stats.woke, stats.routed * people)} |`,
    ``,
    `Targets from the design: under 10% glance, under 2% wake. This run: ${(glanceRatio * 100).toFixed(1)}% glance, ${(wakeRatio * 100).toFixed(1)}% wake (${people} people; small companies sit higher because every event is relevant to a larger share).`,
    ``,
    `## Cost`,
    `- Model calls: ${meter.calls}, tokens in/out: ${meter.tokens_in}/${meter.tokens_out}, spend: $${meter.cost_usd.toFixed(4)}`,
    ...Object.entries(meter.byPurpose).map(([k, v]) => `  - ${k}: ${v.calls} calls, $${v.cost_usd.toFixed(4)}`),
    ``,
    `## Conversation trail`,
    messages.length
      ? messages
          .map((e) => {
            const m = e.payload as unknown as MessagePayload;
            return `- **${fmtSim(e.ts_sim)}** ${name(e.source)} -> ${m.to.map((t) => (t.startsWith("external:") ? t.slice(9) : org.person(t)?.name ?? t)).join(", ")} (${e.channel}): "${truncate(m.body.replace(/\s+/g, " "), 280)}" [${e.id}]`;
          })
          .join("\n")
      : "- No messages were sent.",
    ``,
    `## Why people did not react`,
    ignoredReasons.length ? ignoredReasons.slice(0, 25).map((r) => `- ${r}`).join("\n") : "- Everyone who glanced acted.",
    ``,
    `## Change Receipt`,
    `- OBJECTIVE: ${(scn.task || scn.title).trim()}`,
    `- CHANGED: ${events.filter((e) => e.type === EventTypes.statePatched).map((e) => (e.payload as { patch: { path: string } }).patch.path).join(", ") || "no company state"}`,
    `- VERIFIED: ${checks.filter((c) => c.passed).map((c) => c.label).join("; ") || "-"}`,
    `- NOT VERIFIED: ${checks.filter((c) => !c.passed).map((c) => c.label).join("; ") || "-"}`,
    `- DECISIONS: ${events.filter((e) => e.type === EventTypes.memoryWritten && (e.payload as { bucket?: string }).bucket === "DECISIONS").length} recorded`,
    `- RISKS: ${blocked.length} blocked wake(s)${offline ? "; offline heuristics are not evidence about real behaviour" : ""}`,
    `- APPROVAL NEEDED: ${events.filter((e) => e.type === EventTypes.profileChangeProposed || e.type === "approval.requested").length} item(s)`,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
  return { markdown: md, checks };
}
