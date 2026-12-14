// Bias layer: each person carries bias weights; a bias is only written into
// the prompt when the decision type in front of them triggers it.

import type { BiasName, Person } from "../pack/schema.ts";
import type { NoiseDials } from "./dials.ts";
import { layer } from "./dials.ts";

const TRIGGERS: Record<BiasName, RegExp> = {
  anchoring: /\b(\d[\d.,]*\s?(eur|€|%|k|usd|\$)|preis|price|angebot|offer|budget|rabatt|discount)\b/i,
  loss_aversion: /\b(risk|risiko|loss|verlust|penalt|strafe|kündig|cancel|cost|kosten)\w*/i,
  status_quo: /\b(change|änder|neu|new|replace|ersetz|migrat|wechsel|pilot|einführ)\w*/i,
  confirmation: /\b(proof|beweis|data|daten|study|studie|result|ergebnis|claim)\w*/i,
  recency: /\b(yesterday|gestern|today|heute|just|gerade|latest|neueste)\b/i,
  halo: /\b(award|famous|bekannt|leading|marktführer|referenz|reference|google|microsoft|sap)\b/i,
  sunk_cost: /\b(already|bereits|investiert|invested|years|jahre|bestehend|existing)\b/i,
  in_group: /\b(extern|external|vendor|lieferant|dienstleister|agentur|startup|consultant|berater)\w*/i,
};

const PHRASING: Record<BiasName, string> = {
  anchoring: "You tend to anchor on the first number you hear and adjust too little from it.",
  loss_aversion: "Possible losses weigh about twice as much for you as equal gains.",
  status_quo: "You prefer keeping things as they are unless the case for change is overwhelming.",
  confirmation: "You notice evidence that supports what you already believe and discount the rest.",
  recency: "The last thing that happened colours your judgement more than it should.",
  halo: "A well-known name or one impressive detail makes you trust the whole thing more.",
  sunk_cost: "You find it hard to walk away from something you already invested in.",
  in_group: "You trust people from inside the company more than outsiders.",
};

export interface ActiveBias {
  name: BiasName;
  weight: number;
  text: string;
}

export function activeBiases(p: Person, situationText: string, dials: NoiseDials, max = 2): ActiveBias[] {
  const strength = layer(dials, "biases");
  if (strength <= 0) return [];
  return (Object.entries(p.noise.biases) as Array<[BiasName, number]>)
    .map(([name, w]) => ({ name, weight: w * strength }))
    .filter(({ name, weight }) => weight >= 0.35 && TRIGGERS[name].test(situationText))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, max)
    .map(({ name, weight }) => ({ name, weight, text: PHRASING[name] }));
}
