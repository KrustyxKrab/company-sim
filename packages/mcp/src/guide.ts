// The guide: what an AI client needs to drive the simulator over MCP alone.
// Served as server instructions, the company-sim://guide resource and the
// `simulate` prompt.

const instructions = `Company simulator: a copy of your own organisation or a customer's, whose employees are isolated AI agents with seeded human noise. The simulation is open (scenario-agnostic): test anything upfront by sending it in.
First time or unsure what to do: call setup_status and follow its next step (or use the \`setup\` prompt). It walks through creating (or grounding) the company and its people, a first test, the UI and hosting.
Workflow: turn what the user wants to test into inputs (an email or chat to someone, an offer, an idea, a policy, news, a state change such as a price or budget cut) -> start_run { inputs } against the active company (or start_ensemble for several runs) -> run_status until finished -> get_result (structured, with "what to change" signals citing event ids) or get_report (markdown); read_events for detail; compare_runs to pick between variants of an input; chat_employee to talk to one person; save_test to keep a test and replay it later (start_run { scenario: id }).
Model calls: models=byok uses the server's key; models=sampling uses your model via MCP sampling; models=client makes you the model: call pending_turns, answer each turn in character with the exact JSON it asks for via answer_turns, and repeat until run_status is no longer running. Never invent results: everything is in the event log.
Copy a real company (grounding): read company-sim://playbook or use the ground_company prompt; set_grounding_policy -> add_evidence -> add_claims -> compile_grounding, with ingest_status for what to fetch next and explain_field for why a value is what it is. Every value then carries its evidence and confidence.
Company data: list_employees, get_employee, create_employee, update_employee (person schema 1:1), noise profiles from real personality data via preview_noise/save_noise_profile, validate_pack.`;

const markdown = `# Company simulator over MCP

The simulator is the guide, the data layer and the UI; the thinking can come from you.

## 0. First time
Call \`setup_status\`: it lists every setup step (company, people, personality, models, test something, save a test, UI, hosting), which are done, and the tools for the next one. The \`setup\` prompt runs the whole flow as a conversation.

## 1. Pick or shape the company
- \`list_companies\`, \`select_company\`, \`create_company\` (company schema + teams), \`update_team\`
- \`list_employees\`, \`get_employee\`, \`list_teams\`
- \`create_employee\` / \`update_employee\`: fields are the person schema 1:1
- Personality: \`noise\` takes MBTI ("INTJ", or test percentages with range [0, 100]), Big Five or HEXACO scores with their range, interview estimates with quotes; \`preview_noise\` shows the compiled profile, \`save_noise_profile\` stores a reusable one
- \`validate_pack\` before a run

## 1b. Copy a real company instead of typing it
Read \`company-sim://playbook\` (or use the \`ground_company\` prompt). You collect sources with your own tools; the server keeps an evidence ledger, enforces the privacy policy and compiles claims into the company with grounding per field:
\`set_grounding_policy\` (outside_in or inside_out) -> \`add_evidence\` -> \`add_claims\` -> \`compile_grounding\` -> \`ingest_status\` (coverage, conflicts, what to fetch next). \`explain_field\` shows why a value is what it is; \`forget_subject\` erases a person.

## 2. Test anything
The simulation needs only a company. What to test comes in as inputs, sent at a simulated day and hour:
- \`kind\`: email, chat, offer, idea, policy, news, or state (\`patches\` change company state, e.g. a budget cut or a price change)
- \`to\`: person ids, or empty to send it to everyone and let relevance decide who notices; \`from\`: the outside sender, e.g. "Lena Vogt (Portlytics GmbH)"
- \`start_run { inputs, models }\` runs against the active company (\`company\` to pick another); \`start_ensemble\` runs it several times
- Example: \`{ at: { day: 0, hour: 9 }, kind: "email", to: ["maint"], from: "You (Your Co)", title, body }\`
- \`save_test { world, id, success? }\` keeps a test; \`list_scenarios\` lists saved tests; \`start_run { scenario: id }\` replays one (add \`inputs\` for a variant, \`replace_inputs: true\` to drop its own)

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
    `Read company-sim://guide if you have not. Then look at the employees, turn my idea into one or more inputs ` +
    `(who receives it, from whom, when), start_run with those inputs${scenario ? ` on top of the saved test ${scenario}` : " against the active company"}, drive the run to the end ` +
    `(answer pending turns in character if models=client), then call get_result and summarise it: who saw it, who acted, objections, ` +
    `and what to change (its signals). Cite event ids for every claim. If I want to iterate, run a revised variant and compare_runs.`,
};
