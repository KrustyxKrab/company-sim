// Simulation runs driven over MCP. A run is a world in the background; the
// MCP tools start it, watch it, answer its model calls (client turns), read
// its events and fetch its report.
//
// Model backends, chosen per run:
//   byok      your own provider key (OPENCODE_API_KEY, ...), as on the CLI
//   sampling  the connected client's own model via MCP sampling/createMessage
//   client    client turns: every model call waits until the client answers
//             it with answer_turns; works with any MCP client
//   offline   deterministic heuristics, free, tests the machinery only
//   auto      byok if a key is set, else sampling if the client supports it,
//             else client turns

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  buildResult,
  ClientTurnQueue,
  createSim,
  createStore,
  loadPack,
  type RunResult,
  fmtSim,
  hasAnyKey,
  loadScenario,
  type ExternalCompleter,
  type RunStats,
  type Scenario,
  type ScenarioInput,
  type Tier,
} from "@company-sim/engine";

export type ModelChoice = "auto" | "byok" | "sampling" | "client" | "offline";
type Sim = Awaited<ReturnType<typeof createSim>>;

export interface RunInfo {
  world: string;
  scenario: string;
  kind: "run" | "chat";
  models: Exclude<ModelChoice, "auto">;
  heuristic_tiers: Tier[];
  status: "running" | "finished" | "stopped" | "failed";
  sim_time?: string;
  stats?: RunStats;
  spend_usd: number;
  model_calls: number;
  pending_turns: number;
  error?: string;
  report_file?: string;
  result_file?: string;
}

interface Run {
  info: Omit<RunInfo, "pending_turns" | "sim_time" | "spend_usd" | "model_calls">;
  sim: Sim;
  /** The current loop (whole run, or one chat exchange). */
  busy?: Promise<unknown>;
  chatReplies: Array<{ from: string; body: string; seq: number }>;
}

/** Tier -> MCP model preferences: cheap and fast for glances, smart for key roles. */
const PREFS: Record<Tier, { speedPriority: number; costPriority: number; intelligencePriority: number }> = {
  T1: { speedPriority: 0.9, costPriority: 0.9, intelligencePriority: 0.2 },
  T2: { speedPriority: 0.5, costPriority: 0.5, intelligencePriority: 0.6 },
  T3: { speedPriority: 0.2, costPriority: 0.2, intelligencePriority: 0.9 },
};

export function samplingCompleter(server: Server): ExternalCompleter {
  return {
    id: "mcp-sampling",
    async complete(req) {
      const res = await server.createMessage({
        systemPrompt: req.system,
        messages: [{ role: "user", content: { type: "text", text: req.user } }],
        maxTokens: req.maxTokens,
        temperature: req.temperature,
        includeContext: "none",
        modelPreferences: PREFS[req.tier],
        metadata: { purpose: req.purpose, tier: req.tier },
      });
      const content = Array.isArray(res.content) ? res.content : [res.content];
      const text = content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return { text, model: res.model };
    },
  };
}

export class RunManager {
  readonly turns: ClientTurnQueue;
  private runs = new Map<string, Run>();

  /**
   * One manager can serve many MCP sessions (HTTP): runs, worlds and the turn
   * queue are shared, so a client that reconnects finds its runs again. Each
   * run samples through the session that started it.
   */
  constructor(
    private readonly opts: { runsDir?: string; noiseLibraries?: string[]; turnTimeoutMs?: number } = {},
  ) {
    this.turns = new ClientTurnQueue({ timeoutMs: opts.turnTimeoutMs });
  }

  private get runsDir() {
    return path.resolve(this.opts.runsDir ?? ".runs");
  }

  /** Resolve "auto" against what is available right now. */
  resolveModels(choice: ModelChoice, server: Server): Exclude<ModelChoice, "auto"> {
    const canSample = !!server.getClientCapabilities()?.sampling;
    if (choice === "sampling" && !canSample) throw new Error("this MCP client does not support sampling; use models: client (client turns) or byok");
    if (choice === "byok" && !hasAnyKey()) throw new Error("no provider key set on the server (e.g. OPENCODE_API_KEY); use models: sampling or client");
    if (choice !== "auto") return choice;
    if (hasAnyKey()) return "byok";
    return canSample ? "sampling" : "client";
  }

  async start(server: Server, o: {
    /** A saved test (scenario file), or... */
    scenarioFile?: string;
    /** ...a company alone (openScenario): the simulation is open, inputs say what to test. */
    base?: Scenario;
    kind: "run" | "chat";
    models: ModelChoice;
    world?: string;
    runtime?: "inproc" | "worker";
    heuristicTiers?: Tier[];
    maxSimDays?: number;
    maxWakes?: number;
    /** Your own inputs (the idea, email, offer to test); added to the scenario's, or replacing them. */
    inputs?: ScenarioInput[];
    replaceInputs?: boolean;
    task?: string;
    /** Overrides the scenario's seed (ensembles use one seed per run). */
    seed?: string;
    /** Spread for uncertain values; 0 = best estimates only. Default: the scenario's (1). */
    uncertaintyScale?: number;
  }): Promise<Run> {
    const models = this.resolveModels(o.models, server);
    if (!o.base && !o.scenarioFile) throw new Error("give a company or a saved test");
    const loaded = o.base ?? loadScenario(o.scenarioFile!);
    const base: Scenario = { ...loaded, noiseLibraryDirs: [...(loaded.noiseLibraryDirs ?? []), ...(this.opts.noiseLibraries ?? [])] };
    const external = models === "sampling" || models === "client";
    const scenario: Scenario = {
      ...base,
      task: o.task ?? base.task,
      seed: o.seed ?? base.seed,
      uncertainty: o.uncertaintyScale !== undefined ? { scale: o.uncertaintyScale } : base.uncertainty,
      inputs: o.kind === "chat" ? [] : [...(o.replaceInputs ? [] : base.inputs), ...(o.inputs ?? [])],
      budget: {
        ...base.budget,
        ...(o.maxSimDays ? { max_sim_days: o.maxSimDays } : {}),
        ...(o.maxWakes ? { max_wakes: o.maxWakes } : {}),
        // A person or an assistant answering turns is slower than an API.
        ...(external ? { max_wall_seconds: Math.max(base.budget.max_wall_seconds, 6 * 3600) } : {}),
      },
    };
    // Client turns are a round trip each: keep T1 glances/summaries on heuristics by default.
    const heuristicTiers = o.heuristicTiers ?? (models === "client" ? (["T1"] as Tier[]) : []);
    const world = o.world ?? `${scenario.id}-${o.kind}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
    if (this.runs.has(world)) throw new Error(`world ${world} is already open`);

    const sim = await createSim({
      scenario,
      worldId: world,
      runsDir: this.runsDir,
      runtime: o.runtime ?? "inproc",
      mode: models === "offline" ? "offline" : models === "byok" ? "live" : "auto",
      external: models === "sampling" ? samplingCompleter(server) : models === "client" ? this.turns.completer(world) : undefined,
      heuristicTiers,
    });
    const run: Run = {
      info: { world, scenario: o.scenarioFile ? path.relative(process.cwd(), o.scenarioFile) : `company:${path.basename(loaded.packDir)}`, kind: o.kind, models, heuristic_tiers: heuristicTiers, status: "running" },
      sim,
      chatReplies: [],
    };
    this.runs.set(world, run);
    await sim.kernel.start();
    if (o.kind === "run") {
      run.busy = this.track(run, async () => {
        const stats = await sim.kernel.run();
        run.info.stats = stats;
        const { reportFile, resultFile } = await sim.finish({ models });
        run.info.report_file = reportFile;
        run.info.result_file = resultFile;
        if (run.info.status === "running") run.info.status = stats.stopReason === "stopped by user" ? "stopped" : "finished";
      });
    } else {
      run.info.status = "finished"; // idle chat world, ready for messages
    }
    return run;
  }

  private track(run: Run, fn: () => Promise<void>): Promise<void> {
    const p = fn().catch((err: Error) => {
      run.info.status = "failed";
      run.info.error = err.message;
    });
    run.busy = p.finally(() => {
      if (run.busy === p) run.busy = undefined;
    });
    return p;
  }

  get(world: string): Run {
    const r = this.runs.get(world);
    if (!r) throw new Error(`no open world ${world} (open: ${[...this.runs.keys()].join(", ") || "none"})`);
    return r;
  }

  info(world: string): RunInfo {
    const r = this.get(world);
    const meter = r.sim.gateway.meter;
    return {
      ...r.info,
      stats: r.info.stats ?? { ...r.sim.kernel.stats },
      sim_time: fmtSim(r.sim.kernel.now),
      spend_usd: Math.round(meter.cost_usd * 1e4) / 1e4,
      model_calls: meter.calls,
      pending_turns: this.turns.pending(world).length,
    };
  }

  list(): RunInfo[] {
    return [...this.runs.keys()].map((w) => this.info(w));
  }

  /** Send a chat message; resolves with the replies, or after `waitMs` with whatever has arrived. */
  async chat(world: string, person: string, text: string, waitMs: number): Promise<{ done: boolean; replies: Run["chatReplies"] }> {
    const r = this.get(world);
    if (r.busy) throw new Error(`world ${world} is busy (${r.info.kind === "run" ? "run in progress" : "previous chat still waiting for turns"}); answer pending turns or wait`);
    const p = r.sim.kernel.org.person(person);
    if (!p) throw new Error(`unknown person ${person}; try: ${r.sim.pack.people.map((x) => x.id).join(", ")}`);
    r.info.status = "running";
    const job = this.track(r, async () => {
      const events = await r.sim.kernel.chat(person, text);
      for (const e of events) {
        const from = e.source.replace(/^agent:/, "");
        r.chatReplies.push({ from: r.sim.kernel.org.person(from)?.name ?? from, body: String(e.payload.body ?? ""), seq: e.seq });
      }
      if (r.info.status === "running") r.info.status = "finished";
    });
    const before = r.chatReplies.length;
    const done = await Promise.race([job.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), waitMs))]);
    return { done, replies: r.chatReplies.slice(before) };
  }

  /**
   * The structured result of a world, built from its event log. Works for open
   * worlds (live, also mid-run), closed ones (their result.json) and, given the
   * scenario, any world whose log is in the store.
   */
  async result(world: string, scenarioFile?: string): Promise<{ status: string; result: RunResult }> {
    const open = this.runs.get(world);
    if (open) return { status: open.info.status, result: await open.sim.result() };
    if (scenarioFile) {
      const scn = loadScenario(scenarioFile);
      const pack = await loadPack(scn.packDir, { noiseLibraries: [...(scn.noiseLibraryDirs ?? []), ...(this.opts.noiseLibraries ?? [])] });
      const store = await createStore(this.runsDir);
      try {
        const events = await store.read(world);
        if (!events.length) throw new Error(`no events for world ${world}`);
        return { status: "closed", result: buildResult({ world, events, pack, success: scn.success, scenarioId: scn.id, task: scn.task }) };
      } finally {
        await store.close?.();
      }
    }
    const file = path.join(this.runsDir, world, "result.json");
    if (existsSync(file)) return { status: "closed", result: JSON.parse(readFileSync(file, "utf8")) as RunResult };
    throw new Error(`world ${world} is not open and has no result.json; pass its scenario to rebuild the result from the log`);
  }

  async stop(world: string): Promise<RunInfo> {
    const r = this.get(world);
    r.sim.kernel.stop();
    r.info.status = "stopped";
    this.turns.cancel(world);
    await r.busy;
    return this.info(world);
  }

  async close(world: string): Promise<void> {
    const r = this.get(world);
    if (r.busy) await this.stop(world);
    // Chat worlds end here: log run.ended and write report.md + result.json.
    if (!r.info.result_file) {
      try {
        const { reportFile, resultFile } = await r.sim.finish({ models: r.info.models });
        r.info.report_file = reportFile;
        r.info.result_file = resultFile;
      } catch {
        // a failed world still closes; its log stays readable
      }
    }
    await r.sim.close();
    this.runs.delete(world);
  }

  async closeAll(): Promise<void> {
    for (const w of [...this.runs.keys()]) await this.close(w);
  }
}
