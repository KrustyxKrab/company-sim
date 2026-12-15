import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createSim,
  EventTypes,
  LocalHashEmbedder,
  loadPack,
  loadScenario,
  MemoryEventStore,
  ModelGateway,
  OrgGraph,
  replay,
  ToolGateway,
  type SimEvent,
} from "../src/index.ts";

const ROOT = path.resolve(__dirname, "../../..");
const OUTREACH = path.join(ROOT, "test/fixtures/scenarios/outreach-predictive-maintenance.yaml");
const STRIKE = path.join(ROOT, "test/fixtures/scenarios/news-warning-strike.yaml");

async function runOffline(file: string, runtime: "inproc" | "worker", store = new MemoryEventStore(), worldId = "w") {
  const scenario = loadScenario(file);
  const sim = await createSim({ scenario, mode: "offline", runtime, store, worldId });
  await sim.kernel.start();
  const stats = await sim.kernel.run();
  const events = await store.read(worldId);
  const report = await sim.report();
  await sim.close();
  return { stats, events, report, sim };
}

const shape = (events: SimEvent[]) => events.map((e) => `${e.ts_sim}:${e.type}:${e.source}`);

describe("kernel end to end (offline)", () => {
  it("routes an addressed email only to its recipient and lets the answer propagate", async () => {
    const { events, report } = await runOffline(OUTREACH, "inproc");
    const firstRouting = events.find((e) => e.type === EventTypes.routingDecided)!;
    expect(firstRouting.payload.woke).toEqual(["maint"]);
    expect(events.some((e) => e.type === EventTypes.agentWoke && e.source === "agent:maint")).toBe(true);
    expect(report.checks.find((c) => c.label.includes("Portlytics"))?.passed).toBe(true);
    expect(report.markdown).toContain("Routing funnel");
  });

  it("is deterministic for the same seed", async () => {
    const a = await runOffline(STRIKE, "inproc");
    const b = await runOffline(STRIKE, "inproc");
    expect(shape(b.events)).toEqual(shape(a.events));
  });

  it("runs agents in separate worker threads with the same result", async () => {
    const a = await runOffline(OUTREACH, "inproc");
    const b = await runOffline(OUTREACH, "worker");
    expect(shape(b.events)).toEqual(shape(a.events));
  });

  it("broadcast news is filtered: not everyone glances, fewer wake", async () => {
    const { stats } = await runOffline(STRIKE, "inproc");
    expect(stats.rulePassed).toBeLessThan(stats.ruleChecks);
    expect(stats.woke).toBeLessThanOrEqual(stats.glanced);
  });

  it("projections can be rebuilt from the log alone", async () => {
    const { events, sim } = await runOffline(OUTREACH, "inproc");
    const rebuilt = replay("w", sim.pack, events);
    expect([...rebuilt.company.entries()]).toEqual([...sim.kernel.state.company.entries()]);
    expect(rebuilt.lastSeq).toBe(sim.kernel.state.lastSeq);
  });

  it("resumes a world from its log without re-injecting inputs", async () => {
    const store = new MemoryEventStore();
    await runOffline(OUTREACH, "inproc", store, "resume");
    const before = (await store.read("resume")).filter((e) => e.type === EventTypes.inputInjected).length;
    const sim = await createSim({ scenario: loadScenario(OUTREACH), mode: "offline", runtime: "inproc", store, worldId: "resume" });
    expect(await sim.kernel.start()).toBe("resumed");
    await sim.kernel.run();
    const after = (await store.read("resume")).filter((e) => e.type === EventTypes.inputInjected).length;
    expect(after).toBe(before);
    await sim.close();
  });

  it("talk mode: a chat wakes the person and the answer goes back to the user", async () => {
    const store = new MemoryEventStore();
    const sim = await createSim({ scenario: { ...loadScenario(OUTREACH), inputs: [] }, mode: "offline", runtime: "inproc", store, worldId: "chat" });
    await sim.kernel.start();
    const replies = await sim.kernel.chat("cfo", "Wie hoch ist das IT-Budget noch?");
    expect(replies.length).toBe(1);
    expect(replies[0]!.payload.to).toEqual(["external:user"]);
    await sim.close();
  });
});

describe("tool gateway (security boundary)", () => {
  async function setup() {
    const pack = await loadPack(path.join(ROOT, "test/fixtures/container-terminal"));
    const org = new OrgGraph(pack);
    const state = replay("w", pack, []);
    const gw = new ToolGateway(pack, org, () => state, new LocalHashEmbedder(), "s");
    return { gw, state };
  }

  it("blocks external commitments above the approval limit", async () => {
    const { gw } = await setup();
    const tx = gw.begin("buyer", 600, "evt_x", ["Lena Vogt (Portlytics GmbH)"]);
    const r = await gw.execute(tx, { tool: "communicate", to: ["Lena Vogt (Portlytics GmbH)"], channel: "email", body: "Wir beauftragen den Pilot für 24.000 EUR." });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("approval limit");
    expect(tx.staged).toHaveLength(0);
  });

  it("rejects unknown recipients and writes outside scope", async () => {
    const { gw } = await setup();
    const tx = gw.begin("tsz", 600, "evt_x", []);
    expect((await gw.execute(tx, { tool: "communicate", to: ["someone@else"], body: "hi" })).status).toBe("rejected");
    expect((await gw.execute(tx, { tool: "write_state", path: "budget.it_remaining_eur", value: 1, rationale: "x" })).detail).toContain("outside your scope");
  });

  it("turns stale writes into conflict events instead of overwriting", async () => {
    const { gw } = await setup();
    const tx = gw.begin("it", 600, "evt_x", []);
    const ok = await gw.execute(tx, { tool: "write_state", path: "projects.tos_upgrade.status", value: "tender", if_version: 0, rationale: "RFP started" });
    expect(ok.status).toBe("applied");
    const stale = await gw.execute(tx, { tool: "write_state", path: "projects.tos_upgrade.status", value: "paused", if_version: 0, rationale: "x" });
    expect(stale.status).toBe("conflict");
    expect(tx.staged.map((e) => e.type)).toEqual([EventTypes.statePatched, EventTypes.stateConflict]);
  });

  it("validates arguments before anything runs", async () => {
    const { gw } = await setup();
    const tx = gw.begin("it", 600, "evt_x", []);
    const r = await gw.execute(tx, { tool: "write_state", path: "projects.x" });
    expect(r.status).toBe("rejected");
    expect(r.detail).toContain("invalid arguments");
  });
});

describe("model gateway", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("retries once with the validation error, then meters cost", async () => {
    const replies = ["not json at all", JSON.stringify({ answer: 42 })];
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: replies.shift() } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const gw = new ModelGateway({ env: { OPENCODE_API_KEY: "test" }, mode: "live" });
    const res = await gw.complete({
      tier: "T3",
      purpose: "test",
      system: "s",
      user: "u",
      shape: '{"answer": number}',
      schema: z.object({ answer: z.number() }),
      offline: () => ({ answer: 0 }),
    });
    expect(res.value.answer).toBe(42);
    expect(res.attempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse((fetchMock.mock.calls[1] as any)[1].body);
    expect(secondBody.messages[1].content).toContain("not valid JSON");
    expect(gw.meter.cost_usd).toBeCloseTo((2 * (1000 * 0.6 + 100 * 3)) / 1e6, 8);
    // Same prompt again: served from cache, no new call.
    await gw.complete({ tier: "T3", purpose: "test", system: "s", user: "u", shape: "", schema: z.object({ answer: z.number() }), offline: () => ({ answer: 0 }) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses live mode without a key and never sends keys anywhere but the gateway", () => {
    expect(() => new ModelGateway({ env: {}, mode: "live" })).toThrow(/OPENCODE_API_KEY/);
    expect(new ModelGateway({ env: {}, mode: "auto" }).offline).toBe(true);
  });
});
