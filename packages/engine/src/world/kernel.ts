// World kernel: owns the simulated clock, schedules routing and wakes, applies
// scenario inputs, enforces budgets and the stop rule. It keeps no state that
// cannot be rebuilt from the event log.

import { z } from "zod";
import type { DailyStatePayload, NewEvent, SimEvent } from "../events/types.ts";
import { agentActor, EventTypes } from "../events/types.ts";
import type { EventStore } from "../events/store.ts";
import { TurnSchema, TURN_SHAPE, type Turn } from "../agent/actions.ts";
import { offlineTurn, type BrainPorts, type WakeInput } from "../agent/brain.ts";
import { buildWakeInput } from "../agent/context.ts";
import type { AgentHost } from "../agent/hosts.ts";
import { ToolGateway, type WakeTransaction } from "../agent/tool-gateway.ts";
import type { ModelGateway } from "../models/gateway.ts";
import type { Embedder } from "../models/types.ts";
import { OrgGraph } from "../pack/org.ts";
import type { CompanyPack } from "../pack/schema.ts";
import { nextDailyState } from "../noise/daily.ts";
import type { NoiseDials } from "../noise/dials.ts";
import { Digester, type EventDigest } from "../routing/digest.ts";
import { ROUTABLE, Router, type ScoreWeights } from "../routing/router.ts";
import type { Scenario, ScenarioInput } from "../scenario/manifest.ts";
import { atDayHour, atWork, dayOf, isWeekend, MIN_PER_DAY } from "./clock.ts";
import { apply, replay, type WorldState } from "./projections.ts";

type Job =
  | { at: number; kind: "route"; eventId: string; only?: string[] }
  | { at: number; kind: "wake"; agent: string; triggers: string[]; urgency: number; reason: string; attempt: number }
  | { at: number; kind: "day"; day: number }
  | { at: number; kind: "digest"; agent: string }
  | { at: number; kind: "input"; index: number };

export interface KernelOptions {
  worldId: string;
  pack: CompanyPack;
  scenario: Scenario;
  store: EventStore;
  gateway: ModelGateway;
  embedder: Embedder;
  host: AgentHost;
  weights?: ScoreWeights;
  log?: (line: string) => void;
  /** Called for every committed event (live UIs subscribe here). */
  onEvent?: (e: SimEvent) => void;
  /** Extra fields for the world.started payload (e.g. the uncertainty draws). */
  startMeta?: Record<string, unknown>;
}

export interface RunStats {
  routed: number;
  ruleChecks: number;
  rulePassed: number;
  scorePassed: number;
  glanced: number;
  woke: number;
  wakes: number;
  blocked: number;
  stopReason: string;
}

const DigestSchema = z.object({
  facts: z.array(z.string().max(300)).max(5),
  follow_up: z.string().nullable(),
});

const WAKE_COALESCE_MIN = 15;

export class WorldKernel {
  readonly org: OrgGraph;
  state!: WorldState;
  readonly digests = new Map<string, EventDigest>();
  readonly stats: RunStats = { routed: 0, ruleChecks: 0, rulePassed: 0, scorePassed: 0, glanced: 0, woke: 0, wakes: 0, blocked: 0, stopReason: "" };
  private queue: Job[] = [];
  private busyUntil = new Map<string, number>();
  private digester: Digester;
  private router: Router;
  private tools: ToolGateway;
  private dials: NoiseDials;
  private seed: string;
  private startedWall = Date.now();
  private degraded = false;
  private endAt: number;
  private log: (line: string) => void;

  constructor(private readonly o: KernelOptions) {
    this.org = new OrgGraph(o.pack);
    this.dials = o.scenario.dials;
    // Seeds come from the scenario, not the world id, so forks with the same seed are comparable.
    this.seed = `${o.pack.company.id}:${o.scenario.seed}`;
    this.digester = new Digester(o.pack, o.gateway, o.embedder);
    this.router = new Router(o.pack, this.org, this.digester, o.gateway, o.embedder, this.dials, this.seed, o.weights);
    this.tools = new ToolGateway(o.pack, this.org, () => this.state, o.embedder, this.seed, o.scenario.approvals);
    this.endAt = atDayHour(o.scenario.start.day, o.scenario.start.hour) + o.scenario.budget.max_sim_days * MIN_PER_DAY;
    this.log = o.log ?? (() => undefined);
    o.gateway.tierOverride = (tier, purpose) => {
      if (!this.degraded || purpose !== "wake") return tier;
      return tier === "T3" ? "T2" : "T1";
    };
  }

  get now(): number {
    return this.state.now;
  }

  private schedule(job: Job): void {
    // Stable insertion: equal times keep FIFO order -> deterministic runs.
    let i = this.queue.length;
    while (i > 0 && this.queue[i - 1]!.at > job.at) i--;
    this.queue.splice(i, 0, job);
  }

  /** Append events, update projections, and schedule routing for routable ones. */
  async emit(events: NewEvent[]): Promise<SimEvent[]> {
    if (events.length === 0) return [];
    const out = await this.o.store.append(this.o.worldId, events);
    for (const e of out) {
      apply(this.state, e);
      this.o.onEvent?.(e);
      if (ROUTABLE.has(e.type)) {
        const deliverAt = (e.payload as { deliver_at?: number }).deliver_at;
        this.schedule({ at: Math.max(e.ts_sim, deliverAt ?? e.ts_sim), kind: "route", eventId: e.id });
      }
    }
    return out;
  }

  /** Start fresh, or resume from the log (brains are stateless; the log is the truth). */
  async start(): Promise<"fresh" | "resumed"> {
    const existing = await this.o.store.read(this.o.worldId);
    this.state = replay(this.o.worldId, this.o.pack, existing);
    const t0 = atDayHour(this.o.scenario.start.day, this.o.scenario.start.hour);
    if (existing.length === 0) {
      this.state.now = t0;
      await this.emit([
        {
          type: EventTypes.worldStarted,
          ts_sim: t0,
          source: "kernel",
          payload: {
            pack: { id: this.o.pack.company.id, version: this.o.pack.company.version },
            scenario: this.o.scenario.id,
            seed: this.o.scenario.seed,
            dials: this.dials,
            models:
              this.o.gateway.backend === "offline"
                ? "offline"
                : this.o.gateway.backend === "byok"
                  ? this.o.gateway.tiers
                  : { backend: this.o.gateway.external!.id, heuristic_tiers: [...this.o.gateway.heuristicTiers] },
            runtime: this.o.host.kind,
            ...(this.o.startMeta ?? {}),
          },
        },
      ]);
      await this.startDay(dayOf(t0), t0);
      this.o.scenario.inputs.forEach((inp, index) => this.schedule({ at: atDayHour(inp.at.day, inp.at.hour), kind: "input", index }));
      return "fresh";
    }
    // Resume: re-route events that never got a routing decision; re-inject missing inputs.
    const routedIds = new Set(existing.filter((e) => e.type === EventTypes.routingDecided).map((e) => String(e.payload.event_id)));
    for (const e of existing) if (ROUTABLE.has(e.type) && !routedIds.has(e.id)) this.schedule({ at: Math.max(e.ts_sim, this.state.now), kind: "route", eventId: e.id });
    const injected = existing.filter((e) => e.type === EventTypes.inputInjected).length;
    this.o.scenario.inputs.slice(injected).forEach((inp, i) => this.schedule({ at: Math.max(this.state.now, atDayHour(inp.at.day, inp.at.hour)), kind: "input", index: injected + i }));
    this.schedule({ at: (dayOf(this.state.now) + 1) * MIN_PER_DAY, kind: "day", day: dayOf(this.state.now) + 1 });
    return "resumed";
  }

  private async startDay(day: number, at: number) {
    const people: DailyStatePayload["people"] = {};
    for (const p of this.org.people) {
      const ps = this.state.people.get(p.id);
      const load = ps && ps.wakesDay === day - 1 ? ps.wakesToday / p.attention_budget : 0;
      people[p.id] = nextDailyState(p, ps?.daily, day, this.seed, this.dials, { load, conflicts: ps?.conflictsToday ?? 0 });
    }
    await this.emit([{ type: EventTypes.dailyState, ts_sim: at, source: "kernel", payload: { day, people } as unknown as Record<string, unknown> }]);
    if (!isWeekend(at)) for (const p of this.org.people) this.schedule({ at: atDayHour(day, p.working_hours.end) - 15, kind: "digest", agent: p.id });
    this.schedule({ at: (day + 1) * MIN_PER_DAY, kind: "day", day: day + 1 });
  }

  private injectInput(inp: ScenarioInput, at: number, origin: "scenario" | "you" = "scenario"): NewEvent {
    const kind = inp.kind;
    // Sent in under a colleague's name ("mara"): keep the name as written, and record who it is,
    // so people answer that colleague and the result counts those answers as replies.
    const sender_agent = inp.from ? this.org.resolve(inp.from) ?? undefined : undefined;
    return {
      type: EventTypes.inputInjected,
      ts_sim: at,
      source: "user",
      channel: inp.channel,
      audience: inp.to,
      topics: inp.topics,
      payload: { kind, title: inp.title, body: inp.body, patches: inp.patches, external_sender: inp.from ?? "user", ...(sender_agent ? { sender_agent } : {}), origin },
    };
  }

  /** Ad-hoc injection (Test mode / CLI). */
  async inject(inp: ScenarioInput): Promise<SimEvent> {
    const [e] = await this.emit([this.injectInput(inp, this.state.now, "you")]);
    return e!;
  }

  /** Talk mode: the user chats with one person. The answer comes back as a message to external:user. */
  async chat(agent: string, text: string): Promise<SimEvent[]> {
    const [e] = await this.emit([{ type: EventTypes.userChat, ts_sim: this.state.now, source: "user", channel: "chat", audience: [agent], payload: { body: text } }]);
    const from = this.state.lastSeq;
    await this.run({ untilQuiet: true, maxJobs: 50 });
    const events = await this.o.store.read(this.o.worldId, { fromSeq: from + 1, types: [EventTypes.messageSent] });
    return events.filter((x) => x.causation_id === e!.id || (x.payload.to as string[]).includes("external:user"));
  }

  private budgetExceeded(): string | null {
    const b = this.o.scenario.budget;
    const spent = this.o.gateway.meter.cost_usd;
    if (spent >= b.max_spend_usd) return `budget: spent $${spent.toFixed(4)}`;
    if (this.stats.wakes >= b.max_wakes) return `budget: ${this.stats.wakes} wakes`;
    if (!this.paced && (Date.now() - this.startedWall) / 1000 >= b.max_wall_seconds) return "budget: wall time";
    return null;
  }

  private async checkDegrade() {
    if (this.degraded) return;
    const b = this.o.scenario.budget;
    if (this.o.gateway.meter.cost_usd >= 0.8 * b.max_spend_usd) {
      this.degraded = true;
      await this.emit([{ type: EventTypes.runDegraded, ts_sim: this.state.now, source: "kernel", payload: { reason: "80% of max_spend used: wake calls drop one tier" } }]);
      this.log("! degraded: 80% of budget spent, wakes now use a cheaper tier");
    }
  }

  private hasLiveWork(): boolean {
    return this.queue.some((j) => j.kind === "route" || j.kind === "wake" || j.kind === "input");
  }

  private stopRequested: string | null = null;

  /**
   * Paced mode (the live UI): a person is watching, so wall time is theirs and
   * max_wall_seconds does not apply. Spend and wake budgets still do.
   */
  paced = false;

  /** Nothing to react to now or later: no routing, wakes or inputs queued and nobody holding notes for later. */
  isIdle(): boolean {
    return !this.hasLiveWork() && !this.anyDigestPending();
  }

  /** Ask a running loop to stop after the current batch (e.g. the user stopped it over MCP). */
  stop(reason = "stopped by user"): void {
    this.stopRequested = reason;
  }

  /** Main loop. Fast-forwards over quiet time; stops on the stop rule or budget. */
  async run(opts: { untilQuiet?: boolean; maxJobs?: number } = {}): Promise<RunStats> {
    let processed = 0;
    while (this.queue.length) {
      if (this.stopRequested) {
        this.stats.stopReason = this.stopRequested;
        break;
      }
      const over = this.budgetExceeded();
      if (over) {
        this.stats.stopReason = over;
        break;
      }
      if (!this.hasLiveWork() && (opts.untilQuiet || !this.anyDigestPending())) {
        this.stats.stopReason = "quiet: nothing left to react to";
        break;
      }
      const at = this.queue[0]!.at;
      if (at > this.endAt && !opts.untilQuiet) {
        this.stats.stopReason = "max_sim_days reached";
        break;
      }
      if (opts.maxJobs && processed >= opts.maxJobs) {
        this.stats.stopReason = "max jobs";
        break;
      }
      processed += await this.processBatch();
    }
    if (!this.stats.stopReason) this.stats.stopReason = "queue empty";
    return this.stats;
  }

  /** Process every job due at the earliest scheduled minute. Returns the number of jobs. */
  private async processBatch(): Promise<number> {
    const at = this.queue[0]!.at;
    // Routes and inputs first (sequential), then wakes in parallel.
    const batch: Job[] = [];
    while (this.queue.length && this.queue[0]!.at === at) batch.push(this.queue.shift()!);
    this.state.now = Math.max(this.state.now, at);
    for (const j of batch) {
      if (j.kind === "day") await this.startDay(j.day, j.at);
      else if (j.kind === "input") await this.emit([this.injectInput(this.o.scenario.inputs[j.index]!, j.at)]);
      else if (j.kind === "route") await this.routeJob(j);
      else if (j.kind === "digest") await this.digestJob(j.agent);
    }
    const wakes = batch.filter((j): j is Extract<Job, { kind: "wake" }> => j.kind === "wake");
    if (wakes.length) await this.runWakes(wakes);
    await this.logModelUsage();
    await this.checkDegrade();
    return batch.length;
  }

  /** Write the model calls since the last batch to the log, so cost and failures are in the SSOT. */
  private async logModelUsage() {
    const calls = this.o.gateway.drainLedger();
    if (!calls.length) return;
    const cost = calls.reduce((a, c) => a + c.cost_usd, 0);
    await this.emit([{ type: EventTypes.modelUsage, ts_sim: this.state.now, source: "kernel", payload: { calls }, meta: { cost_usd: cost } }]);
  }

  private ended = false;

  /**
   * Close the run in the log: why it stopped, the routing funnel, wakes and
   * the model meter. Call once when a run is over; later calls are ignored.
   */
  async end(extra: Record<string, unknown> = {}): Promise<SimEvent | null> {
    if (this.ended) return null;
    this.ended = true;
    await this.logModelUsage();
    const m = this.o.gateway.meter;
    const [e] = await this.emit([
      {
        type: EventTypes.runEnded,
        ts_sim: this.state.now,
        source: "kernel",
        payload: {
          stop_reason: this.stats.stopReason || "ended",
          stats: { ...this.stats },
          meter: { calls: m.calls, tokens_in: m.tokens_in, tokens_out: m.tokens_out, cost_usd: m.cost_usd, by_purpose: m.byPurpose },
          backend: this.o.gateway.backend === "external" ? this.o.gateway.external!.id : this.o.gateway.backend,
          ...extra,
        },
      },
    ]);
    return e!;
  }

  /** Earliest scheduled job time, or null. */
  nextJobAt(): number | null {
    return this.queue[0]?.at ?? null;
  }

  /** Earliest time with something to react to (route, wake, input), or null. */
  nextLiveAt(): number | null {
    const j = this.queue.find((q) => q.kind === "route" || q.kind === "wake" || q.kind === "input");
    return j?.at ?? null;
  }

  /**
   * Paced mode (Watch): process everything due up to `t`, then move the clock to `t`.
   * Budgets still apply; returns a stop reason when the run must end.
   */
  async runUntil(t: number): Promise<string | null> {
    while (this.queue.length && this.queue[0]!.at <= t) {
      if (this.stopRequested) return (this.stats.stopReason = this.stopRequested);
      const over = this.budgetExceeded();
      if (over) return (this.stats.stopReason = over);
      await this.processBatch();
    }
    this.state.now = Math.max(this.state.now, t);
    return null;
  }

  /** Talk mode without blocking: the reply arrives later as a message to external:user. */
  async say(agent: string, text: string): Promise<SimEvent> {
    const [e] = await this.emit([{ type: EventTypes.userChat, ts_sim: this.state.now, source: "user", channel: "chat", audience: [agent], payload: { body: text } }]);
    return e!;
  }

  private anyDigestPending(): boolean {
    return [...this.state.people.values()].some((p) => p.digest.length > 0);
  }

  private async routeJob(j: Extract<Job, { kind: "route" }>) {
    const e = this.state.events.get(j.eventId);
    if (!e) return;
    const r = await this.router.route(e, this.state, j.only);
    if (r.digest) this.digests.set(e.id, r.digest);
    if (!j.only) this.stats.routed++;
    for (const s of r.stages) {
      if (s.stage === "rule") {
        this.stats.ruleChecks++;
        if (s.passed) this.stats.rulePassed++;
      }
      if (s.stage === "score" && s.passed) this.stats.scorePassed++;
      if (s.stage === "glance") this.stats.glanced++;
    }
    for (const d of r.deferred) this.schedule({ at: d.at, kind: "route", eventId: e.id, only: [d.agent] });
    const woke = [...new Set(r.wakes.map((w) => w.agent))];
    this.stats.woke += woke.length;
    await this.emit([
      {
        type: EventTypes.routingDecided,
        ts_sim: this.state.now,
        source: "router",
        causation_id: e.id,
        correlation_id: e.correlation_id ?? e.id,
        payload: { event_id: e.id, summary: r.digest?.summary ?? "", stages: r.stages, woke, noted: r.noted },
        meta: { cost_usd: r.cost_usd },
      },
    ]);
    for (const w of r.wakes) {
      const at = Math.max(w.at, this.busyUntil.get(w.agent) ?? 0, this.state.now);
      this.schedule({ at, kind: "wake", agent: w.agent, triggers: w.triggers, urgency: w.urgency, reason: w.reason, attempt: 0 });
    }
    if (woke.length || r.noted.length) this.log(`  route ${e.type} -> woke [${woke.join(", ")}] noted [${r.noted.join(", ")}]`);
  }

  /** Coalesce: pull later pending wakes for the same agent into this one. */
  private coalesce(job: Extract<Job, { kind: "wake" }>) {
    const triggers = new Set(job.triggers);
    this.queue = this.queue.filter((q) => {
      if (q.kind === "wake" && q.agent === job.agent && q.at <= job.at + WAKE_COALESCE_MIN) {
        q.triggers.forEach((t) => triggers.add(t));
        return false;
      }
      return true;
    });
    return [...triggers];
  }

  private async runWakes(jobs: Array<Extract<Job, { kind: "wake" }>>) {
    // One wake per agent per batch.
    const byAgent = new Map<string, Extract<Job, { kind: "wake" }>>();
    for (const j of jobs) {
      const cur = byAgent.get(j.agent);
      if (cur) cur.triggers.push(...j.triggers);
      else byAgent.set(j.agent, { ...j, triggers: [...j.triggers] });
    }
    const ordered = [...byAgent.values()].sort((a, b) => a.agent.localeCompare(b.agent));
    for (const j of ordered) j.triggers = this.coalesce(j);

    const limit = this.o.scenario.concurrency;
    const results: Array<{ job: (typeof ordered)[number]; events: NewEvent[] | null; error?: string }> = [];
    for (let i = 0; i < ordered.length; i += limit) {
      const chunk = ordered.slice(i, i + limit);
      results.push(...(await Promise.all(chunk.map(async (job) => {
        try {
          return { job, events: await this.wake(job) };
        } catch (err) {
          return { job, events: null, error: (err as Error).message };
        }
      }))));
    }
    // Commit in agent order: deterministic, and nothing counts until here.
    for (const r of results) {
      if (r.events) {
        await this.emit(r.events);
        continue;
      }
      if (r.job.attempt < 1) {
        this.log(`  ! wake ${r.job.agent} failed (${r.error}); retrying with fresh context`);
        this.schedule({ ...r.job, at: this.state.now + 5, attempt: r.job.attempt + 1 });
      } else {
        this.stats.blocked++;
        await this.emit([{ type: EventTypes.agentBlocked, ts_sim: this.state.now, source: agentActor(r.job.agent), causation_id: r.job.triggers[0], payload: { error: r.error ?? "unknown", triggers: r.job.triggers } }]);
      }
    }
  }

  private async wake(job: Extract<Job, { kind: "wake" }>): Promise<NewEvent[]> {
    const p = this.org.person(job.agent);
    if (!p) return [];
    const triggers = job.triggers.map((id) => this.state.events.get(id)).filter((e): e is SimEvent => !!e);
    if (triggers.length === 0) return [];
    this.stats.wakes++;
    const { input, offScript, noise } = await buildWakeInput(
      { pack: this.o.pack, org: this.org, embedder: this.o.embedder, dials: this.dials, seed: this.seed },
      this.state,
      p,
      triggers,
      this.digests,
      this.state.now,
      this.o.scenario.max_steps,
    );
    const externals = input.triggers.filter((t) => !t.from.startsWith("agent:")).map((t) => (t.from === "user" ? "user" : t.fromName));
    const tx: WakeTransaction = this.tools.begin(p.id, this.state.now, triggers[0]!.id, externals, triggers[0]!.correlation_id ?? triggers[0]!.id, triggers[0]!.seq);
    const gateway = this.o.gateway;
    const ports: BrainPorts = {
      think: async (inp: WakeInput, user: string, step: number) => {
        const res = await gateway.complete<Turn>({
          tier: p.tier,
          purpose: "wake",
          agent: p.id,
          system: inp.core,
          user,
          shape: TURN_SHAPE,
          schema: TurnSchema,
          offline: () => offlineTurn(inp, p, step),
          temperature: 0.6 + (p.noise.mbti.perceiving - 0.5) * 0.2,
          maxTokens: 1200,
          seed: `${this.seed}:${p.id}:${triggers.map((t) => t.seq).join(",")}:${step}`,
        });
        return { value: res.value, cost_usd: res.usage.cost_usd, model: res.usage.model };
      },
      tool: (_agent, action) => this.tools.execute(tx, action),
    };
    const outcome = await this.o.host.wake(input, ports);
    const duration = 5 + 5 * outcome.results.length;
    this.busyUntil.set(p.id, this.state.now + duration);
    const head: NewEvent[] = [
      {
        type: EventTypes.agentWoke,
        ts_sim: this.state.now,
        source: agentActor(p.id),
        causation_id: tx.causation_id,
        correlation_id: tx.correlation_id,
        payload: {
          triggers: job.triggers,
          reason: job.reason,
          urgency: job.urgency,
          steps: outcome.steps,
          at_work: atWork(p.working_hours, this.state.now),
          // Every action the person tried, including rejected ones (approval limit, scope, version).
          actions: outcome.results.map((r) => ({ tool: r.tool, status: r.status, ok: r.ok, detail: r.detail })),
        },
        meta: { cost_usd: outcome.cost_usd, model: outcome.model, noise: { off_script: offScript, biases: noise.biases, forgot: noise.forgot, today: input.todayCard } },
      },
      ...outcome.thoughts.filter(Boolean).map(
        (thought): NewEvent => ({ type: EventTypes.agentThought, ts_sim: this.state.now, source: agentActor(p.id), audience: [p.id], causation_id: tx.causation_id, payload: { thought } }),
      ),
    ];
    const actions = outcome.results.map((r) => `${r.tool}:${r.status}`).join(", ");
    this.log(`  wake ${p.id} (${outcome.steps} step${outcome.steps > 1 ? "s" : ""}) -> ${actions || "no action"}`);
    return [...head, ...tx.staged];
  }

  /** Once a day, below-threshold and "note" events are read in one batched T1 call. */
  private async digestJob(agent: string) {
    const ps = this.state.people.get(agent);
    const p = this.org.person(agent);
    if (!ps || !p || ps.digest.length === 0 || ps.daily?.absent) return;
    const items = ps.digest.map((id) => ({ id, summary: this.digests.get(id)?.summary ?? "" })).filter((x) => x.summary);
    if (items.length === 0) return;
    const res = await this.o.gateway.complete({
      tier: "T1",
      purpose: "digest",
      agent,
      system: `You are ${p.name}, ${p.role.title} at ${this.o.pack.company.name}, skimming the things you noted today before going home.`,
      user: `Goal: ${p.role.goal}\n\nNoted today:\n${items.map((x) => `- [${x.id}] ${x.summary}`).join("\n")}\n\nWhat do you keep in mind, and is there ONE item you must still act on (give its id) or none?`,
      shape: `{"facts": ["short facts worth remembering"], "follow_up": "<event id> or null"}`,
      schema: DigestSchema,
      offline: () => ({ facts: items.slice(0, 2).map((x) => x.summary.slice(0, 200)), follow_up: null }),
      maxTokens: 300,
    });
    await this.emit([
      { type: EventTypes.digestRead, ts_sim: this.state.now, source: agentActor(agent), audience: [agent], payload: { items: items.map((x) => x.id), follow_up: res.value.follow_up }, meta: { cost_usd: res.usage.cost_usd } },
      ...res.value.facts.map((text): NewEvent => ({ type: EventTypes.memoryWritten, ts_sim: this.state.now, source: agentActor(agent), audience: [agent], payload: { agent, bucket: "FACTS", text } })),
    ]);
    const follow = res.value.follow_up && items.find((x) => x.id === res.value.follow_up);
    if (follow) this.schedule({ at: this.state.now + 5, kind: "wake", agent, triggers: [follow.id], urgency: 0.4, reason: "follow-up from digest", attempt: 0 });
  }

  async close(): Promise<void> {
    await this.o.host.close();
  }
}
