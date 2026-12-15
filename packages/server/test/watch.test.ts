// Watch mode: the server follows a world another process drives, rebuilds
// the view from its log, and refuses inputs.
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createSim, EventTypes, JsonlEventStore, JsonlTail, loadScenario, replay } from "@company-sim/engine";
import { startServer } from "../src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const OUTREACH = path.join(ROOT, "test/fixtures/scenarios/outreach-predictive-maintenance.yaml");

async function drivenWorld() {
  const runsDir = mkdtempSync(path.join(tmpdir(), "watch-"));
  const scenario = loadScenario(OUTREACH);
  // The driving process: its own store on the same folder, like a CLI or MCP run.
  const sim = await createSim({ scenario, mode: "offline", runtime: "inproc", store: new JsonlEventStore(runsDir), runsDir, worldId: "driven" });
  await sim.kernel.start();
  await sim.kernel.runUntil(sim.kernel.now + 90);
  return { runsDir, scenario, sim };
}

const get = async (port: number, p: string) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
const post = async (port: number, p: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

describe("sim serve --watch", () => {
  it("shows the driven world, rebuilt from its log, and follows it as it grows", async () => {
    const { runsDir, scenario, sim } = await drivenWorld();
    const srv = await startServer({ scenario, watch: "driven", runsDir, port: 0, log: () => undefined });
    try {
      const before = await get(srv.port, "/api/state");
      expect(before.world).toBe("driven");
      expect(before.watch).toEqual({ world: "driven" });
      expect(before.offline).toBe(true);
      const logged = await sim.store.read("driven");
      expect(before.events.length).toBeGreaterThan(0);
      expect(before.events.at(-1).seq).toBeLessThanOrEqual(logged.at(-1)!.seq);
      // Mood, wakes and memory come from the log, the same as the driving kernel's.
      const truth = replay("driven", sim.pack, logged);
      for (const [id, ps] of truth.people) {
        expect(before.peopleState[id].wakesToday).toBe(ps.wakesToday);
        expect(before.peopleState[id].memory.length).toBe(Math.min(12, ps.memory.length));
        expect(before.peopleState[id].mood).toBe(ps.daily?.mood ?? 0.5);
      }
      expect(before.clock.now).toBe(logged.at(-1)!.ts_sim);
      expect(before.clock.stopReason).toBeNull();

      // A browser connected now gets the new events pushed as the driver appends them.
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      const pushed: string[] = [];
      ws.on("message", (m) => {
        const msg = JSON.parse(String(m));
        if (msg.type === "event") pushed.push(msg.event.id);
      });
      await new Promise((r) => ws.once("open", r));

      await sim.kernel.run();
      await sim.finish({ reason: "test over" });
      await srv.follow();
      await new Promise((r) => setTimeout(r, 50));
      const after = await get(srv.port, "/api/state");
      expect(after.events.length).toBeGreaterThan(before.events.length);
      expect(pushed.length).toBe(after.events.length - before.events.length);
      expect(after.events.some((e: { type: string }) => e.type === EventTypes.runEnded)).toBe(true);
      expect(after.clock.stopReason).toBeTruthy();
      expect(after.clock.stats.wakes).toBe(sim.kernel.stats.wakes);
      ws.close();
    } finally {
      await srv.close();
      await sim.close();
    }
  });

  it("refuses inputs and clock changes, and leaves the run alone on close", async () => {
    const { runsDir, scenario, sim } = await drivenWorld();
    const srv = await startServer({ scenario, watch: "driven", runsDir, port: 0, log: () => undefined });
    const head = (await sim.store.read("driven")).length;
    for (const [p, body] of [
      ["/api/inject", { kind: "email", to: ["maint"], from: "X", title: "t", body: "b" }],
      ["/api/chat", { agent: "maint", text: "hi" }],
      ["/api/control", { playing: true }],
      ["/api/reset", {}],
    ] as const) {
      const r = await post(srv.port, p, body);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/read-only/);
    }
    await srv.close();
    const events = await new JsonlTail(path.join(runsDir, "driven.events.jsonl")).poll();
    expect(events.length).toBe(head);
    expect(events.some((e) => e.type === EventTypes.runEnded)).toBe(false);
    await sim.close();
  });

  it("fails clearly for a world that does not exist", async () => {
    const runsDir = mkdtempSync(path.join(tmpdir(), "watch-"));
    await expect(startServer({ scenario: loadScenario(OUTREACH), watch: "nope", runsDir, port: 0, log: () => undefined })).rejects.toThrow(/no world nope/);
  });
});

describe("log tail", () => {
  it("reads only complete lines and picks up the rest later", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tail-"));
    const store = new JsonlEventStore(dir);
    const [a, b] = await store.append("w", [
      { type: EventTypes.feedItem, ts_sim: 1, source: "kernel", payload: { title: "a" } },
      { type: EventTypes.feedItem, ts_sim: 2, source: "kernel", payload: { title: "b" } },
    ]);
    const file = path.join(dir, "w.events.jsonl");
    const lines = [JSON.stringify(a), JSON.stringify(b)];
    writeFileSync(file, `${lines[0]}\n${lines[1]!.slice(0, 20)}`);
    const tail = new JsonlTail(file);
    expect((await tail.poll()).map((e) => e.id)).toEqual([a!.id]);
    appendFileSync(file, `${lines[1]!.slice(20)}\n`);
    expect((await tail.poll()).map((e) => e.id)).toEqual([b!.id]);
    expect(await tail.poll()).toEqual([]);
  });
});
