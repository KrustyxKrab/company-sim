import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { compileNoise, DEFAULT_DIALS, describeRuntimeNoise, loadNoiseLibrary, loadPack, NoiseSourceError, PackEditError, PackEditor, PersonSchema } from "../src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const PACK = path.join(ROOT, "test/fixtures/container-terminal");
const EXAMPLES = path.join(ROOT, "examples/noise");

const problems = (src: unknown, lib = new Map()) => {
  try {
    compileNoise(src, lib);
    return [];
  } catch (err) {
    if (err instanceof NoiseSourceError) return err.problems;
    throw err;
  }
};

const tmpPack = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pack-"));
  cpSync(PACK, dir, { recursive: true });
  return dir;
};

describe("bring-your-own noise", () => {
  it("compiles every existing person profile to exactly what the file contained", async () => {
    const pack = await loadPack(PACK);
    for (const f of readdirSync(path.join(PACK, "people"))) {
      const direct = PersonSchema.parse(YAML.parse(readFileSync(path.join(PACK, "people", f), "utf8")));
      const { grounding, ...noise } = pack.people.find((p) => p.id === direct.id)!.noise;
      expect({ ...direct, noise }).toEqual(direct);
      // Generated profiles say so.
      expect(grounding?.basis).toBe(direct.id === "md" ? "hand_written" : "sampled");
      if (direct.id !== "md") expect(grounding?.fields["traits.curiosity"]).toMatchObject({ source: "sampled", confidence: "low" });
    }
  });

  it("maps an MBTI letter type with identity and keeps provenance", () => {
    const p = compileNoise({ mbti: "infj-t" });
    expect(p.mbti).toEqual({ introversion: 0.75, intuition: 0.75, feeling: 0.75, perceiving: 0.25 });
    expect(p.traits.neuroticism).toBeGreaterThan(0.5);
    expect(p.provenance.mbti).toMatch(/INFJ-T/);
  });

  it("builds a complete, transparent profile from an MBTI type alone", () => {
    const p = compileNoise({ mbti: "ENTP" });
    // N and P raise curiosity, risk appetite and delays; J would lower them.
    expect(p.traits.curiosity).toBeGreaterThan(0.6);
    expect(p.traits.conscientiousness).toBeLessThan(0.6);
    expect(p.traits.risk_appetite).toBeGreaterThan(0.55);
    expect(p.slips.delay).toBeGreaterThan(0.2);
    expect(p.biases.status_quo).toBeLessThan(0.35);
    const j = compileNoise({ mbti: "ISTJ" });
    expect(j.traits.conscientiousness).toBeGreaterThan(p.traits.conscientiousness);
    expect(j.biases.status_quo).toBeGreaterThan(p.biases.status_quo!);

    const g = p.grounding!;
    expect(g.basis).toBe("mbti_only");
    expect(g.sources).toEqual([{ kind: "mbti", label: expect.stringMatching(/ENTP/) }]);
    expect(g.fields["mbti.intuition"]).toMatchObject({ value: 0.75, source: "mbti", confidence: "medium" });
    expect(g.fields["traits.curiosity"]).toMatchObject({ source: "mbti", confidence: "low", why: expect.stringMatching(/openness/) });
    expect(g.fields["traits.neuroticism"]).toMatchObject({ source: "default", value: 0.4 });
    expect(g.summary).toMatch(/^ENTP, mbti only/);
  });

  it("records where every value comes from, with evidence", () => {
    const p = compileNoise({
      mbti: { introversion: 70, intuition: 40, feeling: 50, perceiving: 20, range: [0, 100], source: "MBTI Step II" },
      big_five: { openness: 0.3, conscientiousness: 0.8, extraversion: 0.3, agreeableness: 0.5, neuroticism: 0.6 },
      interview: { source: "int-3", traits: { risk_appetite: 0.1 }, evidence: { "traits.risk_appetite": "Never sign on Fridays." } },
      traits: { agreeableness: 0.7 },
    });
    const f = p.grounding!.fields;
    expect(f["mbti.introversion"]).toMatchObject({ source: "mbti", confidence: "high" });
    expect(f["traits.curiosity"]).toMatchObject({ source: "big_five", value: 0.3 });
    expect(f["traits.risk_appetite"]).toMatchObject({ source: "interview", evidence: "Never sign on Fridays." });
    expect(f["traits.agreeableness"]).toMatchObject({ source: "given", value: 0.7 });
    expect(f["slips.delay"]?.source).toBe("mbti");
    expect(p.grounding!.basis).toBe("mixed");
    expect(p.grounding!.sources.map((s) => s.kind)).toEqual(["mbti", "big_five", "interview", "given"]);
  });

  it("describes the per-run noise layers and their seeds", () => {
    const layers = describeRuntimeNoise("acme:42", { ...DEFAULT_DIALS, humanness: 0.5, slips: 0 });
    expect(layers.find((l) => l.layer === "daily")).toMatchObject({ strength: 0.5, seeded_by: expect.stringMatching(/acme:42.*daily/) });
    expect(layers.find((l) => l.layer === "slips")?.strength).toBe(0);
  });

  it("normalises test percentages and Likert ranges", () => {
    const p = compileNoise({
      mbti: { introversion: 71, intuition: 30, feeling: 50, perceiving: 10, range: [0, 100] },
      big_five: { openness: 5, conscientiousness: 1, extraversion: 3, agreeableness: 4, neuroticism: 2, range: [1, 5] },
    });
    expect(p.mbti).toEqual({ introversion: 0.71, intuition: 0.3, feeling: 0.5, perceiving: 0.1 });
    expect(p.traits).toMatchObject({ curiosity: 1, conscientiousness: 0, agreeableness: 0.75, neuroticism: 0.25 });
  });

  it("derives MBTI from Big Five when no MBTI result is given", () => {
    const p = compileNoise({ big_five: { openness: 0.8, conscientiousness: 0.9, extraversion: 0.2, agreeableness: 0.4, neuroticism: 0.3 } });
    expect(p.mbti).toEqual({ introversion: 0.8, intuition: 0.8, feeling: 0.4, perceiving: 0.1 });
    expect(p.provenance.mbti).toMatch(/derived from Big Five/);
  });

  it("applies precedence: explicit fields > interview > Big Five", () => {
    const p = compileNoise({
      mbti: "ESTJ",
      big_five: { openness: 0.9, conscientiousness: 0.9, extraversion: 0.9, agreeableness: 0.9, neuroticism: 0.1 },
      interview: { source: "int-7", traits: { curiosity: 0.2, agreeableness: 0.3 }, quotes: ["Not on my watch."], evidence: { "traits.curiosity": "I read the manual, never the blog." } },
      traits: { agreeableness: 0.6 },
    });
    expect(p.traits.conscientiousness).toBe(0.9); // Big Five
    expect(p.traits.curiosity).toBe(0.2); // interview over Big Five
    expect(p.traits.agreeableness).toBe(0.6); // explicit over interview
    expect(p.voice).toEqual(["Not on my watch."]);
    expect(p.provenance["traits.curiosity"]).toBe("interview: int-7");
    expect(p.provenance["traits.agreeableness"]).toBeUndefined();
    expect(p.provenance["evidence.traits.curiosity"]).toMatch(/manual/);
  });

  it("rejects bad input with field paths", () => {
    expect(problems({ mbti: "XYZW" })[0]).toMatch(/^mbti: /);
    expect(problems({ traits: { curiosity: 0.4 } })[0]).toMatch(/mbti: required/);
    expect(problems({ big_five: { openness: 7, conscientiousness: 3, extraversion: 2, agreeableness: 3, neuroticism: 2, range: [1, 5] } })[0]).toMatch(/big_five.openness: 7 is outside/);
    expect(problems({ mbti: "INTJ", shoe_size: 44 })[0]).toMatch(/shoe_size/);
    expect(problems({ profile: "nobody" })[0]).toMatch(/unknown noise profile/);
    const loop = new Map([
      ["a", { profile: "b" }],
      ["b", { profile: "a" }],
    ]);
    expect(problems({ profile: "a" }, loop).join()).toMatch(/cycle/);
  });

  it("loads the example library and lets a person extend a profile with overrides", async () => {
    const lib = loadNoiseLibrary([EXAMPLES]);
    expect(lib.problems).toEqual([]);
    expect([...lib.library.keys()].sort()).toEqual(["enfp-turbulent", "skeptical-controller"]);

    const dir = tmpPack();
    const file = path.join(dir, "people/cfo.yaml");
    const cfo = YAML.parse(readFileSync(file, "utf8"));
    cfo.noise = { profile: "skeptical-controller", biases: { halo: 0.9 } };
    writeFileSync(file, YAML.stringify(cfo));
    await expect(loadPack(dir)).rejects.toThrow(/unknown noise profile "skeptical-controller"/);
    const pack = await loadPack(dir, { noiseLibraries: [EXAMPLES] });
    const p = pack.people.find((x) => x.id === "cfo")!;
    expect(p.noise.traits.risk_appetite).toBe(0.2);
    expect(p.noise.biases).toMatchObject({ loss_aversion: 0.7, halo: 0.9 });
    expect(p.noise.provenance.profile).toBe("library profile skeptical-controller");
  });
});

describe("pack editor", () => {
  const newHire = {
    id: "analyst",
    name: "Lena Vogt",
    team: "finance",
    reports_to: "cfo",
    role: { title: "Financial Analyst", goal: "Keep the numbers honest.", responsibilities: ["Monthly reporting"] },
    noise: { mbti: "ISTJ", interview: { source: "test", quotes: ["Where is the source?"] } },
  };

  it("creates, lists, edits and deletes an employee", () => {
    const ed = new PackEditor(tmpPack());
    const created = ed.createEmployee(newHire);
    expect(created.noise.voice).toEqual(["Where is the source?"]);
    expect(ed.listEmployees({ team: "finance" }).map((e) => e.id)).toContain("analyst");
    expect(ed.getEmployee("analyst").source.noise).toEqual(newHire.noise);

    const updated = ed.updateEmployee("analyst", { role: { approval_limit_eur: 2000 }, noise: { traits: { curiosity: 0.9 } } });
    expect(updated.role.approval_limit_eur).toBe(2000);
    expect(updated.role.title).toBe("Financial Analyst");
    expect(updated.noise.traits.curiosity).toBe(0.9);
    expect(ed.validate()).toEqual([]);

    ed.deleteEmployee("analyst");
    expect(ed.listEmployees().map((e) => e.id)).not.toContain("analyst");
  });

  it("rejects changes that break the pack and writes nothing", () => {
    const dir = tmpPack();
    const ed = new PackEditor(dir);
    const before = readdirSync(path.join(dir, "people")).sort();
    expect(() => ed.createEmployee({ ...newHire, team: "marketing" })).toThrow(/team marketing not in org.yaml/);
    expect(() => ed.createEmployee({ ...newHire, id: "cfo" })).toThrow(/already exists/);
    expect(() => ed.createEmployee({ ...newHire, noise: { traits: {} } })).toThrow(/mbti: required/);
    expect(readdirSync(path.join(dir, "people")).sort()).toEqual(before);
    expect(() => ed.updateEmployee("cfo", { reports_to: "controlling" })).toThrow(/reporting cycle/);
    expect(() => ed.updateEmployee("cfo", { id: "chief" })).toThrow(/id cannot change/);
    expect(() => ed.deleteEmployee("md")).toThrow(PackEditError);
    expect(ed.getEmployee("cfo").resolved.reports_to).toBe("md");
  });

  it("saves noise profiles employees can extend", () => {
    const ed = new PackEditor(tmpPack());
    const saved = ed.saveNoiseProfile("calm-planner", { big_five: { openness: 3, conscientiousness: 5, extraversion: 2, agreeableness: 4, neuroticism: 1, range: [1, 5] } });
    expect(saved.mbti.perceiving).toBe(0);
    expect(() => ed.saveNoiseProfile("calm-planner", { mbti: "ENFP" })).toThrow(/overwrite/);
    const p = ed.createEmployee({ ...newHire, noise: { profile: "calm-planner" } });
    expect(p.noise.traits.conscientiousness).toBe(1);
    expect(ed.listNoiseProfiles()).toEqual([expect.objectContaining({ id: "calm-planner", valid: true })]);
  });
});
