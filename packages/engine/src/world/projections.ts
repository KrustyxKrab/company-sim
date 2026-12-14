// Projections: state computed from the event log. Nothing here is persisted
// on its own; it can always be rebuilt by replaying the stream (and later
// snapshotted for speed). The UI and agents only ever read these.

import type {
  DailyStatePayload,
  MemoryPayload,
  MessagePayload,
  RoutingDecidedPayload,
  SimEvent,
  StatePatch,
  StatePatchedPayload,
} from "../events/types.ts";
import { agentIdOf, EventTypes } from "../events/types.ts";
import type { CompanyPack } from "../pack/schema.ts";
import type { DailyState } from "../noise/daily.ts";
import { dayOf } from "./clock.ts";

export interface StateCell {
  value: unknown;
  version: number;
  updated_by?: string;
  updated_at?: number;
}

export interface MemoryItem {
  bucket: MemoryPayload["bucket"];
  text: string;
  verbatim: boolean;
  ts_sim: number;
  event_id: string;
}

export interface PersonState {
  daily?: DailyState;
  wakesToday: number;
  wakesDay: number;
  lastWakeSeq: number;
  /** Delivered messages not yet seen in a wake. */
  unread: string[];
  /** Below-threshold / note events to read in the next digest. */
  digest: string[];
  memory: MemoryItem[];
  /** Learned topic weights (LESSONS): + after request_context, - after repeated ignore. */
  topicWeights: Record<string, number>;
  conflictsToday: number;
}

export interface WorldState {
  world: string;
  now: number;
  company: Map<string, StateCell>;
  people: Map<string, PersonState>;
  /** Relationship ties: "a->b" in -1..1, seeded from the pack and drifting with events. */
  ties: Map<string, number>;
  events: Map<string, SimEvent>;
  lastSeq: number;
}

export function flatten(obj: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) out[prefix] = obj;
  return out;
}

export function emptyPerson(): PersonState {
  return { wakesToday: 0, wakesDay: -1, lastWakeSeq: -1, unread: [], digest: [], memory: [], topicWeights: {}, conflictsToday: 0 };
}

export function initialState(world: string, pack: CompanyPack): WorldState {
  const company = new Map<string, StateCell>();
  for (const [k, v] of Object.entries(flatten(pack.company.initial_state))) company.set(k, { value: v, version: 0 });
  const ties = new Map<string, number>();
  for (const p of pack.people) {
    for (const [other, tie] of Object.entries(p.relationships)) ties.set(`${p.id}->${other}`, tie);
    // Manager links are at least a working relationship.
    if (p.reports_to) {
      ties.set(`${p.id}->${p.reports_to}`, ties.get(`${p.id}->${p.reports_to}`) ?? 0.4);
      ties.set(`${p.reports_to}->${p.id}`, ties.get(`${p.reports_to}->${p.id}`) ?? 0.4);
    }
  }
  const people = new Map(pack.people.map((p) => [p.id, emptyPerson()]));
  return { world, now: 0, company, people, ties, events: new Map(), lastSeq: -1 };
}

export function applyPatch(company: Map<string, StateCell>, patch: StatePatch, by: string, at: number): StateCell {
  const cur = company.get(patch.path) ?? { value: undefined, version: 0 };
  let value: unknown;
  if (patch.op === "set") value = patch.value;
  else if (patch.op === "inc") value = (Number(cur.value) || 0) + Number(patch.value);
  else value = [...(Array.isArray(cur.value) ? cur.value : cur.value === undefined ? [] : [cur.value]), patch.value];
  const next = { value, version: cur.version + 1, updated_by: by, updated_at: at };
  company.set(patch.path, next);
  return next;
}

export const tie = (s: WorldState, from: string, to: string): number => s.ties.get(`${from}->${to}`) ?? 0;

function nudgeTie(s: WorldState, a: string, b: string, delta: number) {
  const k = `${a}->${b}`;
  s.ties.set(k, Math.max(-1, Math.min(1, (s.ties.get(k) ?? 0) + delta)));
}

function person(s: WorldState, id: string): PersonState {
  let p = s.people.get(id);
  if (!p) {
    p = emptyPerson();
    s.people.set(id, p);
  }
  return p;
}

/** The reducer. Pure with respect to the event; mutates the projection in place for speed. */
export function apply(s: WorldState, e: SimEvent): WorldState {
  s.lastSeq = e.seq;
  s.now = Math.max(s.now, e.ts_sim);
  s.events.set(e.id, e);
  const actor = agentIdOf(e.source);

  switch (e.type) {
    case EventTypes.dailyState: {
      const p = e.payload as unknown as DailyStatePayload;
      for (const [id, d] of Object.entries(p.people)) {
        const ps = person(s, id);
        ps.daily = d;
        ps.wakesToday = 0;
        ps.wakesDay = p.day;
        ps.conflictsToday = 0;
      }
      break;
    }
    case EventTypes.inputInjected: {
      const patches = (e.payload as { patches?: StatePatch[] }).patches ?? [];
      for (const patch of patches) applyPatch(s.company, patch, "user", e.ts_sim);
      break;
    }
    case EventTypes.statePatched: {
      const p = e.payload as unknown as StatePatchedPayload;
      applyPatch(s.company, p.patch, actor ?? e.source, e.ts_sim);
      break;
    }
    case EventTypes.stateConflict: {
      if (actor) person(s, actor).conflictsToday++;
      break;
    }
    case EventTypes.messageSent: {
      const m = e.payload as unknown as MessagePayload;
      // Talking to someone strengthens the tie a little (and the reverse more weakly).
      if (actor) for (const to of m.to) {
        nudgeTie(s, actor, to, 0.01);
        nudgeTie(s, to, actor, 0.005);
      }
      break;
    }
    case EventTypes.memoryWritten: {
      const m = e.payload as unknown as MemoryPayload;
      person(s, m.agent).memory.push({ bucket: m.bucket, text: m.text, verbatim: !!m.verbatim, ts_sim: e.ts_sim, event_id: e.id });
      break;
    }
    case EventTypes.routingDecided: {
      const r = e.payload as unknown as RoutingDecidedPayload;
      const routed = s.events.get(r.event_id);
      for (const id of r.woke) if (routed?.type === EventTypes.messageSent) person(s, id).unread.push(r.event_id);
      for (const id of r.noted) person(s, id).digest.push(r.event_id);
      break;
    }
    case EventTypes.agentWoke: {
      if (!actor) break;
      const ps = person(s, actor);
      const day = dayOf(e.ts_sim);
      if (ps.wakesDay !== day) {
        ps.wakesDay = day;
        ps.wakesToday = 0;
      }
      ps.wakesToday++;
      ps.lastWakeSeq = e.seq;
      const handled = new Set((e.payload as { triggers?: string[] }).triggers ?? []);
      ps.unread = ps.unread.filter((id) => !handled.has(id));
      break;
    }
    case EventTypes.digestRead: {
      if (actor) person(s, actor).digest = [];
      break;
    }
    case EventTypes.contextRequested: {
      if (!actor) break;
      for (const t of e.topics) {
        const ps = person(s, actor);
        ps.topicWeights[t] = Math.min(0.3, (ps.topicWeights[t] ?? 0) + 0.05);
      }
      break;
    }
    case EventTypes.agentIgnored: {
      if (!actor) break;
      for (const t of e.topics) {
        const ps = person(s, actor);
        ps.topicWeights[t] = Math.max(-0.2, (ps.topicWeights[t] ?? 0) - 0.01);
      }
      break;
    }
  }
  return s;
}

export function replay(world: string, pack: CompanyPack, events: SimEvent[]): WorldState {
  const s = initialState(world, pack);
  for (const e of events) apply(s, e);
  return s;
}

export function companySnapshot(s: WorldState, prefix?: string): Record<string, { value: unknown; version: number }> {
  const out: Record<string, { value: unknown; version: number }> = {};
  for (const [k, c] of s.company) if (!prefix || k.startsWith(prefix)) out[k] = { value: c.value, version: c.version };
  return out;
}
