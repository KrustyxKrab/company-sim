// Scenario manifest: the contract of a run. Injected input state + task +
// success criteria + budget + stop rule + noise dials + seeds.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

const At = z.object({ day: z.number().int().nonnegative().default(0), hour: z.number().min(0).max(24) });

export const ScenarioInputSchema = z.object({
  at: At,
  kind: z.enum(["email", "chat", "offer", "idea", "policy", "news", "state"]),
  /** Recipients (person ids). Empty = broadcast; relevance routing decides who notices. */
  to: z.array(z.string()).default([]),
  /** External sender, e.g. "Lena Vogt (Portlytics GmbH)". */
  from: z.string().optional(),
  channel: z.enum(["email", "chat", "meeting", "press", "intranet"]).default("email"),
  title: z.string().optional(),
  body: z.string().default(""),
  patches: z
    .array(z.object({ path: z.string(), op: z.enum(["set", "inc", "append"]).default("set"), value: z.unknown() }))
    .default([]),
  topics: z.array(z.string()).default([]),
});
export type ScenarioInput = z.infer<typeof ScenarioInputSchema>;

export const SuccessCheckSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reply_to_sender"), sender: z.string().optional(), label: z.string().optional() }),
  z.object({ kind: z.literal("woke"), agent: z.string(), label: z.string().optional() }),
  z.object({
    kind: z.literal("state"),
    path: z.string(),
    op: z.enum(["exists", "eq", "gte", "lte", "contains"]),
    value: z.unknown().optional(),
    label: z.string().optional(),
  }),
  z.object({ kind: z.literal("message_mentions"), pattern: z.string(), label: z.string().optional() }),
]);
export type SuccessCheck = z.infer<typeof SuccessCheckSchema>;

export const ScenarioSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Pack folder, relative to the manifest. */
  pack: z.string(),
  /** Extra noise profile library folders (bring-your-own personality data), relative to the manifest. */
  noise_libraries: z.array(z.string()).default([]),
  seed: z.union([z.string(), z.number()]).transform(String).default("1"),
  start: At.default({ day: 0, hour: 8 }),
  task: z.string().default(""),
  inputs: z.array(ScenarioInputSchema).default([]),
  success: z.array(SuccessCheckSchema).default([]),
  budget: z
    .object({
      max_spend_usd: z.number().positive().default(2),
      max_wakes: z.number().int().positive().default(300),
      max_sim_days: z.number().positive().default(5),
      max_wall_seconds: z.number().positive().default(900),
    })
    .default({}),
  dials: z
    .object({
      humanness: z.number().min(0).max(1).default(0.6),
      trait: z.number().min(0).max(1).default(1),
      daily: z.number().min(0).max(1).default(1),
      situation: z.number().min(0).max(1).default(1),
      biases: z.number().min(0).max(1).default(1),
      slips: z.number().min(0).max(1).default(1),
      social: z.number().min(0).max(1).default(1),
      life: z.number().min(0).max(1).default(1),
      off_script: z.number().min(0).max(1).default(1),
    })
    .default({}),
  /**
   * Values we are unsure about vary per run: each run draws them around their best estimate with a
   * spread set by their confidence (grounding/uncertainty.ts). scale 0 = always the best estimate.
   */
  uncertainty: z.object({ scale: z.number().min(0).max(3).default(1) }).default({}),
  approvals: z.enum(["watch", "in_loop"]).default("watch"),
  runtime: z.enum(["inproc", "worker"]).default("worker"),
  /** Max agent loop steps per wake. */
  max_steps: z.number().int().min(1).max(5).default(3),
  concurrency: z.number().int().min(1).max(64).default(8),
});
export type Scenario = z.infer<typeof ScenarioSchema> & { file?: string; packDir: string; noiseLibraryDirs?: string[] };

export function loadScenario(file: string): Scenario {
  const raw = YAML.parse(readFileSync(file, "utf8"));
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`scenario ${file} invalid:\n- ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n- ")}`);
  }
  const base = path.dirname(file);
  return {
    ...parsed.data,
    file,
    packDir: path.resolve(base, parsed.data.pack),
    noiseLibraryDirs: parsed.data.noise_libraries.map((d) => path.resolve(base, d)),
  };
}

/**
 * A run needs only a company. Everything a scenario file holds (seed, start,
 * budget, dials, inputs, checks) has a default, so the simulation is open:
 * what you want to test comes in as inputs (an email, an offer, news, a
 * policy, a state change) while it runs, from the UI, the CLI or MCP.
 * A scenario file is a saved test: the same inputs and checks, replayable.
 */
export function openScenario(packDir: string, overrides: Partial<z.input<typeof ScenarioSchema>> = {}): Scenario {
  const parsed = ScenarioSchema.parse({ id: "open", title: "Open simulation", ...overrides, pack: packDir });
  return { ...parsed, packDir: path.resolve(packDir), noiseLibraryDirs: parsed.noise_libraries.map((d) => path.resolve(d)) };
}

/** Write a scenario as a saved test. The pack path is stored relative to the file. */
export function scenarioYaml(s: Scenario, file: string): string {
  const { file: _f, packDir, noiseLibraryDirs, ...rest } = s as Scenario & Record<string, unknown>;
  const dir = path.dirname(path.resolve(file));
  return YAML.stringify(
    {
      ...rest,
      pack: path.relative(dir, packDir) || ".",
      noise_libraries: (noiseLibraryDirs ?? []).map((d) => path.relative(dir, d)),
    },
    { lineWidth: 0 },
  );
}

/**
 * What to simulate, from a command-line argument: a scenario file (a saved
 * test), a company folder, a company id under packs/, or nothing (the company
 * selected in .company-sim/state.json, or the only one in packs/).
 */
export function resolveTarget(arg: string | undefined, root = process.cwd()): Scenario {
  const packsDir = path.join(root, "packs");
  const isPack = (d: string) => existsSync(path.join(d, "company.yaml"));
  if (arg && /\.ya?ml$/i.test(arg)) return loadScenario(path.resolve(root, arg));
  if (arg) {
    for (const d of [path.resolve(root, arg), path.join(packsDir, arg)]) if (isPack(d)) return openScenario(d);
    throw new Error(`${arg} is neither a scenario file nor a company (no company.yaml in ${arg} or packs/${arg})`);
  }
  const stateFile = path.join(root, ".company-sim", "state.json");
  const active = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as { active?: string }).active : undefined;
  if (active && isPack(path.join(packsDir, active))) return openScenario(path.join(packsDir, active));
  const all = existsSync(packsDir) ? readdirSync(packsDir).filter((d) => isPack(path.join(packsDir, d))) : [];
  if (all.length === 1) return openScenario(path.join(packsDir, all[0]!));
  throw new Error(
    all.length
      ? `several companies (${all.join(", ")}): name one, e.g. sim serve ${all[0]}`
      : "no company yet: create one with your AI client (\"set up the company simulator\") or copy a real one (ground_company)",
  );
}
