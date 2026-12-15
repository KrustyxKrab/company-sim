import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadScenario, openScenario } from "@company-sim/engine";
import { startServer } from "../src/index.ts";

const ROOT = path.resolve(__dirname, "../../..");
let srv: Awaited<ReturnType<typeof startServer>>;
const SAVED = mkdtempSync(path.join(tmpdir(), "tests-"));
const base = () => `http://127.0.0.1:${srv.port}`;

beforeAll(async () => {
  srv = await startServer({
    // A company alone: the simulation is open, tests come in from the UI.
    scenario: openScenario(path.join(ROOT, "test/fixtures/container-terminal")),
    scenariosDir: SAVED,
    port: 41000 + Math.floor(Math.random() * 1000),
    mode: "offline",
    runtime: "inproc",
    speed: 60,
    log: () => undefined,
  });
});
afterAll(async () => srv?.close());

const post = (p: string, body: unknown) =>
  fetch(base() + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("live server", () => {
  it("serves a snapshot of the world", async () => {
    const s = await (await fetch(`${base()}/api/state`)).json();
    expect(s.people).toHaveLength(11);
    expect(s.teams.length).toBeGreaterThan(3);
    expect(s.offline).toBe(true);
    expect(s.clock.playing).toBe(true);
  });

  it("streams events over WebSocket and answers a chat", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    const seen: any[] = [];
    ws.on("message", (d) => seen.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    const res = await post("/api/chat", { agent: "cfo", text: "Wie viel IT-Budget ist noch frei?" });
    expect(res.status).toBe(200);
    const deadline = Date.now() + 8000;
    const reply = () =>
      seen.find((m) => m.type === "event" && m.event.type === "message.sent" && m.event.payload.to.includes("external:user"));
    while (!reply() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    ws.close();
    expect(seen[0].type).toBe("hello");
    expect(reply()).toBeTruthy();
    expect(seen.some((m) => m.type === "clock")).toBe(true);
  });

  it("validates commands", async () => {
    expect((await post("/api/chat", { agent: "nobody", text: "hi" })).status).toBe(400);
    expect((await post("/api/inject", { kind: "email", to: ["ghost"], body: "x" })).status).toBe(400);
    expect((await post("/api/inject", { kind: "email", to: ["buyer"], from: "Test GmbH", title: "Angebot", body: "Hallo" })).status).toBe(200);
    const c = await (await post("/api/control", { playing: false, speed: 9999 })).json();
    expect(c.playing).toBe(false);
    expect(c.speed).toBe(240);
  });

  it("saves what was sent in as a replayable test", async () => {
    expect((await post("/api/save-test", { id: "" })).status).toBe(400);
    const r = await post("/api/save-test", { id: "Buyer Offer", title: "Offer to the buyer" });
    expect(r.status).toBe(200);
    const body = await r.json();
    const file = path.join(SAVED, "buyer-offer.yaml");
    expect(readFileSync(file, "utf8")).toMatch(/kind: email/);
    const replay = loadScenario(file);
    expect(replay.packDir).toBe(path.join(ROOT, "test/fixtures/container-terminal"));
    expect(replay.inputs.length).toBe(body.inputs);
    expect((await post("/api/save-test", { id: "buyer-offer" })).status).toBe(409);
  });
});
