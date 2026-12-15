// Saved tests: what was sent into a world, as replayable scenario inputs.

import { EventTypes, type SimEvent } from "../events/types.ts";
import { MIN_PER_DAY } from "../world/clock.ts";
import { ScenarioInputSchema, type ScenarioInput } from "./manifest.ts";

/** Every input a world received (scenario inputs, your emails, offers, news, chats), in order. */
export function inputsFromEvents(events: SimEvent[]): ScenarioInput[] {
  const at = (ts: number) => ({ day: Math.floor(ts / MIN_PER_DAY), hour: Math.round(((ts % MIN_PER_DAY) / 60) * 100) / 100 });
  return events.flatMap((e): ScenarioInput[] => {
    const p = e.payload as Record<string, any>;
    if (e.type === EventTypes.inputInjected) {
      return [
        ScenarioInputSchema.parse({
          at: at(e.ts_sim),
          kind: p.kind,
          to: e.audience ?? [],
          from: p.external_sender && p.external_sender !== "user" ? p.external_sender : undefined,
          channel: e.channel ?? "email",
          title: p.title ?? undefined,
          body: p.body ?? "",
          patches: p.patches ?? [],
          topics: e.topics ?? [],
        }),
      ];
    }
    if (e.type === EventTypes.userChat) return [ScenarioInputSchema.parse({ at: at(e.ts_sim), kind: "chat", to: e.audience ?? [], from: "You", channel: "chat", body: p.body ?? "" })];
    return [];
  });
}
