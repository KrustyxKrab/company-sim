import { newId } from "../util/hash.ts";
import { ConcurrencyError, matchesFilter, type EventFilter, type EventStore } from "./store.ts";
import { SCHEMA_VERSION, type NewEvent, type SimEvent } from "./types.ts";

export function materialize(world: string, seq: number, e: NewEvent): SimEvent {
  return {
    ...e,
    id: e.id ?? newId("evt"),
    world,
    seq,
    ts_wall: new Date().toISOString(),
    topics: e.topics ?? [],
    audience: e.audience ?? [],
    schema_version: SCHEMA_VERSION,
  } as SimEvent;
}

export class MemoryEventStore implements EventStore {
  protected streams = new Map<string, SimEvent[]>();

  async append(world: string, events: NewEvent[], opts?: { expectedHead?: number }): Promise<SimEvent[]> {
    const stream = this.streams.get(world) ?? [];
    const head = stream.length;
    if (opts?.expectedHead !== undefined && opts.expectedHead !== head) {
      throw new ConcurrencyError(opts.expectedHead, head);
    }
    const out = events.map((e, i) => materialize(world, head + i, e));
    stream.push(...out);
    this.streams.set(world, stream);
    return out;
  }

  async read(world: string, filter?: EventFilter): Promise<SimEvent[]> {
    const stream = this.streams.get(world) ?? [];
    const from = filter?.fromSeq ?? 0;
    const res: SimEvent[] = [];
    for (let i = from; i < stream.length; i++) {
      const e = stream[i]!;
      if (matchesFilter(e, filter)) res.push(e);
      if (filter?.limit && res.length >= filter.limit) break;
    }
    return res;
  }

  async head(world: string): Promise<number> {
    return this.streams.get(world)?.length ?? 0;
  }

  async listWorlds(): Promise<string[]> {
    return [...this.streams.keys()];
  }
}
