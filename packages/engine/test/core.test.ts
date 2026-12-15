import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  activeBiases,
  ConcurrencyError,
  crossCheck,
  DEFAULT_DIALS,
  JsonlEventStore,
  loadPack,
  MemoryEventStore,
  nextDailyState,
  rollSlips,
  type NewEvent,
} from "../src/index.ts";
import { Rng } from "../src/util/rng.ts";
import { amountsInEur } from "../src/agent/tool-gateway.ts";
import { keywordTopics } from "../src/routing/digest.ts";

const PACK = path.resolve(__dirname, "../../../test/fixtures/container-terminal");

const ev = (type: string, extra: Partial<NewEvent> = {}): NewEvent => ({ type, ts_sim: 0, source: "kernel", payload: {}, ...extra });

describe("rng", () => {
  it("is reproducible per label", () => {
    const a = Rng.from("seed", "x", 1);
    const b = Rng.from("seed", "x", 1);
    const c = Rng.from("seed", "x", 2);
    const sa = [a.next(), a.next(), a.next()];
    expect([b.next(), b.next(), b.next()]).toEqual(sa);
    expect(c.next()).not.toBe(sa[0]);
  });
});

describe("event stores", () => {
  for (const [name, make] of [
    ["memory", () => new MemoryEventStore()],
    ["jsonl", () => new JsonlEventStore(mkdtempSync(path.join(os.tmpdir(), "csim-")))],
  ] as const) {
    it(`${name}: appends in order, filters, enforces expected head`, async () => {
      const store = make();
      const out = await store.append("w", [ev("a"), ev("b", { source: "agent:x" }), ev("c", { audience: ["x"] })]);
      expect(out.map((e) => e.seq)).toEqual([0, 1, 2]);
      expect((await store.read("w", { agent: "x" })).map((e) => e.type)).toEqual(["b", "c"]);
      expect((await store.read("w", { fromSeq: 2 })).map((e) => e.type)).toEqual(["c"]);
      await expect(store.append("w", [ev("d")], { expectedHead: 1 })).rejects.toBeInstanceOf(ConcurrencyError);
      expect(await store.head("w")).toBe(3);
    });
  }

  it("jsonl: survives a restart (the log is the only durable thing)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "csim-"));
    await new JsonlEventStore(dir).append("w", [ev("a"), ev("b")]);
    const reopened = new JsonlEventStore(dir);
    expect((await reopened.read("w")).map((e) => e.type)).toEqual(["a", "b"]);
    expect(await reopened.listWorlds()).toEqual(["w"]);
  });
});

describe("company pack", () => {
  it("loads and validates the container terminal pack", async () => {
    const pack = await loadPack(PACK);
    expect(pack.people.length).toBe(11);
    expect(crossCheck(pack)).toEqual([]);
  });

  it("cross-check catches broken references and cycles", async () => {
    const pack = await loadPack(PACK);
    const broken = structuredClone(pack);
    broken.people[0]!.reports_to = "nobody";
    broken.people[1]!.relationships = { ghost: 0.5 };
    const md = broken.people.find((p) => p.id === "md")!;
    md.reports_to = "cfo"; // cfo -> md -> cfo
    const problems = crossCheck(broken);
    expect(problems.some((p) => p.includes("reports_to nobody"))).toBe(true);
    expect(problems.some((p) => p.includes("unknown person ghost"))).toBe(true);
    expect(problems.some((p) => p.includes("cycle"))).toBe(true);
  });
});

describe("noise layer", () => {
  it("daily state is seeded, bounded and reverts to baseline", async () => {
    const pack = await loadPack(PACK);
    const p = pack.people[0]!;
    const a = nextDailyState(p, undefined, 3, "s", DEFAULT_DIALS);
    const b = nextDailyState(p, undefined, 3, "s", DEFAULT_DIALS);
    expect(a).toEqual(b);
    for (const v of [a.mood, a.energy, a.stress]) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(1);
    const calm = nextDailyState(p, undefined, 3, "s", { ...DEFAULT_DIALS, humanness: 0 });
    const stressed = nextDailyState(p, calm, 4, "s", { ...DEFAULT_DIALS, humanness: 1 }, { load: 2, conflicts: 3 });
    expect(stressed.stress).toBeGreaterThan(calm.stress);
  });

  it("biases only show up when the situation triggers them", async () => {
    const pack = await loadPack(PACK);
    const p = { ...pack.people[0]!, noise: { ...pack.people[0]!.noise, biases: { anchoring: 0.9, status_quo: 0.8 } } };
    expect(activeBiases(p, "Pilotpreis: 24.000 EUR", DEFAULT_DIALS).map((b) => b.name)).toContain("anchoring");
    expect(activeBiases(p, "Wie war das Wochenende?", DEFAULT_DIALS)).toEqual([]);
    expect(activeBiases(p, "24.000 EUR", { ...DEFAULT_DIALS, humanness: 0 })).toEqual([]);
  });

  it("slips are reproducible and vanish at humanness 0", async () => {
    const pack = await loadPack(PACK);
    const p = pack.people[0]!;
    expect(rollSlips(p, "s", "e1", DEFAULT_DIALS)).toEqual(rollSlips(p, "s", "e1", DEFAULT_DIALS));
    const none = rollSlips(p, "s", "e1", { ...DEFAULT_DIALS, humanness: 0 });
    expect(none).toEqual({ misread: false, forget: false, noReply: false, offScript: false, delayMinutes: 0 });
  });
});

describe("helpers", () => {
  it("parses euro amounts", () => {
    expect(amountsInEur("Pilot für 24.000 EUR, Rollout 1,2 Mio EUR, Reise 45k €")).toEqual([24000, 1200000, 45000]);
  });

  it("matches topics at word starts only", () => {
    const vocab = [
      { id: "ai", keywords: ["ai", "ki"] },
      { id: "strike", keywords: ["warnstreik", "streik"] },
    ];
    expect(keywordTopics("Bitte per Mail antworten", vocab)).toEqual([]);
    expect(keywordTopics("ver.di kündigt Warnstreik an", vocab)).toEqual(["strike"]);
    expect(keywordTopics("KI-gestützte Prognose", vocab)).toEqual(["ai"]);
  });
});
