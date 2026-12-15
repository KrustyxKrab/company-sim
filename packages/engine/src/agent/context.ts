// Context builder: rebuilds an agent's context window on every wake from the
// memory tiers (the session log is never the context window):
//   Always-On core | today card (noise) | Context Map | recalled memory |
//   compacted session | digest | new triggers.

import type { MessagePayload, SimEvent } from "../events/types.ts";
import { EventTypes, senderOf } from "../events/types.ts";
import type { Embedder } from "../models/types.ts";
import type { OrgGraph } from "../pack/org.ts";
import type { CompanyPack, Person } from "../pack/schema.ts";
import { activeBiases } from "../noise/biases.ts";
import type { NoiseDials } from "../noise/dials.ts";
import { describeMbti, mbtiType } from "../noise/mbti.ts";
import { personaLines } from "../noise/card.ts";
import { rollSlips } from "../noise/slips.ts";
import { todayCard } from "../noise/today-card.ts";
import { eventText } from "../routing/digest.ts";
import type { EventDigest } from "../routing/digest.ts";
import { fmtSim, hourOf } from "../world/clock.ts";
import type { WorldState } from "../world/projections.ts";
import { tie } from "../world/projections.ts";
import { truncate } from "../util/text.ts";
import { dot } from "../util/vec.ts";
import type { TriggerView, WakeInput } from "./brain.ts";

export function coreBlock(pack: CompanyPack, org: OrgGraph, p: Person): string {
  const c = pack.company;
  const manager = p.reports_to ? org.person(p.reports_to) : undefined;
  const directory = org.people
    .filter((x) => x.id !== p.id)
    .map((x) => `- ${x.id}: ${x.name}, ${x.role.title}`)
    .join("\n");
  const persona = pack.skills["persona"] ?? "";
  return [
    `You are ${p.name}, ${p.role.title} at ${c.name}. You are a real employee in a simulation, not an assistant. Stay in character.`,
    `## Company\n${c.summary}\nMission: ${c.identity.mission}\nCulture: ${c.identity.culture.join("; ")}`,
    pack.instructions ? `## Day-to-day instructions\n${truncate(pack.instructions, 2500)}` : "",
    `## Your role\nGoal: ${p.role.goal}\nResponsibilities:\n${p.role.responsibilities.map((r) => `- ${r}`).join("\n")}`,
    `Allowed: ${p.role.allowed.join("; ") || "-"}\nNot allowed: ${p.role.not_allowed.join("; ") || "-"}\nYou may commit at most ${p.role.approval_limit_eur} EUR on your own.`,
    `You report to: ${manager ? `${manager.name} (${manager.id})` : "nobody (top of the company)"}. Works closely with: ${p.role.coordination.join(", ") || "-"}`,
    ...personaLines(p.noise),
    persona ? `## How to speak\n${persona}` : "",
    `## Colleagues (use these ids as recipients)\n${directory}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function triggerView(e: SimEvent, org: OrgGraph, d?: EventDigest): TriggerView {
  // A colleague's message sent in from outside (from: "mara") reads as coming from that colleague.
  const id = senderOf(e);
  const msg = e.type === EventTypes.messageSent ? (e.payload as unknown as MessagePayload) : undefined;
  const ext = (e.payload as { external_sender?: string }).external_sender;
  const fromName = id ? org.person(id)?.name ?? id : ext ?? (e.source === "user" ? "user" : e.source);
  return {
    id: e.id,
    type: e.type,
    from: id ? `agent:${id}` : ext ? `external:${ext}` : e.source,
    fromName,
    channel: e.channel,
    subject: msg?.subject ?? (e.payload as { title?: string }).title,
    body: truncate(eventText(e) ?? "", 3000),
    summary: d?.summary ?? truncate(eventText(e) ?? "", 200),
  };
}

export interface ContextDeps {
  pack: CompanyPack;
  org: OrgGraph;
  embedder: Embedder;
  dials: NoiseDials;
  seed: string;
}

export async function buildWakeInput(
  deps: ContextDeps,
  s: WorldState,
  p: Person,
  triggers: SimEvent[],
  digests: Map<string, EventDigest>,
  now: number,
  maxSteps: number,
): Promise<{ input: WakeInput; offScript: boolean; noise: { biases: string[]; forgot: boolean } }> {
  const { pack, org, embedder, dials, seed } = deps;
  const ps = s.people.get(p.id);
  const views = triggers.map((e) => triggerView(e, org, digests.get(e.id)));
  const situationText = views.map((v) => `${v.subject ?? ""} ${v.body}`).join("\n");

  // Noise -> today card.
  const slip = rollSlips(p, seed, `wake:${triggers.map((t) => t.seq).join(",")}`, dials, ps?.daily);
  const grudges = org.people
    .map((o) => ({ name: o.name, tie: tie(s, p.id, o.id) }))
    .filter((g) => g.tie < -0.3)
    .sort((a, b) => a.tie - b.tie);
  const biases = activeBiases(p, situationText, dials);
  const card = todayCard(
    p,
    ps?.daily ?? { mood: 0.55, energy: 0.6, stress: 0.3 },
    { hour: hourOf(now), unread: ps?.unread.length ?? 0, wakesToday: ps?.wakesToday ?? 0, grudges },
    biases,
    slip.offScript,
  );

  // Memory tiers: verbatim always, plus the most relevant items, plus latest progress.
  // Forget slip: drop one recalled item, as people do.
  const mem = ps?.memory ?? [];
  const verbatim = mem.filter((m) => m.verbatim);
  let relevant: typeof mem = [];
  if (mem.length) {
    const { vectors } = await embedder.embed([situationText || p.role.goal, ...mem.map((m) => m.text)]);
    relevant = mem
      .map((m, i) => ({ m, s: dot(vectors[0]!, vectors[i + 1]!) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 6)
      .map((x) => x.m);
    if (slip.forget && relevant.length > 1) relevant = relevant.slice(0, -1);
  }
  const progress = mem.filter((m) => m.bucket === "PROGRESS").slice(-3);
  const memLines = [...new Set([...verbatim, ...relevant, ...progress])].map((m) => `- [${m.bucket}${m.verbatim ? ", verbatim" : ""}] ${m.text}`);

  // Session compaction: last own actions verbatim-ish, older ones as one-liners.
  const own = [...s.events.values()]
    .filter((e) => e.source === `agent:${p.id}` && (e.type === EventTypes.messageSent || e.type === EventTypes.statePatched || e.type === EventTypes.agentThought))
    .slice(-8);
  const session = own
    .map((e, i) => {
      const t = fmtSim(e.ts_sim);
      if (e.type === EventTypes.messageSent) {
        const m = e.payload as unknown as MessagePayload;
        return `- ${t} you wrote to ${m.to.join(", ")}: ${truncate(m.body, i >= own.length - 3 ? 400 : 100)}`;
      }
      if (e.type === EventTypes.agentThought) return `- ${t} you thought: ${truncate(String((e.payload as { thought?: string }).thought ?? ""), 160)}`;
      return `- ${t} you changed ${(e.payload as { patch?: { path?: string } }).patch?.path}`;
    })
    .join("\n");

  const digest = (ps?.digest ?? []).slice(-8).map((id) => digests.get(id)?.summary ?? "").filter(Boolean);
  const stateKeys = [...s.company.keys()];
  const groups = [...new Set(stateKeys.map((k) => k.split(".")[0]))];
  const contextMap = [
    `Company state (read_state with a prefix): ${groups.join(", ")}. You may write: ${p.state_scope.join(", ") || "nothing"}.`,
    `Memory: ${mem.length} item(s) (recall to search).`,
    Object.keys(pack.sops).length ? `SOPs: ${Object.keys(pack.sops).join(", ")} (ask via request_context).` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    offScript: slip.offScript,
    noise: { biases: biases.map((b) => b.name), forgot: !!(slip.forget && mem.length > 1) },
    input: {
      agentId: p.id,
      seed,
      now: fmtSim(now),
      core: coreBlock(pack, org, p),
      todayCard: card,
      contextMap,
      memory: memLines.join("\n"),
      session,
      digest,
      triggers: views,
      language: languageName(pack.company.language),
      maxSteps,
    },
  };
}

const LANGUAGES: Record<string, string> = { en: "English", de: "German", fr: "French", es: "Spanish", it: "Italian", nl: "Dutch", pl: "Polish", pt: "Portuguese" };

/** The company language as a name the model and the offline phrases understand ("en" -> "English"). */
export function languageName(code: string | undefined): string {
  const c = (code ?? "en").trim();
  return LANGUAGES[c.toLowerCase().slice(0, 2)] && c.length <= 5 ? LANGUAGES[c.toLowerCase().slice(0, 2)]! : c || "English";
}
