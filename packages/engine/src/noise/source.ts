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
import { BIAS_NAMES, MbtiSchema, NoiseProfileSchema, type Mbti, type NoiseProfile } from "../pack/schema.ts";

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

  const prov: Record<string, string> = { ...(base?.provenance ?? {}) };
  if (src.profile) prov.profile = `library profile ${src.profile}`;
  const traits: Partial<Record<(typeof TRAIT_NAMES)[number], number>> = { ...(base?.traits ?? {}) };
  const setTrait = (k: (typeof TRAIT_NAMES)[number], v: number, why: string) => {
    traits[k] = r2(v);
    prov[`traits.${k}`] = why;
  };

  // Lowest precedence first; later layers overwrite earlier ones.
  let mbti: Mbti | undefined = base?.mbti;
  if (src.mbti !== undefined) {
    const m = mbtiFrom(src.mbti);
    mbti = m.mbti;
    if (m.how !== "given") prov.mbti = m.how;
    else delete prov.mbti;
    if (m.identity) setTrait("neuroticism", m.identity === "T" ? 0.62 : 0.35, `MBTI identity -${m.identity} (turbulent/assertive)`);
  }

  const fromOcean = (
    o: { openness: number; conscientiousness: number; extraversion: number; agreeableness: number; neuroticism: number },
    label: string,
    neuroticismName: string,
  ) => {
    setTrait("curiosity", o.openness, `${label} openness`);
    setTrait("conscientiousness", o.conscientiousness, `${label} conscientiousness`);
    setTrait("agreeableness", o.agreeableness, `${label} agreeableness`);
    setTrait("neuroticism", o.neuroticism, `${label} ${neuroticismName}`);
    // Risk appetite rises with openness and extraversion, falls with anxiety.
    setTrait("risk_appetite", 0.5 + 0.35 * (o.openness - 0.5) + 0.3 * (o.extraversion - 0.5) - 0.4 * (o.neuroticism - 0.5), `derived from ${label} (openness, extraversion, neuroticism)`);
    if (src.mbti === undefined && !base) {
      // McCrae & Costa (1989): E-I tracks extraversion, S-N openness,
      // T-F agreeableness, J-P conscientiousness.
      mbti = { introversion: r2(1 - o.extraversion), intuition: r2(o.openness), feeling: r2(o.agreeableness), perceiving: r2(1 - o.conscientiousness) };
      prov.mbti = `derived from ${label} (no MBTI result given)`;
    }
  };

  if (src.hexaco) {
    const h = src.hexaco;
    const n = (x: number) => norm(x, h.range);
    fromOcean(
      { openness: n(h.openness), conscientiousness: n(h.conscientiousness), extraversion: n(h.extraversion), agreeableness: n(h.agreeableness), neuroticism: n(h.emotionality) },
      `HEXACO${h.source ? ` (${h.source})` : ""}`,
      "emotionality",
    );
  }
  if (src.big_five) {
    const b = src.big_five;
    const n = (x: number) => norm(x, b.range);
    fromOcean(
      { openness: n(b.openness), conscientiousness: n(b.conscientiousness), extraversion: n(b.extraversion), agreeableness: n(b.agreeableness), neuroticism: n(b.neuroticism) },
      `Big Five${b.source ? ` (${b.source})` : ""}`,
      "neuroticism",
    );
  }

  const biases: Record<string, number> = { ...(base?.biases ?? {}) };
  const slips: Record<string, number> = { ...(base?.slips ?? {}) };
  if (src.hexaco) {
    // Low honesty-humility: more in-group favouritism and halo effects.
    const hh = norm(src.hexaco.honesty_humility, src.hexaco.range);
    if (biases.in_group === undefined) {
      biases.in_group = r2(0.3 + 0.4 * (0.5 - hh));
      prov["biases.in_group"] = "derived from HEXACO honesty-humility";
    }
  }
  let voice: string[] = base?.voice ?? [];
  let privateGoal = base?.private_goal;

  const iv = src.interview;
  if (iv) {
    for (const [k, v] of Object.entries(iv.traits)) if (v !== undefined) setTrait(k as (typeof TRAIT_NAMES)[number], v, `interview: ${iv.source}`);
    for (const [k, v] of Object.entries(iv.biases)) {
      biases[k] = v;
      prov[`biases.${k}`] = `interview: ${iv.source}`;
    }
    for (const [k, v] of Object.entries(iv.slips)) {
      if (v === undefined) continue;
      slips[k] = v;
      prov[`slips.${k}`] = `interview: ${iv.source}`;
    }
    if (iv.quotes.length) {
      voice = [...voice, ...iv.quotes.filter((q) => !voice.includes(q))];
      prov.voice = `interview quotes: ${iv.source}`;
    }
    if (iv.private_goal) {
      privateGoal = iv.private_goal;
      prov.private_goal = `interview: ${iv.source}`;
    }
    for (const [field, quote] of Object.entries(iv.evidence)) prov[`evidence.${field}`] = quote;
  }

  // Explicit profile fields win over everything derived.
  for (const [k, v] of Object.entries(src.traits ?? {})) if (v !== undefined) {
    traits[k as (typeof TRAIT_NAMES)[number]] = v;
    delete prov[`traits.${k}`];
  }
  for (const [k, v] of Object.entries(src.biases ?? {})) {
    biases[k] = v;
    delete prov[`biases.${k}`];
  }
  for (const [k, v] of Object.entries(src.slips ?? {})) if (v !== undefined) {
    slips[k] = v;
    delete prov[`slips.${k}`];
  }
  if (src.voice) voice = src.voice;
  if (src.private_goal !== undefined) privateGoal = src.private_goal;
  Object.assign(prov, src.provenance ?? {});

  if (!mbti) {
    throw new NoiseSourceError(["mbti: required (give an MBTI result, Big Five or HEXACO scores, or extend a library profile)"]);
  }

  const out = NoiseProfileSchema.safeParse({
    archetype: src.archetype ?? base?.archetype,
    mbti,
    traits,
    biases,
    slips,
    voice,
    private_goal: privateGoal,
    provenance: prov,
  });
  if (!out.success) throw new NoiseSourceError(out.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  // Keep key order and absent optionals identical to a plain profile, so
  // existing packs compile to exactly what they contained.
  const p = out.data;
  if (p.archetype === undefined) delete p.archetype;
  if (p.private_goal === undefined) delete p.private_goal;
  return p;
}
