// Company Pack schema. A company is data, not code: a versioned folder that
// the generic runtime loads. `sim validate <pack>` runs these schemas plus
// cross-reference checks before anything else touches the pack.

import { z } from "zod";
import { FieldGroundingSchema } from "../grounding/schema.ts";

const Unit = z.number().min(0).max(1);

export const TierSchema = z.enum(["T1", "T2", "T3"]);
export type Tier = z.infer<typeof TierSchema>;

/**
 * Myers-Briggs as continuous preference strengths (0..1), not just a 4-letter
 * type. 0.5 means "in the middle": such people behave less predictably.
 */
export const MbtiSchema = z.object({
  introversion: Unit, // 0 = clearly E, 1 = clearly I
  intuition: Unit, //    0 = clearly S, 1 = clearly N
  feeling: Unit, //      0 = clearly T, 1 = clearly F
  perceiving: Unit, //   0 = clearly J, 1 = clearly P
});
export type Mbti = z.infer<typeof MbtiSchema>;

export const BIAS_NAMES = [
  "anchoring",
  "loss_aversion",
  "status_quo",
  "confirmation",
  "recency",
  "halo",
  "sunk_cost",
  "in_group",
] as const;
export type BiasName = (typeof BIAS_NAMES)[number];

export const GROUNDING_SOURCES = ["given", "mbti", "big_five", "hexaco", "interview", "profile", "sampled", "default"] as const;

/**
 * What a person's personality is grounded on, for people to inspect (UI,
 * reports, MCP). Filled by the noise compiler; never hand-written.
 */
export const NoiseGroundingSchema = z.object({
  /** real_data: tests or interviews; mbti_only: just an MBTI result; sampled: generated; hand_written: typed in. */
  basis: z.enum(["real_data", "mbti_only", "mixed", "sampled", "hand_written"]),
  /** One sentence for people. */
  summary: z.string(),
  sources: z.array(z.object({ kind: z.enum(["mbti", "big_five", "hexaco", "interview", "profile", "sampled", "given"]), label: z.string() })),
  /** Per field path (mbti.introversion, traits.risk_appetite, biases.anchoring, slips.delay, voice, private_goal). */
  fields: z.record(
    z.object({
      value: z.union([z.number(), z.string(), z.array(z.string())]),
      source: z.enum(GROUNDING_SOURCES),
      confidence: z.enum(["high", "medium", "low"]),
      why: z.string(),
      evidence: z.string().optional(),
    }),
  ),
});
export type NoiseGrounding = z.infer<typeof NoiseGroundingSchema>;

export const NoiseProfileSchema = z.object({
  archetype: z.string().optional(),
  mbti: MbtiSchema,
  /** Extra traits not covered by MBTI (from interviews / Big Five). */
  traits: z
    .object({
      risk_appetite: Unit.default(0.5),
      conscientiousness: Unit.default(0.6),
      neuroticism: Unit.default(0.4),
      curiosity: Unit.default(0.5),
      agreeableness: Unit.default(0.5),
    })
    .default({}),
  biases: z.record(z.enum(BIAS_NAMES), Unit).default({}),
  slips: z
    .object({
      forget: Unit.default(0.05),
      misread: Unit.default(0.04),
      delay: Unit.default(0.2),
      no_reply: Unit.default(0.03),
      off_script: Unit.default(0.02),
    })
    .default({}),
  /** Exact phrases this person uses (Verbatim memory tier). */
  voice: z.array(z.string()).default([]),
  /** Hidden agenda / private goal, never shown to others. */
  private_goal: z.string().optional(),
  provenance: z.record(z.string()).default({}),
  /** Filled by the noise compiler: what every value is grounded on. */
  grounding: NoiseGroundingSchema.optional(),
});
export type NoiseProfile = z.infer<typeof NoiseProfileSchema>;

export const PersonSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string(),
  team: z.string(),
  reports_to: z.string().nullable().default(null),
  role: z.object({
    title: z.string(),
    /** Path (relative to the pack) of a source role card, e.g. a ct-sim job JSON. */
    source: z.string().optional(),
    goal: z.string(),
    responsibilities: z.array(z.string()).min(1),
    allowed: z.array(z.string()).default([]),
    not_allowed: z.array(z.string()).default([]),
    /** Max EUR this person may commit alone. Enforced by the tool gateway. */
    approval_limit_eur: z.number().nonnegative().default(0),
    coordination: z.array(z.string()).default([]),
  }),
  subscriptions: z
    .object({
      topics: z.array(z.string()).default([]),
      entities: z.array(z.string()).default([]),
      /** Org scopes whose events always pass the rule filter. */
      scope: z.array(z.enum(["self", "manager", "reports", "team", "company"])).default(["self", "manager", "reports"]),
    })
    .default({}),
  working_hours: z.object({ start: z.number().min(0).max(24), end: z.number().min(0).max(24) }).default({ start: 8, end: 17 }),
  /** Full wakes per simulated day before thresholds rise. */
  attention_budget: z.number().int().positive().default(12),
  tier: TierSchema.default("T2"),
  relationships: z.record(z.number().min(-1).max(1)).default({}),
  /** Writable state paths (glob prefix). */
  state_scope: z.array(z.string()).default([]),
  noise: NoiseProfileSchema,
  /** What each field is grounded on (field path -> evidence), written by compile_grounding. */
  grounding: z.record(FieldGroundingSchema).default({}),
});
export type Person = z.infer<typeof PersonSchema>;

export const TeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  lead: z.string().nullable().default(null),
  parent: z.string().nullable().default(null),
});

export const ChannelSchema = z.object({
  id: z.string(),
  /** Delivery latency range in simulated minutes. */
  latency_min: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
  formality: Unit.default(0.5),
});
export type ChannelConfig = z.infer<typeof ChannelSchema>;

/**
 * How the company is drawn. Purely visual: the simulation never reads it.
 * Everything here is optional: `deriveScene` (scene/derive.ts) builds the
 * whole scene from the pack by rule, and these keys only override it.
 */
export const ScenePropSchema = z.object({
  /** A figure from the prop vocabulary, see `listPropKinds()`. */
  kind: z.string(),
  /** The team whose terrace it stands beside. */
  near: z.string().optional(),
  label: z.string().optional(),
  /** Topic ids that make it play one cycle. */
  reacts_to: z.array(z.string()).default([]),
});
export type SceneProp = z.infer<typeof ScenePropSchema>;

export const SceneSchema = z.object({
  /** The top-left corner label, e.g. "Logistics". Derived from the matched industry when left out. */
  area: z.string().optional(),
  /** Props to show. Left out: derived from the company's topics. */
  props: z.array(ScenePropSchema).optional(),
  /** false: show only the props listed, derive none. */
  auto: z.boolean().default(true),
  /** Most props the rules may add. */
  max_props: z.number().int().min(0).max(6).default(3),
  theme: z
    .object({
      mode: z.enum(["auto", "light", "dark"]).default("auto"),
      /** The one accent colour: your input and everything it caused. */
      accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#ff6a1a"),
    })
    .default({}),
});
export type Scene = z.infer<typeof SceneSchema>;

export const CompanySchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  language: z.string().default("en"),
  summary: z.string(),
  identity: z.object({
    mission: z.string(),
    culture: z.array(z.string()).default([]),
    tone: z.string().default(""),
  }),
  bmc: z.record(z.union([z.string(), z.array(z.string())])).default({}),
  financials: z.record(z.union([z.number(), z.string()])).default({}),
  /** Initial projected company state (KPIs, projects, ...). */
  initial_state: z.record(z.unknown()).default({}),
  channels: z.array(ChannelSchema).default([
    { id: "email", latency_min: [5, 90], formality: 0.7 },
    { id: "chat", latency_min: [1, 15], formality: 0.3 },
    { id: "meeting", latency_min: [60, 480], formality: 0.6 },
  ]),
  /** Topic vocabulary used by subscriptions and event summaries. Keywords match at word starts. */
  topics: z
    .array(
      z.union([
        z.string().transform((id) => ({ id, keywords: [id] })),
        z.object({ id: z.string(), keywords: z.array(z.string()).min(1) }),
      ]),
    )
    .default([]),
  scene: SceneSchema.default({}),
  /** What each field is grounded on (field path, or team:<id>.<field>, -> evidence), written by compile_grounding. */
  grounding: z.record(FieldGroundingSchema).default({}),
});
export type Company = z.infer<typeof CompanySchema>;
export type Topic = Company["topics"][number];

export const OrgSchema = z.object({ teams: z.array(TeamSchema) });
export type Org = z.infer<typeof OrgSchema>;

export interface CompanyPack {
  dir: string;
  company: Company;
  org: Org;
  people: Person[];
  instructions: string;
  skills: Record<string, string>;
  sops: Record<string, string>;
}
