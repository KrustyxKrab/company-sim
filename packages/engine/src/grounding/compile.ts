// Compile the ledger into a Company Pack, and report what is still missing.
//
// compileGrounding resolves the claims and writes them through PackEditor,
// so every write passes the pack's own validation. Order: company, teams
// (without leads), people, team leads, relationships, processes. Each pack
// field it writes gets a `grounding` entry. A field that already has a value
// with no grounding entry, or whose value differs from what was last
// grounded, was written by a person: it is kept unless `overwrite` is set.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { PackEditError, type PackEditor } from "../pack/editor.ts";
import type { GroundingLedger } from "./ledger.ts";
import { resolveClaims, type ResolvedField } from "./resolve.ts";
import type { FieldGrounding, GroundingPolicy } from "./schema.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const getPath = (o: unknown, p: string): unknown => p.split(".").reduce<unknown>((a, k) => (isObj(a) ? a[k] : undefined), o);
function setPath(o: Record<string, unknown>, p: string, v: unknown) {
  const ks = p.split(".");
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = (isObj(cur[k]) ? cur[k] : (cur[k] = {})) as Record<string, unknown>;
  cur[ks.at(-1)!] = v;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Short names for person fields the agent may use. */
const PERSON_ALIASES: Record<string, string> = {
  title: "role.title",
  goal: "role.goal",
  responsibilities: "role.responsibilities",
  approval_limit_eur: "role.approval_limit_eur",
  topics: "subscriptions.topics",
  voice: "noise.voice",
  private_goal: "noise.private_goal",
  mbti: "noise.mbti",
};
const personField = (f: string) => PERSON_ALIASES[f] ?? f;

const PLACEHOLDER_WHY = "placeholder until grounded";
const placeholder = (value: unknown): FieldGrounding => ({ value, confidence: "low", score: 0, method: "prior", why: PLACEHOLDER_WHY, evidence: [], claims: [] });
const isPlaceholder = (g: FieldGrounding | undefined) => g?.why === PLACEHOLDER_WHY;

export interface CompileResult {
  written: Array<{ subject: string; field: string; value: unknown; confidence: string }>;
  created: { teams: string[]; people: string[] };
  /** Values a person typed by hand that differ from the evidence: kept. Pass overwrite to replace them. */
  kept: Array<{ subject: string; field: string; current: unknown; grounded: unknown }>;
  conflicts: Array<{ subject: string; field: string; winner: unknown; contested: unknown[] }>;
  problems: Array<{ subject: string; problems: string[] }>;
}

interface Target {
  current: Record<string, unknown>;
  grounding: Record<string, FieldGrounding>;
}

/** Decide which resolved fields may be written to a target, recording kept hand values. */
function plan(subject: string, fields: Array<[string, ResolvedField]>, t: Target, overwrite: boolean, res: CompileResult) {
  const patch: Record<string, unknown> = {};
  const grounding: Record<string, FieldGrounding> = {};
  for (const [field, r] of fields) {
    const cur = getPath(t.current, field);
    const prev = t.grounding[field];
    const empty = cur === undefined || cur === null || cur === "" || (Array.isArray(cur) && cur.length === 0) || (isObj(cur) && Object.keys(cur).length === 0);
    const handWritten = !empty && !same(cur, r.grounding.value) && (!prev || (!isPlaceholder(prev) && !same(cur, prev.value)));
    if (handWritten && !overwrite) {
      res.kept.push({ subject, field, current: cur, grounded: r.grounding.value });
      continue;
    }
    setPath(patch, field, r.grounding.value);
    grounding[field] = r.grounding;
    res.written.push({ subject, field, value: r.grounding.value, confidence: r.grounding.confidence });
  }
  return { patch, grounding };
}

function teamsYaml(dir: string): Array<Record<string, unknown>> {
  const f = path.join(dir, "org.yaml");
  return existsSync(f) ? ((YAML.parse(readFileSync(f, "utf8"))?.teams ?? []) as Array<Record<string, unknown>>) : [];
}

export function compileGrounding(ledger: GroundingLedger, editor: PackEditor, opts: { overwrite?: boolean } = {}): CompileResult {
  const policy = ledger.policy();
  const resolved = resolveClaims(ledger.claims(), ledger.evidence());
  const res: CompileResult = { written: [], created: { teams: [], people: [] }, kept: [], conflicts: [], problems: [] };
  const overwrite = !!opts.overwrite;
  const fail = (subject: string, err: unknown) => {
    if (err instanceof PackEditError) res.problems.push({ subject, problems: err.problems });
    else throw err;
  };
  for (const r of resolved) if (r.conflict) res.conflicts.push({ subject: r.subject, field: r.field, winner: r.grounding.value, contested: (r.grounding.contested ?? []).map((c) => c.value) });

  const bySubject = new Map<string, Array<[string, ResolvedField]>>();
  for (const r of resolved) {
    const field = r.subject.startsWith("person:") ? personField(r.field) : r.field;
    bySubject.set(r.subject, [...(bySubject.get(r.subject) ?? []), [field, r]]);
  }

  // Company.
  const company = bySubject.get("company");
  if (company) {
    try {
      const cur = editor.getCompany();
      const { patch, grounding } = plan("company", company, { current: cur, grounding: (cur.grounding as Record<string, FieldGrounding>) ?? {} }, overwrite, res);
      if (Object.keys(grounding).length) editor.updateCompany({ ...patch, grounding });
    } catch (err) {
      fail("company", err);
    }
  }

  // Teams without leads first (people do not exist yet); leads after people.
  const teamLeads: Array<[string, ResolvedField]> = [];
  for (const [subject, fields] of bySubject) {
    if (!subject.startsWith("team:")) continue;
    const id = subject.slice(5);
    try {
      const existing = editor.listTeams().find((t) => t.id === id);
      const cur = (editor.getCompany().grounding ?? {}) as Record<string, FieldGrounding>;
      const prefix = `${subject}.`;
      const tg = Object.fromEntries(Object.entries(cur).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
      const rest = fields.filter(([f, r]) => (f === "lead" ? (teamLeads.push([id, r]), false) : true));
      const { patch, grounding } = plan(subject, rest, { current: (existing as Record<string, unknown>) ?? {}, grounding: tg }, overwrite, res);
      if (!existing && typeof patch.name !== "string") {
        res.problems.push({ subject, problems: ["new team needs a name claim"] });
        continue;
      }
      editor.upsertTeam({ ...(existing ?? { id, lead: null, parent: null }), ...patch, id } as never);
      if (!existing) res.created.teams.push(id);
      if (Object.keys(grounding).length) editor.updateCompany({ grounding: Object.fromEntries(Object.entries(grounding).map(([k, v]) => [`${prefix}${k}`, v])) });
    } catch (err) {
      fail(subject, err);
    }
  }

  // People: create when name, team and title are known; then edit.
  const deferred = new Map<string, Array<[string, ResolvedField]>>();
  const peopleSubjects = [...bySubject.keys()].filter((s) => s.startsWith("person:"));
  // Managers before their reports, so reports_to points at someone who exists.
  const order = (s: string, depth = 0): number => {
    const rt = bySubject.get(s)?.find(([f]) => f === "reports_to")?.[1].grounding.value;
    return typeof rt === "string" && bySubject.has(`person:${rt}`) && depth < 20 ? 1 + order(`person:${rt}`, depth + 1) : 0;
  };
  peopleSubjects.sort((a, b) => order(a) - order(b));
  for (const subject of peopleSubjects) {
    const id = subject.slice(7);
    const fields = bySubject.get(subject)!;
    try {
      let current: Record<string, unknown>;
      let grounding: Record<string, FieldGrounding>;
      const known = editor.listEmployees().some((e) => e.id === id);
      if (!known) {
        const v = (f: string) => fields.find(([k]) => k === f)?.[1].grounding.value;
        const name = v("name"), team = v("team"), title = v("role.title");
        if (typeof name !== "string" || typeof team !== "string" || typeof title !== "string") {
          res.problems.push({ subject, problems: ["a new person needs claims for name, team and role.title"] });
          continue;
        }
        const draft = newPerson(id, policy?.pseudonymise ? title : name, team, title, policy);
        editor.createEmployee(draft.file as never);
        res.created.people.push(id);
        current = draft.file;
        grounding = draft.grounding;
      } else {
        const e = editor.getEmployee(id);
        current = e.source as Record<string, unknown>;
        grounding = ((e.source as Record<string, unknown>).grounding as Record<string, FieldGrounding>) ?? {};
      }
      // reports_to may point at someone created later in this pass; relationships wait for everyone.
      const now = fields.filter(([f]) => f !== "reports_to" || editor.listEmployees().some((e) => e.id === fields.find(([k]) => k === "reports_to")![1].grounding.value));
      deferred.set(subject, fields.filter((f) => !now.includes(f)));
      const p = plan(subject, now, { current, grounding }, overwrite, res);
      if (policy?.pseudonymise && "name" in p.patch) {
        // The pack carries the role, not the person's name; the ledger keeps the mapping.
        p.patch.name = String(getPath({ ...current, ...p.patch }, "role.title") ?? id);
        p.grounding.name = { ...p.grounding.name!, value: p.patch.name, why: "pseudonymised: role label instead of the name (see grounding policy)" };
      }
      const noiseProv = provenanceFor(p.grounding);
      if (Object.keys(noiseProv).length) setPath(p.patch, "noise.provenance", { ...((getPath(current, "noise.provenance") as object) ?? {}), ...noiseProv });
      editor.updateEmployee(id, { ...p.patch, grounding: { ...grounding, ...p.grounding } });
    } catch (err) {
      fail(subject, err);
    }
  }
  for (const [subject, fields] of deferred) {
    if (!fields.length) continue;
    const id = subject.slice(7);
    try {
      const e = editor.getEmployee(id);
      const grounding = ((e.source as Record<string, unknown>).grounding as Record<string, FieldGrounding>) ?? {};
      const p = plan(subject, fields, { current: e.source as Record<string, unknown>, grounding }, overwrite, res);
      if (Object.keys(p.grounding).length) editor.updateEmployee(id, { ...p.patch, grounding: { ...grounding, ...p.grounding } });
    } catch (err) {
      fail(subject, err);
    }
  }

  for (const [team, r] of teamLeads) {
    try {
      const t = editor.listTeams().find((x) => x.id === team);
      if (!t) continue;
      const cur = (editor.getCompany().grounding ?? {}) as Record<string, FieldGrounding>;
      const p = plan(`team:${team}`, [["lead", r]], { current: t as Record<string, unknown>, grounding: { lead: cur[`team:${team}.lead`]! } }, overwrite, res);
      if (!Object.keys(p.grounding).length) continue;
      editor.upsertTeam({ ...t, lead: p.patch.lead as string });
      editor.updateCompany({ grounding: { [`team:${team}.lead`]: p.grounding.lead } });
    } catch (err) {
      fail(`team:${team}`, err);
    }
  }

  // Relations: relation:a->b weight lands in a's relationships.
  for (const [subject, fields] of bySubject) {
    if (!subject.startsWith("relation:")) continue;
    const [from, to] = subject.slice(9).split("->") as [string, string];
    try {
      const e = editor.getEmployee(from);
      const grounding = ((e.source as Record<string, unknown>).grounding as Record<string, FieldGrounding>) ?? {};
      const p = plan(subject, fields.map(([, r]) => [`relationships.${to}`, r]), { current: e.source as Record<string, unknown>, grounding }, overwrite, res);
      if (Object.keys(p.grounding).length) editor.updateEmployee(from, { ...p.patch, grounding: { ...grounding, ...p.grounding } });
    } catch (err) {
      fail(subject, err);
    }
  }

  // Processes: written as SOPs.
  for (const [subject, fields] of bySubject) {
    if (!subject.startsWith("process:")) continue;
    const id = subject.slice(8);
    const get = (f: string) => fields.find(([k]) => k === f)?.[1];
    const title = get("title")?.grounding.value;
    const steps = get("steps")?.grounding.value;
    const text = get("text")?.grounding.value;
    if (!Array.isArray(steps) && typeof text !== "string") {
      res.problems.push({ subject, problems: ['a process needs "steps" (list) or "text"'] });
      continue;
    }
    const ev = [...new Set(fields.flatMap(([, r]) => r.grounding.evidence.map((e) => e.title)))];
    const body =
      `# ${typeof title === "string" ? title : id}\n\n` +
      (Array.isArray(steps) ? steps.map((s, i) => `${i + 1}. ${s}`).join("\n") : String(text)) +
      `\n\n<!-- grounded on: ${ev.join("; ") || "priors"} -->\n`;
    const dir = path.join(editor.dir, "sops");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${id}.md`), body);
    for (const [f, r] of fields) res.written.push({ subject, field: f, value: r.grounding.value, confidence: r.grounding.confidence });
  }
  return res;
}

/** noise.provenance lines, so the personality panel shows the grounding reason too. */
function provenanceFor(g: Record<string, FieldGrounding>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(g)) {
    if (!k.startsWith("noise.") || k === "noise.provenance") continue;
    const key = k.slice(6);
    const sources = v.evidence.map((e) => e.title).join("; ");
    out[key] = `${v.method === "prior" ? "prior" : "grounded"}: ${v.why}${sources ? ` [${sources}]` : ""} (${v.confidence} confidence)`;
  }
  return out;
}

function newPerson(id: string, name: string, team: string, title: string, policy?: GroundingPolicy) {
  const file: Record<string, unknown> = {
    id,
    name,
    team,
    reports_to: null,
    role: { title, goal: `${title} (goal not yet grounded)`, responsibilities: [`${title} (responsibilities not yet grounded)`] },
    noise: {
      mbti: { introversion: 0.5, intuition: 0.5, feeling: 0.5, perceiving: 0.5 },
      provenance: { mbti: `sampled: no personality data yet, maximally uncertain${policy?.mode === "outside_in" ? " (outside_in: priors only)" : ""}` },
    },
  };
  const grounding: Record<string, FieldGrounding> = {
    "role.goal": placeholder((file.role as Record<string, unknown>).goal),
    "role.responsibilities": placeholder((file.role as Record<string, unknown>).responsibilities),
    "noise.mbti": placeholder((file.noise as Record<string, unknown>).mbti),
  };
  return { file, grounding };
}

// ---------------------------------------------------------------------------
// Status: coverage and what to fetch next.

export const COMPANY_FIELDS = ["summary", "identity.mission", "identity.culture", "identity.tone", "bmc", "financials", "topics"] as const;
export const PERSON_FIELDS = [
  "role.title",
  "reports_to",
  "role.goal",
  "role.responsibilities",
  "role.approval_limit_eur",
  "subscriptions.topics",
  "working_hours",
  "relationships",
  "noise.mbti",
  "noise.voice",
] as const;

/** Where the agent should look for each field. */
const WHERE: Record<string, { outside_in: string; inside_out: string }> = {
  summary: { outside_in: "website about page, annual report", inside_out: "website, strategy docs" },
  "identity.mission": { outside_in: "website, annual report", inside_out: "strategy docs, all-hands decks" },
  "identity.culture": { outside_in: "employer reviews (company level), careers page, job posts", inside_out: "handbook, values doc, interviews" },
  "identity.tone": { outside_in: "press releases, executive talks", inside_out: "internal announcements, Slack aggregates" },
  bmc: { outside_in: "website product pages, annual report", inside_out: "strategy docs, pitch decks" },
  financials: { outside_in: "Bundesanzeiger / Handelsregister filings, annual report", inside_out: "finance reports, budget docs" },
  topics: { outside_in: "press, job posts, annual report risks section", inside_out: "Slack channel topics, OKRs" },
  "role.title": { outside_in: "management page, filings, press", inside_out: "HR system, org chart" },
  reports_to: { outside_in: 'job posts ("reports to ..."), org-chart photos', inside_out: "org chart, whiteboard photo, HR system" },
  "role.goal": { outside_in: "job post for the role, interviews in press", inside_out: "OKRs, role descriptions" },
  "role.responsibilities": { outside_in: "job posts for the role", inside_out: "role descriptions, SOPs" },
  "role.approval_limit_eur": { outside_in: "procurement policy if public, else an industry prior", inside_out: "signature policy (Unterschriftenregelung), procurement SOP" },
  "subscriptions.topics": { outside_in: "the person's own public talks and posts", inside_out: "channels they are in, meetings they attend" },
  working_hours: { outside_in: "role prior", inside_out: "the user's calendar connector: first and last activity per day (numbers only)" },
  relationships: { outside_in: "role prior", inside_out: "the user's mail and chat connectors: who answers whom and how fast (metadata, numbers only)" },
  "noise.mbti": { outside_in: "role and culture prior only", inside_out: "personality test or interview, with consent" },
  "noise.voice": { outside_in: "the person's own published quotes", inside_out: "interview quotes, consented message excerpts" },
};

export interface GroundingStatus {
  policy: GroundingPolicy | null;
  ledger: { evidence: number; claims: number };
  coverage: {
    company: { grounded: number; of: number; missing: string[] };
    people: Array<{ id: string; title: string; grounded: number; of: number; score: number; missing: string[] }>;
    overall: number;
  };
  conflicts: Array<{ subject: string; field: string; values: unknown[] }>;
  /** Not yet in the pack: run compile_grounding. */
  uncompiled: number;
  next: Array<{ step: string; why: string; look_in?: string; subject?: string; field?: string }>;
}

export function groundingStatus(ledger: GroundingLedger, editor: PackEditor | undefined): GroundingStatus {
  const policy = ledger.policy() ?? null;
  const claims = ledger.claims();
  const evidence = ledger.evidence();
  const resolved = resolveClaims(claims, evidence);
  const mode = policy?.mode ?? "outside_in";
  const next: GroundingStatus["next"] = [];
  if (!policy) next.push({ step: "set_grounding_policy", why: "Ask the user: which company, outside_in (a company you look at from outside) or inside_out (your own, with internal data), and what they want to test." });

  const company = editor ? editor.getCompany() : undefined;
  const cg = ((company?.grounding ?? {}) as Record<string, FieldGrounding>);
  const grounded = (g: FieldGrounding | undefined) => !!g && !isPlaceholder(g);
  const companyMissing = editor ? COMPANY_FIELDS.filter((f) => !grounded(cg[f])) : COMPANY_FIELDS.filter((f) => !resolved.some((r) => r.subject === "company" && (r.field === f || r.field.startsWith(`${f}.`))));

  const people = editor
    ? editor.listEmployees().map((e) => {
        const src = editor.getEmployee(e.id).source as Record<string, unknown>;
        const g = (src.grounding ?? {}) as Record<string, FieldGrounding>;
        const has = (f: string) => (f === "relationships" ? Object.keys(g).some((k) => k.startsWith("relationships.")) : grounded(g[f]));
        const missing = PERSON_FIELDS.filter((f) => !has(f));
        const scores = Object.entries(g).filter(([, v]) => !isPlaceholder(v)).map(([, v]) => v.score);
        const limit = Number(getPath(src, "role.approval_limit_eur") ?? 0);
        const reports = editor.listEmployees({ reports_to: e.id }).length;
        return { id: e.id, title: e.title, grounded: PERSON_FIELDS.length - missing.length, of: PERSON_FIELDS.length, score: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : 0, missing, weight: Math.log10(limit + 10) + reports };
      })
    : [];

  if (policy) {
    if (companyMissing.length) for (const f of companyMissing.slice(0, 3)) next.push({ step: "ground company", subject: "company", field: f, why: `company ${f} is not grounded`, look_in: WHERE[f]?.[mode] });
    if (people.length < 2) next.push({ step: "map the org", why: "fewer than two people: find management and team leads, then reporting lines", look_in: WHERE.reports_to![mode] });
    // People who decide most first: the highest approval limits and most reports.
    const ranked = [...people].sort((a, b) => b.weight - a.weight);
    const skip = new Set(mode === "outside_in" ? ["working_hours", "relationships", "noise.mbti"] : []);
    for (const p of ranked) {
      for (const f of p.missing) {
        if (skip.has(f)) continue;
        next.push({ step: "ground person", subject: `person:${p.id}`, field: f, why: `${p.title || p.id}: ${f} not grounded`, look_in: WHERE[f]?.[mode] });
        if (next.length >= 12) break;
      }
      if (next.length >= 12) break;
    }
    if (mode === "outside_in" && people.some((p) => p.missing.includes("noise.mbti"))) {
      next.push({ step: "personality priors", why: "outside_in: add method prior claims for noise.mbti / noise.traits from the role and the company culture, low confidence, so ensembles sample them widely" });
    }
  }

  const conflicts = resolved.filter((r) => r.conflict).map((r) => ({ subject: r.subject, field: r.field, values: [r.grounding.value, ...(r.grounding.contested ?? []).map((c) => c.value)] }));
  for (const c of conflicts.slice(0, 5)) next.unshift({ step: "resolve conflict", subject: c.subject, field: c.field, why: `sources disagree: ${c.values.map((v) => JSON.stringify(v)).join(" vs ")}. Ask the user or find a stronger source; add a claim with supersedes to settle it.` });

  // Claims whose winning value is not in the pack yet.
  let uncompiled = 0;
  if (editor) {
    for (const r of resolved) {
      const g =
        r.subject === "company"
          ? cg[r.field]
          : r.subject.startsWith("team:")
            ? cg[`${r.subject}.${r.field}`]
            : r.subject.startsWith("person:") && editor.listEmployees().some((e) => e.id === r.subject.slice(7))
              ? ((editor.getEmployee(r.subject.slice(7)).source as Record<string, unknown>).grounding as Record<string, FieldGrounding> | undefined)?.[personField(r.field)]
              : undefined;
      if (r.subject.startsWith("process:") || r.subject.startsWith("relation:")) continue;
      if (!g || !same(g.claims, r.grounding.claims)) uncompiled++;
    }
    if (uncompiled) next.unshift({ step: "compile_grounding", why: `${uncompiled} grounded value(s) are not in the pack yet` });
  } else if (resolved.length) {
    uncompiled = resolved.filter((r) => !r.subject.startsWith("process:") && !r.subject.startsWith("relation:")).length;
    next.unshift({ step: "compile_grounding", why: `the company does not exist yet: compile creates it from ${uncompiled} grounded value(s) (needs company name, summary, identity.mission and a team name)` });
  }

  const all = [COMPANY_FIELDS.length - companyMissing.length, ...people.map((p) => p.grounded)].reduce((a, b) => a + b, 0);
  const of = COMPANY_FIELDS.length + people.length * PERSON_FIELDS.length;
  return {
    policy,
    ledger: { evidence: evidence.length, claims: claims.length },
    coverage: {
      company: { grounded: COMPANY_FIELDS.length - companyMissing.length, of: COMPANY_FIELDS.length, missing: companyMissing },
      people: people.map(({ weight: _w, ...p }) => p),
      overall: of ? Math.round((all / of) * 100) / 100 : 0,
    },
    conflicts,
    uncompiled,
    next: next.slice(0, 15),
  };
}

/** Why a field has its value: the winning claims, their evidence, and what lost. */
export function explainField(ledger: GroundingLedger, subject: string, field: string) {
  const f = subject.startsWith("person:") ? personField(field) : field;
  const claims = ledger.claims().filter((c) => c.subject === subject && (c.subject.startsWith("person:") ? personField(c.field) : c.field) === f);
  if (!claims.length) return { subject, field: f, grounded: false as const, note: "no claims for this field: its value is hand-written, a default or a placeholder" };
  const evidence = ledger.evidence();
  const r = resolveClaims(claims.map((c) => ({ ...c, field: f })), evidence)[0]!;
  const used = new Set(claims.flatMap((c) => c.evidence));
  return { subject, field: f, grounded: true as const, conflict: r.conflict, result: r.grounding, claims, evidence: evidence.filter((e) => used.has(e.id)) };
}
