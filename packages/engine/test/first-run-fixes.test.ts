// Fixes from the first Loopwise run: offline replies in the company language,
// inputs sent in under a colleague's name, and concerns that need an objection.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildResult, concernsIn, createSim, EventTypes, languageName, loadScenario, MemoryEventStore, offlineTurn, triggerView, type WakeInput } from "../src/index.ts";

const ROOT = path.resolve(__dirname, "../../..");
const OUTREACH = path.join(ROOT, "test/fixtures/scenarios/outreach-predictive-maintenance.yaml");

const wake = (language: string): WakeInput => ({
  agentId: "tomek",
  seed: "s",
  now: "Mon 09:00",
  core: "",
  todayCard: "",
  contextMap: "",
  memory: "",
  session: "",
  digest: [],
  language,
  maxSteps: 2,
  triggers: [
    { id: "e1", type: "input.injected", from: "external:Nordbank", fromName: "Nordbank", channel: "email", subject: "Clusters", body: "Unrelated feedback is grouped together.", summary: "Nordbank reports wrong clusters" },
    { id: "e2", type: "user.chat", from: "user", fromName: "user", body: "How is the fix going?", summary: "" },
  ],
});
const person = { id: "tomek", name: "Tomek", reports_to: "jonas", role: { title: "Engineer" } } as Parameters<typeof offlineTurn>[1];
const bodies = (w: WakeInput) => offlineTurn(w, person, 0).actions.flatMap((a) => ("body" in a ? [String(a.body)] : []));

describe("offline replies use the company language", () => {
  it("maps language codes to names", () => {
    expect(languageName("en")).toBe("English");
    expect(languageName("en-GB")).toBe("English");
    expect(languageName("de")).toBe("German");
    expect(languageName(undefined)).toBe("English");
    expect(languageName("Japanese")).toBe("Japanese");
  });

  it("answers in English for an English company and in German for a German one", () => {
    const en = bodies(wake("English"));
    expect(en.length).toBe(3);
    expect(en.join(" ")).toMatch(/I read your message|FYI|Thanks for your message/);
    expect(en.join(" ")).not.toMatch(/Danke|Zur Info|Ich habe/);
    expect(bodies(wake("German")).join(" ")).toMatch(/Danke für Ihre Nachricht/);
    // A language without its own phrases falls back to English, not German.
    expect(bodies(wake("French")).join(" ")).toMatch(/Thanks for your message/);
  });
});

describe("inputs sent in under a colleague's name", () => {
  it("resolve to that person, and answers to them count as replies", async () => {
    const store = new MemoryEventStore();
    const scenario = { ...loadScenario(OUTREACH), inputs: [], success: [] };
    const sim = await createSim({ scenario, mode: "offline", runtime: "inproc", store, worldId: "as-colleague" });
    await sim.kernel.start();
    const input = await sim.kernel.inject({ at: { day: 0, hour: 8 }, kind: "email", to: ["buyer", "it"], from: "thomas", channel: "email", title: "Weekly priorities", body: "These are my priorities for the week.", patches: [], topics: [] });
    expect(input.payload).toMatchObject({ external_sender: "thomas", sender_agent: "cfo" });
    // People see it as a message from their colleague, not from an outsider called "thomas".
    expect(triggerView(input, sim.kernel.org)).toMatchObject({ from: "agent:cfo", fromName: "Thomas Brandt" });

    const [reply] = await store.append("as-colleague", [
      { type: EventTypes.messageSent, ts_sim: input.ts_sim + 10, source: "agent:buyer", channel: "email", audience: ["cfo"], causation_id: input.id, correlation_id: input.id, payload: { from_name: "Aylin Demir", to: ["cfo"], subject: "Re: Weekly priorities", body: "Got it, procurement is on it." } },
    ]);
    const result = buildResult({ world: "as-colleague", events: await store.read("as-colleague"), pack: sim.pack });
    const inp = result.inputs.find((i) => i.event_id === input.id)!;
    expect(inp).toMatchObject({ from: "Thomas Brandt", sender_agent: "cfo" });
    expect(inp.replies.map((r) => r.event_id)).toEqual([reply!.id]);
    expect(result.signals.some((s) => s.kind === "no_reply" && s.evidence.includes(input.id))).toBe(false);
    await sim.close();
  });

  it("also resolves older logs that only have the name", async () => {
    const store = new MemoryEventStore();
    const sim = await createSim({ scenario: { ...loadScenario(OUTREACH), inputs: [], success: [] }, mode: "offline", runtime: "inproc", store, worldId: "old-log" });
    const [input] = await store.append("old-log", [
      { type: EventTypes.inputInjected, ts_sim: 480, source: "user", channel: "email", audience: ["buyer"], payload: { kind: "email", title: "Priorities", body: "Read this.", external_sender: "thomas", origin: "you" } },
    ]);
    await store.append("old-log", [
      { type: EventTypes.messageSent, ts_sim: 490, source: "agent:buyer", channel: "email", audience: ["cfo"], causation_id: input!.id, payload: { to: ["cfo"], body: "On it." } },
    ]);
    const result = buildResult({ world: "old-log", events: await store.read("old-log"), pack: sim.pack });
    expect(result.inputs[0]!.replies).toHaveLength(1);
    await sim.close();
  });
});

describe("concerns", () => {
  const cats = (t: string) => concernsIn(t).map((c) => c.category);

  it("ignore plain statements, negations and the pronoun 'it'", () => {
    expect(cats("German auto-reply, nothing to decide.")).toEqual([]);
    expect(cats("It is fixed, it works now.")).toEqual([]);
    expect(cats("The new pricing page is live.")).toEqual([]);
    expect(cats("No budget issue here, but let's ship it.")).toEqual([]);
  });

  it("catch objections, questions and requests, quoting the sentence", () => {
    expect(cats("Looks good. But who pays for this, is it in the budget?")).toEqual(["budget"]);
    expect(cats("I'm worried IT has to touch the API.")).toEqual(["integration_it"]);
    expect(cats("Danke, schicken Sie bitte Referenzen.")).toEqual(["proof"]);
    expect(concernsIn("All fine. Raising prices in the same month as a bug is too risky, though?")[0]!.quote).toBe(
      "Raising prices in the same month as a bug is too risky, though?",
    );
  });
});
