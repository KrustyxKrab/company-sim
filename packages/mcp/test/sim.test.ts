import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { createSimServer } from "../src/server.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SENDER = "Lena Vogt (Portlytics GmbH)";

/** A canned in-character answer for any wake: reply to the external sender. */
const wakeAnswer = (user: string) =>
  JSON.stringify({
    thought: "Klingt interessant, aber erst Zahlen sehen.",
    actions: user.includes("Portlytics")
      ? [{ tool: "communicate", to: [SENDER], channel: "email", subject: "Re: Pilot", body: "Danke, schicken Sie bitte Referenzen. Ein Call ist möglich." }]
      : [],
  });

/** What a model would answer per purpose; a real client's model reads the JSON shape in the prompt. */
const answerFor = (purpose: unknown, user: string) =>
  purpose === "glance"
    ? JSON.stringify({ decision: user.includes("Portlytics") ? "act" : "ignore", urgency: 0.6, reason: "concerns my cranes" })
    : purpose === "summary"
      ? JSON.stringify({ summary: user.slice(0, 120), topics: ["maintenance"], entities: [] })
      : purpose === "digest"
        ? JSON.stringify({ facts: ["A vendor pitched a pilot."], follow_up: null })
        : wakeAnswer(user);

async function connect(opts: { sampling?: boolean } = {}) {
  const server = createSimServer({
    pack: path.join(ROOT, "test/fixtures/container-terminal"),
    scenariosDir: path.join(ROOT, "test/fixtures/scenarios"),
    runsDir: mkdtempSync(path.join(tmpdir(), "runs-")),
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: opts.sampling ? { sampling: {} } : {} });
  const sampled: Array<{ tier: unknown; prefs: unknown }> = [];
  if (opts.sampling) {
    client.setRequestHandler(CreateMessageRequestSchema, async (req) => {
      sampled.push({ tier: (req.params.metadata as { tier?: string } | undefined)?.tier, prefs: req.params.modelPreferences });
      const msg = req.params.messages[0]!.content as { text: string };
      return { role: "assistant", model: "test-model", content: { type: "text", text: answerFor((req.params.metadata as { purpose?: string } | undefined)?.purpose, msg.text) } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(res.content[0]!.text);
    return JSON.parse(res.content[0]!.text);
  };
  const until = async (world: string, step: () => Promise<void> = async () => undefined) => {
    for (let i = 0; i < 400; i++) {
      const s = await call("run_status", { world });
      if (s.status !== "running") return s;
      await step();
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("run did not finish");
  };
  return { call, until, sampled, client };
}

describe("simulator over MCP", () => {
  it("lists scenarios and runs one offline to a report", async () => {
    const { call, until } = await connect();
    const scenarios = await call("list_scenarios");
    expect(scenarios.map((s: { id: string }) => s.id)).toContain("outreach-predictive-maintenance");
    const run = await call("start_run", { scenario: "outreach-predictive-maintenance", models: "offline", world: "mcp-offline" });
    expect(run).toMatchObject({ world: "mcp-offline", models: "offline", status: "running" });
    const done = await until("mcp-offline");
    expect(done.status).toBe("finished");
    const report = await call("get_report", { world: "mcp-offline" });
    expect(report.markdown).toMatch(/offline mode/);
    const events = await call("read_events", { world: "mcp-offline", types: ["world.started"] });
    expect(events.events[0].payload.models).toBe("offline");
  });

  it("auto picks client turns without key or sampling, and the client does the thinking", async () => {
    const { call, until } = await connect();
    const run = await call("start_run", { scenario: "outreach-predictive-maintenance", models: "auto", world: "mcp-client", max_wakes: 6 });
    expect(run).toMatchObject({ models: "client", heuristic_tiers: ["T1"] });
    let answered = 0;
    let sentBad = false;
    const done = await until("mcp-client", async () => {
      const { turns } = await call("pending_turns", { world: "mcp-client", limit: 10 });
      if (!turns.length) return;
      for (const t of turns) expect(t.tier).not.toBe("T1");
      const answers = turns.map((t: { id: string; user: string }) => {
        // First answer is broken on purpose: it must come back with the validation error.
        if (!sentBad) {
          sentBad = true;
          return { id: t.id, text: "I think I will reply." };
        }
        expect(t.user).toMatch(/Reply with ONE JSON object/);
        return { id: t.id, text: JSON.parse(wakeAnswer(t.user)) };
      });
      const res = await call("answer_turns", { answers });
      answered += res.accepted.length;
    });
    expect(done.status).toBe("finished");
    expect(answered).toBeGreaterThan(1);
    const sent = await call("read_events", { world: "mcp-client", types: ["message.sent"] });
    expect(JSON.stringify(sent.events)).toContain("Referenzen");
    const started = await call("read_events", { world: "mcp-client", types: ["world.started"] });
    expect(started.events[0].payload.models).toEqual({ backend: "mcp-client-turns", heuristic_tiers: ["T1"] });
  });

  it("uses MCP sampling with tier preferences when the client supports it", async () => {
    const { call, until, sampled } = await connect({ sampling: true });
    const run = await call("start_run", { scenario: "outreach-predictive-maintenance", world: "mcp-sampling", max_wakes: 4 });
    expect(run.models).toBe("sampling");
    expect((await until("mcp-sampling")).status).toBe("finished");
    expect(sampled.length).toBeGreaterThan(0);
    expect(sampled.some((s) => s.tier === "T1")).toBe(true);
    const report = await call("get_report", { world: "mcp-sampling" });
    expect(report.markdown).toMatch(/mcp-sampling/);
  });

  it("returns a structured result from the log, with event ids, signals and every model call", async () => {
    const { call, until } = await connect({ sampling: true });
    await call("start_run", { scenario: "outreach-predictive-maintenance", world: "res-a", max_wakes: 4 });
    await until("res-a");
    const r = await call("get_result", { world: "res-a" });
    expect(r).toMatchObject({ schema: "company-sim.result/v1", world: "res-a", run: { status: "ended", evidence_quality: "model" } });
    const inp = r.inputs.find((i: { from: string }) => i.from === SENDER);
    expect(inp.funnel.acted).toBeGreaterThan(0);
    expect(inp.people.find((p: { id: string }) => p.id === "maint")).toMatchObject({ outcome: "acted", addressed: true });
    expect(inp.replies[0].body).toMatch(/Referenzen/);
    expect(inp.concerns.map((c: { category: string }) => c.category)).toContain("proof");
    const kinds = r.signals.map((s: { kind: string }) => s.kind);
    expect(kinds).toEqual(expect.arrayContaining(["positive_reply", "concern"]));

    // Every cited id is a real event in the log.
    const log = await call("read_events", { world: "res-a", limit: 500 });
    const ids = new Set(log.events.map((e: { id: string }) => e.id));
    const cited = [...r.signals.flatMap((s: { evidence: string[] }) => s.evidence), ...inp.people.flatMap((p: { evidence: string[] }) => p.evidence)];
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) expect(ids.has(id)).toBe(true);

    // The log has what the result rests on: model calls, the glance's own decision, the run's end.
    const types = new Set(log.events.map((e: { type: string }) => e.type));
    expect([...types]).toEqual(expect.arrayContaining(["model.usage", "run.ended", "routing.decided", "agent.woke"]));
    const usage = log.events.filter((e: { type: string }) => e.type === "model.usage").flatMap((e: { payload: { calls: Array<{ purpose: string; backend: string }> } }) => e.payload.calls);
    expect(usage.some((c: { purpose: string; backend: string }) => c.purpose === "glance" && c.backend === "external")).toBe(true);
    const glance = log.events
      .filter((e: { type: string }) => e.type === "routing.decided")
      .flatMap((e: { payload: { stages: Array<{ stage: string; model_decision?: string }> } }) => e.payload.stages)
      .find((s: { stage: string }) => s.stage === "glance");
    expect(glance.model_decision).toBe("act");

    // Sections on request; closed worlds read from result.json; runs compare side by side.
    expect(Object.keys(await call("get_result", { world: "res-a", include: ["signals"] }))).not.toContain("inputs");
    await call("start_run", { scenario: "outreach-predictive-maintenance", models: "offline", world: "res-b" });
    await until("res-b");
    await call("close_world", { world: "res-a" });
    const closed = await call("get_result", { world: "res-a" });
    expect(closed).toMatchObject({ status: "closed", world: "res-a" });
    const cmp = await call("compare_runs", { worlds: ["res-a", "res-b"] });
    expect(cmp.runs.map((x: { evidence_quality: string }) => x.evidence_quality)).toEqual(["model", "heuristics_only"]);
  });

  it("tests your own input and chats with an employee", async () => {
    const { call, until } = await connect({ sampling: true });
    await call("start_run", {
      scenario: "outreach-predictive-maintenance",
      world: "mcp-own",
      replace_inputs: true,
      max_wakes: 4,
      inputs: [{ at: { day: 0, hour: 9 }, kind: "email", to: ["maint"], from: SENDER, title: "Portlytics Pilot", body: "Kurzer Call zu Portlytics?" }],
    });
    await until("mcp-own");
    const inputs = await call("read_events", { world: "mcp-own", types: ["input.injected"] });
    expect(JSON.stringify(inputs)).toContain("Kurzer Call");

    const chat = await call("chat_employee", { scenario: "outreach-predictive-maintenance", person: "cfo", text: "Was halten Sie von Portlytics?" });
    expect(chat.done).toBe(true);
    expect(chat.world).toMatch(/chat/);
  });

  it("stops a run that is waiting on client turns, and serves the guide", async () => {
    const { call, until, client } = await connect();
    await call("start_run", { scenario: "outreach-predictive-maintenance", models: "client", world: "mcp-stop" });
    for (let i = 0; i < 100 && (await call("pending_turns", { world: "mcp-stop" })).total === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await call("pending_turns", { world: "mcp-stop" })).total).toBeGreaterThan(0);
    const stopped = await call("stop_run", { world: "mcp-stop" });
    expect(stopped).toMatchObject({ status: "stopped", pending_turns: 0 });
    expect((await until("mcp-stop")).status).toBe("stopped");

    const guide = await client.readResource({ uri: "company-sim://guide" });
    expect(JSON.stringify(guide)).toMatch(/pending_turns/);
    const prompt = await client.getPrompt({ name: "simulate", arguments: { idea: "Cold email for crane sensors" } });
    expect(JSON.stringify(prompt)).toMatch(/Cold email for crane sensors/);
    expect(client.getInstructions()).toMatch(/models=client/);
  });
});

describe("ensembles", () => {
  it("runs the same inputs with different seeds and reports shares and drivers", async () => {
    const { call, until } = await connect();
    const ens = await call("start_ensemble", { scenario: "outreach-predictive-maintenance", models: "offline", runs: 3 });
    expect(ens.worlds).toHaveLength(3);
    for (const w of ens.worlds) expect((await until(w)).status).toBe("finished");
    const r = await call("get_ensemble_result", { worlds: ens.worlds });
    expect(r.runs).toBe(3);
    expect(r.inputs.length).toBeGreaterThan(0);
    const p = r.inputs[0].people[0];
    expect(Object.values(p.outcomes).reduce((a: number, b) => a + (b as number), 0)).toBe(3);
    const started = await call("read_events", { world: ens.worlds[0], types: ["world.started"] });
    expect(started.events[0].payload.uncertainty.draws.length).toBeGreaterThan(10);
    expect(Array.isArray(r.drivers)).toBe(true);
  });
});
