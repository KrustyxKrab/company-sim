import { cpSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { createPackServer } from "../src/server.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");

async function connect() {
  const dir = mkdtempSync(path.join(tmpdir(), "mcp-pack-"));
  cpSync(path.join(ROOT, "test/fixtures/container-terminal"), dir, { recursive: true });
  const server = createPackServer(dir, { noiseLibraries: [path.join(ROOT, "examples/noise")] });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = res.content[0]!.text;
    return { isError: !!res.isError, text, data: res.isError ? undefined : JSON.parse(text) };
  };
  return { dir, client, call };
}

describe("pack MCP server", () => {
  it("exposes the employee tools with the person schema as input", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        ...["create_employee", "delete_employee", "get_employee", "list_employees", "list_noise_profiles", "list_teams", "preview_noise", "save_noise_profile", "update_employee", "validate_pack"],
        ...["list_scenarios", "start_run", "run_status", "pending_turns", "answer_turns", "stop_run", "chat_employee", "get_chat_replies", "read_events", "get_report", "get_result", "compare_runs", "close_world", "start_ensemble", "get_ensemble_result", "save_test"],
        ...["list_companies", "select_company", "create_company", "update_team"],
        ...["setup_status", "create_scenario", "build_ui", "list_prop_kinds", "propose_hosting", "choose_hosting"],
        ...["set_grounding_policy", "add_evidence", "add_claims", "compile_grounding", "ingest_status", "explain_field", "forget_subject"],
      ].sort(),
    );
    const create = tools.find((t) => t.name === "create_employee")!;
    expect(Object.keys(create.inputSchema.properties ?? {}).sort()).toEqual(
      ["attention_budget", "id", "name", "noise", "relationships", "reports_to", "role", "state_scope", "subscriptions", "team", "tier", "working_hours"].sort(),
    );
    expect(create.inputSchema.required).toEqual(expect.arrayContaining(["id", "name", "team", "role", "noise"]));
  });

  it("creates, edits, lists and deletes an employee end to end", async () => {
    const { dir, call } = await connect();
    const created = await call("create_employee", {
      id: "data-lead",
      name: "Kai Brenner",
      team: "it-projects",
      reports_to: "it",
      role: { title: "Data Lead", goal: "Make terminal data usable.", responsibilities: ["Data platform"], approval_limit_eur: 8000 },
      subscriptions: { topics: ["data", "ai"] },
      noise: { profile: "enfp-turbulent", interview: { source: "intake call", quotes: ["Let's prototype it."] } },
    });
    expect(created.isError).toBe(false);
    expect(created.data.created.noise.voice).toEqual(["What if we just tried it for a week?", "Let's prototype it."]);
    const file = path.join(dir, "people/data-lead.yaml");
    expect(YAML.parse(readFileSync(file, "utf8")).noise.profile).toBe("enfp-turbulent");

    const list = await call("list_employees", { reports_to: "it" });
    expect(list.data).toEqual([expect.objectContaining({ id: "data-lead", mbti: "ENFP", title: "Data Lead" })]);

    const upd = await call("update_employee", { id: "data-lead", patch: { tier: "T3", role: { approval_limit_eur: 12000 } } });
    expect(upd.data.updated).toMatchObject({ tier: "T3", role: { title: "Data Lead", approval_limit_eur: 12000 } });

    const bad = await call("update_employee", { id: "data-lead", patch: { reports_to: "ghost" } });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/reports_to ghost unknown/);
    expect(YAML.parse(readFileSync(file, "utf8")).reports_to).toBe("it");

    expect((await call("validate_pack")).data.problems).toEqual([]);
    expect((await call("delete_employee", { id: "data-lead" })).data).toEqual({ deleted: "data-lead" });
    expect(existsSync(file)).toBe(false);
  });

  it("rejects schema violations before touching disk", async () => {
    const { call } = await connect();
    const res = await call("create_employee", { id: "Bad Id", name: "X", team: "finance", role: { title: "x", goal: "y", responsibilities: [] }, noise: { mbti: "INTJ" } });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/id|responsibilities/);
  });

  it("previews and saves noise from personality data", async () => {
    const { call } = await connect();
    const preview = await call("preview_noise", { noise: { mbti: "ISTP", hexaco: { honesty_humility: 2, emotionality: 2, extraversion: 3, agreeableness: 3, conscientiousness: 4, openness: 4, range: [1, 5] } } });
    expect(preview.data.mbti.introversion).toBe(0.75);
    expect(preview.data.provenance["traits.neuroticism"]).toMatch(/HEXACO emotionality/);
    const saved = await call("save_noise_profile", { id: "istp-hexaco", noise: { mbti: "ISTP" } });
    expect(saved.data.saved).toBe("noise/istp-hexaco.yaml");
    const profiles = await call("list_noise_profiles");
    expect(profiles.data.map((p: { id: string }) => p.id).sort()).toEqual(["enfp-turbulent", "istp-hexaco", "skeptical-controller"]);
  });
});
