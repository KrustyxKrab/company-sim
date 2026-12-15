# company-sim

An event-sourced company simulator. Every employee is an isolated AI agent that reads a shared
company state, decides cheaply whether a change concerns them, and only then spends tokens to
think, talk or act. A company is data (a Company Pack), not code, so new people and companies are
added by writing files.

v1 has the **headless core** and the **Watch & Talk UI**: an isometric view of the company you can
watch, steer from a command bar, and question person by person. Test mode with forked runs comes
next, on top of the same event log.

## Quick start: out of the box

Needs Node 22+. Then:

```bash
git clone https://github.com/KrustyxKrab/company-sim && cd company-sim
claude                # or open the folder in any MCP client
```

That's it: the repo's `.mcp.json` starts the `company-sim` MCP server through `scripts/mcp.mjs`,
which installs dependencies on first start (one time, via corepack's pnpm). Approve the server when
your client asks, then say *"Set up the company simulator for my company"* or use the server's
`setup` prompt. For other clients, `pnpm onboard` (or `node scripts/mcp.mjs` as the server
command) prints the config to paste. The guided setup (`setup_status`) walks through:

1. **Company**: name, mission, culture, teams, key numbers, topics (`create_company`)
2. **People**: roles, approval limits, reporting lines, personalities, ideally from real MBTI,
   Big Five, HEXACO or interview data (`create_employee`, `update_team`)
3. **Models**: nothing to configure; your AI client thinks unless you set a key
4. **Test something**: send in anything (an email, offer, idea, policy, news, a price change) and read the report (`start_run { inputs }`, `get_report`)
5. **Save a test** to repeat it, optional (`save_test`, `create_scenario`)
6. **UI**: generated from the company's data (`build_ui`)
7. **Hosting**: local, Docker, a managed container host or a remote MCP endpoint (`propose_hosting`, `choose_hosting`)

Progress is saved in `.company-sim/state.json`, so the next session continues where you stopped.

### From the command line

```bash
pnpm install
pnpm sim validate packs/<company>
pnpm serve [<company>]                                # Watch & Talk UI on http://localhost:4173; send anything in from there
pnpm sim run [<company>] --input '{"kind":"email","from":"You (Your Co)","to":["<person-id>"],"title":"...","body":"..."}'
pnpm sim chat [<company>] <person-id>                 # talk to one person (terminal)
pnpm sim run scenarios/<saved-test>.yaml              # replay a saved test (live if a key is set, else offline)
pnpm test
```

The simulation is scenario-agnostic: it needs only a company (default: the selected one). What you
want to test comes in as inputs while it runs: an email or chat to someone, an offer, an idea, a
policy, news, or a state change (a price, a budget cut). That works the same for your own
organisation and for a customer you want to test something on upfront. A scenario file is only a
saved test: the same inputs and success checks, to replay after a change or run many times ("Save
as test" in the UI, `save_test` over MCP).

The repo ships with no company: `packs/` and `scenarios/` start empty and fill up through the guided
setup or the grounding playbook. To try the commands without your own company, use the test
fixture: `pnpm serve test/fixtures/container-terminal --offline`.

Without an API key the simulator runs in **offline mode**: deterministic heuristics stand in for
every model call, so the whole pipeline (routing, wakes, tools, report) runs for free. Offline
runs test the machinery, not behaviour; the report says so.

To run with no key at all, drive the simulator over MCP and let your AI client do the thinking (see
[MCP native](#mcp-native)). For live runs from the CLI, bring your own key (copy `.env.example` to `.env` and export it, or set it in your
shell). The default provider is [OpenCode Zen](https://opencode.ai/docs/zen) pay-per-token:

| Tier | Used for | Default model | $ per 1M in / out |
|---|---|---|---|
| T0 | embeddings (event + interest vectors, recall) | `qwen3-embedding-8b` | 0.01 |
| T1 | event summaries, glances, daily digests | `gpt-5-nano` (Responses API) | 0.05 / 0.40 |
| T2 | normal agent wakes, chat | `qwen3.5-plus` (Messages API) | 0.20 / 1.20 |
| T3 | evaluator, key roles on demand | `kimi-k2.5` (Chat Completions) | 0.60 / 3.00 |

Agents only name a tier; the mapping lives in `packages/engine/src/models/config.ts`.

### The event log is the single source of truth

Every run writes one append-only event log, `.runs/<world>.events.jsonl` (or Postgres with
`DATABASE_URL`). Everything that happens is in it, and every result is derived from it:

| What | Event |
|---|---|
| inputs you inject, chat messages | `input.injected`, `user.chat` |
| routing per person: rule, score, glance (with the model's own decision, urgency and any slip that changed it), digest | `routing.decided` |
| each wake: trigger, reason, the actions taken and the ones refused (approval limits), today's mood, active biases, a forget slip | `agent.woke`, `agent.blocked` |
| messages, state changes, thoughts, digests read, ignores, each person's daily mood and energy | `message.sent`, `state.patched`, `agent.thought`, `agent.digest_read`, `agent.ignored`, `people.daily_state` |
| every model call: purpose, tier, person, backend, model, tokens, cost, retries, failures | `model.usage` |
| why and how the run ended, funnel, model meter | `run.ended` |

At the end of a run two files are written next to it: `.runs/<world>/report.md` for people and
`.runs/<world>/result.json` for agents (`get_result` over MCP). The result (`company-sim.result/v1`)
is built only from the log. For each input it has the reach funnel, each person's outcome
(acted, noted, ignored, below threshold, not reached) with the reason, replies, internal forwards,
concerns raised in people's own words and refused actions. Its `signals` say what to change next,
for example "Aylin Demir never saw it, address them or name what they own", each with a
suggestion and the event ids it rests on. `run.evidence_quality` says whether a model made the
decisions or only offline heuristics did. To iterate on an outreach, run a revised variant and call
`compare_runs`.

## How it works

```
scenario input / news / chat / agent message
        │  append-only event log (single source of truth)
        ▼
  Digest once ── summary + topics + 1 embedding per event (T1 only for long free text)
        ▼
  Rule filter ── addressed to me? my manager/reports/team? my topics/entities? (code, 0 tokens)
        ▼
  Score ──────── cos(event, my interests) + tie + authority + personality + learned weights,
                 vs. a threshold that rises as my attention budget runs low
        ▼
  Glance ─────── T1: the agent itself decides ignore | note | act (noise: misread, no-reply)
        ▼
  Wake ───────── T2 brain in its own worker thread, coalesced per agent, max 3 steps
        ▼
  Tool gateway ─ validates every action (schema, scope, approval limit, version), stages events
        ▼
  Commit ─────── one append per wake; projections update; new events route again
```

- **Brain / Session / Hands** (agent blueprint): the brain is stateless (`agent/brain.ts`), the
  session is the event log, the hands are the tool gateway (`agent/tool-gateway.ts`). Brains run
  in one worker thread per agent (`runtime: worker`) or in-process (`inproc`); they never see
  API keys, the store or other agents, only two RPC ports (think, tool).
- **Memory tiers**: the context window is rebuilt on every wake (`agent/context.ts`) from
  Always-On core, today card, Context Map, recalled memory (FACTS, DECISIONS, PROGRESS, LESSONS,
  verbatim items), compacted session and digest. The session log is never the context window.
- **Human noise** (`noise/`): continuous MBTI preferences, daily mood/energy/stress random walk,
  situation, triggered biases, execution slips, life events, off-script moments, all seeded and
  logged; a humanness dial plus one dial per layer in the scenario.
- **Reliability**: wakes are retried once with fresh context, then emit `agent.blocked`; state
  writes use `if_version` and produce `state.conflict` events; worlds resume from the log; same
  seed, same run (inproc and worker give identical logs, tested).
- **Budgets**: `max_spend_usd`, `max_wakes`, `max_sim_days`, `max_wall_seconds`; at 80% of spend,
  wakes drop one tier and the run logs `run.degraded`.

## Watch & Talk UI

`pnpm serve [<company>|<saved-test.yaml>] [--speed 6] [--offline]` builds the web app and runs the world at a
paced speed (simulated minutes per real second), streaming events over WebSocket. The browser
holds no simulation state.

- **The plate**: line art in the [hairline](https://github.com/lucasmarkes/hairline) style, one
  svg, painted back to front, light or dark. One terrace per team, laid out from the org chart.
  Terrace height is workload. **Hover a terrace** and it opens into layers: people, load, mood,
  open threads (click to keep it open). People lift and show "…" when acting, ripple when
  glancing, and fade when away. Messages fly as parcels; paths between teams darken with traffic;
  news sweeps across as a front. **Orange** is the only colour: your input and what it caused.
- **Corners**: top left the area, top right what is under the pointer, bottom left what you can
  do there, bottom right the live read-out, or the latest event (click it for its Why).
- **Props**: figures for the company's trade (a container crane, stacks, server racks, a
  production line, ...), placed beside the team they belong to. They play when their topics come
  up; click one to play it by hand. Drag pans, the wheel zooms, a double click resets.
- **Watch**: play, pause, 2x to 60x, "skip quiet" fast-forwards stretches where nobody has
  anything to react to; a caption says what is happening; the side panel lists what happened.
- **Why**: click any feed item, caption or parcel to see who noticed the event, who glanced, who
  acted, the reasons they gave, what caused it and what it led to.
- **Talk**: click a pawn for their profile, mood, memory and a chat; toggle "show what they
  think" to see their private thoughts next to what they say.
- **Command bar**: `@cfo question` chats with a person, `email procurement, it: from Lena Vogt:
  subject | text` delivers an email, `news: headline | text` publishes news to everyone.

### Generative scenes

The UI is one static app. Nothing is drawn per company: `deriveScene(pack)` in
`engine/src/scene/derive.ts` turns any Company Pack into a scene spec by rule (teams to terraces,
people to figures, topic keywords to props from a fixed vocabulary, `listPropKinds()`), and the
server sends that spec to the browser. To change it, write a `scene:` block in `company.yaml`,
by hand or over MCP, and check it with `validateScene()`:

```yaml
scene:
  area: Logistics            # top-left label; derived from the matched trade when left out
  props:                     # left out: derived from topics; listed: exactly these
    - { kind: sts-crane, near: operations, reacts_to: [crane] }
  auto: true                 # false: no derived props
  max_props: 3
  theme: { mode: auto, accent: "#ff6a1a" }
```

A new prop kind is a keyword entry in `PROP_KINDS` (engine) plus a figure registered with
`registerProp` in `packages/web/src/scene/props.ts`. The drawing engine is hairline's, vendored
under `packages/web/src/iso` (MIT).

For UI development run `pnpm sim serve <company>` and `pnpm --filter @company-sim/web dev`
(Vite on :5173, proxied to the sim server on :4173).

## Extending

| Add | Where |
|---|---|
| A person | `packs/<company>/people/<id>.yaml` (schema: `pack/schema.ts`), then `sim validate`; or `create_employee` over MCP |
| Your own personality data | `noise:` in a person file, or a reusable profile in `packs/<company>/noise/<id>.yaml`; see below |
| A company | a new folder with `company.yaml`, `org.yaml`, `people/`, `instructions.md`, `skills/`, `sops/` |
| People from ct-sim job JSONs | `pack/import-ctsim.ts`, see `scripts/build-terminal-pack.ts` |
| A saved test | `scenarios/*.yaml` (inputs, success checks, budget, dials, runtime); "Save as test" in the UI or `save_test` writes one |
| A model provider | `PROVIDERS` and tier routes in `models/config.ts` (OpenAI- or Anthropic-style) |
| An event store | implement `EventStore` (`events/store.ts`) |
| A tool | add to `ActionSchema` + `ToolGateway.execute` with its contract and checks |

## Bring your own human noise

A person's `noise` no longer has to be a hand-tuned profile. It can be real personality data, which
is compiled into the same `NoiseProfile` the engine always used (`noise/source.ts`). Existing
profiles are valid as they are and compile to exactly themselves.

| Input | Form |
|---|---|
| MBTI | letter type (`INTJ`, `ENFP-T`), four 0..1 strengths, or test scores toward I, N, F, P with `range: [0, 100]` |
| Big Five | `openness, conscientiousness, extraversion, agreeableness, neuroticism` on any `range` (e.g. `[1, 5]`); MBTI is derived from it if none is given |
| HEXACO | the six domains on any `range` |
| Interview | `source`, trait/bias/slip estimates, `quotes` (become `voice`), `private_goal`, `evidence` per field |
| Library profile | `profile: <id>` extends `noise/<id>.yaml` from the pack or an extra library folder |

Precedence: explicit profile fields > interview > Big Five > HEXACO > MBTI hints > defaults. Every
derived value records its origin in `provenance`, and bad input fails `sim validate` with the field
path (`people/cfo.yaml: noise.big_five.openness: 7 is outside range [1, 5]`).

```yaml
# people/analyst.yaml (excerpt)
noise:
  profile: skeptical-controller     # from examples/noise, see that folder
  interview:
    source: intake interview 2026-12-01, consented
    quotes: ["Where is the source for that number?"]
  biases: { anchoring: 0.6 }         # explicit values always win
```

```bash
pnpm sim noise examples/noise/skeptical-controller.yaml       # compile and show provenance
pnpm sim validate packs/<your-company> --noise-lib examples/noise
```

Extra library folders go in a scenario as `noise_libraries: [../my-profiles]`, or `--noise-lib` on
the CLI and MCP server. Keep only consented, anonymised data in shared libraries.

## Copy a real company (grounding)

Typing a company in gives a plausible company; grounding it in evidence gives *the* company. Say
*"Copy <company> into the simulator"* or use the `ground_company` prompt: your AI client reads
sources with its own tools (web, Drive, Notion, Slack, mail, calendar) and follows
`company-sim://playbook`. The server keeps an evidence ledger and compiles it into the pack:

- `set_grounding_policy`: which company, and the mode. `outside_in` (a prospect or partner seen from
  outside) takes public sources only and models people's personality from role priors, never from
  their personal traces. `inside_out` (your own company) takes internal sources; email, calendar and
  chat aggregates need a works agreement or each person's consent, and names are pseudonymised.
- `add_evidence`: source items with kind, URI, lawful basis and a short excerpt (max 280
  characters). The privacy gate rejects what the policy does not allow and special categories
  (health, religion, politics, union membership, ...).
- `add_claims`: one fact each, on `company`, `team:<id>`, `person:<id>`, `relation:<a>-><b>` or
  `process:<id>`, with method (stated, observed, aggregated, inferred, prior), confidence and evidence ids.
- `compile_grounding`: resolves claims (stated beats inferred beats priors, agreeing sources add up,
  close disagreements become conflicts) and writes the pack with a `grounding` record per field. It
  creates the company if needed and keeps values a person typed by hand unless `overwrite` is set.
- `ingest_status`: coverage per person and field, conflicts, and what to fetch next, people with the
  most authority first. `explain_field` shows why a value is what it is; `forget_subject` erases a person.

Mail, calendar and chat come in through the user's own model connectors (Gmail, Outlook, Calendar,
Slack): the agent reads metadata, computes numbers (reply times, who answers whom, meeting load) and
stores only those. The ledger lives in `.company-sim/grounding/<company>/` (gitignored); the pack
carries values and evidence titles only.

**Uncertainty.** Every run draws each numeric person value (personality, biases, slips, approval
limit, relationships, attention) around its best estimate, with a spread set by its confidence: a
value from a signed policy barely moves, a role prior moves a lot. Draws are seeded and logged in
`world.started`. `start_ensemble` runs the same inputs several times; `get_ensemble_result` reports
how often each person acted, check pass rates, and the unknowns that changed the outcome.
`uncertainty: { scale: 0 }` in a scenario (or `uncertainty: 0` on `start_run`) uses best estimates only.

**In the UI**, click the company name for every company field, or a person's Profile tab for every
person field, each with its source (sourced, estimate, typed in, default, missing); click a source
for the evidence and links. The panels are built from the pack (`engine/src/pack/fields.ts`), so new
fields show up without UI changes.

## MCP native

The whole simulator is an MCP server (`packages/mcp`, stdio). An AI client can shape the company,
run scenarios, answer the model calls itself, read the event log and get the report, with no API
key. The simulator is then the guide, the data layer and the engine; the thinking comes from the
client. A key is still an option.

```bash
pnpm mcp                                   # workspace mode: setup_status creates or selects a company
pnpm mcp --pack packs/<your-company>   # start with one company active
pnpm mcp --http                            # Streamable HTTP at /mcp on 0.0.0.0:$PORT (default 8787); needs SIM_MCP_TOKEN
docker compose -f deploy/docker-compose.yml up -d   # same, with Postgres for durable event logs
```

**Hosted configuration** is two values: `SIM_MCP_TOKEN` (required) and optionally a provider key;
`DATABASE_URL` switches run logs to Postgres (the compose file sets it). Sessions share one
workspace and run list, so a client that reconnects finds its runs again. Clients that send headers
(Claude Code: `claude mcp add --transport http company-sim https://<host>/mcp --header "Authorization: Bearer <token>"`,
Cursor, VS Code, SDKs) work today. Claude's web and mobile apps connect custom connectors with OAuth
or no auth (a fixed header is a limited beta), and this server has no OAuth sign-in yet.

**Where model calls go** (`models` on `start_run` / `chat_employee`):

| models | Who thinks | Key |
|---|---|---|
| `byok` | provider models via the server's own key, as on the CLI | on the server |
| `sampling` | the client's model via MCP `sampling/createMessage`; tiers become model preferences (T1 fast and cheap, T3 smart) | none |
| `client` | the client itself: `pending_turns` returns each call's system and user prompt with the exact JSON shape, `answer_turns` answers it | none |
| `offline` | deterministic heuristics; tests the machinery only | none |
| `auto` (default) | `byok` if a key is set, else `sampling` if the client supports it, else `client` | |

Answers go through the same validation as provider replies: bad JSON comes back once with the
error, cached answers are reused, and the cost is metered as 0 because the client pays. In
`client` mode T1 calls (glances, summaries, digests) stay on heuristics by default, so the client
only answers the real employee turns (`heuristic_tiers` changes that). Embeddings are local when
no key is set. The wall-clock budget is raised to 6 hours for external backends, since a person or
an assistant is slower than an API.

**Tools**

| Group | Tools |
|---|---|
| Setup | `setup_status`, `create_scenario`, `build_ui`, `list_prop_kinds`, `propose_hosting`, `choose_hosting`, and the `setup` prompt |
| Companies | `list_companies`, `select_company`, `create_company`, `update_team` |
| Employees | `list_employees`, `get_employee`, `create_employee`, `update_employee`, `delete_employee`, `list_teams`, `validate_pack` |
| Personality | `list_noise_profiles`, `preview_noise`, `save_noise_profile` |
| Runs | `start_run` (a company plus your `inputs`, or a saved test), `start_ensemble`, `get_ensemble_result`, `save_test`, `list_scenarios`, `run_status`, `stop_run`, `close_world` |
| Models | `pending_turns`, `answer_turns` |
| Talk | `chat_employee`, `get_chat_replies` |
| Data | `read_events`, `get_report` |

Plus the `company-sim://guide` resource, the `simulate` prompt ("test this idea against a simulated
company") and server instructions, so a client knows the workflow without reading this file.

Employee tools take exactly the person schema, so what you create there is an ordinary
`people/<id>.yaml` file. Every write is validated first (schema, noise compile, cross references,
reporting cycles) and refused with the reasons if it would add a problem; nothing is written then.

## Layout

```
packages/engine/src
  events/    envelope, EventStore (memory, JSONL, Postgres)
  world/     clock, projections (reducer), kernel (scheduler, budgets, stop rule)
  routing/   digest, rule filter, score, glance
  agent/     actions + contracts, brain loop, hosts (inproc, worker), tool gateway, context builder
  noise/     dials, MBTI, daily state, biases, slips, today card, bring-your-own noise sources
  models/    gateway (tiers, fallback, breakers, retry, cache, metering), HTTP adapters, embedders
  pack/      Company Pack schema, loader + cross-checks, editor, org graph, ct-sim importer
  scenario/  manifest, report + Change Receipt
  scene/     scene grammar: deriveScene, validateScene, prop vocabulary
packages/server  live world: paced kernel, WebSocket event stream, chat/inject/control API
packages/web     Vite + React, hairline line-art scene (iso/ vendored engine, scene/ figures and props)
packages/cli     sim validate | noise | run | chat | serve | worlds | init
packages/mcp     MCP server: company editing, runs, model turns (sampling or client), events, reports, setup
examples/noise             bring-your-own noise examples (Big Five + interview, 16Personalities)
packs/                     your companies (empty until setup or grounding creates one)
scenarios/                 your scenarios (empty until setup creates one)
test/fixtures/             a fictional container terminal (11 people) and two scenarios, for tests only
```

## Status and next steps

- Done: headless core, a fictional container-terminal test fixture with two scenarios, offline mode, Watch & Talk UI in the hairline style with generative scenes, 32 tests.
- Not yet verified: live model calls (needs an OpenCode Zen key), the Postgres store against a
  real database.
- Next: Test mode (drag an input onto a person or team, run N forks, side-by-side outcomes);
  director camera and report-as-replay; Build mode; T3 evaluator narrative; MCP pack server;
  world feeds.
- v1 assumes a single user (no accounts or multi-tenancy).
