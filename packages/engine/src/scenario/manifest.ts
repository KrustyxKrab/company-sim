// Scenario manifest: the contract of a run. Injected input state + task +
// success criteria + budget + stop rule + noise dials + seeds.

import { readFileSync } from "node:fs";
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
