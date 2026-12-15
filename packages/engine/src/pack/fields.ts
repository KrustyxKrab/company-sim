// What the UI shows about a company and its people, built from the pack.
//
// The pack is the single source of truth; this turns it into sections of
// fields, each with its value and where the value comes from (evidence,
// prior, hand-written, default, placeholder). Nothing about a company is
// hardcoded in the UI: fields are walked from the data itself, and the
// catalogue below only names, orders and formats the ones it knows. A key
// the catalogue does not know (a new BMC block, a custom financial figure)
// still shows, with a label made from its name.

import type { FieldGrounding } from "../grounding/schema.ts";
import type { CompanyPack, Person } from "./schema.ts";

export type FieldDisplay = "text" | "list" | "number" | "money" | "share" | "hours" | "person" | "team" | "weight";
export type FieldSourceKind = "evidence" | "prior" | "hand_written" | "default" | "placeholder";

export interface FieldView {
  path: string;
  label: string;
  value: unknown;
  display: FieldDisplay;
  source: {
    kind: FieldSourceKind;
    confidence?: "high" | "medium" | "low";
    method?: string;
    why?: string;
    evidence?: Array<{ title: string; uri?: string; kind: string }>;
    /** Other values that sources proposed and lost. */
    contested?: unknown[];
  };
}

export interface SectionView {
  id: string;
  title: string;
  fields: FieldView[];
}

interface Spec {
  section: string;
  label?: string;
  display?: FieldDisplay;
}

const SECTIONS: Record<string, string> = {
  identity: "Identity",
  business: "Business model",
  numbers: "Key numbers",
  topics: "Topics",
  role: "Role",
  org: "Place in the org",
  attention: "Attention and hours",
  relationships: "Relationships",
  other: "Other",
};

/** Company fields: path prefix -> section, label, display. Longest prefix wins. */
const COMPANY: Record<string, Spec> = {
  name: { section: "identity", label: "Name" },
  summary: { section: "identity", label: "What it does" },
  language: { section: "identity", label: "Language" },
  "identity.mission": { section: "identity", label: "Mission" },
  "identity.culture": { section: "identity", label: "Culture", display: "list" },
  "identity.tone": { section: "identity", label: "Tone" },
  bmc: { section: "business", display: "list" },
  financials: { section: "numbers", display: "number" },
  "financials.revenue_eur": { section: "numbers", label: "Revenue", display: "money" },
  "financials.it_budget_eur": { section: "numbers", label: "IT budget", display: "money" },
  "financials.capex_plan_eur": { section: "numbers", label: "Capex plan", display: "money" },
  "financials.ebitda_margin": { section: "numbers", label: "EBITDA margin", display: "share" },
  topics: { section: "topics", label: "Topics people follow", display: "list" },
};
const COMPANY_SKIP = new Set(["id", "version", "grounding", "scene", "channels", "initial_state"]);

const PERSON: Record<string, Spec> = {
  name: { section: "role", label: "Name" },
  "role.title": { section: "role", label: "Title" },
  "role.goal": { section: "role", label: "Goal" },
  "role.responsibilities": { section: "role", label: "Responsibilities", display: "list" },
  "role.approval_limit_eur": { section: "role", label: "Can approve alone up to", display: "money" },
  "role.allowed": { section: "role", label: "Allowed", display: "list" },
  "role.not_allowed": { section: "role", label: "Not allowed", display: "list" },
  "role.coordination": { section: "role", label: "Works with", display: "list" },
  team: { section: "org", label: "Team", display: "team" },
  reports_to: { section: "org", label: "Reports to", display: "person" },
  tier: { section: "org", label: "Model tier" },
  "subscriptions.topics": { section: "attention", label: "Follows topics", display: "list" },
  "subscriptions.entities": { section: "attention", label: "Follows names", display: "list" },
  "subscriptions.scope": { section: "attention", label: "Always sees news from", display: "list" },
  working_hours: { section: "attention", label: "Working hours", display: "hours" },
  attention_budget: { section: "attention", label: "Things picked up per day", display: "number" },
  relationships: { section: "relationships", display: "weight" },
};
// noise has its own panel (personality); state_scope and the role card path are plumbing.
const PERSON_SKIP = new Set(["id", "grounding", "noise", "state_scope", "role.source"]);

const humanise = (k: string) => {
  const s = k.replace(/_eur$/, "").replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const getPath = (o: unknown, p: string): unknown => p.split(".").reduce<unknown>((a, k) => (isObj(a) ? a[k] : undefined), o);

function specFor(catalogue: Record<string, Spec>, path: string): Spec | undefined {
  let best: string | undefined;
  for (const k of Object.keys(catalogue)) if ((path === k || path.startsWith(`${k}.`)) && (!best || k.length > best.length)) best = k;
  return best ? catalogue[best] : undefined;
}

function sourceOf(path: string, grounding: Record<string, FieldGrounding>, raw: unknown, groundingPrefix = ""): FieldView["source"] {
  const g = grounding[`${groundingPrefix}${path}`];
  if (g) {
    if (g.why === "placeholder until grounded") return { kind: "placeholder", why: "not yet grounded" };
    return {
      kind: g.method === "prior" ? "prior" : "evidence",
      confidence: g.confidence,
      method: g.method,
      why: g.why,
      evidence: g.evidence.map((e) => ({ title: e.title, kind: e.kind, ...(e.uri ? { uri: e.uri } : {}) })),
      ...(g.contested?.length ? { contested: g.contested.map((c) => c.value) } : {}),
    };
  }
  return raw !== undefined && getPath(raw, path) !== undefined ? { kind: "hand_written" } : { kind: "default" };
}

/**
 * Leaves of an object as dotted paths. A list, or an object the catalogue
 * shows whole (working hours), is one field; other objects are walked.
 */
function leaves(o: unknown, prefix: string, catalogue: Record<string, Spec>, skip: Set<string>, out: Array<[string, unknown]>) {
  if (!isObj(o)) return;
  for (const [k, v] of Object.entries(o)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (skip.has(path) || v === undefined) continue;
    const spec = catalogue[path];
    if (isObj(v) && !(spec?.display === "hours")) leaves(v, path, catalogue, skip, out);
    else out.push([path, v]);
  }
}

function build(obj: unknown, raw: unknown, catalogue: Record<string, Spec>, skip: Set<string>, grounding: Record<string, FieldGrounding>, order: string[]): SectionView[] {
  const items: Array<[string, unknown]> = [];
  leaves(obj, "", catalogue, skip, items);
  const sections = new Map<string, FieldView[]>();
  const keys = Object.keys(catalogue);
  const rank = (p: string) => {
    const i = keys.findIndex((k) => p === k || p.startsWith(`${k}.`));
    return i < 0 ? 1e6 : i;
  };
  items.sort((a, b) => rank(a[0]) - rank(b[0]));
  for (const [path, value] of items) {
    const spec = specFor(catalogue, path);
    const section = spec?.section ?? "other";
    const exact = catalogue[path];
    const field: FieldView = {
      path,
      label: exact?.label ?? humanise(path.split(".").at(-1)!),
      value: path === "topics" && Array.isArray(value) ? value.map((t) => (isObj(t) ? String(t.id) : String(t))) : value,
      display: exact?.display ?? (Array.isArray(value) ? "list" : spec?.display ?? (typeof value === "number" ? "number" : "text")),
      source: sourceOf(path, grounding, raw),
    };
    sections.set(section, [...(sections.get(section) ?? []), field]);
  }
  return order.filter((s) => sections.has(s)).concat([...sections.keys()].filter((s) => !order.includes(s))).map((id) => ({ id, title: SECTIONS[id] ?? humanise(id), fields: sections.get(id)! }));
}

/** The company as sections of fields with their sources. `raw` is company.yaml as written (to tell hand-written from defaults). */
export function describeCompany(pack: CompanyPack, raw?: unknown): SectionView[] {
  const grounding = (pack.company.grounding ?? {}) as Record<string, FieldGrounding>;
  const sections = build(pack.company, raw, COMPANY, COMPANY_SKIP, grounding, ["identity", "business", "numbers", "topics"]);
  // Teams: one section, each team with its lead and parent and their sources.
  const teams: FieldView[] = pack.org.teams.map((t) => {
    const prefix = `team:${t.id}.`;
    const lead = sourceOf("lead", grounding, undefined, prefix);
    const name = sourceOf("name", grounding, undefined, prefix);
    return { path: `team:${t.id}`, label: t.name, value: { lead: t.lead, parent: t.parent }, display: "text", source: lead.kind !== "default" ? lead : name.kind !== "default" ? name : { kind: "hand_written" } };
  });
  if (teams.length) sections.push({ id: "teams", title: "Teams", fields: teams });
  return sections;
}

/** One person as sections of fields with their sources. `raw` is people/<id>.yaml as written. */
export function describePerson(person: Person, raw?: unknown): SectionView[] {
  return build(person, raw, PERSON, PERSON_SKIP, (person.grounding ?? {}) as Record<string, FieldGrounding>, ["role", "org", "attention", "relationships"]);
}

/** Share of shown fields that rest on evidence, for a one-line summary. */
export function groundedShare(sections: SectionView[]): { evidence: number; prior: number; hand_written: number; default: number; placeholder: number; total: number } {
  const out = { evidence: 0, prior: 0, hand_written: 0, default: 0, placeholder: 0, total: 0 };
  for (const s of sections) for (const f of s.fields) {
    out[f.source.kind]++;
    out.total++;
  }
  return out;
}
