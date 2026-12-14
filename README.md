# company-sim

An event-sourced company simulator. Every employee is an isolated AI agent that reads a shared
company state, decides cheaply whether a change concerns them, and only then spends tokens to
think, talk or act. A company is data (a Company Pack), not code, so new people and companies are
added by writing files.

v1 has the **headless core** and the **Watch & Talk UI**: an isometric view of the company you can
watch, steer from a command bar, and question person by person. Test mode with forked runs comes
next, on top of the same event log.

## Quick start

```bash
pnpm install
pnpm sim validate packs/container-terminal
pnpm sim run scenarios/outreach-predictive-maintenance.yaml          # live if a key is set, else offline
pnpm sim run scenarios/news-warning-strike.yaml --offline --runtime inproc
pnpm sim chat scenarios/outreach-predictive-maintenance.yaml cfo     # talk to one person (terminal)
pnpm serve scenarios/outreach-predictive-maintenance.yaml            # Watch & Talk UI on http://localhost:4173
pnpm test
```

Without an API key the simulator runs in **offline mode**: deterministic heuristics stand in for
every model call, so the whole pipeline (routing, wakes, tools, report) runs for free. Offline
runs test the machinery, not behaviour; the report says so.

For live runs, bring your own key (copy `.env.example` to `.env` and export it, or set it in your
shell). The default provider is [OpenCode Zen](https://opencode.ai/docs/zen) pay-per-token:

| Tier | Used for | Default model | $ per 1M in / out |
|---|---|---|---|
| T0 | embeddings (event + interest vectors, recall) | `qwen3-embedding-8b` | 0.01 |
| T1 | event summaries, glances, daily digests | `gpt-5-nano` (Responses API) | 0.05 / 0.40 |
| T2 | normal agent wakes, chat | `qwen3.5-plus` (Messages API) | 0.20 / 1.20 |
| T3 | evaluator, key roles on demand | `kimi-k2.5` (Chat Completions) | 0.60 / 3.00 |

Agents only name a tier; the mapping lives in `packages/engine/src/models/config.ts`.

Each run writes its append-only event log to `.runs/<world>.events.jsonl` and a report to
`.runs/<world>/report.md` (outcome checks with evidence event ids, routing funnel, cost,
conversation trail, why people did not react, Change Receipt). Set `DATABASE_URL` to use Postgres
as the event store instead.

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

`pnpm serve <scenario.yaml> [--speed 6] [--offline]` builds the web app and runs the world at a
paced speed (simulated minutes per real second), streaming events over WebSocket. The browser
holds no simulation state.

- **The diorama**: one terrace per team, laid out from the org chart (any pack gets its own tile).
  Terrace height is workload, terrace light is team mood (cool to warm), a tremble means stress.
  Pawns are dim when asleep, pulse when glancing, light up with a thought bubble when acting, and
  turn grey when away. Messages fly as parcels; paths between teams thicken with traffic; news
  rolls in as a front. **Orange** marks anything caused by your input.
- **Watch**: play, pause, 2x to 60x, "skip quiet" fast-forwards stretches where nobody has
  anything to react to; a caption says what is happening; the side panel lists what happened.
- **Why**: click any feed item, caption or parcel to see who noticed the event, who glanced, who
  acted, the reasons they gave, what caused it and what it led to.
- **Talk**: click a pawn for their profile, mood, memory and a chat; toggle "show what they
  think" to see their private thoughts next to what they say.
- **Command bar**: `@cfo question` chats with a person, `email procurement, it: from Lena Vogt:
  subject | text` delivers an email, `news: headline | text` publishes news to everyone.

For UI development run `pnpm sim serve <scenario>` and `pnpm --filter @company-sim/web dev`
(Vite on :5173, proxied to the sim server on :4173).

## Extending

| Add | Where |
|---|---|
| A person | `packs/<company>/people/<id>.yaml` (schema: `pack/schema.ts`), then `sim validate` |
| A company | a new folder with `company.yaml`, `org.yaml`, `people/`, `instructions.md`, `skills/`, `sops/` |
| People from ct-sim job JSONs | `pack/import-ctsim.ts`, see `scripts/build-terminal-pack.ts` |
| A scenario | `scenarios/*.yaml` (inputs, success checks, budget, dials, runtime) |
| A model provider | `PROVIDERS` and tier routes in `models/config.ts` (OpenAI- or Anthropic-style) |
| An event store | implement `EventStore` (`events/store.ts`) |
| A tool | add to `ActionSchema` + `ToolGateway.execute` with its contract and checks |

## Layout

```
packages/engine/src
  events/    envelope, EventStore (memory, JSONL, Postgres)
  world/     clock, projections (reducer), kernel (scheduler, budgets, stop rule)
  routing/   digest, rule filter, score, glance
  agent/     actions + contracts, brain loop, hosts (inproc, worker), tool gateway, context builder
  noise/     dials, MBTI, daily state, biases, slips, today card
  models/    gateway (tiers, fallback, breakers, retry, cache, metering), HTTP adapters, embedders
  pack/      Company Pack schema, loader + cross-checks, org graph, ct-sim importer
  scenario/  manifest, report + Change Receipt
packages/server  live world: paced kernel, WebSocket event stream, chat/inject/control API
packages/web     Vite + React Three Fiber isometric UI (Watch, Why, Talk, command bar)
packages/cli     sim validate | run | chat | serve | worlds
packs/container-terminal   11 people from ct-sim role data (fictional company)
scenarios/                 outreach pilot, warning-strike news
```

## Status and next steps

- Done: headless core, container-terminal pack, two scenarios, offline mode, Watch & Talk UI, 27 tests.
- Not yet verified: live model calls (needs an OpenCode Zen key), the Postgres store against a
  real database.
- Next: Test mode (drag an input onto a person or team, run N forks, side-by-side outcomes);
  director camera and report-as-replay; Build mode; T3 evaluator narrative; MCP pack server;
  world feeds.
- v1 assumes a single user (no accounts or multi-tenancy).
