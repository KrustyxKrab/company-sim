// Client turns: the simulator's model calls become "turns" that the connected
// AI client answers itself. Each call waits in a queue until the client reads
// it (pendingTurns) and answers it (answer). Works with any MCP client, with
// no key and no sampling support; the client's own model does the thinking.

import type { ExternalCompleter, ExternalRequest } from "./types.ts";

export interface PendingTurn extends ExternalRequest {
  id: string;
  /** Free label set by the owner, e.g. the world id. */
  owner: string;
  created_at: string;
}

interface Waiter {
  turn: PendingTurn;
  resolve: (r: { text: string }) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

export class ClientTurnQueue {
  private waiting = new Map<string, Waiter>();
  private seq = 0;
  private listeners = new Set<(t: PendingTurn) => void>();

  constructor(private readonly opts: { timeoutMs?: number } = {}) {}

  /** A completer for one owner (world). */
  completer(owner: string): ExternalCompleter {
    return {
      id: "mcp-client-turns",
      complete: (req) =>
        new Promise((resolve, reject) => {
          const turn: PendingTurn = { ...req, id: `turn-${++this.seq}`, owner, created_at: new Date().toISOString() };
          const w: Waiter = { turn, resolve, reject };
          if (this.opts.timeoutMs) {
            w.timer = setTimeout(() => {
              this.waiting.delete(turn.id);
              reject(new Error(`client did not answer ${turn.id} within ${this.opts.timeoutMs} ms`));
            }, this.opts.timeoutMs);
          }
          this.waiting.set(turn.id, w);
          for (const l of this.listeners) l(turn);
        }),
    };
  }

  pending(owner?: string): PendingTurn[] {
    return [...this.waiting.values()].map((w) => w.turn).filter((t) => !owner || t.owner === owner);
  }

  /** Answer a turn with the model's raw reply (a JSON object as text). */
  answer(id: string, text: string): boolean {
    const w = this.waiting.get(id);
    if (!w) return false;
    this.waiting.delete(id);
    if (w.timer) clearTimeout(w.timer);
    w.resolve({ text });
    return true;
  }

  /** Fail every pending turn of an owner, e.g. when its run is stopped. */
  cancel(owner: string, reason = "run stopped"): number {
    let n = 0;
    for (const [id, w] of this.waiting) {
      if (w.turn.owner !== owner) continue;
      this.waiting.delete(id);
      if (w.timer) clearTimeout(w.timer);
      w.reject(new Error(reason));
      n++;
    }
    return n;
  }

  onTurn(fn: (t: PendingTurn) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
