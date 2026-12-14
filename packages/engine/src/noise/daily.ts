// Daily state layer: mood, energy and stress follow a mean-reverting random
// walk per simulated day, pushed by what happened yesterday. Computed in code
// from seeds, emitted as a people.daily_state event so it is logged & replayable.

import type { Person } from "../pack/schema.ts";
import { Rng, clamp01 } from "../util/rng.ts";
import type { NoiseDials } from "./dials.ts";
import { layer } from "./dials.ts";
import { mbtiClarity } from "./mbti.ts";

export interface DailyState {
  mood: number;
  energy: number;
  stress: number;
  absent?: string;
}

export interface DayPressure {
  /** Number of wakes yesterday relative to budget (0..>1). */
  load: number;
  /** Conflicts / negative events involving this person yesterday. */
  conflicts: number;
}

const THETA = 0.35; // pull back to baseline per day

export function baseline(p: Person): DailyState {
  const t = p.noise.traits;
  return {
    mood: clamp01(0.55 + (t.agreeableness - 0.5) * 0.2 - (t.neuroticism - 0.5) * 0.2),
    energy: clamp01(0.6 + (0.5 - p.noise.mbti.introversion) * 0.1),
    stress: clamp01(0.3 + (t.neuroticism - 0.5) * 0.3),
  };
}

export function nextDailyState(
  p: Person,
  prev: DailyState | undefined,
  day: number,
  seed: string,
  dials: NoiseDials,
  pressure: DayPressure = { load: 0, conflicts: 0 },
): DailyState {
  const rng = Rng.from(seed, "daily", p.id, day);
  const base = baseline(p);
  const cur = prev ?? base;
  const strength = layer(dials, "daily");
  // Less clear personalities swing more.
  const sd = 0.12 * strength * (1.25 - 0.5 * mbtiClarity(p.noise.mbti));
  const walk = (x: number, mu: number, push: number) => clamp01(x + THETA * (mu - x) + rng.normal(0, sd) + push * strength);

  const state: DailyState = {
    mood: walk(cur.mood, base.mood, -0.06 * pressure.conflicts),
    energy: walk(cur.energy, base.energy, -0.1 * Math.max(0, pressure.load - 0.8)),
    stress: walk(cur.stress, base.stress, 0.12 * Math.max(0, pressure.load - 0.7) + 0.05 * pressure.conflicts),
  };

  // Life events layer: sick days, holidays, family stress.
  const life = layer(dials, "life");
  const lifeRng = Rng.from(seed, "life", p.id, day);
  if (lifeRng.chance(0.015 * life)) state.absent = "sick";
  else if (lifeRng.chance(0.01 * life)) state.absent = "holiday";
  else if (lifeRng.chance(0.02 * life)) state.stress = clamp01(state.stress + 0.2);
  return state;
}
