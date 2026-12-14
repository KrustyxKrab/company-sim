// Agent runtime hosts. Every agent is its own actor with its own session; the
// host decides where the brain physically runs:
//   - InProcessHost: actors in one process (cheap; 100-1,000 agents)
//   - WorkerHost:    one worker thread per agent (separate runtime, separate
//                    heap; a crash in one brain cannot take others down)
// Brains never hold credentials: model calls and tools are RPCs back to the
// kernel, which owns the model gateway and the tool gateway.

import { Worker } from "node:worker_threads";
import type { BrainOutcome, BrainPorts, WakeInput } from "./brain.ts";
import { runBrain } from "./brain.ts";

export interface AgentHost {
  readonly kind: "inproc" | "worker";
  wake(input: WakeInput, ports: BrainPorts): Promise<BrainOutcome>;
  close(): Promise<void>;
}

export class InProcessHost implements AgentHost {
  readonly kind = "inproc" as const;
  wake(input: WakeInput, ports: BrainPorts): Promise<BrainOutcome> {
    return runBrain(input, ports);
  }
  async close(): Promise<void> {}
}

type FromWorker =
  | { type: "rpc"; rpcId: number; method: "think" | "tool"; args: unknown[] }
  | { type: "done"; wakeId: number; outcome: BrainOutcome }
  | { type: "failed"; wakeId: number; error: string };

export class WorkerHost implements AgentHost {
  readonly kind = "worker" as const;
  private workers = new Map<string, Worker>();
  private pending = new Map<number, { resolve: (o: BrainOutcome) => void; reject: (e: Error) => void; ports: BrainPorts }>();
  private nextId = 1;

  private worker(agentId: string): Worker {
    let w = this.workers.get(agentId);
    if (w) return w;
    w = new Worker(new URL("./worker-entry.ts", import.meta.url), { name: `agent:${agentId}`, execArgv: process.execArgv });
    w.on("message", (msg: FromWorker) => void this.onMessage(w!, msg));
    w.on("error", (err) => {
      // Cattle, not pets: fail this agent's in-flight wakes; the next wake gets a fresh worker.
      for (const [id, p] of this.pending) p.reject(new Error(`worker for ${agentId} crashed: ${err.message}`)), this.pending.delete(id);
      this.workers.delete(agentId);
    });
    this.workers.set(agentId, w);
    return w;
  }

  private async onMessage(w: Worker, msg: FromWorker) {
    if (msg.type === "rpc") {
      // Find the wake this RPC belongs to: one wake in flight per agent worker.
      const entry = [...this.pending.values()].find((p) => (p as any).worker === w);
      if (!entry) return;
      try {
        const fn = entry.ports[msg.method] as (...a: unknown[]) => Promise<unknown>;
        const value = await fn(...msg.args);
        w.postMessage({ type: "rpc-result", rpcId: msg.rpcId, value });
      } catch (err) {
        w.postMessage({ type: "rpc-result", rpcId: msg.rpcId, error: (err as Error).message });
      }
      return;
    }
    const p = this.pending.get(msg.wakeId);
    if (!p) return;
    this.pending.delete(msg.wakeId);
    if (msg.type === "done") p.resolve(msg.outcome);
    else p.reject(new Error(msg.error));
  }

  wake(input: WakeInput, ports: BrainPorts): Promise<BrainOutcome> {
    const w = this.worker(input.agentId);
    const wakeId = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(wakeId, Object.assign({ resolve, reject, ports }, { worker: w }));
      w.postMessage({ type: "wake", wakeId, input });
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.workers.values()].map((w) => w.terminate()));
    this.workers.clear();
  }
}
