// Runs one agent's brain inside its own worker thread. It has no access to
// keys, the event store or other agents: only the two RPC ports.

import { parentPort } from "node:worker_threads";
import { runBrain, type BrainPorts, type WakeInput } from "./brain.ts";

if (!parentPort) throw new Error("worker-entry must run in a worker thread");
const port = parentPort;
let nextRpc = 1;
const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function rpc(method: "think" | "tool", args: unknown[]): Promise<any> {
  const rpcId = nextRpc++;
  return new Promise((resolve, reject) => {
    waiting.set(rpcId, { resolve, reject });
    port.postMessage({ type: "rpc", rpcId, method, args });
  });
}

const ports: BrainPorts = {
  think: (input, user, step) => rpc("think", [input, user, step]),
  tool: (agentId, action) => rpc("tool", [agentId, action]),
};

port.on("message", async (msg: any) => {
  if (msg.type === "rpc-result") {
    const w = waiting.get(msg.rpcId);
    if (!w) return;
    waiting.delete(msg.rpcId);
    if (msg.error) w.reject(new Error(msg.error));
    else w.resolve(msg.value);
    return;
  }
  if (msg.type === "wake") {
    try {
      const outcome = await runBrain(msg.input as WakeInput, ports);
      port.postMessage({ type: "done", wakeId: msg.wakeId, outcome });
    } catch (err) {
      port.postMessage({ type: "failed", wakeId: msg.wakeId, error: (err as Error).message });
    }
  }
});
