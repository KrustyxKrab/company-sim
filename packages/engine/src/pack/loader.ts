// Reads a Company Pack folder:
//   company.yaml, org.yaml, people/*.yaml, noise/*.yaml, instructions.md, skills/*.md, sops/*.md
// A person's `noise` may be a full profile or any bring-your-own noise source
// (MBTI result, Big Five, HEXACO, interview, `profile: <library id>`); it is
// compiled to a NoiseProfile here, so the rest of the engine sees one shape.
// The design serves packs over MCP; this loader is the default "folder" source
// behind the same PackSource interface, so an MCP-backed source can replace it.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { compileNoise, NoiseSourceError, NoiseSourceSchema, type NoiseLibrary, type NoiseSource } from "../noise/source.ts";
import { CompanySchema, OrgSchema, PersonSchema, type CompanyPack, type Person } from "./schema.ts";

/** A person file as written on disk: the Person schema, with `noise` as any noise source. */
export const PersonFileSchema = PersonSchema.extend({ noise: NoiseSourceSchema });
export type PersonFile = z.input<typeof PersonFileSchema>;

export interface PackLoadOptions {
  /** Extra noise library folders, searched after the pack's own `noise/` folder. */
  noiseLibraries?: string[];
}

export interface PackSource {
  load(): Promise<CompanyPack>;
}

export class PackValidationError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Company Pack invalid:\n- ${problems.join("\n- ")}`);
  }
}

function readYaml(file: string): unknown {
  return YAML.parse(readFileSync(file, "utf8"));
}

function readMdDir(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => [f.replace(/\.md$/, ""), readFileSync(path.join(dir, f), "utf8")]),
  );
}

function fmt(file: string, err: z.ZodError): string[] {
  return err.issues.map((i) => `${file}: ${i.path.join(".") || "(root)"}: ${i.message}`);
}

export const NOISE_ID = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Read noise library folders (`<id>.yaml`, each a NoiseSource). The pack's
 * own `noise/` folder comes first; an id defined twice is a problem.
 */
export function loadNoiseLibrary(dirs: string[]): { library: Map<string, NoiseSource>; files: Map<string, string>; problems: string[] } {
  const library = new Map<string, NoiseSource>();
  const files = new Map<string, string>();
  const problems: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) {
      if (!/\.ya?ml$/.test(f)) continue;
      const id = f.replace(/\.ya?ml$/, "");
      const file = path.join(dir, f);
      if (!NOISE_ID.test(id)) {
        problems.push(`${file}: noise profile id "${id}" must be lowercase letters, digits, - or _`);
        continue;
      }
      if (files.has(id)) {
        problems.push(`noise profile ${id} defined twice: ${files.get(id)} and ${file}`);
        continue;
      }
      files.set(id, file);
      library.set(id, readYaml(file) as NoiseSource);
    }
  }
  // Every library entry must compile on its own.
  for (const [id, src] of library) {
    try {
      compileNoise(src, library, [id]);
    } catch (err) {
      if (!(err instanceof NoiseSourceError)) throw err;
      problems.push(...err.problems.map((p) => `${files.get(id)}: ${p}`));
    }
  }
  return { library, files, problems };
}

/** Parse one person file and compile its noise. Problems are prefixed with `label`. */
export function resolvePerson(raw: unknown, library: NoiseLibrary, label: string): { person?: Person; problems: string[] } {
  const res = PersonFileSchema.safeParse(raw);
  if (!res.success) return { problems: fmt(label, res.error) };
  try {
    const noise = compileNoise(res.data.noise, library);
    const person = PersonSchema.parse({ ...res.data, noise });
    return { person, problems: [] };
  } catch (err) {
    if (err instanceof NoiseSourceError) return { problems: err.problems.map((p) => `${label}: noise.${p}`) };
    throw err;
  }
}

export class FolderPackSource implements PackSource {
  constructor(
    private readonly dir: string,
    private readonly opts: PackLoadOptions = {},
  ) {}

  async load(): Promise<CompanyPack> {
    const problems: string[] = [];
    const dir = path.resolve(this.dir);
    const companyRes = CompanySchema.safeParse(readYaml(path.join(dir, "company.yaml")));
    if (!companyRes.success) problems.push(...fmt("company.yaml", companyRes.error));
    const orgRes = OrgSchema.safeParse(readYaml(path.join(dir, "org.yaml")));
    if (!orgRes.success) problems.push(...fmt("org.yaml", orgRes.error));

    const noise = loadNoiseLibrary([path.join(dir, "noise"), ...(this.opts.noiseLibraries ?? []).map((d) => path.resolve(d))]);
    problems.push(...noise.problems);

    const people: Person[] = [];
    const peopleDir = path.join(dir, "people");
    for (const f of existsSync(peopleDir) ? readdirSync(peopleDir).sort() : []) {
      if (!f.endsWith(".yaml")) continue;
      const res = resolvePerson(readYaml(path.join(peopleDir, f)), noise.library, `people/${f}`);
      problems.push(...res.problems);
      if (res.person) people.push(res.person);
    }

    const instructionsFile = path.join(dir, "instructions.md");
    const pack: CompanyPack = {
      dir,
      company: companyRes.data!,
      org: orgRes.data!,
      people,
      instructions: existsSync(instructionsFile) ? readFileSync(instructionsFile, "utf8") : "",
      skills: readMdDir(path.join(dir, "skills")),
      sops: readMdDir(path.join(dir, "sops")),
    };
    if (problems.length === 0) problems.push(...crossCheck(pack));
    if (problems.length) throw new PackValidationError(problems);
    return pack;
  }
}

/** Referential integrity: every id a person or team points at must exist. */
export function crossCheck(pack: CompanyPack): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const p of pack.people) {
    if (ids.has(p.id)) problems.push(`duplicate person id ${p.id}`);
    ids.add(p.id);
  }
  const teams = new Set(pack.org.teams.map((t) => t.id));
  for (const t of pack.org.teams) {
    if (t.lead && !ids.has(t.lead)) problems.push(`team ${t.id}: lead ${t.lead} is not a person`);
    if (t.parent && !teams.has(t.parent)) problems.push(`team ${t.id}: parent ${t.parent} is not a team`);
  }
  for (const p of pack.people) {
    if (!teams.has(p.team)) problems.push(`${p.id}: team ${p.team} not in org.yaml`);
    if (p.reports_to && !ids.has(p.reports_to)) problems.push(`${p.id}: reports_to ${p.reports_to} unknown`);
    for (const other of Object.keys(p.relationships)) {
      if (!ids.has(other)) problems.push(`${p.id}: relationship to unknown person ${other}`);
    }
    if (p.role.source && !existsSync(path.join(pack.dir, p.role.source))) {
      problems.push(`${p.id}: role source ${p.role.source} not found`);
    }
  }
  // Reporting lines must not form a cycle.
  for (const p of pack.people) {
    const seen = new Set<string>();
    let cur: string | null = p.id;
    while (cur) {
      if (seen.has(cur)) {
        problems.push(`reporting cycle through ${p.id}`);
        break;
      }
      seen.add(cur);
      cur = pack.people.find((x) => x.id === cur)?.reports_to ?? null;
    }
  }
  return problems;
}

export const loadPack = (dir: string, opts: PackLoadOptions = {}): Promise<CompanyPack> => new FolderPackSource(dir, opts).load();
