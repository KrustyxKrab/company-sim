// Guided setup over MCP. After cloning, a user opens the repo in an AI client
// (the repo ships .mcp.json) and says "set up my company". The client follows
// setup_status step by step: create the company, add people (optionally from
// real personality data), check how models will run, test something by
// sending it in (no scenario needed), optionally save it as a repeatable test, build the UI from the company's data, and pick a place to
// host it. Every step is a normal tool, so the same flow works by hand.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import * as engine from "@company-sim/engine";
import { hasAnyKey, loadPack, PackEditError, ScenarioInputSchema, ScenarioSchema, SuccessCheckSchema } from "@company-sim/engine";
import type { RunManager } from "./runs.ts";
import type { Workspace } from "./workspace.ts";

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
async function guard(fn: () => unknown): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof PackEditError) return { isError: true, content: [{ type: "text", text: `Rejected, nothing was written:\n- ${err.problems.join("\n- ")}` }] };
    if (err instanceof Error) return { isError: true, content: [{ type: "text", text: err.message }] };
    throw err;
  }
}

export interface SetupStep {
  id: string;
  title: string;
  done: boolean;
  optional?: boolean;
  detail: string;
  /** Tools that complete this step. */
  tools: string[];
}

/** Scenario files whose pack is the given pack folder. */
function scenariosFor(ws: Workspace, packDir: string): Array<{ id: string; file: string }> {
  if (!existsSync(ws.scenariosDir)) return [];
  const out: Array<{ id: string; file: string }> = [];
  for (const f of readdirSync(ws.scenariosDir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
    const file = path.join(ws.scenariosDir, f);
    const raw = YAML.parse(readFileSync(file, "utf8"));
    if (raw?.pack && path.resolve(ws.scenariosDir, raw.pack) === packDir) out.push({ id: String(raw.id), file: path.relative(ws.root, file) });
  }
  return out;
}

/** The UI is part of the engine once the isometric UI lands: deriveScene(pack) -> SceneSpec. */
const ui = engine as unknown as {
  deriveScene?: (pack: engine.CompanyPack) => unknown;
  /** Validates `scene:` overrides: { ok: true, scene } or { ok: false, errors }. */
  validateScene?: (input: unknown) => { ok: true; scene: unknown } | { ok: false; errors: string[] };
  listPropKinds?: () => unknown;
};

/** The web app is part of the installation (this repo), not of the workspace. */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
function webDist(_ws: Workspace) {
  return path.join(REPO, "packages/web/dist/index.html");
}

const REAL_NOISE_KEYS = ["big_five", "hexaco", "interview", "profile"];

export async function setupStatus(ws: Workspace, runs: RunManager): Promise<{ steps: SetupStep[]; next: SetupStep | null; active?: string }> {
  const steps: SetupStep[] = [];
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  steps.push({
    id: "install",
    title: "Install",
    done: nodeMajor >= 22,
    detail: nodeMajor >= 22 ? `Node ${process.versions.node}, dependencies installed (this server is running).` : `Node ${process.versions.node} is too old: install Node 22 or newer.`,
    tools: [],
  });

  const dir = ws.activeDir();
  const companies = ws.companies();
  steps.push({
    id: "company",
    title: "Create or pick your company",
    done: !!dir,
    detail: dir
      ? `Active: ${path.basename(dir)}.`
      : `${companies.length ? `Available: ${companies.map((c) => c.id).join(", ")} ` : ""}Ask the user about their company (name, what it does, mission, culture, teams, key numbers, topics people care about) and create it, or copy a real company from evidence with the grounding playbook (company-sim://playbook).`,
    tools: ["create_company", "select_company", "list_companies", "set_grounding_policy"],
  });

  if (dir) {
    const ed = ws.editor();
    const people = ed.listEmployees();
    const problems = ed.validate();
    const leadless = ed.listTeams().filter((t) => !t.lead);
    steps.push({
      id: "people",
      title: "Add the people",
      done: people.length >= 2 && problems.length === 0,
      detail:
        people.length < 2
          ? `${people.length} employee(s). Add at least two: role, goal, responsibilities, approval limit, who they report to, topics they follow, and a personality.`
          : problems.length
            ? `Fix these first: ${problems.slice(0, 5).join("; ")}`
            : `${people.length} employees, pack valid.${leadless.length ? ` Teams without a lead: ${leadless.map((t) => t.id).join(", ")} (optional, set with update_team).` : ""}`,
      tools: ["create_employee", "update_employee", "update_team", "validate_pack"],
    });

    const sources = people.map((p) => ed.getEmployee(p.id).source.noise as Record<string, unknown>);
    const real = sources.filter((n) => typeof n.mbti === "string" || REAL_NOISE_KEYS.some((k) => k in n)).length;
    steps.push({
      id: "personality",
      title: "Ground personalities in real data",
      optional: true,
      done: people.length > 0 && real === people.length,
      detail: `${real} of ${people.length} people use real personality data (MBTI result, Big Five, HEXACO, interview or a saved profile). Anonymised, consented data only.`,
      tools: ["preview_noise", "save_noise_profile", "update_employee"],
    });

    const backend = hasAnyKey() ? "your own key (byok)" : "your AI client (MCP sampling if supported, else client turns)";
    steps.push({
      id: "models",
      title: "Decide who does the thinking",
      done: true,
      detail: `Runs will use ${backend}. A provider key (e.g. OPENCODE_API_KEY in the server's environment) is optional.`,
      tools: [],
    });

    // The simulation is open: anything can be tested by sending it in. Saved tests are optional.
    const companyId = path.basename(dir);
    const logged = existsSync(ws.runsDir) ? readdirSync(ws.runsDir).filter((f) => f.endsWith(".events.jsonl")) : [];
    const open = runs.list();
    const scenarios = scenariosFor(ws, dir);
    steps.push({
      id: "first_run",
      title: "Test something",
      done: logged.length > 0 || open.some((r) => r.status !== "running"),
      detail: logged.length
        ? `${logged.length} run log(s) in ${path.relative(ws.root, ws.runsDir)}.`
        : `Ask what the user wants to test against ${companyId}: an email to someone, an offer, a product idea, a policy, news, a price change. ` +
          "Turn it into inputs and start_run { inputs } (no scenario needed), or start_ensemble for several runs. Follow run_status (answer pending_turns if models=client), then get_result.",
      tools: ["start_run", "start_ensemble", "run_status", "pending_turns", "answer_turns", "get_result"],
    });
    steps.push({
      id: "scenario",
      title: "Save a test to repeat it",
      optional: true,
      done: scenarios.length > 0,
      detail: scenarios.length
        ? `Saved tests: ${scenarios.map((s) => s.id).join(", ")}.`
        : "When a test is worth repeating (after a change, or to compare variants), save_test stores its inputs and checks; create_scenario writes one from scratch.",
      tools: ["save_test", "create_scenario"],
    });

    const uiReady = typeof ui.deriveScene === "function";
    steps.push({
      id: "ui",
      title: "Build the UI",
      done: uiReady && existsSync(webDist(ws)),
      optional: !uiReady,
      detail: uiReady
        ? existsSync(webDist(ws))
          ? `Web app built. The scene comes from the company's data; serve with \`pnpm sim serve ${path.basename(dir)} --port 4173\` and send anything in from the UI.`
          : "build_ui derives the scene from the company and builds the web app once."
        : "The visual UI is not in this version yet. Everything works over MCP meanwhile.",
      tools: ["build_ui", "list_prop_kinds"],
    });

    const hosting = ws.state().hosting;
    steps.push({
      id: "hosting",
      title: "Choose where it runs",
      done: !!hosting,
      detail: hosting ? `Chosen: ${hosting.target}.` : "propose_hosting suggests options for who will use it; choose_hosting records the choice and returns the steps.",
      tools: ["propose_hosting", "choose_hosting"],
    });
  }

  const next = steps.find((s) => !s.done && !s.optional) ?? null;
  return { steps, next, active: dir ? path.basename(dir) : undefined };
}

export interface HostingOption {
  target: "local" | "docker" | "container-host" | "remote-mcp";
  title: string;
  fit: number;
  why: string;
  runs: string;
  needs: string[];
  steps: string[];
}

export function proposeHosting(a: { audience: "just_me" | "team" | "public"; durable: boolean; remote_ai_clients: boolean }): HostingOption[] {
  const opts: HostingOption[] = [
    {
      target: "local",
      title: "Your machine",
      fit: a.audience === "just_me" ? 1 : 0.3,
      why: "Free, private, nothing to operate. Your AI client starts the MCP server itself from .mcp.json.",
      runs: "MCP over stdio started by your client; UI with `pnpm sim serve <company>` on 127.0.0.1:4173; run logs in .runs/",
      needs: ["Node 22+", "pnpm"],
      steps: ["Nothing more: this is how it runs now."],
    },
    {
      target: "docker",
      title: "Docker on any server (VPS, office server)",
      fit: a.audience === "team" ? 0.9 : a.audience === "public" ? 0.7 : 0.4,
      why: "One container, your hardware or any VPS; docker compose adds Postgres for durable event logs.",
      runs: "docker compose up: MCP over HTTP on :8787 (bearer token) and Postgres; UI on :4173 once the UI is included",
      needs: ["Docker", "a server with a public or VPN address", "SIM_MCP_TOKEN secret", ...(a.durable ? ["Postgres (in the compose file)"] : [])],
      steps: ["Copy deploy/.env.example to deploy/.env and set SIM_MCP_TOKEN", "docker compose -f deploy/docker-compose.yml up -d", "Point your MCP client at https://<host>:8787/mcp with the token"],
    },
    {
      target: "container-host",
      title: "Managed container host (e.g. Fly.io, Railway, Render)",
      fit: a.audience === "public" ? 0.9 : a.audience === "team" ? 0.8 : 0.3,
      why: "Deploy the same Dockerfile without running a server yourself. It needs a long-running process (WebSockets, worker threads), so serverless functions and static-only hosts do not fit.",
      runs: "the repo's Dockerfile as one service; a managed Postgres add-on via DATABASE_URL",
      needs: ["an account on the host", "SIM_MCP_TOKEN secret", ...(a.durable ? ["managed Postgres (DATABASE_URL)"] : []), "check the host's current pricing and limits"],
      steps: ["Create a service from the repo's Dockerfile", "Set SIM_MCP_TOKEN (and DATABASE_URL, OPENCODE_API_KEY if you use a key)", "Expose port 8787 (MCP) and 4173 (UI)"],
    },
    {
      target: "remote-mcp",
      title: "Remote MCP endpoint for AI clients in the browser",
      fit: a.remote_ai_clients ? 0.95 : 0.2,
      why:
        "Clients that cannot start local processes (web or mobile apps) connect to a URL. Same container as above, MCP over Streamable HTTP with a bearer token. " +
        "Caveat: Claude's web and mobile apps connect custom connectors with OAuth or no auth; a fixed bearer header is a beta for some organizations only, and this server has no OAuth sign-in yet. " +
        "Clients that send headers (Claude Code, Cursor, VS Code, SDKs) work today.",
      runs: "`pnpm mcp --http 0.0.0.0:8787` behind HTTPS",
      needs: ["HTTPS in front (the host's TLS or a reverse proxy)", "SIM_MCP_TOKEN secret"],
      steps: [
        "Deploy with docker or a container host",
        "Claude Code: claude mcp add --transport http company-sim https://<host>/mcp --header \"Authorization: Bearer <token>\"",
        "Other clients: add the URL https://<host>/mcp with the header Authorization: Bearer <token>",
      ],
    },
  ];
  return opts.sort((x, y) => y.fit - x.fit);
}

export function registerSetupTools(server: McpServer, ws: Workspace, runs: RunManager) {
  server.registerTool(
    "setup_status",
    {
      title: "Setup status",
      description:
        "Where the guided setup stands: every step (install, company, people, personality, models, test something, save a test, UI, hosting) with done, " +
        "what to ask or do next and which tools complete it. Call it first and after each step.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => setupStatus(ws, runs)),
  );

  server.registerTool(
    "create_scenario",
    {
      title: "Write a saved test",
      description:
        "Optional: you can test anything with start_run { inputs } without this. Writes a reusable test, scenarios/<id>.yaml, for the active company: what to test (task), the inputs (email, idea, offer, news, state patch at a simulated day/hour), " +
        "how to judge it (success checks: reply_to_sender, woke, state, message_mentions) and a budget.",
      inputSchema: {
        id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
        title: z.string(),
        task: z.string(),
        inputs: z.array(ScenarioInputSchema).min(1),
        success: z.array(SuccessCheckSchema).default([]),
        seed: z.union([z.string(), z.number()]).default(1),
        max_sim_days: z.number().positive().default(3),
        overwrite: z.boolean().default(false),
      },
    },
    async (a) =>
      guard(async () => {
        const dir = ws.editor().dir;
        const file = path.join(ws.scenariosDir, `${a.id}.yaml`);
        if (existsSync(file) && !a.overwrite) throw new Error(`${path.relative(ws.root, file)} exists; pass overwrite: true`);
        const doc = {
          id: a.id,
          title: a.title,
          pack: path.relative(ws.scenariosDir, dir),
          seed: a.seed,
          start: { day: 0, hour: 8 },
          task: a.task,
          inputs: a.inputs,
          success: a.success,
          budget: { max_sim_days: a.max_sim_days },
        };
        const parsed = ScenarioSchema.safeParse(doc);
        if (!parsed.success) throw new PackEditError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
        const pack = await loadPack(dir, { noiseLibraries: ws.noiseLibraries });
        const ids = new Set(pack.people.map((p) => p.id));
        const unknown = a.inputs.flatMap((i) => i.to).filter((t) => !ids.has(t));
        if (unknown.length) throw new PackEditError([`inputs[].to: unknown people ${[...new Set(unknown)].join(", ")}`]);
        mkdirSync(ws.scenariosDir, { recursive: true });
        writeFileSync(file, YAML.stringify(doc, { lineWidth: 0 }));
        return { written: path.relative(ws.root, file), next: "start_run with this scenario id" };
      }),
  );

  server.registerTool(
    "build_ui",
    {
      title: "Build the UI",
      description:
        "Build the visual UI for the active company. The scene is generated from the company's own data (teams, people, topics) by the UI rules; " +
        "`scene` overrides (area, props [{kind, near, label, reacts_to}] = exactly those props, auto, max_props, theme {mode auto|light|dark, accent #rrggbb}) are validated and saved under `scene:` in company.yaml; the result's `why` explains each derived prop. Builds the web app once if needed and " +
        "returns the command that serves it.",
      inputSchema: {
        scene: z.record(z.unknown()).optional().describe("Overrides merged into company.yaml `scene:`; see list_prop_kinds"),
        build: z.boolean().default(true).describe("Run `pnpm build:web` if the web app is not built yet"),
      },
    },
    async (a) =>
      guard(async () => {
        const dir = ws.editor().dir;
        if (typeof ui.deriveScene !== "function") {
          return { available: false, detail: "The visual UI is not in this version yet. Company data is ready, and everything works over MCP." };
        }
        const companyFile = path.join(dir, "company.yaml");
        const before = readFileSync(companyFile, "utf8");
        if (a.scene) {
          const doc = YAML.parse(before) as Record<string, unknown>;
          const merged = { ...((doc.scene as Record<string, unknown>) ?? {}), ...a.scene };
          const v = ui.validateScene?.(merged);
          if (v && !v.ok) throw new PackEditError(v.errors.map((e) => `scene: ${e}`));
          doc.scene = merged;
          writeFileSync(companyFile, YAML.stringify(doc, { lineWidth: 0 }));
        }
        let scene: unknown;
        try {
          scene = ui.deriveScene(await loadPack(dir, { noiseLibraries: ws.noiseLibraries }));
        } catch (err) {
          writeFileSync(companyFile, before);
          throw new Error(`scene rejected, company.yaml unchanged: ${(err as Error).message}`);
        }
        let built = existsSync(webDist(ws));
        let buildLog = "";
        if (!built && a.build) {
          const r = spawnSync("pnpm", ["build:web"], { cwd: REPO, encoding: "utf8", timeout: 300_000 });
          buildLog = `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-1500);
          built = r.status === 0 && existsSync(webDist(ws));
        }
        return {
          available: true,
          scene,
          files: [path.relative(ws.root, companyFile)],
          built,
          ...(buildLog && !built ? { build_log: buildLog } : {}),
          serve: `pnpm sim serve ${path.basename(dir)} --port 4173`,
        };
      }),
  );

  server.registerTool(
    "list_prop_kinds",
    {
      title: "List scene props",
      description: "The fixed vocabulary of props the UI can draw (for build_ui scene overrides), each with a one-line description.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => (typeof ui.listPropKinds === "function" ? ui.listPropKinds() : { available: false, detail: "The visual UI is not in this version yet." })),
  );

  server.registerTool(
    "propose_hosting",
    {
      title: "Propose hosting",
      description: "Ranked places to run the simulator for who will use it: local, Docker on a server, a managed container host, or a remote MCP endpoint. Each with why, what runs where, needs and steps.",
      inputSchema: {
        audience: z.enum(["just_me", "team", "public"]).default("just_me"),
        durable: z.boolean().default(false).describe("Keep run logs in Postgres instead of local files"),
        remote_ai_clients: z.boolean().default(false).describe("AI clients that cannot start local processes (web, mobile) must connect"),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => guard(() => proposeHosting(a)),
  );

  server.registerTool(
    "choose_hosting",
    {
      title: "Choose hosting",
      description: "Record where this workspace will run (saved for later sessions) and return the concrete steps and files for that target. Writes nothing outside .company-sim/.",
      inputSchema: { target: z.enum(["local", "docker", "container-host", "remote-mcp"]) },
    },
    async ({ target }) =>
      guard(() => {
        const opt = proposeHosting({ audience: "team", durable: target !== "local", remote_ai_clients: target === "remote-mcp" }).find((o) => o.target === target)!;
        const files = target === "local" ? [".mcp.json"] : ["Dockerfile", "deploy/docker-compose.yml", "deploy/.env.example"];
        ws.saveState({ hosting: { target, chosen_at: new Date().toISOString(), files } });
        return { chosen: target, files, steps: opt.steps, needs: opt.needs };
      }),
  );

  server.registerPrompt(
    "setup",
    {
      title: "Set up the company simulator",
      description: "Guided first-time setup: create your company and people, a first scenario and run, the UI, and where to host it.",
      argsSchema: { company: z.string().optional().describe("A sentence about your company, a website, or nothing to be asked") },
    },
    ({ company }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Set up the company simulator for me${company ? `. My company: ${company}` : ""}.\n\n` +
              "Work through setup_status step by step and call it again after each step. Ask me short questions, one topic at a time, and propose sensible defaults I can accept. " +
              "Create the company with create_company (teams with lead null), then the people with create_employee (ask for real personality data such as MBTI or Big Five results if I have them, otherwise propose plausible profiles and say they are assumptions), then update_team to set leads, then validate_pack. " +
              "Write a first scenario around something I actually want to test, do a short first run (max_wakes about 10) and summarise the report with event ids. " +
              "Then build_ui, propose_hosting for who will use it, and choose_hosting once I agree. Never invent results: everything comes from tools.",
          },
        },
      ],
    }),
  );
}
