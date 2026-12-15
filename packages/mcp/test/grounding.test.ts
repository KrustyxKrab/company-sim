import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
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

describe("grounding a real company over MCP", () => {
  it("builds a company from evidence, keeps provenance per field and says what is missing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ws-"));
    const { call, raw, client } = await connect(root);

    expect((await client.readResource({ uri: "company-sim://playbook" })).contents[0]!.text).toMatch(/outside_in/);
    expect((await raw("add_evidence", { items: [{ kind: "web_page", title: "x" }] })).content[0]!.text).toMatch(/set_grounding_policy/);
    expect((await call("ingest_status")).next[0].step).toBe("set_grounding_policy");

    await call("set_grounding_policy", { company_id: "nordhafen", mode: "outside_in", question: "Will they pilot predictive maintenance?" });
    let status = await call("ingest_status");
    expect(status.company).toBe("nordhafen");

    const ev = await call("add_evidence", {
      items: [
        { kind: "web_page", title: "Nordhafen about page", uri: "https://nordhafen.example/about", excerpt: "Nordhafen runs a 900k TEU terminal in Bremerhaven." },
        { kind: "filing", title: "Annual report 2025 (Bundesanzeiger)", uri: "https://bundesanzeiger.example/nordhafen-2025", data: { revenue_eur: 180000000 } },
        { kind: "job_post", title: "Senior Buyer (m/w/d)", uri: "https://nordhafen.example/jobs/buyer", subjects: ["team:procurement"], excerpt: "You report to the Head of Procurement." },
        { kind: "press", title: "CFO interview, DVZ", uri: "https://dvz.example/cfo", subjects: ["person:cfo"], excerpt: "Every investment needs a payback under 24 months." },
      ],
    });
    expect(ev.rejected).toEqual([]);
    const [about, filing, job, press] = ev.added.map((e: { id: string }) => e.id);

    const claims = await call("add_claims", {
      claims: [
        { subject: "company", field: "name", value: "Nordhafen Terminal GmbH", method: "stated", confidence: 0.95, evidence: [about], why: "about page" },
        { subject: "company", field: "summary", value: "Container terminal in Bremerhaven, about 900k TEU per year.", method: "stated", confidence: 0.9, evidence: [about], why: "about page" },
        { subject: "company", field: "identity.mission", value: "Fast, safe turnaround for every vessel.", method: "stated", confidence: 0.8, evidence: [about], why: "about page" },
        { subject: "company", field: "financials.revenue_eur", value: 180000000, method: "stated", confidence: 0.95, evidence: [filing], why: "annual report" },
        { subject: "team:management", field: "name", value: "Management", method: "stated", confidence: 0.9, evidence: [about], why: "about page" },
        { subject: "team:procurement", field: "name", value: "Procurement", method: "stated", confidence: 0.8, evidence: [job], why: "job post" },
        { subject: "team:procurement", field: "parent", value: "management", method: "inferred", confidence: 0.5, evidence: [job], why: "usual structure" },
        { subject: "person:cfo", field: "name", value: "Dr. Anna Kehl", method: "stated", confidence: 0.9, evidence: [press], why: "named as CFO" },
        { subject: "person:cfo", field: "team", value: "management", method: "stated", confidence: 0.9, evidence: [press], why: "CFO sits in management" },
        { subject: "person:cfo", field: "title", value: "CFO", method: "stated", confidence: 0.9, evidence: [press], why: "press" },
        { subject: "person:cfo", field: "voice", value: ["Every investment needs a payback under 24 months."], method: "stated", confidence: 0.9, evidence: [press], why: "her own published words" },
        { subject: "person:cfo", field: "noise.mbti", value: "ISTJ", method: "prior", confidence: 0.25, why: "finance leader prior" },
        { subject: "person:procurement-head", field: "name", value: "Head of Procurement", method: "stated", confidence: 0.8, evidence: [job], why: "role named in job post" },
        { subject: "person:procurement-head", field: "team", value: "procurement", method: "stated", confidence: 0.8, evidence: [job], why: "job post" },
        { subject: "person:procurement-head", field: "title", value: "Head of Procurement", method: "stated", confidence: 0.8, evidence: [job], why: "job post" },
        { subject: "person:procurement-head", field: "reports_to", value: "cfo", method: "inferred", confidence: 0.5, evidence: [job], why: "procurement usually reports to the CFO" },
        { subject: "person:procurement-head", field: "approval_limit_eur", value: 25000, method: "prior", confidence: 0.3, why: "industry prior" },
        { subject: "team:procurement", field: "lead", value: "procurement-head", method: "inferred", confidence: 0.6, evidence: [job], why: "head of the team" },
        { subject: "process:vendor-intake", field: "steps", value: ["Buyer screens the request", "Head of Procurement decides up to the limit", "CFO above it"], method: "inferred", confidence: 0.5, evidence: [job], why: "job post duties" },
        // Rejected: outside_in personality from a person's own traces.
        { subject: "person:cfo", field: "noise.traits.risk_appetite", value: 0.2, method: "inferred", confidence: 0.6, evidence: [press], why: "cautious quote" },
      ],
    });
    expect(claims.rejected.map((r: { index: number }) => r.index)).toEqual([19]);

    status = await call("ingest_status");
    expect(status.next[0].step).toBe("compile_grounding");

    const res = await call("compile_grounding");
    expect(res.created_company).toBe(true);
    expect(res.created.people.sort()).toEqual(["cfo", "procurement-head"]);
    expect(res.problems).toEqual([]);
    expect(res.problems_in_pack).toEqual([]);

    const pack = path.join(root, "packs", "nordhafen");
    const company = YAML.parse(readFileSync(path.join(pack, "company.yaml"), "utf8"));
    expect(company.financials.revenue_eur).toBe(180000000);
    expect(company.grounding["financials.revenue_eur"].evidence[0].title).toMatch(/Annual report/);
    expect(company.grounding["team:procurement.lead"].value).toBe("procurement-head");
    const org = YAML.parse(readFileSync(path.join(pack, "org.yaml"), "utf8"));
    expect(org.teams.find((t: { id: string }) => t.id === "procurement")).toMatchObject({ lead: "procurement-head", parent: "management" });

    const head = (await call("get_employee", { id: "procurement-head" })).source;
    expect(head.reports_to).toBe("cfo");
    expect(head.role.approval_limit_eur).toBe(25000);
    expect(head.grounding["role.approval_limit_eur"]).toMatchObject({ method: "prior", confidence: "low" });
    const cfo = await call("get_employee", { id: "cfo" });
    expect(cfo.source.name).toBe("Dr. Anna Kehl"); // outside_in: not pseudonymised by default
    expect(cfo.resolved.noise.voice).toContain("Every investment needs a payback under 24 months.");
    expect(cfo.source.grounding["noise.voice"].evidence[0].uri).toBe("https://dvz.example/cfo");
    expect(readFileSync(path.join(pack, "sops", "vendor-intake.md"), "utf8")).toMatch(/CFO above it/);

    // A hand edit survives a recompile; overwrite replaces it.
    await call("update_employee", { id: "procurement-head", patch: { role: { approval_limit_eur: 50000 } } });
    let again = await call("compile_grounding");
    expect(again.kept).toEqual([expect.objectContaining({ subject: "person:procurement-head", field: "role.approval_limit_eur", current: 50000 })]);
    again = await call("compile_grounding", { overwrite: true });
    expect((await call("get_employee", { id: "procurement-head" })).source.role.approval_limit_eur).toBe(25000);

    // A conflicting stated source surfaces as a conflict, not a silent pick.
    const ev2 = await call("add_evidence", { items: [{ kind: "press", title: "Trade fair talk", uri: "https://example.com/talk", subjects: ["person:cfo"] }] });
    await call("add_claims", { claims: [{ subject: "person:cfo", field: "title", value: "CFO and COO", method: "stated", confidence: 0.85, evidence: [ev2.added[0].id], why: "introduced as CFO and COO" }] });
    status = await call("ingest_status");
    expect(status.conflicts[0]).toMatchObject({ subject: "person:cfo", field: "title" });
    expect(status.next.some((n: { step: string }) => n.step === "resolve conflict")).toBe(true);
    const why = await call("explain_field", { subject: "person:cfo", field: "title" });
    expect(why.conflict).toBe(true);
    expect(why.evidence).toHaveLength(2);

    expect(status.coverage.people.length).toBe(2);
    expect(status.coverage.overall).toBeGreaterThan(0);
  });

  it("pseudonymises names inside_out", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ws-"));
    const { call } = await connect(root);
    await call("set_grounding_policy", { company_id: "own-co", mode: "inside_out", works_agreement: true });
    const ev = await call("add_evidence", { items: [{ kind: "whiteboard", title: "Org chart photo", scope: "internal", subjects: ["company"] }] });
    const e = ev.added[0].id;
    const c = (subject: string, field: string, value: unknown) => ({ subject, field, value, method: "observed", confidence: 0.9, evidence: [e], why: "org chart" });
    await call("add_claims", {
      claims: [c("company", "name", "Own Co"), c("company", "summary", "We build things."), c("company", "identity.mission", "Build."), c("team:lead", "name", "Leadership"), c("person:ceo", "name", "Real Person"), c("person:ceo", "team", "lead"), c("person:ceo", "title", "CEO")],
    });
    await call("compile_grounding");
    const ceo = (await call("get_employee", { id: "ceo" })).source;
    expect(ceo.name).toBe("CEO");
    expect(JSON.stringify(ceo)).not.toMatch(/Real Person/);
  });
});
