import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveScene, listPropKinds, loadPack, SceneSchema, validateScene, type CompanyPack } from "../src/index.ts";

const PACK = path.resolve(__dirname, "../../../packs/container-terminal");

/** The terminal pack, re-dressed as another company: same people, other words. */
function asCompany(pack: CompanyPack, over: { summary: string; topics: string[]; teams?: Record<string, string>; scene?: unknown }): CompanyPack {
  return {
    ...pack,
    company: {
      ...pack.company,
      summary: over.summary,
      identity: { ...pack.company.identity, mission: "" },
      topics: over.topics.map((id) => ({ id, keywords: [id] })),
      scene: SceneSchema.parse(over.scene ?? {}),
    },
    org: { ...pack.org, teams: pack.org.teams.map((t) => ({ ...t, name: over.teams?.[t.id] ?? t.id })) },
    people: pack.people.map((p) => ({ ...p, role: { ...p.role, title: "Staff" }, subscriptions: { ...p.subscriptions, topics: [] } })),
  };
}

describe("scene grammar", () => {
  it("derives the terminal's figures from its own topics and teams", async () => {
    const s = deriveScene(await loadPack(PACK));
    expect(s.area).toBe("Logistics");
    expect(s.props[0]).toMatchObject({ kind: "sts-crane", near: "operations", derived: true });
    expect(s.props[0]!.reacts_to).toContain("crane");
    expect(s.props.length).toBeLessThanOrEqual(3);
    expect(s.why.length).toBe(s.props.length);
  });

  it("gives a software company server racks and a factory a production line", async () => {
    const pack = await loadPack(PACK);
    const saas = deriveScene(asCompany(pack, { summary: "A SaaS platform for invoices, cloud hosted.", topics: ["deploy", "api", "pricing"], teams: { "it-projects": "Platform" } }));
    expect(saas.props[0]?.kind).toBe("server-rack");
    expect(saas.props[0]?.near).toBe("it-projects");
    expect(saas.area).toBe("Software");
    const plant = deriveScene(asCompany(pack, { summary: "Fertigung von Pumpen im eigenen Werk.", topics: ["montage", "qualität"] }));
    expect(plant.props[0]?.kind).toBe("conveyor");
    expect(plant.area).toBe("Manufacturing");
  });

  it("falls back to an office beside the top team when nothing matches", async () => {
    const pack = await loadPack(PACK);
    const bare = asCompany(pack, { summary: "Wir machen Dinge.", topics: ["ziele"] });
    bare.org = { ...bare.org, teams: bare.org.teams.map((t, i) => ({ ...t, id: `t${i}`, name: `Team ${i}`, parent: t.parent ? "t0" : null })) };
    bare.people = bare.people.map((p, i) => ({ ...p, team: `t${i % bare.org.teams.length}` }));
    const s = deriveScene(bare);
    expect(s.props).toEqual([{ kind: "office", near: "t0", label: "Office", reacts_to: [], derived: true }]);
    expect(s.why[0]).toMatch(/nothing matched/);
  });

  it("lets company.yaml override: listed props replace the rules, auto:false shows none", async () => {
    const pack = await loadPack(PACK);
    const listed = deriveScene(asCompany(pack, { summary: "x", topics: ["crane"], scene: { area: "Hafen", props: [{ kind: "storefront", near: "commercial" }], theme: { mode: "dark" } } }));
    expect(listed.area).toBe("Hafen");
    expect(listed.props).toEqual([{ kind: "storefront", near: "commercial", label: "Storefront", reacts_to: [], derived: false }]);
    expect(listed.theme).toEqual({ mode: "dark", accent: "#ff6a1a" });
    expect(deriveScene(asCompany(pack, { summary: "x", topics: ["crane"], scene: { auto: false } })).props).toEqual([]);
  });

  it("validates scene blocks and names unknown kinds", () => {
    expect(validateScene({ props: [{ kind: "sts-crane" }] }).ok).toBe(true);
    const bad = validateScene({ props: [{ kind: "rocket" }], theme: { accent: "orange" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join(" ")).toMatch(/accent/);
    const unknown = validateScene({ props: [{ kind: "rocket" }] });
    expect(!unknown.ok && unknown.errors[0]).toMatch(/unknown kind "rocket"/);
    expect(listPropKinds().map((k) => k.kind)).toContain("conveyor");
  });
});
