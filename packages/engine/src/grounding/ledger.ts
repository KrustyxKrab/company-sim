// The grounding ledger: policy, evidence and claims for one company, stored
// as append-only JSONL outside the pack (default .company-sim/grounding/<id>/,
// gitignored), so excerpts and personal material never travel with a pack.
// Every write passes the privacy gate first; a rejected record is never
// stored. The one exception to append-only is erasure: forgetSubject
// rewrites the files without that subject's records.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BEHAVIOUR_KINDS,
  ClaimInputSchema,
  ClaimSchema,
  EvidenceInputSchema,
  EvidenceSchema,
  EXCERPT_MAX,
  GroundingPolicySchema,
  PERSONAL_KINDS,
  type Claim,
  type ClaimInput,
  type Evidence,
  type EvidenceInput,
  type GroundingPolicy,
  type GroundingPolicyInput,
} from "./schema.ts";

export class GroundingError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join("; "));
  }
}

export interface Rejected {
  index: number;
  reasons: string[];
}

/**
 * Special categories of personal data (Art. 9 GDPR) and similar: never stored
 * about a person, in any mode. Matched on word starts in claim values, field
 * names and person-scoped excerpts (English and German).
 */
const SPECIAL = new RegExp(
  "\\b(" +
    [
      "health",
      "illness",
      "sick",
      "diagnos",
      "disab",
      "pregnan",
      "therap",
      "krank",
      "schwanger",
      "behinder",
      "gesundheit",
      "religio",
      "church",
      "kirche",
      "muslim",
      "jewish",
      "christian",
      "trade union",
      "union member",
      "gewerkschaft",
      "political",
      "politisch",
      "partei",
      "sexual",
      "sexuell",
      "gay",
      "lesbian",
      "ethnic",
      "ethnisch",
      "race",
      "racial",
      "biometric",
      "genetic",
      "criminal",
      "vorstraf",
    ].join("|") +
    ")",
  "i",
);

/** Fields that describe how a person thinks or behaves, not what their job is. */
const isPersonalTrait = (field: string) => /^(noise\.|relationships\.|working_hours|attention_budget|private_goal)/.test(field) || field === "noise";
const subjectPerson = (s: string) => (s.startsWith("person:") ? s.slice(7) : s.startsWith("relation:") ? s.slice(9).split("->")[0]! : undefined);

const issues = (e: { issues: Array<{ path: (string | number)[]; message: string }> }) => e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);

function readJsonl<T>(file: string, parse: (x: unknown) => T): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => parse(JSON.parse(l)));
}

function writeJsonl(file: string, rows: unknown[]) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  renameSync(tmp, file);
}

const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

export class GroundingLedger {
  readonly dir: string;
  constructor(
    dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.dir = path.resolve(dir);
  }

  private file(name: string) {
    return path.join(this.dir, name);
  }

  policy(): GroundingPolicy | undefined {
    const f = this.file("policy.json");
    return existsSync(f) ? GroundingPolicySchema.parse(JSON.parse(readFileSync(f, "utf8"))) : undefined;
  }

  setPolicy(input: GroundingPolicyInput): GroundingPolicy {
    const parsed = GroundingPolicySchema.safeParse({ ...input, set_at: this.now().toISOString() });
    if (!parsed.success) throw new GroundingError(issues(parsed.error));
    const p = parsed.data;
    if (p.pseudonymise === undefined) p.pseudonymise = p.mode === "inside_out";
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file("policy.json"), JSON.stringify(p, null, 2));
    return p;
  }

  private requirePolicy(): GroundingPolicy {
    const p = this.policy();
    if (!p) throw new GroundingError(["no grounding policy yet: call set_grounding_policy first (mode outside_in or inside_out)"]);
    return p;
  }

  /** Evidence still within retention. Expired items keep their id and title; the excerpt is dropped. */
  evidence(): Evidence[] {
    const now = this.now().toISOString();
    return readJsonl(this.file("evidence.jsonl"), (x) => EvidenceSchema.parse(x)).map((e) =>
      e.retention_until && e.retention_until < now ? { ...e, excerpt: undefined, data: undefined } : e,
    );
  }

  /** Current claims: superseded ones are left out. */
  claims(opts: { all?: boolean } = {}): Claim[] {
    const all = readJsonl(this.file("claims.jsonl"), (x) => ClaimSchema.parse(x));
    if (opts.all) return all;
    const gone = new Set(all.map((c) => c.supersedes).filter(Boolean));
    return all.filter((c) => !gone.has(c.id));
  }

  /** Why the policy refuses this evidence, if it does. */
  private gateEvidence(e: Evidence, p: GroundingPolicy): string[] {
    const out: string[] = [];
    if (p.mode === "outside_in" && e.scope !== "public") out.push(`outside_in takes public sources only (this is ${e.scope})`);
    if (p.mode === "outside_in" && (BEHAVIOUR_KINDS.includes(e.kind) || PERSONAL_KINDS.includes(e.kind))) out.push(`outside_in does not take ${e.kind}`);
    const people = e.subjects.map(subjectPerson).filter((x): x is string => !!x);
    if (BEHAVIOUR_KINDS.includes(e.kind) && !p.works_agreement && !(e.lawful_basis === "consent" && people.length > 0 && people.every((id) => p.consented.includes(id)))) {
      out.push(`${e.kind} about employees needs a works agreement (set works_agreement in the policy) or consent from every person it covers`);
    }
    if (PERSONAL_KINDS.includes(e.kind) && !(people.length > 0 && people.every((id) => p.consented.includes(id)))) {
      out.push(`${e.kind} needs consent from the person (add their id to the policy's consented list)`);
    }
    if (people.length && e.excerpt && SPECIAL.test(e.excerpt)) out.push("excerpt about a person touches a special category (health, religion, politics, union, sexuality, ethnicity, ...): leave it out");
    return out;
  }

  addEvidence(items: EvidenceInput[]): { added: Evidence[]; rejected: Rejected[] } {
    const p = this.requirePolicy();
    const known = new Set(this.evidence().map((e) => e.id));
    const added: Evidence[] = [];
    const rejected: Rejected[] = [];
    const now = this.now();
    items.forEach((raw, index) => {
      const parsed = EvidenceInputSchema.safeParse(raw);
      if (!parsed.success) return rejected.push({ index, reasons: issues(parsed.error) });
      const input = parsed.data;
      const excerpt = input.excerpt && input.excerpt.length > EXCERPT_MAX ? `${input.excerpt.slice(0, EXCERPT_MAX - 1)}…` : input.excerpt;
      const id = input.id ?? `ev_${hash([input.kind, input.uri, input.title, input.excerpt, input.data]).slice(0, 10)}`;
      const ev: Evidence = {
        ...input,
        id,
        excerpt,
        lawful_basis: input.lawful_basis ?? (input.scope === "public" ? "public_business_data" : p.default_basis),
        captured_at: now.toISOString(),
        retention_until: input.scope === "public" ? undefined : new Date(now.getTime() + p.retention_days * 864e5).toISOString(),
      };
      const reasons = this.gateEvidence(ev, p);
      if (reasons.length) return rejected.push({ index, reasons });
      if (known.has(id)) return; // same item again: keep the first
      known.add(id);
      added.push(ev);
    });
    if (added.length) {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.file("evidence.jsonl"), added.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
    return { added, rejected };
  }

  private gateClaim(c: Claim, p: GroundingPolicy, evidence: Map<string, Evidence>): string[] {
    const out: string[] = [];
    if (c.method !== "prior" && c.evidence.length === 0) out.push("cite at least one evidence id (only method prior may have none)");
    for (const id of c.evidence) if (!evidence.has(id)) out.push(`unknown evidence id ${id}`);
    const person = subjectPerson(c.subject);
    const text = `${c.field} ${Array.isArray(c.value) ? c.value.join(" ") : String(c.value ?? "")}`;
    if (person && SPECIAL.test(text)) out.push("touches a special category (health, religion, politics, union, sexuality, ethnicity, ...): not stored about people");
    if (person && p.mode === "outside_in" && isPersonalTrait(c.field) && c.method !== "prior") {
      out.push("outside_in: personality and behaviour of people come from role or culture priors only (method prior), not from their personal traces");
    }
    if (c.subject.startsWith("relation:") && c.field !== "weight") out.push('relation claims use field "weight" (-1..1)');
    if (c.subject.startsWith("relation:") && (typeof c.value !== "number" || c.value < -1 || c.value > 1)) out.push("relation weight must be a number in -1..1");
    return out;
  }

  addClaims(items: ClaimInput[], by?: string): { added: Claim[]; rejected: Rejected[] } {
    const p = this.requirePolicy();
    const evidence = new Map(this.evidence().map((e) => [e.id, e]));
    const existing = this.claims({ all: true });
    const ids = new Set(existing.map((c) => c.id));
    const added: Claim[] = [];
    const rejected: Rejected[] = [];
    items.forEach((raw, index) => {
      const parsed = ClaimInputSchema.safeParse(raw);
      if (!parsed.success) return rejected.push({ index, reasons: issues(parsed.error) });
      const id = `cl_${hash([parsed.data, existing.length + added.length]).slice(0, 10)}`;
      const claim: Claim = { ...parsed.data, id, at: this.now().toISOString(), by };
      const reasons = this.gateClaim(claim, p, evidence);
      if (claim.supersedes && !ids.has(claim.supersedes)) reasons.push(`supersedes unknown claim ${claim.supersedes}`);
      if (reasons.length) return rejected.push({ index, reasons });
      ids.add(id);
      added.push(claim);
    });
    if (added.length) {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.file("claims.jsonl"), added.map((c) => JSON.stringify(c)).join("\n") + "\n");
    }
    return { added, rejected };
  }

  /**
   * Right to erasure: delete every claim about the subject (and relations
   * from or to a person) and every evidence item whose only subject it is.
   * Evidence shared with other subjects loses the subject from its list.
   */
  forgetSubject(subject: string): { claims: number; evidence: number } {
    const person = subjectPerson(subject);
    const about = (s: string) => s === subject || (!!person && (s === `person:${person}` || (s.startsWith("relation:") && s.slice(9).split("->").includes(person))));
    const claims = this.claims({ all: true });
    const keptClaims = claims.filter((c) => !about(c.subject));
    const evidence = readJsonl(this.file("evidence.jsonl"), (x) => EvidenceSchema.parse(x));
    let removed = 0;
    const keptEvidence = evidence.flatMap((e) => {
      if (!e.subjects.some(about)) return [e];
      const rest = e.subjects.filter((s) => !about(s));
      if (!rest.length) {
        removed++;
        return [];
      }
      return [{ ...e, subjects: rest }];
    });
    if (existsSync(this.file("claims.jsonl"))) writeJsonl(this.file("claims.jsonl"), keptClaims);
    if (existsSync(this.file("evidence.jsonl"))) writeJsonl(this.file("evidence.jsonl"), keptEvidence);
    return { claims: claims.length - keptClaims.length, evidence: removed };
  }
}
