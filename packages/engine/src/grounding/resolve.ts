// The resolver: claims in, one value per (subject, field) out, with what it
// is grounded on. Pure: no files, no pack.
//
// For each field the claims are grouped by value. A value's score combines
// its agreeing claims (1 - product of (1 - confidence)), weighted by method
// and capped by the best method among them, so ten priors never beat one
// stated fact. Independent evidence that agrees raises the score a little.
// A losing value whose score comes close to the winner's is a conflict: the
// agent should put it to the user instead of trusting the pick.

import type { Claim, ClaimMethod, Evidence, FieldGrounding } from "./schema.ts";

/** How much a method can be trusted at most. */
export const METHOD_CAP: Record<ClaimMethod, number> = { stated: 0.95, observed: 0.9, aggregated: 0.85, inferred: 0.6, prior: 0.3 };
const METHOD_RANK: Record<ClaimMethod, number> = { stated: 4, observed: 3, aggregated: 3, inferred: 2, prior: 1 };

export const confidenceLabel = (score: number): FieldGrounding["confidence"] => (score >= 0.75 ? "high" : score >= 0.45 ? "medium" : "low");

export interface ResolvedField {
  subject: string;
  field: string;
  grounding: FieldGrounding;
  /** True when a losing value is within CONFLICT_MARGIN of the winner. */
  conflict: boolean;
}

/** A losing value this close to the winner (or closer) is a conflict. */
export const CONFLICT_MARGIN = 0.15;

const key = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].map(String) : v);

function score(claims: Claim[]): { score: number; method: ClaimMethod } {
  const best = claims.reduce((a, c) => (METHOD_RANK[c.method] > METHOD_RANK[a] ? c.method : a), claims[0]!.method);
  const independent = new Set(claims.flatMap((c) => c.evidence)).size;
  const combined = 1 - claims.reduce((p, c) => p * (1 - Math.min(c.confidence, METHOD_CAP[c.method])), 1);
  const corroboration = Math.min(Math.max(independent - 1, 0), 3) * 0.03;
  return { score: Math.round(Math.min(combined + corroboration, METHOD_CAP[best]) * 100) / 100, method: best };
}

export function resolveClaims(claims: Claim[], evidence: Evidence[]): ResolvedField[] {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const groups = new Map<string, Claim[]>();
  for (const c of claims) {
    const k = `${c.subject}\u0000${c.field}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const out: ResolvedField[] = [];
  for (const [k, cs] of groups) {
    const [subject, field] = k.split("\u0000") as [string, string];
    const values = new Map<string, Claim[]>();
    for (const c of cs) values.set(key(c.value), [...(values.get(key(c.value)) ?? []), c]);
    const ranked = [...values.values()]
      .map((group) => ({ group, ...score(group), latest: group.reduce((a, c) => (c.at > a ? c.at : a), "") }))
      // Higher score wins; on a tie the higher method, then the newer claim.
      .sort((a, b) => b.score - a.score || METHOD_RANK[b.method] - METHOD_RANK[a.method] || b.latest.localeCompare(a.latest));
    const win = ranked[0]!;
    const lead = win.group.reduce((a, c) => (METHOD_RANK[c.method] > METHOD_RANK[a.method] || (c.method === a.method && c.confidence > a.confidence) ? c : a));
    const evIds = [...new Set(win.group.flatMap((c) => c.evidence))];
    const losers = ranked.slice(1);
    out.push({
      subject,
      field,
      conflict: losers.some((l) => l.score >= win.score - CONFLICT_MARGIN && l.method !== "prior"),
      grounding: {
        value: lead.value,
        confidence: confidenceLabel(win.score),
        score: win.score,
        method: win.method,
        why: lead.why,
        evidence: evIds.map((id) => {
          const e = byId.get(id);
          return { id, title: e?.title ?? "(evidence removed)", kind: e?.kind ?? "unknown", ...(e?.uri ? { uri: e.uri } : {}) };
        }),
        claims: win.group.map((c) => c.id),
        ...(losers.length ? { contested: losers.map((l) => ({ value: l.group[0]!.value, score: l.score, claims: l.group.map((c) => c.id) })) } : {}),
      },
    });
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.field.localeCompare(b.field));
}
