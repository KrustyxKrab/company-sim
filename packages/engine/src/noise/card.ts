// The personality card: every value that shapes a person, next to what it is
// grounded on. Read from the compiled profile and its `provenance`, so it is
// exactly what the simulation uses, never a second guess.
//
// kinds, strongest grounding first:
//   interview  estimated from an interview (with quotes when given)
//   measured   a test result: Big Five, HEXACO, 16Personalities percentages, an MBTI result
//   derived    computed from another value, e.g. a trait from MBTI letters
//   given      written into the profile by hand, no source named
//   sampled    generated with a seed (synthetic, replace with real data)
//   default    nothing said: the schema's default

import { attentionBias, describeMbti, mbtiType } from "./mbti.ts";
import type { NoiseProfile, Person } from "../pack/schema.ts";

export type GroundingKind = "interview" | "measured" | "derived" | "given" | "sampled" | "default";

export interface Grounded {
  key: string;
  label: string;
  value: number;
  kind: GroundingKind;
  /** The provenance text, or what the default means. */
  source: string;
  confidence?: "high" | "medium" | "low";
  evidence?: string;
}

/**
 * The compiled grounding a noise source can carry (`noise.grounding`, written
 * by the noise compiler). When present it wins over reading `provenance`.
 */
interface GroundingField {
  value: unknown;
  source: string;
  confidence?: "high" | "medium" | "low";
  why: string;
  evidence?: string;
}
interface GroundingShape {
  basis?: string;
  summary?: string;
  fields?: Record<string, GroundingField>;
}

const FROM_SOURCE: Record<string, GroundingKind> = {
  interview: "interview",
  big_five: "measured",
  hexaco: "measured",
  mbti: "derived",
  profile: "given",
  given: "given",
  sampled: "sampled",
  default: "default",
};

export interface PersonalityCard {
  type: string;
  archetype?: string;
  /** One line: what this person's personality rests on overall. */
  grounding: string;
  counts: Record<GroundingKind, number>;
  axes: Array<Grounded & { lo: string; hi: string; reads: string }>;
  traits: Grounded[];
  biases: Grounded[];
  slips: Grounded[];
  voice: { lines: string[]; kind: GroundingKind; source: string };
  private_goal?: { text: string; kind: GroundingKind; source: string };
  /** Interview quotes behind specific fields. */
  evidence: Array<{ field: string; quote: string }>;
  /** Where these values act in the simulation. */
  effects: Array<{ where: string; how: string }>;
  /** The personality lines of the system prompt, verbatim. */
  prompt: string;
}

const TRAIT_DEFAULTS: Record<string, number> = { risk_appetite: 0.5, conscientiousness: 0.6, neuroticism: 0.4, curiosity: 0.5, agreeableness: 0.5 };
const SLIP_DEFAULTS: Record<string, number> = { forget: 0.05, misread: 0.04, delay: 0.2, no_reply: 0.03, off_script: 0.02 };

const AXES = [
  { key: "introversion", label: "E – I", lo: "extravert", hi: "introvert" },
  { key: "intuition", label: "S – N", lo: "sensing", hi: "intuition" },
  { key: "feeling", label: "T – F", lo: "thinking", hi: "feeling" },
  { key: "perceiving", label: "J – P", lo: "judging", hi: "perceiving" },
] as const;

export function kindOf(source: string | undefined): GroundingKind {
  if (!source) return "given";
  const s = source.toLowerCase();
  // placeholders first: "hand-written example phrases; replace with interview quotes" is not an interview
  if (/hand-written|handwritten|example|placeholder|replace with/.test(s)) return /sampled|seed/.test(s) ? "sampled" : "given";
  if (s.includes("interview")) return "interview";
  if (/sampled|seed|generated|synthetic/.test(s)) return "sampled";
  if (/derived|from mbti|mbti identity|letters|hint/.test(s)) return "derived";
  if (/big five|ocean|hexaco|16personalities|test|result|percent|score|assessment/.test(s)) return "measured";
  return "given";
}

/** The personality section of the system prompt. coreBlock uses this, so the card shows what the model reads. */
export function personaLines(noise: NoiseProfile): string[] {
  return [
    `## Personality (${mbtiType(noise.mbti)})\n${describeMbti(noise.mbti).join("; ")}. Risk appetite ${noise.traits.risk_appetite.toFixed(1)}, conscientiousness ${noise.traits.conscientiousness.toFixed(1)}.`,
    noise.voice.length ? `Phrases you actually use: ${noise.voice.map((v) => `"${v}"`).join(", ")}` : "",
    noise.private_goal ? `Private goal (never say it outright): ${noise.private_goal}` : "",
  ].filter(Boolean);
}

export function personalityCard(p: Person): PersonalityCard {
  const n = p.noise;
  const prov = n.provenance ?? {};
  const look = (key: string, group: string) => prov[key] ?? prov[group] ?? (prov.profile && !key.startsWith("mbti") ? prov.profile : undefined);
  const counts: Record<GroundingKind, number> = { interview: 0, measured: 0, derived: 0, given: 0, sampled: 0, default: 0 };
  const compiled = (n as NoiseProfile & { grounding?: GroundingShape }).grounding;
  const grounded = (key: string, group: string, label: string, value: number, dflt?: number): Grounded => {
    const f = compiled?.fields?.[key];
    if (f) {
      // an MBTI axis that comes from MBTI is the measurement itself, not a derivation
      const kind: GroundingKind = key.startsWith("mbti.") && f.source === "mbti" ? "measured" : FROM_SOURCE[f.source] ?? "given";
      counts[kind]++;
      return { key, label, value, kind, source: f.why, confidence: f.confidence, evidence: f.evidence };
    }
    const src = look(key, group);
    const kind: GroundingKind = src ? kindOf(src) : dflt !== undefined && Math.abs(value - dflt) < 1e-9 ? "default" : "given";
    counts[kind]++;
    return {
      key,
      label,
      value,
      kind,
      source: src ?? (kind === "default" ? "not specified: the schema default" : "written into the profile, no source named"),
    };
  };

  const mbtiSrc = prov.mbti ?? (prov.profile ? prov.profile : undefined);
  const axes = AXES.map((a) => {
    const g = grounded(`mbti.${a.key}`, "mbti", a.label, n.mbti[a.key]);
    if (!compiled?.fields?.[`mbti.${a.key}`] && !prov[`mbti.${a.key}`] && !mbtiSrc) {
      // an MBTI object with no provenance is a result someone entered
      counts[g.kind]--;
      g.kind = "measured";
      g.source = "MBTI result given in the profile";
      counts.measured++;
    }
    return { ...g, lo: a.lo, hi: a.hi, reads: describeMbti(n.mbti)[AXES.indexOf(a)]! };
  });
  const traits = Object.entries(n.traits).map(([k, v]) => grounded(`traits.${k}`, "traits", k.replace(/_/g, " "), v, TRAIT_DEFAULTS[k]));
  const biases = Object.entries(n.biases).map(([k, v]) => grounded(`biases.${k}`, "biases", k.replace(/_/g, " "), v));
  const slips = Object.entries(n.slips).map(([k, v]) => grounded(`slips.${k}`, "slips", k.replace(/_/g, " "), v, SLIP_DEFAULTS[k]));
  const voiceSrc = compiled?.fields?.voice?.why ?? prov.voice;
  const goalSrc = compiled?.fields?.private_goal?.why ?? prov.private_goal;
  const evidence = [
    ...Object.entries(prov)
      .filter(([k]) => k.startsWith("evidence."))
      .map(([k, quote]) => ({ field: k.slice(9), quote })),
    ...Object.entries(compiled?.fields ?? {})
      .filter(([k, f]) => f.evidence && !prov[`evidence.${k}`])
      .map(([k, f]) => ({ field: k, quote: f.evidence! })),
  ];

  const strong = counts.interview + counts.measured;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const mbtiOnly = counts.interview === 0 && axes.every((a) => a.kind === "measured") && traits.every((t) => t.kind !== "measured" && t.kind !== "interview");
  const grounding = compiled?.summary
    ? compiled.summary
    : counts.interview
    ? `Interview-grounded: ${strong} of ${total} values from an interview or test`
    : mbtiOnly
      ? `MBTI only: the four axes are a result; ${counts.derived} values derived from them, ${counts.default} left at defaults`
      : counts.measured > 4
        ? `Test-grounded: ${counts.measured} of ${total} values from test results`
        : counts.sampled
          ? `Synthetic: ${counts.sampled} values sampled with a seed; replace with real data`
          : `Hand-written: ${counts.given} values set by hand, ${counts.default} left at defaults`;

  const att = attentionBias(n.mbti, n.traits.curiosity, n.traits.neuroticism);
  const effects = [
    { where: "Prompt", how: "The personality lines below go into every model call as part of who they are." },
    { where: "Attention", how: `Adds ${Math.abs(att) < 0.005 ? "0.00" : `${att > 0 ? "+" : ""}${att.toFixed(2)}`} to how relevant events feel (curiosity, neuroticism, intuition), so they notice ${att > 0.02 ? "more" : att < -0.02 ? "less" : "about as much as anyone"}.` },
    { where: "Biases", how: biases.length ? `Triggered by matching situations: ${biases.map((b) => `${b.label} ${b.value.toFixed(2)}`).join(", ")}.` : "None set." },
    { where: "Slips", how: `Per wake: forgets ${pct(n.slips.forget)}, misreads ${pct(n.slips.misread)}, never replies ${pct(n.slips.no_reply)}, goes off script ${pct(n.slips.off_script)}.` },
    { where: "Daily state", how: `Mood, energy and stress walk each day; neuroticism ${n.traits.neuroticism.toFixed(2)} sets how far stress swings.` },
  ];

  return {
    type: mbtiType(n.mbti),
    archetype: n.archetype,
    grounding,
    counts,
    axes,
    traits,
    biases,
    slips,
    voice: { lines: n.voice, kind: voiceSrc ? kindOf(voiceSrc) : n.voice.length ? "given" : "default", source: voiceSrc ?? (n.voice.length ? "written into the profile" : "none") },
    private_goal: n.private_goal ? { text: n.private_goal, kind: goalSrc ? kindOf(goalSrc) : "given", source: goalSrc ?? "written into the profile" } : undefined,
    evidence,
    effects,
    prompt: personaLines(n).join("\n"),
  };
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
