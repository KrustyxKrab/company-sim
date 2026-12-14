// Role source importer: ct-sim job description JSON -> Person YAML.
// Generated noise is seeded and keeps provenance, so a run can say
// "she refused because her profile says X, which came from source Y".

import { readFileSync } from "node:fs";
import { Rng, clamp01 } from "../util/rng.ts";
import { BIAS_NAMES, type Person } from "./schema.ts";

type Json = Record<string, any>;

const asList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" && v.trim() ? v.split(/;\s*|\.\s+(?=[A-ZÄÖÜ])/).map((s) => s.trim()).filter(Boolean) : [];

export interface ImportSpec {
  id: string;
  name: string;
  team: string;
  reports_to: string | null;
  source: string; // path to ct-sim job JSON
  sourceRel: string; // path as stored in the pack
  approval_limit_eur: number;
  topics: string[];
  entities?: string[];
  state_scope?: string[];
  tier?: Person["tier"];
  leadership?: boolean;
}

export function importCtSimJob(spec: ImportSpec, seed: string): Person {
  const job: Json = JSON.parse(readFileSync(spec.source, "utf8"));
  const fb: Json = job["Funktionsbeschreibung"] ?? {};
  const pp: Json = job["Persönliches Anforderungsprofil"] ?? {};
  const rng = Rng.from(seed, "import", spec.id);
  const lead = spec.leadership ?? /leitung|head|director|chief|manager|leiter/i.test(fb.Stellenbezeichnung ?? spec.id);

  const coordKey = Object.keys(fb).find((k) => k.startsWith("Abstimmung"));
  const persoenlich = JSON.stringify(pp).toLowerCase();
  // Role-informed priors: leadership leans E/J/T; "Innovation" in the profile leans N.
  const mbti = {
    introversion: clamp01(rng.normal(lead ? 0.38 : 0.55, 0.18)),
    intuition: clamp01(rng.normal(persoenlich.includes("innovation") ? 0.55 : 0.42, 0.18)),
    feeling: clamp01(rng.normal(/kommunikation|team|menschen|mitarbeiter/.test(persoenlich) ? 0.45 : 0.35, 0.18)),
    perceiving: clamp01(rng.normal(lead ? 0.3 : 0.4, 0.17)),
  };
  const biases = Object.fromEntries(BIAS_NAMES.map((b) => [b, Math.round(clamp01(rng.normal(0.4, 0.2)) * 100) / 100]));
  const r2 = (x: number) => Math.round(x * 100) / 100;

  return {
    id: spec.id,
    name: spec.name,
    team: spec.team,
    reports_to: spec.reports_to,
    role: {
      title: fb.Stellenbezeichnung ?? spec.id,
      source: spec.sourceRel,
      goal: asList(fb["Zielsetzung der Funktion / Stelle"]).join(" ") || spec.id,
      responsibilities: asList(fb["Regelmäßig wiederkehrende fachliche Aufgaben"]).slice(0, 8),
      allowed: asList(fb.Genehmigungsregelungen).slice(0, 5),
      not_allowed: [],
      approval_limit_eur: spec.approval_limit_eur,
      coordination: coordKey ? asList(fb[coordKey]).slice(0, 6) : [],
    },
    subscriptions: { topics: spec.topics, entities: spec.entities ?? [], scope: ["self", "manager", "reports", "team"] },
    working_hours: { start: rng.pick([7, 7.5, 8, 8.5]), end: rng.pick([16, 16.5, 17, 17.5, 18]) },
    attention_budget: lead ? 14 : 10,
    tier: spec.tier ?? "T2",
    relationships: {},
    state_scope: spec.state_scope ?? [],
    grounding: {},
    noise: {
      archetype: undefined,
      mbti: { introversion: r2(mbti.introversion), intuition: r2(mbti.intuition), feeling: r2(mbti.feeling), perceiving: r2(mbti.perceiving) },
      traits: {
        risk_appetite: r2(clamp01(rng.normal(0.45, 0.18))),
        conscientiousness: r2(clamp01(rng.normal(0.65, 0.15))),
        neuroticism: r2(clamp01(rng.normal(0.4, 0.18))),
        curiosity: r2(clamp01(rng.normal(0.5, 0.18))),
        agreeableness: r2(clamp01(rng.normal(0.5, 0.18))),
      },
      biases,
      slips: { forget: 0.05, misread: 0.04, delay: 0.25, no_reply: 0.03, off_script: 0.02 },
      voice: [],
      provenance: {
        role: `ct-sim job description ${spec.sourceRel}`,
        mbti: `sampled (seed ${seed}) with role-informed priors; replace with real MBTI results`,
        biases: `sampled (seed ${seed})`,
        traits: `sampled (seed ${seed}); replace with Big Five or interview results`,
        slips: "importer defaults, not person-specific",
      },
    },
  };
}
