// Execution slips: forgetting, misreading, delays, no reply, off-script.
// All are seeded per (run seed, agent, event) so a replay slips the same way.

import type { Person } from "../pack/schema.ts";
import { Rng } from "../util/rng.ts";
import type { NoiseDials } from "./dials.ts";
import { layer } from "./dials.ts";
import type { DailyState } from "./daily.ts";

export interface SlipRoll {
  misread: boolean;
  forget: boolean;
  noReply: boolean;
  offScript: boolean;
  /** Extra simulated minutes before acting. */
  delayMinutes: number;
}

export function rollSlips(p: Person, seed: string, key: string, dials: NoiseDials, day?: DailyState): SlipRoll {
  const rng = Rng.from(seed, "slip", p.id, key);
  const s = layer(dials, "slips");
  const tired = day ? Math.max(0, 0.6 - day.energy) + Math.max(0, day.stress - 0.5) : 0;
  const k = s * (1 + tired);
  const sl = p.noise.slips;
  const delay = rng.chance(sl.delay * k) ? Math.round(rng.range(20, 240) * (1.5 - p.noise.traits.conscientiousness)) : 0;
  return {
    misread: rng.chance(sl.misread * k),
    forget: rng.chance(sl.forget * k),
    noReply: rng.chance(sl.no_reply * k),
    offScript: rng.chance(sl.off_script * layer(dials, "off_script")),
    delayMinutes: delay,
  };
}

/** Perturb a numeric answer after the model gave it (e.g. a price), within +-pct. */
export function perturbNumber(value: number, seed: string, key: string, pct: number): number {
  const rng = Rng.from(seed, "num", key);
  return Math.round(value * (1 + rng.range(-pct, pct)) * 100) / 100;
}
