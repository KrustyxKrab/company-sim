// Wire types mirrored from the server (kept minimal; the UI holds no sim state).

export interface SimEvent {
  id: string;
  seq: number;
  ts_sim: number;
  type: string;
  source: string;
  topics: string[];
  audience: string[];
  channel?: string;
  payload: Record<string, any>;
  causation_id?: string;
  correlation_id?: string;
  meta?: Record<string, any>;
}

export interface Team {
  id: string;
  name: string;
  lead: string | null;
  parent: string | null;
}

export interface PersonInfo {
  id: string;
  name: string;
  title: string;
  team: string;
  reports_to: string | null;
  goal: string;
  mbti: string;
  style: string[];
  voice: string[];
  approval_limit_eur: number;
  working_hours: { start: number; end: number };
  personality: PersonalityCard;
  /** Every field of the person, from the pack, with its source (engine/src/pack/fields.ts). */
  profile: SectionView[];
}

export type FieldSourceKind = "evidence" | "prior" | "hand_written" | "default" | "placeholder";
export interface FieldView {
  path: string;
  label: string;
  value: unknown;
  display: "text" | "list" | "number" | "money" | "share" | "hours" | "person" | "team" | "weight";
  source: {
    kind: FieldSourceKind;
    confidence?: "high" | "medium" | "low";
    method?: string;
    why?: string;
    evidence?: Array<{ title: string; uri?: string; kind: string }>;
    contested?: unknown[];
  };
}
export interface SectionView {
  id: string;
  title: string;
  fields: FieldView[];
}

export interface PersonLive {
  mood: number;
  energy: number;
  stress: number;
  absent: string | null;
  wakesToday: number;
  budget: number;
  unread: number;
  digest: number;
  memory: Array<{ bucket: string; text: string; verbatim: boolean; ts_sim: number }>;
}

export interface Clock {
  now: number;
  label: string;
  playing: boolean;
  speed: number;
  skipQuiet: boolean;
  /** Paused by itself: nobody has anything left to react to. */
  idle: boolean;
  stopReason: string | null;
  cost_usd: number;
  calls: number;
  stats: { routed: number; glanced: number; woke: number; wakes: number; rulePassed: number; ruleChecks: number };
}

export interface Hello {
  world: string;
  offline: boolean;
  /** Watch mode: the page follows a world another process drives and cannot send anything in. */
  watch?: { world: string } | null;
  scenario: { id: string; title: string; task: string };
  company: { id: string; name: string; summary: string; language: string; profile: SectionView[] };
  /** The scene the engine derived from the pack (engine/src/scene/derive.ts). */
  scene: SceneSpec;
  teams: Team[];
  people: PersonInfo[];
  events: SimEvent[];
  clock: Clock;
  peopleState: Record<string, PersonLive>;
}

export interface RoutingStage {
  agent: string;
  stage: "rule" | "score" | "glance" | "wake" | "digest";
  passed: boolean;
  score?: number;
  threshold?: number;
  decision?: "ignore" | "note" | "act";
  reason?: string;
}

export interface PropSpec {
  kind: string;
  near: string;
  label: string;
  reacts_to: string[];
  derived: boolean;
}

export interface SceneSpec {
  area: string;
  props: PropSpec[];
  theme: { mode: "auto" | "light" | "dark"; accent: string };
  why: string[];
}

export type GroundingKind = "interview" | "measured" | "derived" | "given" | "sampled" | "default";

export interface Grounded {
  key: string;
  label: string;
  value: number;
  kind: GroundingKind;
  source: string;
  confidence?: "high" | "medium" | "low";
  evidence?: string;
}

/** Mirrors engine/src/noise/card.ts. */
export interface PersonalityCard {
  type: string;
  archetype?: string;
  grounding: string;
  counts: Record<GroundingKind, number>;
  axes: Array<Grounded & { lo: string; hi: string; reads: string }>;
  traits: Grounded[];
  biases: Grounded[];
  slips: Grounded[];
  voice: { lines: string[]; kind: GroundingKind; source: string };
  private_goal?: { text: string; kind: GroundingKind; source: string };
  evidence: Array<{ field: string; quote: string }>;
  effects: Array<{ where: string; how: string }>;
  prompt: string;
}
