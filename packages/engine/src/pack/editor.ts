// PackEditor: create, edit, list and delete people (employees) and noise
// profiles in a Company Pack folder. Used by the MCP server and the CLI, and
// usable by the UI's Build mode later.
//
// Every write is checked first: the changed file must match the person file
// schema, its noise must compile, and the whole pack must still pass the
// cross-reference checks. Only problems the change introduces block it, so a
// pack with an unrelated existing problem can still be edited. Files are read
// fresh on every call, so hand edits and other writers are never overwritten
// with stale data. Writes go to a temp file and are renamed into place.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { compileNoise, NoiseSourceError, NoiseSourceSchema, type NoiseSource } from "../noise/source.ts";
import { mbtiType } from "../noise/mbti.ts";
import { crossCheck, loadNoiseLibrary, NOISE_ID, resolvePerson, type PackLoadOptions, type PersonFile } from "./loader.ts";
import { CompanySchema, OrgSchema, TeamSchema, type Company, type CompanyPack, type NoiseProfile, type Person } from "./schema.ts";
import { z } from "zod";

export type Team = z.infer<typeof TeamSchema>;

/** Input for a new company: the company schema plus its teams. */
export const NewCompanySchema = CompanySchema.extend({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and -"),
  version: z.string().default("0.1.0"),
  teams: z.array(TeamSchema).min(1),
  /** Shared instructions every employee reads (how this company works). */
  instructions: z.string().optional(),
});
export type NewCompany = z.input<typeof NewCompanySchema>;

/**
 * Create a new Company Pack folder at <packsDir>/<id>: company.yaml, org.yaml,
 * instructions.md and empty people/, noise/, skills/, sops/. Team leads may be
 * null until the people exist; set them later with PackEditor.upsertTeam.
 */
export function scaffoldPack(packsDir: string, input: NewCompany): { dir: string; company: Company } {
  const parsed = NewCompanySchema.safeParse(input);
  if (!parsed.success) throw new PackEditError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  const { teams, instructions, ...company } = parsed.data;
  const dir = path.join(path.resolve(packsDir), company.id);
  if (existsSync(dir)) throw new PackEditError([`${dir} already exists`]);
  const problems: string[] = [];
  const ids = new Set(teams.map((t) => t.id));
  if (ids.size !== teams.length) problems.push("team ids must be unique");
  for (const t of teams) {
    if (t.lead) problems.push(`team ${t.id}: lead must be null for now (no people yet); set it with update_team after creating them`);
    if (t.parent && !ids.has(t.parent)) problems.push(`team ${t.id}: parent ${t.parent} is not a team`);
  }
  if (problems.length) throw new PackEditError(problems);
  for (const sub of ["people", "noise", "skills", "sops"]) mkdirSync(path.join(dir, sub), { recursive: true });
  writeAtomic(path.join(dir, "company.yaml"), company);
  writeAtomic(path.join(dir, "org.yaml"), { teams });
  writeFileSync(
    path.join(dir, "instructions.md"),
    instructions ??
      `# How ${company.name} works\n\nYou are an employee of ${company.name}. ${company.summary.trim()}\n\nAct as a real person in your role: answer, delegate, ignore or escalate as you would at work. Stay within your approval limit and your role's rules.\n`,
  );
  return { dir, company };
}

export class PackEditError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.length === 1 ? problems[0]! : `change rejected:\n- ${problems.join("\n- ")}`);
  }
}

export interface EmployeeSummary {
  id: string;
  name: string;
  title: string;
  team: string;
  reports_to: string | null;
  mbti: string;
  /** What the personality is grounded on (real_data, mbti_only, mixed, sampled, hand_written). */
  personality: string;
  tier: Person["tier"];
  file: string;
}

interface PeopleFile {
  file: string;
  raw: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep merge for edits: objects merge key by key; arrays, scalars and null replace. */
export function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = mergePatch(base[k], v);
  return out;
}

function writeAtomic(file: string, data: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, YAML.stringify(data, { lineWidth: 0 }));
  renameSync(tmp, file);
}

export class PackEditor {
  readonly dir: string;

  constructor(
    dir: string,
    private readonly opts: PackLoadOptions = {},
  ) {
    this.dir = path.resolve(dir);
    if (!existsSync(path.join(this.dir, "company.yaml"))) throw new PackEditError([`${this.dir} is not a Company Pack (no company.yaml)`]);
  }

  private get peopleDir() {
    return path.join(this.dir, "people");
  }
  private get noiseDir() {
    return path.join(this.dir, "noise");
  }

  private library() {
    return loadNoiseLibrary([this.noiseDir, ...(this.opts.noiseLibraries ?? []).map((d) => path.resolve(d))]);
  }

  private readPeople(): PeopleFile[] {
    if (!existsSync(this.peopleDir)) return [];
    return readdirSync(this.peopleDir)
      .filter((f) => f.endsWith(".yaml"))
      .sort()
      .map((f) => {
        const file = path.join(this.peopleDir, f);
        const raw = YAML.parse(readFileSync(file, "utf8"));
        return { file, raw: isObj(raw) ? raw : {} };
      });
  }

  /** All problems of the pack if `people` were its person files. */
  private problemsFor(people: PeopleFile[], library = this.library()): string[] {
    const problems = [...library.problems];
    const company = CompanySchema.safeParse(YAML.parse(readFileSync(path.join(this.dir, "company.yaml"), "utf8")));
    const orgFile = path.join(this.dir, "org.yaml");
    const org = OrgSchema.safeParse(existsSync(orgFile) ? YAML.parse(readFileSync(orgFile, "utf8")) : {});
    if (!company.success) problems.push("company.yaml is invalid");
    if (!org.success) problems.push("org.yaml is invalid");
    const resolved: Person[] = [];
    for (const p of people) {
      const r = resolvePerson(p.raw, library.library, `people/${path.basename(p.file)}`);
      problems.push(...r.problems);
      if (r.person) resolved.push(r.person);
    }
    if (company.success && org.success) {
      const pack: CompanyPack = { dir: this.dir, company: company.data, org: org.data, people: resolved, instructions: "", skills: {}, sops: {} };
      problems.push(...crossCheck(pack));
    }
    return problems;
  }

  /** Validate the change against the current pack and write it if it adds no problems. */
  private commit(before: PeopleFile[], after: PeopleFile[], write: () => void) {
    const library = this.library();
    const old = new Set(this.problemsFor(before, library));
    const introduced = this.problemsFor(after, library).filter((p) => !old.has(p));
    if (introduced.length) throw new PackEditError(introduced);
    write();
  }

  private find(people: PeopleFile[], id: string): PeopleFile {
    const hit = people.find((p) => p.raw.id === id);
    if (!hit) throw new PackEditError([`no employee with id "${id}" (known: ${people.map((p) => String(p.raw.id)).join(", ") || "none"})`]);
    return hit;
  }

  private resolveOne(raw: unknown, label: string): Person {
    const r = resolvePerson(raw, this.library().library, label);
    if (!r.person) throw new PackEditError(r.problems);
    return r.person;
  }

  /** Summaries of every employee, optionally filtered by team or manager. */
  listEmployees(filter: { team?: string; reports_to?: string } = {}): EmployeeSummary[] {
    const lib = this.library().library;
    const out: EmployeeSummary[] = [];
    for (const p of this.readPeople()) {
      const r = resolvePerson(p.raw, lib, path.basename(p.file));
      const person = r.person;
      const raw = p.raw as Record<string, any>;
      const summary: EmployeeSummary = {
        id: String(raw.id),
        name: String(raw.name ?? ""),
        title: String(raw.role?.title ?? ""),
        team: String(raw.team ?? ""),
        reports_to: (raw.reports_to as string | null | undefined) ?? null,
        mbti: person ? mbtiType(person.noise.mbti) : "invalid",
        personality: person?.noise.grounding?.basis ?? "invalid",
        tier: person?.tier ?? (raw.tier as Person["tier"]) ?? "T2",
        file: path.relative(this.dir, p.file),
      };
      if (filter.team && summary.team !== filter.team) continue;
      if (filter.reports_to && summary.reports_to !== filter.reports_to) continue;
      out.push(summary);
    }
    return out;
  }

  /** One employee: the file as written (`source`) and the resolved Person the engine uses. */
  getEmployee(id: string): { source: PersonFile; resolved: Person; file: string } {
    const hit = this.find(this.readPeople(), id);
    return { source: hit.raw as PersonFile, resolved: this.resolveOne(hit.raw, path.basename(hit.file)), file: path.relative(this.dir, hit.file) };
  }

  /** Create an employee. Fails if the id exists or the pack would gain problems. */
  createEmployee(input: PersonFile): Person {
    const before = this.readPeople();
    const id = (input as { id?: unknown }).id;
    if (typeof id !== "string") throw new PackEditError(["id: required"]);
    if (before.some((p) => p.raw.id === id)) throw new PackEditError([`employee "${id}" already exists; use update_employee`]);
    const file = path.join(this.peopleDir, `${id}.yaml`);
    if (existsSync(file)) throw new PackEditError([`${path.relative(this.dir, file)} already exists`]);
    const person = this.resolveOne(input, `people/${id}.yaml`);
    const entry = { file, raw: input as Record<string, unknown> };
    this.commit(before, [...before, entry], () => writeAtomic(file, input));
    return person;
  }

  /**
   * Edit an employee. `patch` holds only the fields to change: objects merge
   * key by key, arrays and values replace. With `replace`, `patch` is the
   * whole new file. The id cannot change.
   */
  updateEmployee(id: string, patch: Record<string, unknown>, opts: { replace?: boolean } = {}): Person {
    const before = this.readPeople();
    const hit = this.find(before, id);
    if (patch.id !== undefined && patch.id !== id) throw new PackEditError([`id cannot change (${id} -> ${String(patch.id)}); create a new employee and delete this one`]);
    const next = (opts.replace ? { ...patch, id } : mergePatch(hit.raw, patch)) as Record<string, unknown>;
    const person = this.resolveOne(next, path.basename(hit.file));
    const after = before.map((p) => (p === hit ? { file: p.file, raw: next } : p));
    this.commit(before, after, () => writeAtomic(hit.file, next));
    return person;
  }

  /** Delete an employee. Fails while others still point at them (manager, team lead, relationships). */
  deleteEmployee(id: string): void {
    const before = this.readPeople();
    const hit = this.find(before, id);
    this.commit(before, before.filter((p) => p !== hit), () => rmSync(hit.file));
  }

  /** Noise profiles in the pack's `noise/` folder and extra library folders. */
  listNoiseProfiles(): Array<{ id: string; file: string; mbti: string; archetype?: string; valid: boolean }> {
    const lib = this.library();
    return [...lib.library.entries()].map(([id, src]) => {
      try {
        const p = compileNoise(src, lib.library, [id]);
        return { id, file: lib.files.get(id)!, mbti: mbtiType(p.mbti), archetype: p.archetype, valid: true };
      } catch {
        return { id, file: lib.files.get(id)!, mbti: "invalid", valid: false };
      }
    });
  }

  /** Compile a noise source without saving it: the profile the engine would use. */
  previewNoise(source: NoiseSource): NoiseProfile {
    try {
      return compileNoise(source, this.library().library);
    } catch (err) {
      if (err instanceof NoiseSourceError) throw new PackEditError(err.problems.map((p) => `noise.${p}`));
      throw err;
    }
  }

  /** Save a noise source as `noise/<id>.yaml` in the pack, so employees can use `noise: { profile: <id> }`. */
  saveNoiseProfile(id: string, source: NoiseSource, opts: { overwrite?: boolean } = {}): NoiseProfile {
    if (!NOISE_ID.test(id)) throw new PackEditError([`noise profile id "${id}" must be lowercase letters, digits, - or _`]);
    const parsed = NoiseSourceSchema.safeParse(source);
    if (!parsed.success) throw new PackEditError(parsed.error.issues.map((i) => `noise.${i.path.join(".") || "(root)"}: ${i.message}`));
    const lib = this.library();
    const existing = lib.files.get(id);
    const file = path.join(this.noiseDir, `${id}.yaml`);
    if (existing && (!opts.overwrite || existing !== file)) {
      throw new PackEditError([existing === file ? `noise profile ${id} exists; pass overwrite to replace it` : `noise profile ${id} is defined in ${existing}, outside this pack`]);
    }
    const library = new Map(lib.library);
    library.set(id, source);
    let profile: NoiseProfile;
    try {
      profile = compileNoise(source, library, [id]);
    } catch (err) {
      if (err instanceof NoiseSourceError) throw new PackEditError(err.problems.map((p) => `noise.${p}`));
      throw err;
    }
    // Overwriting may break people who extend this profile: check them too.
    const people = this.readPeople();
    const old = new Set(this.problemsFor(people, lib));
    const introduced = this.problemsFor(people, { ...lib, library, problems: [] }).filter((p) => !old.has(p));
    if (introduced.length) throw new PackEditError(introduced);
    writeAtomic(file, source);
    return profile;
  }

  /** Teams from org.yaml. */
  listTeams(): Team[] {
    const file = path.join(this.dir, "org.yaml");
    return existsSync(file) ? OrgSchema.parse(YAML.parse(readFileSync(file, "utf8"))).teams : [];
  }

  /** Add or change a team. Leads and parents must exist; nothing is written otherwise. */
  upsertTeam(team: z.input<typeof TeamSchema>): Team[] {
    const t = TeamSchema.parse(team);
    const teams = this.listTeams();
    const next = teams.some((x) => x.id === t.id) ? teams.map((x) => (x.id === t.id ? t : x)) : [...teams, t];
    const people = this.readPeople();
    const lib = this.library();
    const old = new Set(this.problemsFor(people, lib));
    const orgFile = path.join(this.dir, "org.yaml");
    const before = existsSync(orgFile) ? readFileSync(orgFile, "utf8") : null;
    writeAtomic(orgFile, { teams: next });
    const introduced = this.problemsFor(people, lib).filter((p) => !old.has(p));
    if (introduced.length) {
      if (before === null) rmSync(orgFile);
      else writeFileSync(orgFile, before);
      throw new PackEditError(introduced);
    }
    return next;
  }

  /** company.yaml as written (not defaults-filled). */
  getCompany(): Record<string, unknown> {
    const raw = YAML.parse(readFileSync(path.join(this.dir, "company.yaml"), "utf8"));
    return isObj(raw) ? raw : {};
  }

  /** Edit company.yaml: objects merge key by key, arrays and values replace. The id cannot change. */
  updateCompany(patch: Record<string, unknown>): Company {
    const before = this.getCompany();
    if (patch.id !== undefined && patch.id !== before.id) throw new PackEditError(["company id cannot change"]);
    const next = mergePatch(before, patch) as Record<string, unknown>;
    const parsed = CompanySchema.safeParse(next);
    if (!parsed.success) throw new PackEditError(parsed.error.issues.map((i) => `company.${i.path.join(".") || "(root)"}: ${i.message}`));
    writeAtomic(path.join(this.dir, "company.yaml"), next);
    return parsed.data;
  }

  /** Every problem in the pack as it is on disk now. */
  validate(): string[] {
    return this.problemsFor(this.readPeople());
  }
}
