// Uncertainty: what we do not know about a person varies from run to run.
//
// Every value has a confidence: from its grounding (evidence), from the
// personality compiler (test, interview, MBTI-derived, default), or medium
// for a value someone typed in without a source. Before a run, each numeric
// value is drawn around its best estimate with a spread that grows as
// confidence falls: a value from a signed policy barely moves, a role prior
// moves a lot. The draws are seeded (same seed, same draws) and logged in
// world.started, so a result can say which unknowns changed the outcome.
// The human-noise layer (mood, slips, biases firing) runs on top as before.

import type { CompanyPack, Person } from "../pack/schema.ts";
import { clamp, clamp01, Rng } from "../util/rng.ts";
import type { FieldGrounding } from "./schema.ts";

type Conf = "high" | "medium" | "low";

export interface UncertaintyDraw {
  person: string;
  field: string;
  base: number;
  value: number;
  confidence: Conf;
}

/** Standard deviation by confidence, for 0..1 values; scaled per field kind below. */
const SD: Record<Conf, number> = { high: 0.03, medium: 0.08, low: 0.18 };
/** Log-scale spread for money (approval limits). */
const LOG_SD: Record<Conf, number> = { high: 0.05, medium: 0.25, low: 0.6 };

function confidenceOf(p: Person, field: string): Conf {
  const g = (p.grounding ?? {}) as Record<string, FieldGrounding>;
  if (g[field]) return g[field]!.confidence;
  if (field.startsWith("noise.")) {
    const f = p.noise.grounding?.fields[field.slice(6)];
    if (f) return f.source === "default" || f.source === "sampled" ? "low" : f.confidence;
  }
  return "medium";
}

export interface UncertaintyOptions {
  /** Multiplies every spread; 0 turns sampling off. Default 1. */
  scale?: number;
}

/** A copy of the pack with every uncertain numeric value drawn once for this run. */
export function sampleUncertainty(pack: CompanyPack, seed: string, opts: UncertaintyOptions = {}): { pack: CompanyPack; draws: UncertaintyDraw[] } {
  const scale = opts.scale ?? 1;
  const draws: UncertaintyDraw[] = [];
  if (scale <= 0) return { pack, draws };
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const people = pack.people.map((orig) => {
    const p: Person = structuredClone(orig);
    const draw = (field: string, base: number, f: (rng: Rng, conf: Conf) => number) => {
      const conf = confidenceOf(p, field);
      const value = f(Rng.from("uncertainty", seed, p.id, field), conf);
      draws.push({ person: p.id, field, base, value, confidence: conf });
      return value;
    };
    const unit = (field: string, base: number) => draw(field, base, (rng, c) => r2(clamp01(rng.normal(base, SD[c] * scale))));
    for (const k of Object.keys(p.noise.mbti) as Array<keyof typeof p.noise.mbti>) p.noise.mbti[k] = unit(`noise.mbti.${k}`, p.noise.mbti[k]);
    for (const k of Object.keys(p.noise.traits) as Array<keyof typeof p.noise.traits>) p.noise.traits[k] = unit(`noise.traits.${k}`, p.noise.traits[k]);
    for (const [k, v] of Object.entries(p.noise.biases)) (p.noise.biases as Record<string, number>)[k] = unit(`noise.biases.${k}`, v as number);
    for (const k of Object.keys(p.noise.slips) as Array<keyof typeof p.noise.slips>) p.noise.slips[k] = unit(`noise.slips.${k}`, p.noise.slips[k]);
    for (const [k, v] of Object.entries(p.relationships)) p.relationships[k] = draw(`relationships.${k}`, v, (rng, c) => r2(clamp(rng.normal(v, SD[c] * 2 * scale), -1, 1)));
    const limit = p.role.approval_limit_eur;
    if (limit > 0) {
      p.role.approval_limit_eur = draw("role.approval_limit_eur", limit, (rng, c) => {
        const x = limit * Math.exp(rng.normal(0, LOG_SD[c] * scale));
        const step = x >= 10000 ? 1000 : 100;
        return Math.max(step, Math.round(x / step) * step);
      });
    }
    p.attention_budget = draw("attention_budget", p.attention_budget, (rng, c) => Math.max(2, Math.round(p.attention_budget * Math.exp(rng.normal(0, LOG_SD[c] * 0.5 * scale)))));
    return p;
  });
  return { pack: { ...pack, people }, draws };
}

export interface EnsembleMember {
  world: string;
  /** Outcome per input index per person. */
  outcomes: Array<Record<string, string>>;
  checks: Record<string, boolean>;
  draws: UncertaintyDraw[];
}

/**
 * Combine the results of runs that differ only in their seed: how often each
 * person reached each outcome, how often each check passed, and which drawn
 * values separate the runs where a person acted from those where they did not.
 */
export function summariseEnsemble(members: EnsembleMember[]) {
  const n = members.length;
  const inputs = Math.max(0, ...members.map((m) => m.outcomes.length));
  const perInput = Array.from({ length: inputs }, (_, i) => {
    const people = new Map<string, Record<string, number>>();
    for (const m of members) {
      for (const [person, outcome] of Object.entries(m.outcomes[i] ?? {})) {
        const counts = people.get(person) ?? {};
        counts[outcome] = (counts[outcome] ?? 0) + 1;
        people.set(person, counts);
      }
    }
    return {
      input: i,
      people: [...people].map(([person, counts]) => {
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]!;
        const acted = counts.acted ?? 0;
        return { person, outcomes: counts, most_likely: top[0], share: Math.round((top[1] / n) * 100) / 100, acted_share: Math.round((acted / n) * 100) / 100, stable: top[1] === n };
      }),
    };
  });

  // Which drawn values move with whether a person acted: compare the mean draw
  // in runs where they acted with runs where they did not, in units of the spread.
  const drivers: Array<{ input: number; person: string; field: string; when_acted: number; when_not: number; effect: number }> = [];
  for (const pi of perInput) {
    for (const p of pi.people) {
      if (p.acted_share === 0 || p.acted_share === 1) continue;
      const fields = new Set(members.flatMap((m) => m.draws.filter((d) => d.person === p.person || d.field === `relationships.${p.person}`).map((d) => `${d.person}|${d.field}`)));
      for (const key of fields) {
        const [person, field] = key.split("|") as [string, string];
        const val = (m: EnsembleMember) => m.draws.find((d) => d.person === person && d.field === field)?.value;
        const yes = members.filter((m) => m.outcomes[pi.input]?.[p.person] === "acted").map(val).filter((x): x is number => x !== undefined);
        const no = members.filter((m) => m.outcomes[pi.input]?.[p.person] !== "acted").map(val).filter((x): x is number => x !== undefined);
        if (!yes.length || !no.length) continue;
        const all = [...yes, ...no];
        const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
        const sd = Math.sqrt(mean(all.map((x) => (x - mean(all)) ** 2))) || 1e-9;
        const effect = (mean(yes) - mean(no)) / sd;
        if (Math.abs(effect) >= 0.5) drivers.push({ input: pi.input, person: p.person, field: person === p.person ? field : `${person}.${field}`, when_acted: Math.round(mean(yes) * 100) / 100, when_not: Math.round(mean(no) * 100) / 100, effect: Math.round(effect * 100) / 100 });
      }
    }
  }
  drivers.sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));

  const checkNames = [...new Set(members.flatMap((m) => Object.keys(m.checks)))];
  return {
    runs: n,
    worlds: members.map((m) => m.world),
    checks: checkNames.map((c) => ({ check: c, passed_share: Math.round((members.filter((m) => m.checks[c]).length / n) * 100) / 100 })),
    inputs: perInput,
    /** Unknowns that changed outcomes: ground these first (ingest_status lists them too). */
    drivers: drivers.slice(0, 10),
    note:
      n < 5
        ? "Fewer than 5 runs: shares are rough and drivers are hints only."
        : "Shares are over runs with the same inputs; values with low confidence were drawn anew in each run (see world.started uncertainty).",
  };
}
