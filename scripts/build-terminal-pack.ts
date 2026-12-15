// One-off generator for the test fixture company (test/fixtures/container-terminal) from ct-sim job JSONs.
// Usage: pnpm tsx scripts/build-terminal-pack.ts <path-to-ct-sim/jobs>
// After generation, people files are curated by hand (voice, relationships,
// private goals). Re-running overwrites people/*.yaml: commit first.

import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { importCtSimJob, type ImportSpec } from "../packages/engine/src/pack/import-ctsim.ts";

const jobsDir = process.argv[2];
if (!jobsDir) throw new Error("usage: build-terminal-pack.ts <ct-sim/jobs>");
const out = path.resolve("test/fixtures/container-terminal");

const specs: Array<Omit<ImportSpec, "source" | "sourceRel"> & { file: string }> = [
  { id: "cfo", name: "Thomas Brandt", team: "finance", reports_to: "md", file: "Chief-Financial-Officer.json", approval_limit_eur: 250000, topics: ["budget", "capex", "contract", "kpi"], state_scope: ["finance"], tier: "T2" },
  { id: "controlling", name: "Melanie Krüger", team: "finance", reports_to: "cfo", file: "T5_Controlling-Services_Leitung Controlling&Services.json", approval_limit_eur: 25000, topics: ["budget", "kpi", "capex"], state_scope: ["budget"] },
  { id: "procurement", name: "Jens Hoffmann", team: "procurement", reports_to: "md", file: "Head-of-Procurement.json", approval_limit_eur: 100000, topics: ["procurement", "vendor", "contract"], state_scope: ["contracts", "vendors"] },
  { id: "buyer", name: "Aylin Demir", team: "procurement", reports_to: "procurement", file: "Senior-Buyer.json", approval_limit_eur: 15000, topics: ["procurement", "vendor"], state_scope: ["vendors"] },
  { id: "it", name: "Stefan Wolter", team: "it-projects", reports_to: "md", file: "T4_Projekte-ITKoordination_Leitung Projekte&IT-Koordination.json", approval_limit_eur: 50000, topics: ["tos", "it-security", "data", "ai", "automation"], entities: ["TOS", "SAP"], state_scope: ["projects"] },
  { id: "ops", name: "Frank Petersen", team: "operations", reports_to: "md", file: "TB_Leitung Betrieb.json", approval_limit_eur: 50000, topics: ["productivity", "shift", "crane", "safety", "kpi"], state_scope: ["kpis.operations"] },
  { id: "tsz", name: "Nadine Schulz", team: "operations", reports_to: "ops", file: "TB2_Leitung TSZ.json", approval_limit_eur: 5000, topics: ["tos", "productivity", "shift"], entities: ["TOS"] },
  { id: "maint", name: "Marek Nowak", team: "technik", reports_to: "ops", file: "Technical-Maintenance-Manager.json", approval_limit_eur: 30000, topics: ["maintenance", "crane", "safety"], state_scope: ["kpis.maintenance"] },
  { id: "hr", name: "Sabine Lorenz", team: "people", reports_to: "md", file: "TP_Leitung Personal.json", approval_limit_eur: 10000, topics: ["hr", "shift", "strike"] },
  { id: "commercial", name: "Julia Engel", team: "commercial", reports_to: "md", file: "Commercial-Executive.json", approval_limit_eur: 20000, topics: ["customer", "pricing", "contract"], state_scope: ["commercial"] },
];

for (const s of specs) {
  const sourceRel = `roles/${s.file}`;
  copyFileSync(path.join(jobsDir, s.file), path.join(out, sourceRel));
  const person = importCtSimJob({ ...s, source: path.join(jobsDir, s.file), sourceRel }, "container-terminal-v1");
  writeFileSync(path.join(out, "people", `${s.id}.yaml`), YAML.stringify(person, { lineWidth: 0 }));
}
console.log(`wrote ${specs.length} people to ${out}/people`);
