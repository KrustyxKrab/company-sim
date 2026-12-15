import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPack, sampleUncertainty, summariseEnsemble, type FieldGrounding } from "../src/index.ts";

const PACK = path.resolve(import.meta.dirname, "../../../test/fixtures/container-terminal");
const g = (confidence: FieldGrounding["confidence"], value: number): FieldGrounding => ({ value, confidence, score: 0.9, method: "stated", why: "t", evidence: [], claims: [] });

describe("uncertainty sampling", () => {
  it("moves low-confidence values more than grounded ones, and replays with the same seed", async () => {
    const pack = await loadPack(PACK);
    const cfo = pack.people.find((p) => p.id === "cfo")!;
    cfo.grounding = { "role.approval_limit_eur": g("high", cfo.role.approval_limit_eur) };
    const ops = pack.people.find((p) => p.id === "ops")!;
    ops.grounding = { "role.approval_limit_eur": g("low", ops.role.approval_limit_eur) };
    const spread = (id: string) => {
      const xs = Array.from({ length: 40 }, (_, i) => sampleUncertainty(pack, `s${i}`).pack.people.find((p) => p.id === id)!.role.approval_limit_eur);
      const base = pack.people.find((p) => p.id === id)!.role.approval_limit_eur;
      return xs.reduce((a, x) => a + Math.abs(Math.log(x / base)), 0) / xs.length;
    };
    expect(spread("ops")).toBeGreaterThan(spread("cfo") * 4);
    expect(sampleUncertainty(pack, "x").draws).toEqual(sampleUncertainty(pack, "x").draws);
    expect(sampleUncertainty(pack, "x", { scale: 0 }).pack).toBe(pack);
    // The original pack is untouched.
    expect(pack.people.find((p) => p.id === "cfo")!.role.approval_limit_eur).toBe(250000);
  });

  it("finds the unknown that separates runs where someone acted", () => {
    const member = (i: number, acted: boolean) => ({
      world: `w${i}`,
      outcomes: [{ cfo: acted ? "acted" : "ignored" }],
      checks: { "cfo replies": acted },
      draws: [
        { person: "cfo", field: "noise.traits.risk_appetite", base: 0.5, value: acted ? 0.7 + i * 0.01 : 0.3 + i * 0.01, confidence: "low" as const },
        { person: "cfo", field: "noise.traits.curiosity", base: 0.5, value: [0.5, 0.52, 0.51, 0.5, 0.52][i]!, confidence: "low" as const },
      ],
    });
    const r = summariseEnsemble([member(0, true), member(1, false), member(2, true), member(3, false), member(4, true)]);
    expect(r.inputs[0]!.people[0]).toMatchObject({ person: "cfo", acted_share: 0.6, stable: false });
    expect(r.checks[0]).toEqual({ check: "cfo replies", passed_share: 0.6 });
    expect(r.drivers[0]!.field).toBe("noise.traits.risk_appetite");
    expect(r.drivers.some((d) => d.field === "noise.traits.curiosity")).toBe(false);
  });
});
