// Client store: receives the event stream and derives only what the view
// needs (activity pulses, parcels, traffic, user-input lineage). No simulation
// logic lives here.

import { useSyncExternalStore } from "react";
import type { Clock, Hello, PersonLive, SimEvent } from "./types";

export const EXTERNAL = "@outside";
/** `selected` value for the company panel. */
export const COMPANY = "@company";

export type ComposeMode = "message" | "email" | "news";

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
/** Simulated minutes to "Mon 09:43". */
export const timeOf = (t: number) => {
  const h = Math.floor((t % 1440) / 60), m = Math.floor(t % 60);
  return `${DAYS[Math.floor(t / 1440) % 7]!.slice(0, 3)} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};
/** Simulated minutes to "Day 1, Monday". */
export const dayOf = (t: number) => `Day ${Math.floor(t / 1440) + 1}, ${DAYS[Math.floor(t / 1440) % 7]}`;

export interface Parcel {
  id: string;
  from: string; // person id or EXTERNAL
  to: string; // person id or EXTERNAL
  start: number; // performance.now()
  duration: number; // ms
  orange: boolean;
  eventId: string;
}

export interface Activity {
  kind: "glance" | "act";
  until: number; // performance.now()
  text?: string;
  /** Part of a chain that started with your input. */
  orange?: boolean;
}

export interface Front {
  id: string;
  start: number;
  orange: boolean;
  title: string;
}

export interface State {
  connected: boolean;
  hello: Hello | null;
  events: SimEvent[];
  clock: Clock | null;
  people: Record<string, PersonLive>;
  activity: Record<string, Activity>;
  parcels: Parcel[];
  fronts: Front[];
  /** Message counts between teams, key "a|b" sorted. */
  traffic: Record<string, number>;
  orange: Set<string>;
  selected: string | null;
  focusEvent: string | null;
  showThoughts: boolean;
  /** What the composer is set to; the scene and the start guide preset it. */
  composer: { mode: ComposeMode; to: string[] };
  /** The user has sent something this session (the start guide goes away). */
  started: boolean;
  caption: { text: string; eventId: string; at: number } | null;
}

let state: State = {
  connected: false,
  hello: null,
  events: [],
  clock: null,
  people: {},
  activity: {},
  parcels: [],
  fronts: [],
  traffic: {},
  orange: new Set(),
  selected: null,
  focusEvent: null,
  showThoughts: false,
  composer: { mode: "message", to: [] },
  started: false,
  caption: null,
};

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function setState(patch: Partial<State>) {
  state = { ...state, ...patch };
  emit();
}

export function getState(): State {
  return state;
}

/** Plain subscription, for the imperative scene. Returns the unsubscribe. */
export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => sel(state),
  );
}

export const agentOf = (source: string): string | null => (source.startsWith("agent:") ? source.slice(6) : null);

export function personName(id: string | null): string {
  if (!id) return "someone";
  if (id === EXTERNAL) return "outside";
  return state.hello?.people.find((p) => p.id === id)?.name ?? id;
}

function teamOf(id: string): string | null {
  return state.hello?.people.find((p) => p.id === id)?.team ?? null;
}

function isOrange(e: SimEvent, orange: Set<string>): boolean {
  // your own input starts a chain; the scenario's scripted inputs do not
  const yours = e.type === "user.chat" || (e.type === "input.injected" && e.payload.origin === "you");
  return yours || (!!e.correlation_id && orange.has(e.correlation_id)) || (!!e.causation_id && orange.has(e.causation_id));
}

/** Plain-language caption for the "what is happening now" line. Returns null for background events. */
export function describe(e: SimEvent): string | null {
  const who = personName(agentOf(e.source));
  const p = e.payload;
  switch (e.type) {
    case "input.injected": {
      // sent in under a colleague's name: show that colleague
      const from = p.sender_agent ? personName(p.sender_agent) : p.external_sender && p.external_sender !== "user" ? p.external_sender : "You";
      const to = e.audience.length ? e.audience.map(personName).join(", ") : "the whole company";
      return `${from} → ${to}: ${p.title ?? p.kind}`;
    }
    case "user.chat":
      return `You → ${e.audience.map(personName).join(", ")}: "${String(p.body).slice(0, 80)}"`;
    case "message.sent": {
      const to = (p.to as string[]).map((t) => (t === "external:user" ? "you" : t.startsWith("external:") ? t.slice(9) : personName(t))).join(", ");
      return `${who} → ${to}${p.subject ? `: ${p.subject}` : ""}`;
    }
    case "agent.woke":
      return `${who} picks this up`;
    case "state.patched":
      return `${who} changes ${p.patch?.path} to ${JSON.stringify(p.patch?.value)}`;
    case "state.conflict":
      return `${who} ran into a conflict on ${p.path}`;
    case "agent.ignored":
      return `${who} lets it go: ${p.reason}`;
    case "agent.blocked":
      return `${who} is stuck`;
    case "context.requested":
      return `${who} asks for more context: ${p.what}`;
    case "profile.change_proposed":
      return `${who} proposes to change how they work`;
    case "run.degraded":
      return `Budget almost spent: switching to cheaper models`;
    default:
      return null;
  }
}

function ingest(e: SimEvent, s: State, live: boolean) {
  const now = performance.now();
  const orange = isOrange(e, s.orange);
  if (orange) s.orange.add(e.id);
  const actor = agentOf(e.source);

  if (e.type === "message.sent") {
    for (const t of e.payload.to as string[]) {
      const to = t.startsWith("external:") ? EXTERNAL : t;
      const a = actor ? teamOf(actor) : null;
      const b = to === EXTERNAL ? "outside" : teamOf(to);
      if (a && b && a !== b) {
        const k = [a, b].sort().join("|");
        s.traffic[k] = (s.traffic[k] ?? 0) + 1;
      }
      if (live && actor) s.parcels.push({ id: `${e.id}:${t}`, from: actor, to, start: now, duration: 1600, orange, eventId: e.id });
    }
  }
  if (live && (e.type === "input.injected" || e.type === "user.chat")) {
    const from = typeof e.payload.sender_agent === "string" ? e.payload.sender_agent : EXTERNAL;
    if (e.audience.length) for (const to of e.audience) s.parcels.push({ id: `${e.id}:${to}`, from, to, start: now, duration: 1600, orange: true, eventId: e.id });
    else s.fronts.push({ id: e.id, start: now, orange: true, title: String(e.payload.title ?? e.payload.kind) });
  }
  if (live && e.type === "routing.decided") {
    for (const st of e.payload.stages ?? []) {
      if (st.stage === "glance" && !(s.activity[st.agent]?.kind === "act" && s.activity[st.agent]!.until > now)) {
        s.activity[st.agent] = { kind: "glance", until: now + 1400 };
      }
    }
  }
  if (live && e.type === "agent.woke" && actor) s.activity[actor] = { kind: "act", until: now + 4500, orange };
  if (live && e.type === "agent.thought" && actor) {
    const a = s.activity[actor];
    s.activity[actor] = { kind: "act", until: Math.max(a?.until ?? 0, now + 4500), text: String(e.payload.thought ?? ""), orange: orange || a?.orange };
  }
  const text = describe(e);
  if (text) s.caption = { text, eventId: e.id, at: now };
}

export function onHello(h: Hello) {
  state = { ...state, hello: h }; // names resolve against the new company while replaying
  const s: State = { ...state, hello: h, events: [], parcels: [], fronts: [], activity: {}, traffic: {}, orange: new Set(), caption: null };
  for (const e of h.events) ingest(e, s, false);
  s.events = [...h.events];
  s.clock = h.clock;
  s.people = h.peopleState;
  state = s;
  emit();
}

export function onEvent(e: SimEvent) {
  const s: State = {
    ...state,
    events: state.events.length > 4000 ? state.events.slice(-3000) : state.events,
    activity: { ...state.activity },
    parcels: [...state.parcels],
    fronts: [...state.fronts],
    traffic: { ...state.traffic },
  };
  ingest(e, s, true);
  s.events = [...s.events, e];
  state = s;
  emit();
}

export function onClock(clock: Clock, people: Record<string, PersonLive>) {
  const now = performance.now();
  state = {
    ...state,
    clock,
    people,
    parcels: state.parcels.filter((p) => now - p.start < p.duration + 200),
    fronts: state.fronts.filter((f) => now - f.start < 4000),
  };
  emit();
}

export function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => setState({ connected: true });
  ws.onclose = () => {
    setState({ connected: false });
    setTimeout(connect, 1500);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") onHello(msg as Hello);
    else if (msg.type === "event") onEvent(msg.event as SimEvent);
    else if (msg.type === "clock") onClock(msg.clock, msg.people);
  };
}

async function post(path: string, body: unknown) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return json;
}

export const api = {
  control: (b: { playing?: boolean; speed?: number; skipQuiet?: boolean }) => post("/api/control", b),
  chat: (agent: string, text: string) => post("/api/chat", { agent, text }),
  inject: (b: { kind: string; to?: string[]; from?: string; title?: string; body: string; channel?: string }) => post("/api/inject", b),
  reset: () => post("/api/reset", {}),
  /** Save what was sent in as a repeatable test (scenarios/<id>.yaml). */
  saveTest: (b: { id: string; title?: string; task?: string; overwrite?: boolean }) => post("/api/save-test", b) as Promise<{ file: string; inputs: number }>,
};
