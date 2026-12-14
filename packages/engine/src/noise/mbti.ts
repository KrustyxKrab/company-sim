import type { Mbti } from "../pack/schema.ts";

export function mbtiType(m: Mbti): string {
  return [
    m.introversion >= 0.5 ? "I" : "E",
    m.intuition >= 0.5 ? "N" : "S",
    m.feeling >= 0.5 ? "F" : "T",
    m.perceiving >= 0.5 ? "P" : "J",
  ].join("");
}

/**
 * Clarity in 0..1: how far preferences sit from the middle. People near the
 * middle of a scale are less predictable, so low clarity widens noise spread.
 */
export function mbtiClarity(m: Mbti): number {
  const d = [m.introversion, m.intuition, m.feeling, m.perceiving].map((x) => Math.abs(x - 0.5) * 2);
  return d.reduce((a, b) => a + b, 0) / d.length;
}

/** Plain-language description fed into the persona (no jargon for the model). */
export function describeMbti(m: Mbti): string[] {
  const s = (x: number, lo: string, hi: string) => {
    const strength = Math.abs(x - 0.5) * 2;
    const word = strength > 0.6 ? "clearly" : strength > 0.25 ? "somewhat" : "barely";
    return `${word} ${x >= 0.5 ? hi : lo}`;
  };
  return [
    `${s(m.introversion, "outgoing, thinks out loud", "reserved, thinks before speaking")}`,
    `${s(m.intuition, "concrete and detail-first", "big-picture and possibility-first")}`,
    `${s(m.feeling, "decides on logic and numbers", "decides on people and values")}`,
    `${s(m.perceiving, "wants plans and closure", "keeps options open, improvises")}`,
  ];
}

/** Routing-relevant tendencies derived from MBTI + traits. */
export function attentionBias(m: Mbti, curiosity: number, neuroticism: number): number {
  // Extraverts and curious, anxious people look at more things; in -0.15..0.15.
  return (0.5 - m.introversion) * 0.1 + (curiosity - 0.5) * 0.12 + (neuroticism - 0.5) * 0.08;
}
