// Stage 0: summarise each event ONCE (template for structured events, one T1
// call for free text) and embed it once. Every agent reuses this; nobody reads
// the raw payload before they are woken.

import { z } from "zod";
import type { InputPayload, MessagePayload, SimEvent, StatePatchedPayload } from "../events/types.ts";
import { EventTypes } from "../events/types.ts";
import type { ModelGateway } from "../models/gateway.ts";
import type { Embedder } from "../models/types.ts";
import type { CompanyPack, Topic } from "../pack/schema.ts";
import { foldText, truncate } from "../util/text.ts";

export interface EventDigest {
  event_id: string;
  summary: string;
  topics: string[];
  entities: string[];
  vector: number[];
  /** Full text for direct recipients' glances (short). */
  text: string;
  cost_usd: number;
}

const SummarySchema = z.object({
  summary: z.string().min(1).max(400),
  topics: z.array(z.string()).max(6),
  entities: z.array(z.string()).max(8),
});

/** Free-text content of an event, or null if the event is not routable. */
export function eventText(e: SimEvent): string | null {
  switch (e.type) {
    case EventTypes.messageSent: {
      const m = e.payload as unknown as MessagePayload;
      return `${m.subject ? `${m.subject}\n` : ""}${m.body}`;
    }
    case EventTypes.inputInjected:
    case EventTypes.feedItem: {
      const p = e.payload as unknown as InputPayload;
      return `${p.title ? `${p.title}\n` : ""}${p.body}`;
    }
    case EventTypes.userChat:
      return String((e.payload as { body?: string }).body ?? "");
    case EventTypes.statePatched: {
      const p = e.payload as unknown as StatePatchedPayload;
      return `State change: ${p.patch.path} ${p.patch.op} ${JSON.stringify(p.patch.value)}. Reason: ${p.rationale}`;
    }
    case EventTypes.stateConflict:
    case EventTypes.profileChangeProposed:
    case EventTypes.contextRequested:
      return JSON.stringify(e.payload);
    default:
      return null;
  }
}

/** Topics whose keywords occur at a word start in the text ("automatis" matches "Automatisierung"). */
export function keywordTopics(text: string, vocab: Topic[], max = 4): string[] {
  const words = ` ${foldText(text)}`;
  return vocab
    .filter((topic) => topic.keywords.some((k) => words.includes(` ${foldText(k)}`)))
    .map((t) => t.id)
    .slice(0, max);
}

export class Digester {
  private cache = new Map<string, EventDigest>();

  constructor(
    private readonly pack: CompanyPack,
    private readonly gateway: ModelGateway,
    private readonly embedder: Embedder,
  ) {}

  async digest(e: SimEvent): Promise<EventDigest | null> {
    const hit = this.cache.get(e.id);
    if (hit) return hit;
    const text = eventText(e);
    if (text === null) return null;
    const vocab = this.pack.company.topics;
    const structured = e.type === EventTypes.statePatched || e.type === EventTypes.stateConflict;
    let summary = truncate(text.replace(/\s+/g, " "), 220);
    let topics = [...new Set([...e.topics, ...keywordTopics(text, vocab)])];
    let entities: string[] = [];
    let cost = 0;

    if (!structured && text.length > 240) {
      const res = await this.gateway.complete({
        tier: "T1",
        purpose: "summary",
        system: `You summarise workplace events at ${this.pack.company.name} for routing. Be factual and short. Write in ${this.pack.company.language}.`,
        user: `Known topics: ${vocab.map((t) => t.id).join(", ")}\n\nEvent (${e.type}):\n${truncate(text, 4000)}`,
        shape: `{"summary": "1-2 sentences", "topics": ["from the known topics"], "entities": ["named companies, products, people, numbers"]}`,
        schema: SummarySchema,
        offline: () => ({ summary, topics: topics.slice(0, 6), entities: [] }),
        maxTokens: 300,
      });
      summary = res.value.summary;
      topics = [...new Set([...topics, ...res.value.topics.filter((t) => vocab.some((v) => v.id === t))])];
      entities = res.value.entities;
      cost += res.usage.cost_usd;
    }
    const emb = await this.embedder.embed([`${summary}\n${topics.join(" ")}`]);
    cost += emb.usage.cost_usd;
    const d: EventDigest = { event_id: e.id, summary, topics, entities, vector: emb.vectors[0] ?? [], text: truncate(text, 1500), cost_usd: cost };
    this.cache.set(e.id, d);
    return d;
  }
}
