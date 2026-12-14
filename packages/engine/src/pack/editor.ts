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
import { CompanySchema, OrgSchema, type CompanyPack, type NoiseProfile, type Person } from "./schema.ts";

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

  /** Every problem in the pack as it is on disk now. */
  validate(): string[] {
    return this.problemsFor(this.readPeople());
  }
}
