// Composition root: wires store, gateway, embedder, host and kernel for a scenario.

import path from "node:path";
import { JsonlEventStore } from "./events/jsonl-store.ts";
import { PostgresEventStore } from "./events/postgres-store.ts";
import type { EventStore } from "./events/store.ts";
import { InProcessHost, WorkerHost } from "./agent/hosts.ts";
import { LocalHashEmbedder, RemoteEmbedder } from "./models/embed.ts";
import { ModelGateway } from "./models/gateway.ts";
import type { Tier } from "./pack/schema.ts";
import type { Embedder, ExternalCompleter } from "./models/types.ts";
import { loadPack } from "./pack/loader.ts";
import { buildReport } from "./scenario/report.ts";
import type { Scenario } from "./scenario/manifest.ts";
import { WorldKernel } from "./world/kernel.ts";

export interface SimOptions {
  scenario: Scenario;
  worldId?: string;
  runsDir?: string;
  mode?: "auto" | "offline" | "live";
  /** Model backend outside the simulator (MCP sampling or client turns); no key needed. */
  external?: ExternalCompleter;
  /** Tiers kept on offline heuristics even with a model backend, e.g. ["T1"] to save client turns. */
  heuristicTiers?: Tier[];
  runtime?: "inproc" | "worker";
  store?: EventStore;
  log?: (line: string) => void;
  onEvent?: (e: import("./events/types.ts").SimEvent) => void;
}

export async function createStore(runsDir: string): Promise<EventStore> {
  return process.env.DATABASE_URL ? new PostgresEventStore(process.env.DATABASE_URL) : new JsonlEventStore(runsDir);
}

/** Pick the embedder once per world; if the remote one fails, the whole world uses the local one (logged). */
async function pickEmbedder(gateway: ModelGateway, log: (l: string) => void): Promise<Embedder> {
  const local = new LocalHashEmbedder();
  // Embeddings need a provider key; offline and MCP-only worlds embed locally.
  if (gateway.backend !== "byok") return local;
  const remote = new RemoteEmbedder(gateway.tiers);
  try {
    await remote.embed(["probe"]);
    return remote;
  } catch (err) {
    log(`! remote embeddings unavailable (${(err as Error).message.slice(0, 120)}); using local embeddings for this world`);
    return local;
  }
}

export async function createSim(o: SimOptions) {
  const log = o.log ?? (() => undefined);
  const pack = await loadPack(o.scenario.packDir, { noiseLibraries: o.scenario.noiseLibraryDirs });
  const runsDir = o.runsDir ?? path.resolve(".runs");
  const store = o.store ?? (await createStore(runsDir));
  const gateway = new ModelGateway({ mode: o.mode ?? "auto", external: o.external, heuristicTiers: o.heuristicTiers });
  const embedder = await pickEmbedder(gateway, log);
  const runtime = o.runtime ?? o.scenario.runtime;
  const host = runtime === "worker" ? new WorkerHost() : new InProcessHost();
  const worldId = o.worldId ?? `${o.scenario.id}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
  const kernel = new WorldKernel({ worldId, pack, scenario: { ...o.scenario, runtime }, store, gateway, embedder, host, log, onEvent: o.onEvent });
  return {
    worldId,
    pack,
    store,
    gateway,
    kernel,
    async report() {
      const events = await store.read(worldId);
      return buildReport({ ...o.scenario, runtime }, events, kernel.state, kernel.org, kernel.stats, gateway.meter, gateway.offline, gateway.external ? `${gateway.external.id} (no key, client model)` : "own key");
    },
    async close() {
      await kernel.close();
      await store.close?.();
    },
  };
}
