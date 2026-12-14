// Session store API from the blueprint: emitEvent, getEvents, getSession.
// Implementations: MemoryEventStore (tests), JsonlEventStore (local default),
// PostgresEventStore (durable, multi-process).

import type { NewEvent, SimEvent } from "./types.ts";

export interface EventFilter {
  types?: string[];
  /** Events produced by or addressed to this agent. */
  agent?: string;
  fromSeq?: number;
  toSeq?: number;
  limit?: number;
}

export class ConcurrencyError extends Error {
  constructor(expected: number, actual: number) {
    super(`expected head seq ${expected} but stream is at ${actual}`);
  }
}

export interface EventStore {
  /** Append events atomically. If expectedHead is given, fail unless the stream head matches. */
  append(world: string, events: NewEvent[], opts?: { expectedHead?: number }): Promise<SimEvent[]>;
  read(world: string, filter?: EventFilter): Promise<SimEvent[]>;
  head(world: string): Promise<number>;
  listWorlds(): Promise<string[]>;
  close?(): Promise<void>;
}

export function matchesFilter(e: SimEvent, f: EventFilter | undefined): boolean {
  if (!f) return true;
  if (f.fromSeq !== undefined && e.seq < f.fromSeq) return false;
  if (f.toSeq !== undefined && e.seq > f.toSeq) return false;
  if (f.types && !f.types.includes(e.type)) return false;
  if (f.agent && e.source !== `agent:${f.agent}` && !e.audience.includes(f.agent)) return false;
  return true;
}

/** getSession(agentId) from the blueprint: the agent's own slice of the log. */
export function getSession(store: EventStore, world: string, agent: string, fromSeq = 0): Promise<SimEvent[]> {
  return store.read(world, { agent, fromSeq });
}
