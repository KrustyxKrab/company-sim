// The per-run part of a person's noise, for people to inspect. A profile says
// who someone is; these layers vary how they are on a given day. Every draw
// comes from a seeded stream, so the same seed replays the same day.

import { layer, type NoiseDials } from "./dials.ts";

export interface RuntimeNoiseLayer {
  layer: Exclude<keyof NoiseDials, "humanness">;
  /** Effective strength 0..1: humanness dial x layer dial. */
  strength: number;
  what: string;
  /** How the random stream is derived; the same seed gives the same draws. */
  seeded_by: string;
}

const LAYERS: Array<Omit<RuntimeNoiseLayer, "strength" | "seeded_by"> & { stream: string }> = [
  { layer: "trait", what: "how strongly the person's profile (MBTI, traits) shapes decisions", stream: "profile, no randomness" },
  { layer: "daily", what: "mood, energy and stress as a random walk from day to day", stream: "(seed, daily, person, day)" },
  { layer: "situation", what: "workload and context of the moment raise or lower attention", stream: "(seed, daily, person, day)" },
  { layer: "biases", what: "the profile's biases (anchoring, status quo, ...) firing on matching triggers", stream: "profile + trigger" },
  { layer: "slips", what: "forgetting, misreading, delaying, not replying", stream: "(seed, slip, person, event)" },
  { layer: "social", what: "relationships tilt how messages from each colleague are read", stream: "relationships in the profile" },
  { layer: "life", what: "rare life events (sick day, family matter) that change a day", stream: "(seed, life, person, day)" },
  { layer: "off_script", what: "rare out-of-character moments, logged and explained", stream: "(seed, slip, person, event)" },
];

/** What varies per run for every person, how strongly, and from which seed. */
export function describeRuntimeNoise(seed: string, dials: NoiseDials): RuntimeNoiseLayer[] {
  return LAYERS.map(({ stream, ...l }) => ({
    ...l,
    strength: Math.round(layer(dials, l.layer) * 100) / 100,
    seeded_by: stream.startsWith("(") ? `run seed "${seed}" ${stream}` : stream,
  }));
}
