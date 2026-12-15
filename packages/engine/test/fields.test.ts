import path from "node:path";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { describeCompany, describePerson, loadPack } from "../src/index.ts";

const PACK = path.resolve(import.meta.dirname, "../../../test/fixtures/container-terminal");

describe("profile views", () => {
  it("walks every field from the data, labels known ones and keeps unknown keys", async () => {
    const pack = await loadPack(PACK);
    const raw = YAML.parse(readFileSync(path.join(PACK, "company.yaml"), "utf8"));
    pack.company.bmc.partners = ["Rail operators"]; // a key no catalogue knows
    pack.company.grounding = {
      "financials.revenue_eur": { value: 210000000, confidence: "high", score: 0.95, method: "stated", why: "annual report", evidence: [{ id: "e1", title: "Annual report 2025", kind: "filing", uri: "https://example.com/ar" }], claims: ["c1"] },
    };
    const company = describeCompany(pack, raw);
    expect(company.map((s) => s.id)).toEqual(["identity", "business", "numbers", "topics", "teams"]);
    const revenue = company.find((s) => s.id === "numbers")!.fields.find((f) => f.path === "financials.revenue_eur")!;
    expect(revenue).toMatchObject({ label: "Revenue", display: "money", source: { kind: "evidence", confidence: "high" } });
    expect(revenue.source.evidence![0]!.uri).toBe("https://example.com/ar");
    const partners = company.find((s) => s.id === "business")!.fields.find((f) => f.path === "bmc.partners")!;
    expect(partners).toMatchObject({ label: "Partners", display: "list", source: { kind: "default" } });
    expect(company.find((s) => s.id === "identity")!.fields.find((f) => f.path === "identity.mission")!.source.kind).toBe("hand_written");

    const cfo = pack.people.find((p) => p.id === "cfo")!;
    const rawCfo = YAML.parse(readFileSync(path.join(PACK, "people/cfo.yaml"), "utf8"));
    const person = describePerson(cfo, rawCfo);
    const paths = person.flatMap((s) => s.fields.map((f) => f.path));
    expect(paths).toContain("role.approval_limit_eur");
    expect(paths).toContain("relationships.md");
    expect(paths.some((p) => p.startsWith("noise") || p === "grounding" || p === "id")).toBe(false);
    expect(person.find((s) => s.id === "attention")!.fields.find((f) => f.path === "attention_budget")!.source.kind).toBe("hand_written");
  });
});
