// The guide: what an AI client needs to drive the simulator over MCP alone.
// Served as server instructions, the company-sim://guide resource and the
// `simulate` prompt.

const instructions = `Company simulator: test an idea, product or contact against a simulated company whose employees are isolated AI agents with seeded human noise.
First time or unsure what to do: call setup_status and follow its next step (or use the \`setup\` prompt). It walks through creating the company and people, a first scenario and run, the UI and hosting.
Workflow: list_scenarios -> start_run (optionally with your own inputs) -> run_status until finished -> get_result (structured, with "what to change" signals citing event ids) or get_report (markdown); read_events for detail; compare_runs to pick between variants of an input; chat_employee to talk to one person.
Model calls: models=byok uses the server's key; models=sampling uses your model via MCP sampling; models=client makes you the model: call pending_turns, answer each turn in character with the exact JSON it asks for via answer_turns, and repeat until run_status is no longer running. Never invent results: everything is in the event log.
Copy a real company (grounding): read company-sim://playbook or use the ground_company prompt; set_grounding_policy -> add_evidence -> add_claims -> compile_grounding, with ingest_status for what to fetch next and explain_field for why a value is what it is. Every value then carries its evidence and confidence.
Company data: list_employees, get_employee, create_employee, update_employee (person schema 1:1), noise profiles from real personality data via preview_noise/save_noise_profile, validate_pack.`;

const markdown = `# Company simulator over MCP

The simulator is the guide, the data layer and the UI; the thinking can come from you.

## 0. First time
Call \`setup_status\`: it lists every setup step (company, people, personality, scenario, models, first run, UI, hosting), which are done, and the tools for the next one. The \`setup\` prompt runs the whole flow as a conversation.

## 1. Pick or shape the company
- \`list_companies\`, \`select_company\`, \`create_company\` (company schema + teams), \`update_team\`
- \`list_employees\`, \`get_employee\`, \`list_teams\`
- \`create_employee\` / \`update_employee\`: fields are the person schema 1:1
- Personality: \`noise\` takes MBTI ("INTJ", or test percentages with range [0, 100]), Big Five or HEXACO scores with their range, interview estimates with quotes; \`preview_noise\` shows the compiled profile, \`save_noise_profile\` stores a reusable one
- \`validate_pack\` before a run

## 1b. Copy a real company instead of typing it
Read \`company-sim://playbook\` (or use the \`ground_company\` prompt). You collect sources with your own tools; the server keeps an evidence ledger, enforces the privacy policy and compiles claims into the company with grounding per field:
\`set_grounding_policy\` (outside_in or inside_out) -> \`add_evidence\` -> \`add_claims\` -> \`compile_grounding\` -> \`ingest_status\` (coverage, conflicts, what to fetch next). \`explain_field\` shows why a value is what it is; \`forget_subject\` erases a person.

## 2. Run
- \`list_scenarios\`, then \`start_run { scenario, models, inputs? }\`
- Your own test: pass \`inputs\` such as \`{ at: { day: 0, hour: 9 }, kind: "email", to: ["maint"], from: "You (Your Co)", title, body }\`, with \`replace_inputs: true\` to drop the scenario's own

## 3. Models
| models | who thinks | key needed |
|---|---|---|
| byok | provider models via the server's key | yes, on the server |
| sampling | your client's model via MCP sampling | no |
| client | you: \`pending_turns\` -> \`answer_turns\` | no |
| offline | heuristics (machinery test only) | no |

With \`client\`, each turn has a system prompt (the person, the company) and a user prompt ending in the exact JSON shape. Answer in character with that JSON only. Bad JSON comes back once with the validation error. T1 glances run on heuristics by default to save round trips (\`heuristic_tiers\`).

## 4. UI and hosting
- \`build_ui\` derives the visual scene from the company's own data (teams, people, topics) and builds the web app once; \`list_prop_kinds\` lists scene props for overrides
- \`propose_hosting\` ranks local, Docker, a managed container host or a remote MCP endpoint for who will use it; \`choose_hosting\` records the choice

## 5. Read the outcome
- \`get_result { world }\`: the result as data, built only from the event log. Per input: the reach funnel, each person's outcome (acted, noted, ignored, below_threshold, not_reached) with the reason, replies, internal forwards, concerns in people's own words, rejected actions. \`signals\` say what to change next, each with a suggestion and the event ids it rests on.
- Check \`run.evidence_quality\` first: \`heuristics_only\` means no model decided anything, so treat the run as a machinery test.
- Iterate: change the input along the signals, \`start_run\` again with the new variant (same seed), then \`compare_runs { worlds }\`.
- \`read_events { types: [...] }\` to read any cited event; \`get_report\` for a markdown version
- \`chat_employee { world, person, text }\` to ask someone why
`;

export const GUIDE = {
  instructions,
  markdown,
  prompt: (idea: string, scenario?: string) =>
    `I want to test this against a simulated company: ${idea}\n\n` +
    `Read company-sim://guide if you have not. Then: list_scenarios${scenario ? ` (use ${scenario})` : " and pick the closest one"}, ` +
    `look at the employees, turn my idea into one or more inputs, start_run with those inputs, drive the run to the end ` +
    `(answer pending turns in character if models=client), then call get_result and summarise it: who saw it, who acted, objections, ` +
    `and what to change (its signals). Cite event ids for every claim. If I want to iterate, run a revised variant and compare_runs.`,
};
