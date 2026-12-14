import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createSimServer } from "../src/server.ts";

async function connect(root: string) {
  const server = createSimServer({ root });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const raw = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await raw(name, args);
    if (res.isError) throw new Error(res.content[0]!.text);
    return JSON.parse(res.content[0]!.text);
  };
  return { client, call, raw };
}

const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  team: "leadership",
  role: { title: id === "ceo" ? "CEO" : "CTO", goal: "Grow the company.", responsibilities: ["Decide"], approval_limit_eur: 10000 },
  subscriptions: { topics: ["ai"] },
  noise: { mbti: "ENTJ" },
  ...extra,
});

describe("guided setup over MCP", () => {
  it("goes from an empty folder to a company, a run and a hosting choice", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ws-"));
    const { call, raw, client } = await connect(root);

    let status = await call("setup_status");
    expect(status.next.id).toBe("company");
    expect((await raw("list_employees")).content[0]!.text).toMatch(/no company selected/);

    await call("create_company", {
      id: "acme-ai",
      name: "Acme AI GmbH",
      language: "en",
      summary: "A 40-person AI consultancy in Hamburg.",
      identity: { mission: "Make AI useful for mid-sized firms.", culture: ["Ship small, ship often"] },
      topics: [{ id: "ai", keywords: ["ai", "model", "agent"] }],
      teams: [{ id: "leadership", name: "Leadership", lead: null, parent: null }],
    });
    status = await call("setup_status");
    expect(status.active).toBe("acme-ai");
    expect(status.next.id).toBe("people");

    await call("create_employee", person("ceo", "Mara Lind", { reports_to: null }));
    await call("create_employee", person("cto", "Jon Weiss", { reports_to: "ceo", noise: { big_five: { openness: 4, conscientiousness: 3, extraversion: 2, agreeableness: 3, neuroticism: 2, range: [1, 5] } } }));
    await call("update_team", { id: "leadership", name: "Leadership", lead: "ceo", parent: null });
    expect((await raw("update_team", { id: "leadership", name: "Leadership", lead: "ghost" })).isError).toBe(true);
    status = await call("setup_status");
    expect(status.steps.find((s: { id: string }) => s.id === "personality").detail).toMatch(/2 of 2/);
    expect(status.next.id).toBe("scenario");

    const written = await call("create_scenario", {
      id: "acme-first-contact",
      title: "A prospect asks for an AI audit",
      task: "Does the inbound request reach the CEO and get an answer?",
      inputs: [{ at: { day: 0, hour: 9 }, kind: "email", to: ["ceo"], from: "Pia (Nordbank)", title: "AI audit?", body: "Could you audit our AI agent use?" }],
      success: [{ kind: "reply_to_sender", sender: "Nordbank" }],
    });
    expect(readFileSync(path.join(root, written.written), "utf8")).toMatch(/pack: \.\.\/packs\/acme-ai/);

    status = await call("setup_status");
    expect(status.next.id).toBe("first_run");
    await call("start_run", { scenario: "acme-first-contact", models: "offline", world: "acme-first-contact-run-1" });
    for (let i = 0; i < 200 && (await call("run_status", { world: "acme-first-contact-run-1" })).status === "running"; i++) await new Promise((r) => setTimeout(r, 10));

    status = await call("setup_status");
    expect(status.next.id).toBe("ui");
    // the web app counts as built when its bundle exists; a stand-in keeps the test from running vite
    mkdirSync(path.join(root, "packages/web/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/web/dist/index.html"), "<!doctype html>");
    const bad = await raw("build_ui", { scene: { theme: { accent: "orange" } } });
    expect(bad.isError).toBe(true);
    const ui = await call("build_ui", { scene: { area: "Consulting", theme: { mode: "dark" } } });
    expect(ui).toMatchObject({ available: true, built: true, serve: "pnpm sim serve scenarios/acme-first-contact.yaml --port 4173" });
    expect(ui.scene).toMatchObject({ area: "Consulting", theme: { mode: "dark" } });
    expect(ui.scene.props.length).toBeGreaterThan(0);
    expect(readFileSync(path.join(root, "packs/acme-ai/company.yaml"), "utf8")).toMatch(/area: Consulting/);
    status = await call("setup_status");
    expect(status.next.id).toBe("hosting");

    const options = await call("propose_hosting", { audience: "team", durable: true });
    expect(options[0].target).toBe("docker");
    const chosen = await call("choose_hosting", { target: "docker" });
    expect(chosen.files).toContain("Dockerfile");
    status = await call("setup_status");
    expect(status.next).toBeNull();

    // A new session in the same folder continues with the same company.
    const again = await connect(root);
    expect((await again.call("setup_status")).active).toBe("acme-ai");

    const prompt = await client.getPrompt({ name: "setup", arguments: { company: "Acme AI, Hamburg" } });
    expect(JSON.stringify(prompt)).toMatch(/setup_status/);
  });

  it("refuses a company whose teams name leads that do not exist yet", async () => {
    const { raw } = await connect(mkdtempSync(path.join(tmpdir(), "ws-")));
    const res = await raw("create_company", {
      id: "x",
      name: "X",
      summary: "x",
      identity: { mission: "x" },
      teams: [{ id: "a", name: "A", lead: "boss", parent: null }],
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/lead must be null/);
  });
});
