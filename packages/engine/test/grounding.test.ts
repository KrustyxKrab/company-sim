import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GroundingLedger, resolveClaims, type Claim } from "../src/index.ts";

const claim = (over: Partial<Claim>): Claim => ({
  id: over.id ?? Math.random().toString(36).slice(2),
  at: "2026-12-14T00:00:00Z",
  subject: "person:cfo",
  field: "role.approval_limit_eur",
  value: 250000,
  method: "stated",
  confidence: 0.8,
  evidence: ["e1"],
  why: "test",
  ...over,
});

describe("resolver", () => {
  it("lets one stated fact beat many priors and caps priors at low confidence", () => {
    const r = resolveClaims(
      [claim({ value: 100000, method: "prior", confidence: 0.9, evidence: [] }), claim({ value: 100000, method: "prior", confidence: 0.9, evidence: [] }), claim({ value: 250000 })],
      [],
    );
    expect(r).toHaveLength(1);
    expect(r[0]!.grounding.value).toBe(250000);
    expect(r[0]!.grounding.contested?.[0]!.score).toBeLessThanOrEqual(0.3);
    expect(r[0]!.conflict).toBe(false);
  });

  it("flags close disagreement between real sources as a conflict", () => {
    const r = resolveClaims([claim({ value: 250000, evidence: ["a"] }), claim({ value: 150000, evidence: ["b"], confidence: 0.75 })], []);
    expect(r[0]!.conflict).toBe(true);
  });

  it("raises the score when independent evidence agrees", () => {
    const one = resolveClaims([claim({ confidence: 0.5 })], [])[0]!.grounding.score;
    const two = resolveClaims([claim({ confidence: 0.5, evidence: ["a"] }), claim({ confidence: 0.5, evidence: ["b"] })], [])[0]!.grounding.score;
    expect(two).toBeGreaterThan(one);
  });
});

describe("ledger privacy gate", () => {
  const ledger = () => new GroundingLedger(mkdtempSync(path.join(tmpdir(), "ledger-")), () => new Date("2026-12-14T00:00:00Z"));

  it("needs a policy first", () => {
    expect(() => ledger().addEvidence([{ kind: "web_page", title: "x" }])).toThrow(/set_grounding_policy/);
  });

  it("outside_in: public only, no behaviour data, personality from priors only", () => {
    const l = ledger();
    l.setPolicy({ mode: "outside_in" });
    const ev = l.addEvidence([
      { kind: "press", title: "CFO interview", uri: "https://example.com/a", subjects: ["person:cfo"], excerpt: "We never sign on a Friday." },
      { kind: "doc", title: "Internal memo", scope: "internal" },
      { kind: "email_aggregate", title: "Reply times", scope: "internal", subjects: ["person:cfo"] },
    ]);
    expect(ev.added).toHaveLength(1);
    expect(ev.rejected.map((r) => r.index)).toEqual([1, 2]);
    const id = ev.added[0]!.id;
    const cl = l.addClaims([
      { subject: "person:cfo", field: "title", value: "CFO", method: "stated", confidence: 0.9, evidence: [id], why: "named as CFO" },
      { subject: "person:cfo", field: "noise.traits.risk_appetite", value: 0.2, method: "inferred", confidence: 0.6, evidence: [id], why: "cautious quote" },
      { subject: "person:cfo", field: "noise.traits.risk_appetite", value: 0.4, method: "prior", confidence: 0.3, why: "finance role prior" },
      { subject: "person:cfo", field: "title", value: "CFO", method: "stated", confidence: 0.9, why: "no evidence" },
      { subject: "person:cfo", field: "note", value: "recently returned from sick leave", method: "stated", confidence: 0.9, evidence: [id], why: "x" },
    ]);
    expect(cl.added).toHaveLength(2);
    expect(cl.rejected.map((r) => r.index)).toEqual([1, 3, 4]);
  });

  it("inside_out: behaviour data needs a works agreement or consent, and excerpts are capped", () => {
    const l = ledger();
    l.setPolicy({ mode: "inside_out", consented: ["cfo"] });
    const r = l.addEvidence([
      { kind: "email_aggregate", title: "Team reply times", scope: "internal", subjects: ["person:it"] },
      { kind: "email_aggregate", title: "CFO reply times", scope: "internal", subjects: ["person:cfo"], lawful_basis: "consent", data: { median_reply_hours: 21 } },
      { kind: "doc", title: "Signature policy", scope: "internal", excerpt: "x".repeat(1000) },
    ]);
    expect(r.rejected.map((x) => x.index)).toEqual([0]);
    expect(r.added[1]!.excerpt!.length).toBeLessThanOrEqual(280);
    expect(r.added[1]!.retention_until).toBe("2027-03-14T00:00:00.000Z");
    expect(l.policy()!.pseudonymise).toBe(true);
  });

  it("forgets a person: their claims, relations and evidence only about them", () => {
    const l = ledger();
    l.setPolicy({ mode: "inside_out", works_agreement: true });
    const [a, b] = l.addEvidence([
      { kind: "email_aggregate", title: "CFO", scope: "internal", subjects: ["person:cfo"] },
      { kind: "doc", title: "Org chart", scope: "internal", subjects: ["person:cfo", "person:it"] },
    ]).added;
    l.addClaims([
      { subject: "person:cfo", field: "title", value: "CFO", method: "observed", confidence: 0.9, evidence: [b!.id], why: "org chart" },
      { subject: "relation:it->cfo", field: "weight", value: -0.2, method: "aggregated", confidence: 0.7, evidence: [a!.id], why: "slow replies" },
      { subject: "person:it", field: "title", value: "Head of IT", method: "observed", confidence: 0.9, evidence: [b!.id], why: "org chart" },
    ]);
    expect(l.forgetSubject("person:cfo")).toEqual({ claims: 2, evidence: 1 });
    expect(l.claims().map((c) => c.subject)).toEqual(["person:it"]);
    expect(l.evidence()[0]!.subjects).toEqual(["person:it"]);
  });
});
