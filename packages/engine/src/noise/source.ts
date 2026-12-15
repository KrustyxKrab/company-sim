// Bring-your-own human noise.
//
// A NoiseSource is what a user supplies: real personality-test results,
// interview findings, or a hand-written profile. It is a superset of
// NoiseProfile, so every existing profile is already a valid source and
// compiles to itself. Extra inputs (Big Five, HEXACO, an MBTI letter type,
// 16Personalities-style percentages, interview estimates) are normalised to
// 0..1 and folded into the profile. Every derived field records where it came
// from in `provenance`, so a run can still explain why someone behaved as
// they did.
//
// Precedence, highest first:
//   explicit profile fields (mbti object, traits, biases, slips, voice, ...)
//   > interview estimates > Big Five > HEXACO > MBTI-derived hints > defaults
// A source can also extend a named library profile with `profile: <id>`; the
// library profile is compiled first and the source's fields override it.

import { z } from "zod";
import { clamp01 } from "../util/rng.ts";
import { BIAS_NAMES, GROUNDING_SOURCES, MbtiSchema, NoiseProfileSchema, type Mbti, type NoiseGrounding, type NoiseProfile } from "../pack/schema.ts";
import { mbtiType } from "./mbti.ts";

const Unit = z.number().min(0).max(1);
const TRAIT_NAMES = ["risk_appetite", "conscientiousness", "neuroticism", "curiosity", "agreeableness"] as const;
const SLIP_NAMES = ["forget", "misread", "delay", "no_reply", "off_script"] as const;

/** The raw range a test reports on, e.g. [1, 5] for Likert means or [0, 100] for percentiles. Default [0, 1]. */
const RangeSchema = z
  .tuple([z.number(), z.number()])
  .refine(([lo, hi]) => hi > lo, "range must be [min, max] with max > min")
  .default([0, 1]);

const scaled = <S extends z.ZodRawShape>(shape: S, required: Array<keyof S>) =>
  z
    .object({ ...shape, range: RangeSchema, source: z.string().optional() })
    .superRefine((v, ctx) => {
      const [lo, hi] = (v as { range: [number, number] }).range;
      for (const k of Object.keys(shape)) {
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined) {
          if (required.includes(k as keyof S)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "required" });
          continue;
        }
        if (typeof x === "number" && (x < lo || x > hi)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: `${x} is outside range [${lo}, ${hi}]` });
        }
      }
    });

/** Big Five / OCEAN domain scores. */
export const BigFiveSchema = scaled(
  {
    openness: z.number(),
    conscientiousness: z.number(),
    extraversion: z.number(),
    agreeableness: z.number(),
    neuroticism: z.number(),
  },
  ["openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism"],
);

/** HEXACO domain scores. */
export const HexacoSchema = scaled(
  {
    honesty_humility: z.number(),
    emotionality: z.number(),
    extraversion: z.number(),
    agreeableness: z.number(),
    conscientiousness: z.number(),
    openness: z.number(),
  },
  ["honesty_humility", "emotionality", "extraversion", "agreeableness", "conscientiousness", "openness"],
);

/**
 * MBTI in any common form:
 * - continuous preference strengths (the stored form): { introversion: 0.71, ... }
 * - a letter type, optionally with the 16Personalities identity: "INTJ", "ENFP-T"
 * - test percentages toward the named pole: { introversion: 71, intuition: 38, ..., range: [0, 100] }
 */
export const MbtiInputSchema = z.union([
  z
    .string()
    .transform((s) => s.trim().toUpperCase())
    .pipe(z.string().regex(/^[EI][SN][TF][JP](-[AT])?$/, "expected a type like INTJ or ENFP-T")),
  MbtiSchema.strict(),
  scaled(
    { introversion: z.number(), intuition: z.number(), feeling: z.number(), perceiving: z.number() },
    ["introversion", "intuition", "feeling", "perceiving"],
  ),
]);

/** Trait and bias estimates coded from an interview transcript, with evidence. */
export const InterviewSchema = z.object({
  /** Where the interview came from, e.g. "interview 2026-11-03, consented". */
  source: z.string(),
  traits: z.object(Object.fromEntries(TRAIT_NAMES.map((t) => [t, Unit.optional()])) as Record<(typeof TRAIT_NAMES)[number], z.ZodOptional<typeof Unit>>).strict().default({}),
  biases: z.record(z.enum(BIAS_NAMES), Unit).default({}),
  slips: z.object(Object.fromEntries(SLIP_NAMES.map((t) => [t, Unit.optional()])) as Record<(typeof SLIP_NAMES)[number], z.ZodOptional<typeof Unit>>).strict().default({}),
  /** Real phrases; they go into the Verbatim memory tier as `voice`. */
  quotes: z.array(z.string()).default([]),
  private_goal: z.string().optional(),
  /** Supporting quote per estimated field, e.g. { "traits.risk_appetite": "I never sign on a Friday." }. */
  evidence: z.record(z.string()).default({}),
});

export const NoiseSourceSchema = z
  .object({
    /** Extend a named profile from the noise library (pack `noise/` folder or extra library folders). */
    profile: z.string().optional().describe("Id of a saved noise profile to extend; fields given here override it"),
    archetype: z.string().optional(),
    mbti: MbtiInputSchema.optional().describe('MBTI: letter type ("INTJ", "ENFP-T"), four 0..1 preference strengths, or test scores with range, e.g. { introversion: 71, ..., range: [0, 100] }'),
    big_five: BigFiveSchema.optional().describe("Big Five / OCEAN domain scores on the given range (default [0, 1]); MBTI is derived from it if none is given"),
    hexaco: HexacoSchema.optional().describe("HEXACO domain scores on the given range (default [0, 1])"),
    interview: InterviewSchema.optional().describe("Trait, bias and slip estimates coded from an interview, with real quotes and evidence"),
    traits: z.object(Object.fromEntries(TRAIT_NAMES.map((t) => [t, Unit.optional()])) as Record<(typeof TRAIT_NAMES)[number], z.ZodOptional<typeof Unit>>).strict().optional(),
    biases: z.record(z.enum(BIAS_NAMES), Unit).optional(),
    slips: z.object(Object.fromEntries(SLIP_NAMES.map((t) => [t, Unit.optional()])) as Record<(typeof SLIP_NAMES)[number], z.ZodOptional<typeof Unit>>).strict().optional(),
    voice: z.array(z.string()).optional(),
    private_goal: z.string().optional(),
    provenance: z.record(z.string()).optional(),
    /** Ignored on input (recomputed), so a compiled profile can be written back as a source. */
    grounding: z.unknown().optional(),
  })
  .strict();
export type NoiseSource = z.input<typeof NoiseSourceSchema>;
type ParsedSource = z.output<typeof NoiseSourceSchema>;

/** Named noise profiles a source can extend with `profile: <id>`. */
export type NoiseLibrary = ReadonlyMap<string, NoiseSource>;

export class NoiseSourceError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join("; "));
  }
}

const r2 = (x: number) => Math.round(clamp01(x) * 100) / 100;
const norm = (x: number, [lo, hi]: readonly [number, number]) => clamp01((x - lo) / (hi - lo));

function mbtiFrom(input: NonNullable<ParsedSource["mbti"]>): { mbti: Mbti; identity?: "A" | "T"; how: string } {
  if (typeof input === "string") {
    // A bare letter type says which side, not how strongly: 0.75 / 0.25 is a
    // moderate preference, so these people still vary more than clear types.
    const [t, identity] = input.split("-") as [string, "A" | "T" | undefined];
    const side = (c: string, hi: string) => (c === hi ? 0.75 : 0.25);
    return {
      mbti: { introversion: side(t[0]!, "I"), intuition: side(t[1]!, "N"), feeling: side(t[2]!, "F"), perceiving: side(t[3]!, "P") },
      identity,
      how: `letter type ${input} (moderate strength 0.75/0.25 per letter)`,
    };
  }
  if ("range" in input) {
    const range = input.range;
    const m = { introversion: norm(input.introversion, range), intuition: norm(input.intuition, range), feeling: norm(input.feeling, range), perceiving: norm(input.perceiving, range) };
    return { mbti: { introversion: r2(m.introversion), intuition: r2(m.intuition), feeling: r2(m.feeling), perceiving: r2(m.perceiving) }, how: `test scores on [${range.join(", ")}]${input.source ? ` from ${input.source}` : ""}` };
  }
  return { mbti: input, how: "given" };
}

type Source = (typeof GROUNDING_SOURCES)[number];
type Confidence = "high" | "medium" | "low";
interface Origin {
  source: Source;
  confidence: Confidence;
  why: string;
  evidence?: string;
}

/** Higher wins. A library profile's fields keep their own origin and rank. */
const RANK: Record<Source, number> = { default: 0, sampled: 1, mbti: 1, hexaco: 2, big_five: 3, profile: 3, interview: 4, given: 5 };

const DEFAULT_TRAITS = { risk_appetite: 0.5, conscientiousness: 0.6, neuroticism: 0.4, curiosity: 0.5, agreeableness: 0.5 } as const;
const DEFAULT_SLIPS = { forget: 0.05, misread: 0.04, delay: 0.2, no_reply: 0.03, off_script: 0.02 } as const;

/**
 * Traits, slips and one bias implied by MBTI alone, so a single MBTI result
 * gives a complete profile. Based on the published MBTI/Big Five
 * correlations (McCrae & Costa 1989: S-N ~ openness, T-F ~ agreeableness,
 * J-P ~ conscientiousness, E-I ~ extraversion); neuroticism has no MBTI
 * counterpart and stays at its default unless the -A/-T identity is given.
 * Pulls are deliberately damped toward the middle: MBTI explains only part of
 * these traits, so confidence is low.
 */
function fromMbti(m: Mbti) {
  return {
    traits: {
      curiosity: 0.5 + 0.6 * (m.intuition - 0.5),
      conscientiousness: 0.6 + 0.5 * (0.5 - m.perceiving),
      agreeableness: 0.5 + 0.4 * (m.feeling - 0.5),
      risk_appetite: 0.5 + 0.25 * (m.intuition - 0.5) + 0.2 * (0.5 - m.introversion) + 0.15 * (m.perceiving - 0.5),
    },
    slips: {
      delay: 0.2 + 0.2 * (m.perceiving - 0.5),
      forget: 0.05 + 0.04 * (m.perceiving - 0.5),
    },
    biases: {
      // Sensing + judging: prefers proven ways.
      status_quo: 0.35 + 0.25 * (0.5 - m.intuition) + 0.15 * (0.5 - m.perceiving),
    },
    why: {
      "traits.curiosity": "N (intuition) correlates with openness",
      "traits.conscientiousness": "J (judging) correlates with conscientiousness",
      "traits.agreeableness": "F (feeling) correlates with agreeableness",
      "traits.risk_appetite": "N, E and P each lean toward trying new things",
      "slips.delay": "P (perceiving) tends to postpone",
      "slips.forget": "P (perceiving) tends to drop loose ends",
      "biases.status_quo": "S and J prefer proven ways",
    } as Record<string, string>,
  };
}

/** Parse "sampled (seed x) ..." style provenance strings of generated profiles. */
const isSampled = (prov: Record<string, string> | undefined, key: string) => /sampled/i.test(prov?.[key] ?? prov?.[key.split(".")[0]!] ?? "");

/**
 * Compile a user-supplied noise source to a validated NoiseProfile.
 * Throws NoiseSourceError listing every problem.
 */
export function compileNoise(raw: unknown, library: NoiseLibrary = new Map(), seen: string[] = []): NoiseProfile {
  const parsed = NoiseSourceSchema.safeParse(raw);
  if (!parsed.success) throw new NoiseSourceError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  const src = parsed.data;

  let base: NoiseProfile | undefined;
  if (src.profile) {
    if (seen.includes(src.profile)) throw new NoiseSourceError([`profile cycle: ${[...seen, src.profile].join(" -> ")}`]);
    const lib = library.get(src.profile);
    if (!lib) throw new NoiseSourceError([`profile: unknown noise profile "${src.profile}"${library.size ? ` (known: ${[...library.keys()].sort().join(", ")})` : ""}`]);
    try {
      base = compileNoise(lib, library, [...seen, src.profile]);
    } catch (err) {
      if (err instanceof NoiseSourceError) throw new NoiseSourceError(err.problems.map((p) => `profile ${src.profile}: ${p}`));
      throw err;
    }
  }

  // Every value with where it came from. A value is only replaced by a source of equal or higher rank.
  const values = new Map<string, number | string | string[]>();
  const origin = new Map<string, Origin>();
  const prov: Record<string, string> = { ...(base?.provenance ?? {}) };
  const set = (key: string, value: number | string | string[], o: Origin, provText?: string) => {
    const cur = origin.get(key);
    if (cur && RANK[cur.source] > RANK[o.source]) return;
    values.set(key, typeof value === "number" ? r2(value) : value);
    origin.set(key, o);
    if (provText !== undefined) prov[key] = provText;
    else delete prov[key];
  };
  const sources: NoiseGrounding["sources"] = [];

  if (base) {
    sources.push({ kind: "profile", label: `library profile ${src.profile}` });
    prov.profile = `library profile ${src.profile}`;
    const g = base.grounding?.fields ?? {};
    const flat: Record<string, number | string | string[] | undefined> = {
      ...Object.fromEntries(Object.entries(base.mbti).map(([k, v]) => [`mbti.${k}`, v])),
      ...Object.fromEntries(Object.entries(base.traits).map(([k, v]) => [`traits.${k}`, v])),
      ...Object.fromEntries(Object.entries(base.biases).map(([k, v]) => [`biases.${k}`, v])),
      ...Object.fromEntries(Object.entries(base.slips).map(([k, v]) => [`slips.${k}`, v])),
      voice: base.voice.length ? base.voice : undefined,
      private_goal: base.private_goal,
    };
    for (const [k, v] of Object.entries(flat)) {
      if (v === undefined) continue;
      const o = g[k];
      values.set(k, v);
      origin.set(k, o ? { ...o, why: `${o.why} (via profile ${src.profile})` } : { source: "profile", confidence: "medium", why: `from profile ${src.profile}` });
    }
  }

  // MBTI: the origin of every profile.
  let mbtiGiven: Mbti | undefined;
  if (src.mbti !== undefined) {
    const m = mbtiFrom(src.mbti);
    mbtiGiven = m.mbti;
    const isTest = typeof src.mbti !== "string";
    const conf: Confidence = isTest ? "high" : "medium";
    const label = m.how === "given" ? "MBTI preference strengths" : `MBTI ${m.how}`;
    sources.push({ kind: "mbti", label });
    const sampled = m.how === "given" && isSampled(src.provenance, "mbti");
    for (const [k, v] of Object.entries(m.mbti)) {
      set(
        `mbti.${k}`,
        v,
        sampled
          ? { source: "sampled", confidence: "low", why: src.provenance?.mbti ?? "sampled" }
          : { source: m.how === "given" ? "given" : "mbti", confidence: m.how === "given" ? "medium" : conf, why: m.how === "given" ? (src.provenance?.mbti ?? label) : label },
      );
    }
    if (m.how !== "given") prov.mbti = m.how;
    else delete prov.mbti;
    if (m.identity) {
      set("traits.neuroticism", m.identity === "T" ? 0.62 : 0.35, { source: "mbti", confidence: "low", why: `MBTI identity -${m.identity} (turbulent/assertive)` }, `MBTI identity -${m.identity} (turbulent/assertive)`);
    }
    // MBTI alone fills the rest of the profile (lowest rank: anything better replaces it).
    const d = fromMbti(m.mbti);
    for (const [k, v] of Object.entries(d.traits)) set(`traits.${k}`, v, { source: "mbti", confidence: "low", why: `derived from MBTI: ${d.why[`traits.${k}`]}` }, `derived from MBTI (${mbtiType(m.mbti)})`);
    for (const [k, v] of Object.entries(d.slips)) set(`slips.${k}`, v, { source: "mbti", confidence: "low", why: `derived from MBTI: ${d.why[`slips.${k}`]}` }, `derived from MBTI (${mbtiType(m.mbti)})`);
    // Biases only when the source says nothing about biases at all: an explicit (even empty) list is a choice.
    if (src.biases === undefined && !src.interview?.biases) for (const [k, v] of Object.entries(d.biases)) set(`biases.${k}`, v, { source: "mbti", confidence: "low", why: `derived from MBTI: ${d.why[`biases.${k}`]}` }, `derived from MBTI (${mbtiType(m.mbti)})`);
  }

  const fromOcean = (
    o: { openness: number; conscientiousness: number; extraversion: number; agreeableness: number; neuroticism: number },
    kind: "big_five" | "hexaco",
    label: string,
    neuroticismName: string,
  ) => {
    sources.push({ kind, label });
    const t = (key: string, v: number, why: string) => set(`traits.${key}`, v, { source: kind, confidence: key === "risk_appetite" ? "medium" : "high", why }, why);
    t("curiosity", o.openness, `${label} openness`);
    t("conscientiousness", o.conscientiousness, `${label} conscientiousness`);
    t("agreeableness", o.agreeableness, `${label} agreeableness`);
    t("neuroticism", o.neuroticism, `${label} ${neuroticismName}`);
    // Risk appetite rises with openness and extraversion, falls with anxiety.
    t("risk_appetite", 0.5 + 0.35 * (o.openness - 0.5) + 0.3 * (o.extraversion - 0.5) - 0.4 * (o.neuroticism - 0.5), `derived from ${label} (openness, extraversion, neuroticism)`);
    if (!mbtiGiven && !origin.has("mbti.introversion")) {
      // McCrae & Costa (1989): E-I tracks extraversion, S-N openness, T-F agreeableness, J-P conscientiousness.
      const m = { introversion: 1 - o.extraversion, intuition: o.openness, feeling: o.agreeableness, perceiving: 1 - o.conscientiousness };
      for (const [k, v] of Object.entries(m)) set(`mbti.${k}`, v, { source: kind, confidence: "medium", why: `derived from ${label} (no MBTI result given)` });
      prov.mbti = `derived from ${label} (no MBTI result given)`;
    }
  };

  if (src.hexaco) {
    const h = src.hexaco;
    const n = (x: number) => norm(x, h.range);
    const label = `HEXACO${h.source ? ` (${h.source})` : ""}`;
    fromOcean({ openness: n(h.openness), conscientiousness: n(h.conscientiousness), extraversion: n(h.extraversion), agreeableness: n(h.agreeableness), neuroticism: n(h.emotionality) }, "hexaco", label, "emotionality");
    // Low honesty-humility: more in-group favouritism.
    set("biases.in_group", 0.3 + 0.4 * (0.5 - n(h.honesty_humility)), { source: "hexaco", confidence: "medium", why: `derived from ${label} honesty-humility` }, `derived from ${label} honesty-humility`);
  }
  if (src.big_five) {
    const b = src.big_five;
    const n = (x: number) => norm(x, b.range);
    fromOcean(
      { openness: n(b.openness), conscientiousness: n(b.conscientiousness), extraversion: n(b.extraversion), agreeableness: n(b.agreeableness), neuroticism: n(b.neuroticism) },
      "big_five",
      `Big Five${b.source ? ` (${b.source})` : ""}`,
      "neuroticism",
    );
  }

  const iv = src.interview;
  if (iv) {
    sources.push({ kind: "interview", label: iv.source });
    const why = `interview: ${iv.source}`;
    const o = (key: string): Origin => ({ source: "interview", confidence: "high", why, evidence: iv.evidence[key] });
    for (const [k, v] of Object.entries(iv.traits)) if (v !== undefined) set(`traits.${k}`, v, o(`traits.${k}`), why);
    for (const [k, v] of Object.entries(iv.biases)) set(`biases.${k}`, v, o(`biases.${k}`), why);
    for (const [k, v] of Object.entries(iv.slips)) if (v !== undefined) set(`slips.${k}`, v, o(`slips.${k}`), why);
    if (iv.quotes.length) {
      const prev = (values.get("voice") as string[] | undefined) ?? [];
      values.set("voice", [...prev, ...iv.quotes.filter((q) => !prev.includes(q))]);
      origin.set("voice", { source: "interview", confidence: "high", why: `real quotes from ${iv.source}` });
      prov.voice = `interview quotes: ${iv.source}`;
    }
    if (iv.private_goal) set("private_goal", iv.private_goal, o("private_goal"), why);
    for (const [field, quote] of Object.entries(iv.evidence)) prov[`evidence.${field}`] = quote;
  }

  // Explicit profile fields win over everything derived.
  const given = (key: string): Origin =>
    isSampled(src.provenance, key) ? { source: "sampled", confidence: "low", why: src.provenance?.[key] ?? src.provenance?.[key.split(".")[0]!] ?? "sampled" } : { source: "given", confidence: "medium", why: src.provenance?.[key] ?? src.provenance?.[key.split(".")[0]!] ?? "written in the profile" };
  if (src.traits) sources.push({ kind: isSampled(src.provenance, "traits") ? "sampled" : "given", label: "traits in the profile" });
  for (const [k, v] of Object.entries(src.traits ?? {})) if (v !== undefined) set(`traits.${k}`, v, given(`traits.${k}`));
  for (const [k, v] of Object.entries(src.biases ?? {})) set(`biases.${k}`, v, given(`biases.${k}`));
  for (const [k, v] of Object.entries(src.slips ?? {})) if (v !== undefined) set(`slips.${k}`, v, given(`slips.${k}`));
  if (src.voice) set("voice", src.voice, given("voice"));
  if (src.private_goal !== undefined) set("private_goal", src.private_goal, given("private_goal"));
  Object.assign(prov, src.provenance ?? {});

  if (!origin.has("mbti.introversion")) {
    throw new NoiseSourceError(["mbti: required (give an MBTI result, Big Five or HEXACO scores, or extend a library profile)"]);
  }

  // Fill what nothing set with the documented defaults.
  for (const [k, v] of Object.entries(DEFAULT_TRAITS)) if (!values.has(`traits.${k}`)) set(`traits.${k}`, v, { source: "default", confidence: "low", why: "default (no data)" });
  for (const [k, v] of Object.entries(DEFAULT_SLIPS)) if (!values.has(`slips.${k}`)) set(`slips.${k}`, v, { source: "default", confidence: "low", why: "default (no data)" });

  const pick = (prefix: string) =>
    Object.fromEntries([...values].filter(([k]) => k.startsWith(`${prefix}.`)).map(([k, v]) => [k.slice(prefix.length + 1), v]));
  const out = NoiseProfileSchema.safeParse({
    archetype: src.archetype ?? base?.archetype,
    mbti: pick("mbti"),
    traits: pick("traits"),
    biases: pick("biases"),
    slips: pick("slips"),
    voice: values.get("voice") ?? [],
    private_goal: values.get("private_goal"),
    provenance: prov,
  });
  if (!out.success) throw new NoiseSourceError(out.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  const p = out.data;
  if (p.archetype === undefined) delete p.archetype;
  if (p.private_goal === undefined) delete p.private_goal;
  p.grounding = grounding(p, origin, sources);
  return p;
}

function grounding(p: NoiseProfile, origin: Map<string, Origin>, sources: NoiseGrounding["sources"]): NoiseGrounding {
  const fields: NoiseGrounding["fields"] = {};
  const put = (key: string, value: number | string | string[]) => {
    const o = origin.get(key) ?? { source: "default" as const, confidence: "low" as const, why: "default (no data)" };
    fields[key] = { value, ...o, ...(o.evidence ? {} : { evidence: undefined }) };
    if (fields[key]!.evidence === undefined) delete fields[key]!.evidence;
  };
  for (const [k, v] of Object.entries(p.mbti)) put(`mbti.${k}`, v);
  for (const [k, v] of Object.entries(p.traits)) put(`traits.${k}`, v);
  for (const [k, v] of Object.entries(p.biases)) put(`biases.${k}`, v as number);
  for (const [k, v] of Object.entries(p.slips)) put(`slips.${k}`, v);
  if (p.voice.length) put("voice", p.voice);
  if (p.private_goal) put("private_goal", p.private_goal);

  const kinds = new Set(Object.values(fields).map((f) => f.source));
  const real = ["big_five", "hexaco", "interview"].some((k) => kinds.has(k as Source)) || [...origin.values()].some((o) => o.source === "mbti" && o.confidence === "high");
  const basis: NoiseGrounding["basis"] =
    kinds.has("sampled") && !real ? "sampled" : real && (kinds.has("sampled") || kinds.has("given")) ? "mixed" : real ? "real_data" : kinds.has("mbti") && !kinds.has("given") ? "mbti_only" : kinds.has("given") ? "hand_written" : "mixed";
  const count = (s: Source) => Object.values(fields).filter((f) => f.source === s).length;
  const n = Object.keys(fields).length;
  const parts = (GROUNDING_SOURCES as readonly Source[]).filter((s) => count(s)).map((s) => `${count(s)} ${s === "given" ? "written in the profile" : s === "default" ? "defaults" : s === "big_five" ? "from Big Five" : s === "hexaco" ? "from HEXACO" : s === "mbti" ? "from MBTI" : s === "sampled" ? "sampled" : `from ${s}`}`);
  const summary = `${mbtiType(p.mbti)}, ${basis.replace("_", " ")}: ${n} values, ${parts.join(", ")}.`;
  return { basis, summary, sources, fields };
}
