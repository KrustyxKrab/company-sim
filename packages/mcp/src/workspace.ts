// The workspace an MCP server works in: a folder of Company Packs, scenarios
// and runs, plus which company is active. The server can start with no
// company at all; the guided setup creates one and selects it. Setup choices
// (active company, hosting) persist in .company-sim/state.json so the next
// session continues where this one stopped.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { CompanySchema, PackEditError, PackEditor, scaffoldPack, type NewCompany, type PackLoadOptions } from "@company-sim/engine";

export interface WorkspaceState {
  active?: string;
  hosting?: { target: string; chosen_at: string; files: string[] };
  /** Company id being grounded (set_grounding_policy). */
  grounding_target?: string;
}

export interface WorkspaceOptions extends PackLoadOptions {
  /** Repository root; packs/, scenarios/, .runs/ and .company-sim/ live here. Default: cwd. */
  root?: string;
  packsDir?: string;
  scenariosDir?: string;
  runsDir?: string;
  /** Start with this pack active (overrides the saved state). */
  pack?: string;
}

export class Workspace {
  readonly root: string;
  readonly packsDir: string;
  readonly scenariosDir: string;
  readonly runsDir: string;
  private stateFile: string;
  private cached?: { dir: string; editor: PackEditor };

  constructor(private readonly opts: WorkspaceOptions = {}) {
    this.root = path.resolve(opts.root ?? ".");
    this.packsDir = path.resolve(this.root, opts.packsDir ?? "packs");
    this.scenariosDir = path.resolve(this.root, opts.scenariosDir ?? "scenarios");
    this.runsDir = path.resolve(this.root, opts.runsDir ?? ".runs");
    this.stateFile = path.join(this.root, ".company-sim", "state.json");
    if (opts.pack) {
      const dir = path.resolve(this.root, opts.pack);
      if (!existsSync(path.join(dir, "company.yaml"))) throw new Error(`${dir} is not a Company Pack (no company.yaml)`);
      this.cached = { dir, editor: new PackEditor(dir, opts) };
    }
  }

  get noiseLibraries(): string[] {
    return this.opts.noiseLibraries ?? [];
  }

  state(): WorkspaceState {
    if (!existsSync(this.stateFile)) return {};
    try {
      return JSON.parse(readFileSync(this.stateFile, "utf8")) as WorkspaceState;
    } catch {
      return {};
    }
  }

  saveState(patch: Partial<WorkspaceState>): WorkspaceState {
    const next = { ...this.state(), ...patch };
    mkdirSync(path.dirname(this.stateFile), { recursive: true });
    writeFileSync(this.stateFile, JSON.stringify(next, null, 2));
    return next;
  }

  /** Company Packs in packs/: id, name, people count. */
  companies(): Array<{ id: string; name: string; dir: string; people: number; active: boolean }> {
    if (!existsSync(this.packsDir)) return [];
    const activeDir = this.activeDir();
    return readdirSync(this.packsDir)
      .filter((d) => existsSync(path.join(this.packsDir, d, "company.yaml")))
      .sort()
      .map((d) => {
        const dir = path.join(this.packsDir, d);
        const c = CompanySchema.safeParse(YAML.parse(readFileSync(path.join(dir, "company.yaml"), "utf8")));
        const peopleDir = path.join(dir, "people");
        return {
          id: c.success ? c.data.id : d,
          name: c.success ? c.data.name : `${d} (company.yaml invalid)`,
          dir: path.relative(this.root, dir),
          people: existsSync(peopleDir) ? readdirSync(peopleDir).filter((f) => f.endsWith(".yaml")).length : 0,
          active: dir === activeDir,
        };
      });
  }

  activeDir(): string | undefined {
    if (this.cached) return this.cached.dir;
    const id = this.state().active;
    if (!id) return undefined;
    const dir = path.join(this.packsDir, id);
    return existsSync(path.join(dir, "company.yaml")) ? dir : undefined;
  }

  /** The active company's editor; tells the client what to do when there is none. */
  editor(): PackEditor {
    const dir = this.activeDir();
    if (!dir) {
      const ids = this.companies().map((c) => c.id);
      throw new PackEditError([
        `no company selected. ${ids.length ? `Pick one with select_company (${ids.join(", ")}) or create one` : "Create one"} with create_company; setup_status shows every step.`,
      ]);
    }
    if (this.cached?.dir !== dir) this.cached = { dir, editor: new PackEditor(dir, this.opts) };
    return this.cached.editor;
  }

  select(id: string): PackEditor {
    const dir = path.join(this.packsDir, id);
    if (!existsSync(path.join(dir, "company.yaml"))) throw new PackEditError([`no company "${id}" in ${path.relative(this.root, this.packsDir) || "."}`]);
    this.cached = { dir, editor: new PackEditor(dir, this.opts) };
    this.saveState({ active: id });
    return this.cached.editor;
  }

  create(input: NewCompany): PackEditor {
    const { company } = scaffoldPack(this.packsDir, input);
    return this.select(company.id);
  }
}
