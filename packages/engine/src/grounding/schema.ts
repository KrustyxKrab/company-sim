// Grounding: how a Company Pack is filled from a real company.
//
// The agent (an AI client over MCP) reads sources through its own connectors
// and submits two kinds of records to an append-only ledger:
//   evidence: one source item (a press release, a job post, a whiteboard
//             photo, aggregated email stats), with where it came from and on
//             what lawful basis it was collected;
//   claims:   one fact about the company, a team, a person or a relation,
//             with the evidence it rests on, how it was obtained and how sure
//             the agent is.
// The resolver turns claims into pack values plus a per-field `grounding`
// record (value, confidence, why, evidence), so every value can be traced
// back to its sources. A policy decides what may be collected at all.

import { z } from "zod";

export const EVIDENCE_KINDS = [
  "web_page",
  "press",
  "filing",
  "job_post",
  "review",
  "public_profile",
  "talk",
  "whiteboard",
  "doc",
  "chat_aggregate",
  "email_aggregate",
  "calendar_aggregate",
  "interview",
  "test_result",
  "note",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Kinds that describe how people behave at work: need a works agreement or consent. */
export const BEHAVIOUR_KINDS: readonly EvidenceKind[] = ["chat_aggregate", "email_aggregate", "calendar_aggregate"];
/** Kinds that come from the person themself: need consent. */
export const PERSONAL_KINDS: readonly EvidenceKind[] = ["interview", "test_result"];

export const LAWFUL_BASES = ["public_business_data", "legitimate_interest", "consent", "works_agreement", "contract"] as const;

/** Most characters of source text kept per evidence item (data minimisation). */
export const EXCERPT_MAX = 280;

export const GroundingPolicySchema = z.object({
  /**
   * outside_in: a company you look at from outside (prospect, partner). Public sources only;
   *   people's personality and behaviour come from role priors, never from their personal traces.
   * inside_out: your own company or a client who hired you. Internal sources allowed with the
   *   right lawful basis.
   */
  mode: z.enum(["outside_in", "inside_out"]),
  /** Default lawful basis for evidence that names none. */
  default_basis: z.enum(LAWFUL_BASES).default("legitimate_interest"),
  /** inside_out: is there a works agreement (Betriebsvereinbarung) covering behaviour analysis? */
  works_agreement: z.boolean().default(false),
  /** Person ids who consented individually (interviews, tests, behaviour data). */
  consented: z.array(z.string()).default([]),
  /** Use role labels instead of real names in the pack. Default: on for inside_out. */
  pseudonymise: z.boolean().optional(),
  /** Days internal excerpts are kept. */
  retention_days: z.number().int().positive().default(90),
  /** What the user wants to test; ingest_status ranks gaps by it. */
  question: z.string().optional(),
  set_at: z.string().optional(),
});
export type GroundingPolicy = z.infer<typeof GroundingPolicySchema>;
export type GroundingPolicyInput = z.input<typeof GroundingPolicySchema>;

export const EvidenceInputSchema = z.object({
  /** Optional stable id; default derived from the content hash. */
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).optional(),
  kind: z.enum(EVIDENCE_KINDS),
  title: z.string().min(1),
  uri: z.string().optional().describe("Where it came from: URL, file name, connector item id"),
  published_at: z.string().optional(),
  /** public: anyone can see it; internal: company-only; personal: about one person, from them. */
  scope: z.enum(["public", "internal", "personal"]).default("public"),
  lawful_basis: z.enum(LAWFUL_BASES).optional(),
  /** Who it is about: "company", "team:<id>", "person:<id>". */
  subjects: z.array(z.string()).default(["company"]),
  /** The relevant part only, at most EXCERPT_MAX characters. Aggregates go in `data`. */
  excerpt: z.string().optional(),
  /** Aggregates from importers, e.g. { median_reply_hours: 21, unanswered_vendor_share: 0.4 }. */
  data: z.record(z.union([z.number(), z.string(), z.boolean()])).optional(),
  /** Hash of the full original, so the source can be re-checked without storing it. */
  sha256: z.string().optional(),
  captured_by: z.string().optional(),
});
export type EvidenceInput = z.input<typeof EvidenceInputSchema>;

export const EvidenceSchema = EvidenceInputSchema.extend({
  id: z.string(),
  lawful_basis: z.enum(LAWFUL_BASES),
  captured_at: z.string(),
  retention_until: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const CLAIM_METHODS = ["stated", "observed", "aggregated", "inferred", "prior"] as const;
export type ClaimMethod = (typeof CLAIM_METHODS)[number];

const SUBJECT = /^(company|team:[a-z0-9][a-z0-9-]*|person:[a-z0-9][a-z0-9-]*|relation:[a-z0-9][a-z0-9-]*->[a-z0-9][a-z0-9-]*|process:[a-z0-9][a-z0-9-]*)$/;

export const ClaimInputSchema = z.object({
  subject: z.string().regex(SUBJECT, 'company, team:<id>, person:<id>, relation:<from>-><to> or process:<id>'),
  /** Pack path relative to the subject, e.g. role.approval_limit_eur, noise.traits.risk_appetite, identity.mission. relation: always "weight". */
  field: z.string().regex(/^[a-z_][a-z0-9_]*(\.[a-z0-9_]+)*$/),
  value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]),
  /** stated: a source says it; observed: seen in a document or photo; aggregated: computed from many items; inferred: reasoned from other facts; prior: a role or industry default. */
  method: z.enum(CLAIM_METHODS),
  confidence: z.number().min(0).max(1),
  /** Evidence ids this rests on. Required unless method is prior. */
  evidence: z.array(z.string()).default([]),
  why: z.string().min(1).describe("One sentence: why this value follows from the evidence"),
  /** Claim id this one replaces. */
  supersedes: z.string().optional(),
});
export type ClaimInput = z.input<typeof ClaimInputSchema>;

export const ClaimSchema = ClaimInputSchema.extend({ id: z.string(), at: z.string(), by: z.string().optional() });
export type Claim = z.infer<typeof ClaimSchema>;

/** What a field in the pack is grounded on. Written by the resolver, shown in the UI. */
export const FieldGroundingSchema = z.object({
  value: z.unknown(),
  confidence: z.enum(["high", "medium", "low"]),
  /** 0..1, combined from agreeing claims and capped by their method. */
  score: z.number(),
  method: z.enum(CLAIM_METHODS),
  why: z.string(),
  evidence: z.array(z.object({ id: z.string(), title: z.string(), kind: z.string(), uri: z.string().optional() })).default([]),
  claims: z.array(z.string()).default([]),
  /** Other values that claims proposed and lost. */
  contested: z.array(z.object({ value: z.unknown(), score: z.number(), claims: z.array(z.string()) })).optional(),
});
export type FieldGrounding = z.infer<typeof FieldGroundingSchema>;
