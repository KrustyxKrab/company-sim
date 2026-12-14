// The "today card": the noise layers rendered as a few plain sentences that
// go into the agent's prompt on every wake.

import type { Person } from "../pack/schema.ts";
import type { ActiveBias } from "./biases.ts";
import type { DailyState } from "./daily.ts";

export interface Situation {
  hour: number;
  unread: number;
  wakesToday: number;
  /** People this agent currently feels strongly about (negative ties). */
  grudges: Array<{ name: string; tie: number }>;
}

const level = (x: number, words: [string, string, string]) => (x < 0.35 ? words[0] : x < 0.65 ? words[1] : words[2]);

export function todayCard(p: Person, d: DailyState, sit: Situation, biases: ActiveBias[], offScript: boolean): string {
  const lines: string[] = [];
  lines.push(
    `Today you feel ${level(d.mood, ["low and irritable", "okay", "in a good mood"])}, ` +
      `your energy is ${level(d.energy, ["low", "normal", "high"])} and stress is ${level(d.stress, ["low", "noticeable", "high"])}.`,
  );
  const time =
    sit.hour < 9 ? "It is early in the day." : sit.hour >= p.working_hours.end - 1 ? "It is the end of your working day." : sit.hour >= 12 && sit.hour < 13 ? "It is lunchtime." : "";
  if (time) lines.push(time);
  if (sit.unread > 8) lines.push(`You have ${sit.unread} unread messages waiting.`);
  if (sit.wakesToday > p.attention_budget * 0.8) lines.push("You are stretched thin today and want to keep things short.");
  for (const g of sit.grudges.slice(0, 1)) lines.push(`You are still annoyed with ${g.name}.`);
  for (const b of biases) lines.push(b.text);
  if (offScript) lines.push("Today, for once, you follow a gut feeling even if it is not your usual style.");
  return lines.join(" ");
}
