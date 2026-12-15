// MCP server for the company simulator. Everything the CLI does is a tool
// here, so an AI client can run the simulator end to end with no API key:
//   pack     create, edit, list and delete employees and noise profiles; the
//            employee tools take exactly the person file schema
//            (`PersonFileSchema`, the one `sim validate` uses)
//   runs     start a run, watch it, stop it, chat with one person
//   models   the run's model calls go to your own key, to the client's model
//            via MCP sampling, or to the client as "turns" it answers itself
//   data     read the event log and the report
//   guide    a prompt and a resource that explain the workflow

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { summariseEnsemble, compareResults, inputsFromEvents, NewCompanySchema, openScenario, PackEditError, PersonFileSchema, ScenarioInputSchema, ScenarioSchema, scenarioYaml, SuccessCheckSchema, TeamSchema, TierSchema, type Scenario } from "@company-sim/engine";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { RunManager } from "./runs.ts";
import { registerGroundingTools } from "./grounding.ts";
import { GUIDE } from "./guide.ts";
import { Workspace, type WorkspaceOptions } from "./workspace.ts";
import { registerSetupTools } from "./setup.ts";

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (problems: string[]): CallToolResult => ({ isError: true, content: [{ type: "text", text: `Rejected, nothing was written:\n- ${problems.join("\n- ")}` }] });

/** Run a tool body; validation problems and usage errors come back as tool errors, not protocol errors. */
async function guard(fn: () => unknown): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof PackEditError) return fail(err.problems);
    if (err instanceof Error) return { isError: true, content: [{ type: "text", text: err.message }] };
    throw err;
  }
}

export interface ServerOptions extends WorkspaceOptions {
  /** Fail a client turn nobody answers within this time. Default: wait forever. */
  turnTimeoutMs?: number;
}

/** The full noise schema is in create_employee's input; repeating it here would triple the tool list's size. */
const NoiseArg = z
  .record(z.unknown())
  .describe("A noise source, same fields as create_employee's `noise` (mbti, big_five, hexaco, interview, profile, traits, biases, slips, voice, private_goal). Validated on the server.");

const NOISE_HELP =
  "`noise` is any noise source: a full profile (mbti as four 0..1 preference strengths, traits, biases, slips, voice), " +
  "or real personality data that is compiled into one: `mbti` as a letter type (\"INTJ\", \"ENFP-T\") or test percentages with `range: [0, 100]`, " +
  "`big_five` or `hexaco` domain scores with their `range` (e.g. [1, 5]), and `interview` estimates with quotes and evidence. " +
  "`profile: <id>` extends a saved noise profile. Explicit fields win over derived ones; every derived field is recorded in provenance.";

/**
 * The company simulator as one MCP server. Works with no company yet: the
 * guided setup (setup_status, the `setup` prompt) creates and selects one.
 */
export function createSimServer(opts: ServerOptions = {}, shared?: Shared): McpServer {
  const { ws, runs } = shared ?? createShared(opts);
  const server = new McpServer({ name: "company-sim", version: "0.3.0" }, { instructions: GUIDE.instructions });
  registerCompanyTools(server, ws);
  registerSimTools(server, runs, ws);
  registerSetupTools(server, ws, runs);
  registerGuide(server);
  registerGroundingTools(server, ws);

  server.registerTool(
    "list_employees",
    {
      title: "List employees",
      description: "List the employees (people) of the Company Pack with id, name, title, team, manager, MBTI type and model tier.",
      inputSchema: { team: z.string().optional().describe("Only this team id"), reports_to: z.string().optional().describe("Only direct reports of this person id") },
      annotations: { readOnlyHint: true },
    },
    async (args) => guard(() => ws.editor().listEmployees(args)),
  );

  server.registerTool(
    "get_employee",
    {
      title: "Get employee",
      description: "One employee: `source` is the file as written, `resolved` is the Person the simulator uses (noise compiled, defaults filled).",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => guard(() => ws.editor().getEmployee(id)),
  );

  server.registerTool(
    "create_employee",
    {
      title: "Create employee",
      description:
        "Create an employee as people/<id>.yaml. Fields are 1:1 the person schema: id, name, team, reports_to, role, subscriptions, " +
        "working_hours, attention_budget, tier, relationships, state_scope, noise. The team must exist (see list_teams) and every " +
        "referenced person must exist. Nothing is written if the pack would become invalid. " +
        NOISE_HELP,
      inputSchema: PersonFileSchema.omit({ grounding: true }).shape,
    },
    async (person) => guard(() => ({ created: ws.editor().createEmployee(person), file: `people/${person.id}.yaml` })),
  );

  server.registerTool(
    "update_employee",
    {
      title: "Edit employee",
      description:
        "Edit an employee. `patch` has the same fields as create_employee but only the ones to change: objects merge key by key " +
        "(e.g. { role: { approval_limit_eur: 5000 } }), arrays and values replace. Set `replace: true` to send the whole employee " +
        "instead. The id cannot change. Nothing is written if the pack would become invalid. " +
        NOISE_HELP,
      inputSchema: {
        id: z.string(),
        patch: z.record(z.unknown()).describe("Fields to change, same shape as create_employee"),
        replace: z.boolean().default(false),
      },
    },
    async ({ id, patch, replace }) => guard(() => ({ updated: ws.editor().updateEmployee(id, patch, { replace }) })),
  );

  server.registerTool(
    "delete_employee",
    {
      title: "Delete employee",
      description: "Delete an employee's file. Refused while anyone still reports to them, has a relationship with them, or a team names them as lead.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      guard(() => {
        ws.editor().deleteEmployee(id);
        return { deleted: id };
      }),
  );

  server.registerTool(
    "list_teams",
    {
      title: "List teams",
      description: "Teams from org.yaml (id, name, lead, parent). An employee's `team` must be one of these ids.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      guard(() => {
        return ws.editor().listTeams();
      }),
  );

  server.registerTool(
    "list_noise_profiles",
    {
      title: "List noise profiles",
      description: "Saved noise profiles (pack noise/ folder plus extra library folders) that employees can extend with `noise: { profile: <id> }`.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => ws.editor().listNoiseProfiles()),
  );

  server.registerTool(
    "preview_noise",
    {
      title: "Preview noise",
      description: "Compile a noise source without saving it and return the resulting profile with provenance. " + NOISE_HELP,
      inputSchema: { noise: NoiseArg },
      annotations: { readOnlyHint: true },
    },
    async ({ noise }) => guard(() => ws.editor().previewNoise(noise)),
  );

  server.registerTool(
    "save_noise_profile",
    {
      title: "Save noise profile",
      description: "Save a noise source as noise/<id>.yaml in the pack, e.g. from a personality test or interview, so employees can reuse it. " + NOISE_HELP,
      inputSchema: { id: z.string(), noise: NoiseArg, overwrite: z.boolean().default(false) },
    },
    async ({ id, noise, overwrite }) => guard(() => ({ saved: `noise/${id}.yaml`, profile: ws.editor().saveNoiseProfile(id, noise, { overwrite }) })),
  );

  server.registerTool(
    "validate_pack",
    {
      title: "Validate pack",
      description: "Check the whole Company Pack as it is on disk and list every problem (empty list means valid).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => ({ problems: ws.editor().validate() })),
  );

  return server;
}

/** Workspace and runs that several MCP sessions (HTTP) share. */
export interface Shared {
  ws: Workspace;
  runs: RunManager;
}
export function createShared(opts: ServerOptions = {}): Shared {
  const ws = new Workspace(opts);
  return { ws, runs: new RunManager({ runsDir: ws.runsDir, noiseLibraries: ws.noiseLibraries, turnTimeoutMs: opts.turnTimeoutMs }) };
}

/** Server with one pack active from the start (as before the workspace existed). */
export const createPackServer = (packDir: string, opts: ServerOptions = {}): McpServer => createSimServer({ ...opts, pack: packDir });

function registerCompanyTools(server: McpServer, ws: Workspace) {
  server.registerTool(
    "list_companies",
    {
      title: "List companies",
      description: "Company Packs in this workspace (packs/), with people count and which one is active. Employee tools work on the active one.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => ws.companies()),
  );

  server.registerTool(
    "select_company",
    {
      title: "Select company",
      description: "Make a company the active one for employee, team and noise tools. Remembered for the next session.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => guard(() => ({ active: id, dir: path.relative(ws.root, ws.select(id).dir) })),
  );

  server.registerTool(
    "create_company",
    {
      title: "Create company",
      description:
        "Create a new Company Pack (packs/<id>/) from the company schema plus its teams, and make it active. Team leads must be null for now; " +
        "create the people with create_employee, then set leads with update_team. Fields: id, name, language, summary, identity {mission, culture, tone}, " +
        "bmc (business model canvas), financials, initial_state (KPIs, budgets, projects the simulation can change), topics (vocabulary with keywords), " +
        "channels, teams, instructions (how this company works, read by every employee).",
      inputSchema: NewCompanySchema.shape,
    },
    async (company) =>
      guard(() => {
        const ed = ws.create(company);
        return { created: company.id, dir: path.relative(ws.root, ed.dir), next: "add people with create_employee, then update_team to set leads, then validate_pack" };
      }),
  );

  server.registerTool(
    "update_team",
    {
      title: "Add or edit team",
      description: "Add a team or change one (name, lead, parent) in the active company's org.yaml. The lead must be an existing employee.",
      inputSchema: TeamSchema.shape,
    },
    async (team) => guard(() => ws.editor().upsertTeam(team)),
  );
}

function scenarioFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => path.join(dir, f)) : [];
}

function registerSimTools(server: McpServer, runs: RunManager, ws: Workspace) {
  const scenariosDir = ws.scenariosDir;
  /** A saved test if named, else the named or active company with defaults: the simulation is open. */
  const target = (a: { scenario?: string; company?: string }): { scenarioFile?: string; base?: Scenario } => {
    if (a.scenario) return { scenarioFile: resolveScenario(a.scenario) };
    const dir = a.company ? path.join(ws.packsDir, a.company) : ws.activeDir();
    if (!dir || !existsSync(path.join(dir, "company.yaml"))) {
      throw new Error(a.company ? `no company "${a.company}" (see list_companies)` : "no company selected: select_company or create_company first (setup_status shows every step)");
    }
    return { base: openScenario(dir) };
  };
  const needInputs = (t: { scenarioFile?: string }, inputs?: unknown[]) => {
    if (!t.scenarioFile && !inputs?.length) {
      throw new Error("nothing to test: pass inputs (an email, offer, idea, policy, news or state change, at a simulated day/hour), or a saved test as scenario");
    }
  };
  const resolveScenario = (ref: string) => {
    if (existsSync(ref)) return path.resolve(ref);
    for (const f of scenarioFiles(scenariosDir)) {
      const raw = YAML.parse(readFileSync(f, "utf8"));
      if (raw?.id === ref || path.basename(f).replace(/\.ya?ml$/, "") === ref) return f;
    }
    throw new Error(`no scenario "${ref}" (give a path or an id from list_scenarios)`);
  };
  const Models = z
    .enum(["auto", "byok", "sampling", "client", "offline"])
    .default("auto")
    .describe(
      "Where model calls go. byok: the server's own provider key. sampling: your (the client's) model via MCP sampling. " +
        "client: you answer each call with pending_turns/answer_turns. offline: heuristics only. auto: byok if a key is set, else sampling if supported, else client.",
    );

  server.registerTool(
    "list_scenarios",
    {
      title: "List saved tests",
      description: "Saved tests (scenario files) that can be replayed with start_run { scenario: id }: id, title, company, task, number of inputs and success checks. You do not need one to run: start_run { inputs } tests anything against the company directly.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      guard(() =>
        scenarioFiles(scenariosDir).map((f) => {
          const res = ScenarioSchema.safeParse(YAML.parse(readFileSync(f, "utf8")));
          if (!res.success) return { file: path.relative(process.cwd(), f), valid: false };
          const s = res.data;
          return { id: s.id, title: s.title, file: path.relative(process.cwd(), f), pack: s.pack, task: s.task, inputs: s.inputs.length, success_checks: s.success.length };
        }),
      ),
  );

  server.registerTool(
    "start_run",
    {
      title: "Start simulation run",
      description:
        "Start a scenario run in the background and return its world id. Poll run_status. With models=client the run waits on you: " +
        "call pending_turns, answer each with answer_turns, repeat until run_status says finished, then get_report.",
      inputSchema: {
        scenario: z.string().optional().describe("A saved test to replay (id from list_scenarios or a path). Leave out to test against the company directly with `inputs`"),
        company: z.string().optional().describe("Company id; default the active one. Used when no scenario is given"),
        models: Models,
        world: z.string().optional().describe("World id; default <company or test>-run-<time>"),
        heuristic_tiers: z.array(TierSchema).optional().describe('Tiers answered by heuristics instead of a model. Default ["T1"] for client turns (fewer round trips), none otherwise'),
        max_sim_days: z.number().positive().optional(),
        max_wakes: z.number().int().positive().optional(),
        runtime: z.enum(["inproc", "worker"]).default("inproc"),
        inputs: z
          .array(ScenarioInputSchema)
          .optional()
          .describe("What to test, sent into the company at a simulated day/hour: an email or chat to someone, an offer, an idea, a policy, news, or a state change (patches). Added to a saved test's own inputs"),
        replace_inputs: z.boolean().default(false).describe("Use only `inputs`, dropping the scenario's own"),
        task: z.string().optional().describe("What the run should find out; shown in the report"),
        uncertainty: z.number().min(0).max(3).optional().describe("Spread for values we are unsure about (drawn per run from their confidence). 0 = best estimates only; default the scenario's, 1"),
      },
    },
    async (a) =>
      guard(async () => {
        const t = target(a);
        needInputs(t, a.inputs);
        const run = await runs.start(server.server, {
          uncertaintyScale: a.uncertainty,
          ...t,
          kind: "run",
          models: a.models,
          world: a.world,
          runtime: a.runtime,
          heuristicTiers: a.heuristic_tiers,
          maxSimDays: a.max_sim_days,
          maxWakes: a.max_wakes,
          inputs: a.inputs,
          replaceInputs: a.replace_inputs,
          task: a.task,
        });
        return runs.info(run.info.world);
      }),
  );

  server.registerTool(
    "run_status",
    {
      title: "Run status",
      description: "Status of one world (or all open worlds): running/finished/stopped/failed, simulated time, routing stats, model calls, spend, pending client turns.",
      inputSchema: { world: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ world }) => guard(() => (world ? runs.info(world) : runs.list())),
  );

  server.registerTool(
    "pending_turns",
    {
      title: "Pending model turns",
      description:
        "Model calls waiting for you (models=client). Each turn has a system prompt (who the employee is, company context) and a user prompt " +
        "ending with the exact JSON shape to reply with. Think as that person and answer with answer_turns; reply with the JSON object only.",
      inputSchema: { world: z.string().optional(), limit: z.number().int().min(1).max(50).default(5) },
      annotations: { readOnlyHint: true },
    },
    async ({ world, limit }) => guard(() => {
      const all = runs.turns.pending(world);
      return { total: all.length, turns: all.slice(0, limit) };
    }),
  );

  server.registerTool(
    "answer_turns",
    {
      title: "Answer model turns",
      description: "Answer pending turns. `text` is the JSON object the prompt asked for, as a string or an object. Invalid answers are sent back once as a new turn with the validation error.",
      inputSchema: {
        answers: z.array(z.object({ id: z.string(), text: z.union([z.string(), z.record(z.unknown())]) })).min(1),
      },
    },
    async ({ answers }) =>
      guard(() => {
        const accepted: string[] = [];
        const unknown: string[] = [];
        for (const a of answers) (runs.turns.answer(a.id, typeof a.text === "string" ? a.text : JSON.stringify(a.text)) ? accepted : unknown).push(a.id);
        return { accepted, unknown, still_pending: runs.turns.pending().length };
      }),
  );

  server.registerTool(
    "stop_run",
    {
      title: "Stop run",
      description: "Stop a running world after its current step; pending turns are cancelled. The event log and a report are kept.",
      inputSchema: { world: z.string() },
    },
    async ({ world }) => guard(() => runs.stop(world)),
  );

  server.registerTool(
    "chat_employee",
    {
      title: "Chat with an employee",
      description:
        "Talk to one person. Without `world`, opens a quiet chat world for the active company (or `company`, or a saved test). Returns their replies, or done=false after wait_seconds " +
        "(with models=client, answer pending_turns, then call get_chat_replies).",
      inputSchema: {
        person: z.string(),
        text: z.string(),
        world: z.string().optional().describe("An open world (from start_run or an earlier chat)"),
        scenario: z.string().optional().describe("A saved test to open the chat world from; default the active company"),
        company: z.string().optional().describe("Company id for a new chat world; default the active one"),
        models: Models,
        wait_seconds: z.number().min(0).max(120).default(20),
      },
    },
    async (a) =>
      guard(async () => {
        let world = a.world;
        if (!world) {
          world = (await runs.start(server.server, { ...target(a), kind: "chat", models: a.models })).info.world;
        }
        const res = await runs.chat(world, a.person, a.text, a.wait_seconds * 1000);
        return { world, ...res, pending_turns: runs.turns.pending(world).length };
      }),
  );

  server.registerTool(
    "get_chat_replies",
    {
      title: "Get chat replies",
      description: "Replies received in a chat world so far, after a given event seq.",
      inputSchema: { world: z.string(), after_seq: z.number().int().default(0) },
      annotations: { readOnlyHint: true },
    },
    async ({ world, after_seq }) => guard(() => ({ ...runs.get(world).chatReplies.filter((r) => r.seq > after_seq), status: runs.info(world).status })),
  );

  server.registerTool(
    "read_events",
    {
      title: "Read events",
      description: "The world's append-only event log (the single source of truth): filter by type, agent and seq range.",
      inputSchema: {
        world: z.string(),
        types: z.array(z.string()).optional().describe("e.g. message.sent, agent.woke, state.changed"),
        agent: z.string().optional(),
        from_seq: z.number().int().optional(),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      guard(async () => {
        const events = await runs.get(a.world).sim.store.read(a.world, { types: a.types, agent: a.agent, fromSeq: a.from_seq });
        return { total: events.length, events: events.slice(0, a.limit) };
      }),
  );

  server.registerTool(
    "get_report",
    {
      title: "Get report",
      description: "Markdown report of a world: outcome checks with evidence event ids, routing funnel, cost, conversation trail, Change Receipt.",
      inputSchema: { world: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ world }) =>
      guard(async () => {
        const { markdown, checks } = await runs.get(world).sim.report();
        return { status: runs.info(world).status, checks, markdown };
      }),
  );

  server.registerTool(
    "get_result",
    {
      title: "Get result",
      description:
        "Machine-readable result of a world, built only from its event log, for agents that iterate on an input. Per input: reach funnel, " +
        "per-person outcome (acted, noted, ignored, below_threshold, not_reached) with reasons, replies, internal messages, concerns raised, " +
        "rejected actions; checks; and `signals`: what to change next, each with a suggestion and the event ids it rests on (read them with read_events). " +
        "Works on open and closed worlds. Check run.evidence_quality: heuristics_only means no model decided anything.",
      inputSchema: {
        world: z.string(),
        scenario: z.string().optional().describe("Only for a closed world without result.json: rebuild from the log with this scenario's company"),
        include: z.array(z.enum(["checks", "inputs", "signals", "usage"])).optional().describe("Sections to return; default all"),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      guard(async () => {
        const { status, result } = await runs.result(a.world, a.scenario ? resolveScenario(a.scenario) : undefined);
        if (!a.include) return { status, ...result };
        const { checks, inputs, signals, usage, ...head } = result;
        const parts = { checks, inputs, signals, usage };
        return { status, ...head, ...Object.fromEntries(a.include.map((k) => [k, parts[k]])) };
      }),
  );

  server.registerTool(
    "compare_runs",
    {
      title: "Compare runs",
      description:
        "Side by side for runs of variants of the same input (e.g. two versions of an email): checks passed, replies, acted, ignored, " +
        "concern categories and high-severity signals. Use it to pick the better variant, then get_result on it for the why.",
      inputSchema: { worlds: z.array(z.string()).min(2).max(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ worlds }) =>
      guard(async () => {
        const results = await Promise.all(worlds.map(async (w) => (await runs.result(w)).result));
        return { runs: compareResults(results) };
      }),
  );

  server.registerTool(
    "start_ensemble",
    {
      title: "Start an ensemble of runs",
      description:
        "Run the same scenario and inputs several times with different seeds. Values we are unsure about (low confidence grounding, priors, defaults) " +
        "are drawn anew in each run, and the human noise differs too. Then call get_ensemble_result with the worlds: it reports how often each person " +
        "acted, how often each check passed, and which unknown values changed the outcome. With models=client every run asks you for turns.",
      inputSchema: {
        scenario: z.string().optional().describe("A saved test; leave out to test the company directly with `inputs`"),
        company: z.string().optional().describe("Company id; default the active one"),
        runs: z.number().int().min(2).max(20).default(5),
        models: Models,
        inputs: z.array(ScenarioInputSchema).optional(),
        replace_inputs: z.boolean().default(false),
        task: z.string().optional(),
        max_sim_days: z.number().positive().optional(),
        max_wakes: z.number().int().positive().optional(),
        heuristic_tiers: z.array(TierSchema).optional(),
        uncertainty: z.number().min(0).max(3).optional().describe("Spread multiplier for uncertain values; default 1"),
      },
    },
    async (a) =>
      guard(async () => {
        const t = target(a);
        needInputs(t, a.inputs);
        const base = t.scenarioFile ? path.basename(t.scenarioFile).replace(/\.ya?ml$/, "") : path.basename(t.base!.packDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const worlds: string[] = [];
        for (let i = 0; i < a.runs; i++) {
          const run = await runs.start(server.server, {
            ...t,
            kind: "run",
            models: a.models,
            world: `${base}-ens-${stamp}-${i + 1}`,
            seed: `ens-${stamp}-${i + 1}`,
            inputs: a.inputs,
            replaceInputs: a.replace_inputs,
            task: a.task,
            maxSimDays: a.max_sim_days,
            maxWakes: a.max_wakes,
            heuristicTiers: a.heuristic_tiers,
            uncertaintyScale: a.uncertainty,
          });
          worlds.push(run.info.world);
        }
        return { worlds, next: "Wait until run_status shows every world finished (answer pending_turns if models=client), then get_ensemble_result { worlds }." };
      }),
  );

  server.registerTool(
    "get_ensemble_result",
    {
      title: "Ensemble result",
      description:
        "Combine runs of the same inputs (from start_ensemble): per input and person the share of runs per outcome and whether it is stable, " +
        "the pass rate of each check, and drivers: unknown values whose draws separate runs where a person acted from runs where they did not. " +
        "Ground the drivers first (they matter most for this question).",
      inputSchema: { worlds: z.array(z.string()).min(2).max(20) },
      annotations: { readOnlyHint: true },
    },
    async ({ worlds }) =>
      guard(async () => {
        const results = await Promise.all(worlds.map(async (w) => (await runs.result(w)).result));
        return summariseEnsemble(
          results.map((r) => ({
            world: r.world,
            outcomes: r.inputs.map((i) => Object.fromEntries(i.people.map((p) => [p.id, p.outcome]))),
            checks: Object.fromEntries(r.checks.map((c) => [c.label, c.passed])),
            draws: r.uncertainty?.draws ?? [],
          })),
        );
      }),
  );

  server.registerTool(
    "save_test",
    {
      title: "Save a test",
      description:
        "Save what was sent into a world (its inputs: emails, offers, news, chats) as a repeatable test in scenarios/<id>.yaml, with optional success checks. " +
        "Replay it later with start_run { scenario: id } or start_ensemble, e.g. after changing the company or to compare variants.",
      inputSchema: {
        world: z.string(),
        id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
        title: z.string().optional(),
        task: z.string().optional().describe("What the test should find out"),
        success: z.array(SuccessCheckSchema).default([]),
        overwrite: z.boolean().default(false),
      },
    },
    async (a) =>
      guard(async () => {
        const r = runs.get(a.world);
        const inputs = inputsFromEvents(await r.sim.store.read(a.world));
        if (!inputs.length) throw new Error(`world ${a.world} received no inputs yet`);
        const file = path.join(scenariosDir, `${a.id}.yaml`);
        if (existsSync(file) && !a.overwrite) throw new Error(`a test named ${a.id} exists (overwrite: true to replace it)`);
        const base = openScenario(r.sim.pack.dir);
        mkdirSync(scenariosDir, { recursive: true });
        writeFileSync(file, scenarioYaml({ ...base, id: a.id, title: a.title ?? a.id, task: a.task ?? "", inputs, success: a.success }, file));
        return { saved: path.relative(process.cwd(), file), inputs: inputs.length, checks: a.success.length };
      }),
  );

  server.registerTool(
    "close_world",
    {
      title: "Close world",
      description: "Stop if needed and close a world, freeing its resources. Its event log stays on disk.",
      inputSchema: { world: z.string() },
    },
    async ({ world }) =>
      guard(async () => {
        await runs.close(world);
        return { closed: world };
      }),
  );
}

function registerGuide(server: McpServer) {
  server.registerResource("guide", "company-sim://guide", { title: "How to use the company simulator", mimeType: "text/markdown" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: GUIDE.markdown }],
  }));
  server.registerPrompt(
    "simulate",
    {
      title: "Simulate an idea in a company",
      description: "Walks through testing an idea, product or contact against a simulated company, with you as the model.",
      argsSchema: { idea: z.string().describe("What to test, e.g. a cold email or a product pitch"), scenario: z.string().optional() },
    },
    ({ idea, scenario }) => ({
      messages: [{ role: "user", content: { type: "text", text: GUIDE.prompt(idea, scenario) } }],
    }),
  );
}
