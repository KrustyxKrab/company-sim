// Watch an existing world from its event log, without running it.
//
// The log is the single source of truth: someone else (a CLI run, an MCP
// client answering the turns) appends to it, and a watcher only reads. It
// tails the log and rebuilds the same projections the kernel keeps (mood,
// wakes, unread, memory, company state) plus the run's counters, so a viewer
// shows exactly what the driving process sees.

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { EventStore } from "../events/store.ts";
import { EventTypes, SimEventSchema, type ModelCallRecord, type RoutingDecidedPayload, type SimEvent } from "../events/types.ts";
import type { CompanyPack } from "../pack/schema.ts";
import { loadPack } from "../pack/loader.ts";
import { sampleUncertainty } from "../grounding/uncertainty.ts";
import type { Scenario } from "../scenario/manifest.ts";
import { apply, initialState, type WorldState } from "./projections.ts";
import type { RunStats } from "./kernel.ts";

/** New events of a world since the last poll. */
export interface EventTail {
  poll(): Promise<SimEvent[]>;
  exists(): Promise<boolean>;
}

/**
 * Tail a JSONL world file by byte offset. Only complete lines are read, so a
 * line the writer is still appending is picked up on the next poll.
 */
export class JsonlTail implements EventTail {
  private offset = 0;
  private rest = "";
  private line = 0;

  constructor(readonly file: string) {}

  async exists(): Promise<boolean> {
    return existsSync(this.file);
  }

  async poll(): Promise<SimEvent[]> {
    if (!existsSync(this.file)) return [];
    const size = statSync(this.file).size;
    if (size < this.offset) throw new Error(`${this.file} shrank from ${this.offset} to ${size} bytes; the log is append-only`);
    if (size === this.offset) return [];
    const buf = Buffer.alloc(size - this.offset);
    const fd = openSync(this.file, "r");
    try {
      readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    const text = this.rest + buf.toString("utf8");
    const lines = text.split("\n");
    this.rest = lines.pop() ?? "";
    const out: SimEvent[] = [];
    for (const l of lines) {
      this.line++;
      if (!l.trim()) continue;
      const parsed = SimEventSchema.safeParse(JSON.parse(l));
      if (!parsed.success) throw new Error(`corrupt event at ${this.file}:${this.line}: ${parsed.error.message}`);
      out.push(parsed.data as SimEvent);
    }
    return out;
  }
}

/** Tail any store that reads fresh on every call (Postgres). */
export class StoreTail implements EventTail {
  private next = 0;
  constructor(
    private readonly store: EventStore,
    private readonly world: string,
  ) {}

  async exists(): Promise<boolean> {
    return (await this.store.listWorlds()).includes(this.world);
  }

  async poll(): Promise<SimEvent[]> {
    const events = await this.store.read(this.world, { fromSeq: this.next });
    if (events.length) this.next = events[events.length - 1]!.seq + 1;
    return events;
  }
}

/** The tail for a world under runsDir: its JSONL file, or the given store (e.g. Postgres). */
export function tailWorld(world: string, o: { runsDir: string; store?: EventStore }): EventTail {
  return o.store ? new StoreTail(o.store, world) : new JsonlTail(path.join(o.runsDir, `${world}.events.jsonl`));
}

/** The seed and models a world was started with, from its world.started event. */
export function worldStartOf(events: SimEvent[]): { seed?: string; offline: boolean; scale?: number } | null {
  const e = events.find((x) => x.type === EventTypes.worldStarted);
  if (!e) return null;
  const p = e.payload as { seed?: unknown; models?: unknown; uncertainty?: { scale?: number } };
  return { seed: p.seed === undefined ? undefined : String(p.seed), offline: p.models === "offline", scale: p.uncertainty?.scale };
}

/** Projections and run counters rebuilt from a world's log, one event at a time. */
export class WorldWatcher {
  readonly state: WorldState;
  readonly stats: RunStats = { routed: 0, ruleChecks: 0, rulePassed: 0, scorePassed: 0, glanced: 0, woke: 0, wakes: 0, blocked: 0, stopReason: "" };
  readonly meter = { calls: 0, cost_usd: 0 };
  ended: { stop_reason: string } | null = null;
  /** Simulated time of the latest event. */
  now = 0;
  count = 0;

  constructor(
    readonly world: string,
    readonly pack: CompanyPack,
  ) {
    this.state = initialState(world, pack);
  }

  ingest(e: SimEvent): void {
    if (e.seq <= this.state.lastSeq) return; // already seen
    apply(this.state, e);
    this.count++;
    this.now = Math.max(this.now, e.ts_sim);
    this.state.now = this.now;
    switch (e.type) {
      case EventTypes.routingDecided: {
        const r = e.payload as unknown as RoutingDecidedPayload;
        this.stats.routed++;
        for (const s of r.stages) {
          if (s.stage === "rule") {
            this.stats.ruleChecks++;
            if (s.passed) this.stats.rulePassed++;
          }
          if (s.stage === "score" && s.passed) this.stats.scorePassed++;
          if (s.stage === "glance") this.stats.glanced++;
        }
        this.stats.woke += r.woke.length;
        break;
      }
      case EventTypes.agentWoke:
        this.stats.wakes++;
        break;
      case EventTypes.agentBlocked:
        this.stats.blocked++;
        break;
      case EventTypes.modelUsage: {
        const calls = (e.payload as { calls?: ModelCallRecord[] }).calls ?? [];
        this.meter.calls += calls.length;
        this.meter.cost_usd += calls.reduce((a, c) => a + c.cost_usd, 0);
        break;
      }
      case EventTypes.runEnded: {
        const reason = String((e.payload as { stop_reason?: unknown }).stop_reason ?? "ended");
        this.ended = { stop_reason: reason };
        this.stats.stopReason = reason;
        break;
      }
    }
  }
}

export interface WatchOptions {
  world: string;
  /** The company (and saved test) the world was run with; only its pack files are read. */
  scenario: Scenario;
  runsDir: string;
  /** Read through this store instead of the JSONL file (e.g. Postgres). */
  store?: EventStore;
}

/**
 * Open an existing world for watching. Fails if the world has no log yet.
 * The pack is loaded with the world's own seed and uncertainty scale, so the
 * people (and their drawn values) match the run being watched.
 */
export async function watchWorld(o: WatchOptions) {
  const tail = tailWorld(o.world, { runsDir: o.runsDir, store: o.store });
  if (!(await tail.exists())) throw new Error(`no world ${o.world} under ${o.runsDir}: run \`sim worlds\` to list them`);
  const first = await tail.poll();
  const start = worldStartOf(first);
  const loaded = await loadPack(o.scenario.packDir, { noiseLibraries: o.scenario.noiseLibraryDirs });
  const seed = start?.seed ?? o.scenario.seed;
  const { pack } = sampleUncertainty(loaded, `${loaded.company.id}:${seed}`, { scale: start?.scale ?? o.scenario.uncertainty?.scale ?? 1 });
  const watcher = new WorldWatcher(o.world, pack);
  for (const e of first) watcher.ingest(e);
  return {
    world: o.world,
    pack,
    watcher,
    offline: start?.offline ?? false,
    events: first,
    /** Read what was appended since the last poll; the watcher has already applied it. */
    async poll(): Promise<SimEvent[]> {
      const fresh = await tail.poll();
      for (const e of fresh) watcher.ingest(e);
      return fresh;
    },
  };
}
