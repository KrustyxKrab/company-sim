// sim: command line for the company simulator.
//   sim validate <pack> [--noise-lib dir[,dir]]
//   sim noise <source.yaml> [--pack dir] [--noise-lib dir[,dir]]   compile a bring-your-own noise source
//   sim run [company|test.yaml] [--input <json>] [--offline|--live] [--runtime inproc|worker] [--world id] [--quiet]
//   sim chat [company|test.yaml] <person-id> [--offline|--live] [--world id]
//   sim serve [company|test.yaml] [--port 4173] [--speed 6]   (Watch & Talk UI)
//   sim serve [company] --watch <world>   follow a world another process drives (read-only)
//   sim worlds
//   sim init                      how to connect your AI client to the MCP server

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import YAML from "yaml";
import { fileURLToPath } from "node:url";
import { startServer } from "@company-sim/server";
import {
  compileNoise,
  createSim,
  createStore,
  fmtSim,
  loadPack,
  loadScenario,
  loadNoiseLibrary,
  resolveTarget,
  ScenarioInputSchema,
  mbtiType,
  NoiseSourceError,
  PackValidationError,
  type MessagePayload,
} from "@company-sim/engine";

const BOOL_FLAGS = new Set(["offline", "live", "quiet"]);
const argv = process.argv.slice(2);
const flags = new Map<string, string | true>();
const positional: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith("--")) {
    const name = a.slice(2);
    if (BOOL_FLAGS.has(name)) flags.set(name, true);
    else flags.set(name, argv[++i] ?? "");
  } else positional.push(a);
}
const opt = (name: string) => {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
};
const mode = (): "auto" | "offline" | "live" => (flags.has("offline") ? "offline" : flags.has("live") ? "live" : "auto");

const noiseLibs = () => (opt("noise-lib") ?? "").split(/[,]/).filter(Boolean);

async function validate(dir: string) {
  try {
    const pack = await loadPack(dir, { noiseLibraries: noiseLibs() });
    console.log(`OK  ${pack.company.name} v${pack.company.version}: ${pack.people.length} people, ${pack.org.teams.length} teams, ${pack.company.topics.length} topics`);
    for (const p of pack.people) console.log(`    ${p.id.padEnd(12)} ${mbtiType(p.noise.mbti)}  ${p.tier}  ${p.role.title}`);
  } catch (err) {
    if (err instanceof PackValidationError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

function noise(file: string) {
  const packDir = opt("pack");
  const lib = loadNoiseLibrary([...(packDir ? [path.join(packDir, "noise")] : []), ...noiseLibs()]);
  if (lib.problems.length) console.error(`noise library problems:\n- ${lib.problems.join("\n- ")}`);
  try {
    const profile = compileNoise(YAML.parse(readFileSync(file, "utf8")), lib.library);
    console.log(`OK  ${mbtiType(profile.mbti)}${profile.archetype ? `  ${profile.archetype}` : ""}`);
    console.log(YAML.stringify(profile, { lineWidth: 0 }));
  } catch (err) {
    if (err instanceof NoiseSourceError) {
      console.error(`${file} invalid:\n- ${err.problems.join("\n- ")}`);
      process.exit(1);
    }
    throw err;
  }
}

function init() {
  const root = path.resolve(".");
  const launcher = path.join(root, "scripts", "mcp.mjs");
  const server = { command: "node", args: [launcher] };
  const desktop =
    process.platform === "darwin"
      ? "~/Library/Application Support/Claude/claude_desktop_config.json"
      : process.platform === "win32"
        ? "%APPDATA%\\Claude\\claude_desktop_config.json"
        : "~/.config/Claude/claude_desktop_config.json";
  console.log(`company-sim MCP server, ready to connect. No API key needed: your AI client does the thinking.

Claude Code: open this folder; .mcp.json already registers "company-sim". Or from anywhere:
  claude mcp add company-sim -- node ${launcher}

Claude Desktop, Cursor, VS Code and other MCP clients: add this to the client's MCP config
(Claude Desktop: ${desktop}):
${JSON.stringify({ mcpServers: { "company-sim": server } }, null, 2)}

Hosted: docker compose -f deploy/docker-compose.yml up -d (set SIM_MCP_TOKEN in deploy/.env),
or any container host with the Dockerfile; then connect to https://<host>/mcp with
"Authorization: Bearer <token>".

Then ask your AI client: "Set up the company simulator for my company" (or use its \`setup\` prompt).`);
}

/** --input '<json>': one input or a list, added to the run (an email, offer, news, policy, state change). */
function cliInputs() {
  const raw = opt("input");
  if (!raw) return [];
  const list = JSON.parse(raw);
  return (Array.isArray(list) ? list : [list]).map((x) => ScenarioInputSchema.parse({ at: { day: 0, hour: 9 }, ...x }));
}

async function run(target: string | undefined) {
  const base = resolveTarget(target);
  const extra = cliInputs();
  if (!base.file && !extra.length) throw new Error(`nothing to test: pass --input '{"kind":"email","from":"You","to":["<person>"],"title":"...","body":"..."}' or a saved test (scenario file)`);
  const scenario = { ...base, inputs: [...base.inputs, ...extra] };
  const quiet = flags.has("quiet");
  const runtime = opt("runtime") as "inproc" | "worker" | undefined;
  const sim = await createSim({ scenario, mode: mode(), runtime, worldId: opt("world"), log: quiet ? undefined : (l) => console.log(l) });
  console.log(
    `world ${sim.worldId} | ${sim.pack.company.name} | ${sim.gateway.offline ? "OFFLINE (no API key: heuristics, no LLM)" : "live models via OpenCode Zen"} | runtime ${runtime ?? scenario.runtime}`,
  );
  const how = await sim.kernel.start();
  console.log(`${how} at ${fmtSim(sim.kernel.now)}`);
  const stats = await sim.kernel.run();
  const { checks, reportFile, resultFile, result } = await sim.finish();
  console.log(`\nstopped: ${stats.stopReason} at ${fmtSim(sim.kernel.now)}`);
  console.log(`routed ${stats.routed} events, ${stats.glanced} glances, ${stats.wakes} wakes, $${sim.gateway.meter.cost_usd.toFixed(4)}`);
  for (const c of checks) console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.label}`);
  for (const sig of result.signals.filter((x) => x.severity === "high").slice(0, 5)) console.log(`!  ${sig.message}`);
  console.log(`report: ${path.relative(process.cwd(), reportFile)}`);
  console.log(`result: ${path.relative(process.cwd(), resultFile)} (machine-readable, every claim cites event ids)`);
  await sim.close();
}

async function chat(target: string | undefined, person: string) {
  const scenario = resolveTarget(target);
  const sim = await createSim({
    scenario: { ...scenario, inputs: [] },
    mode: mode(),
    runtime: "inproc",
    worldId: opt("world") ?? `chat-${person}-${Date.now()}`,
  });
  const p = sim.kernel.org.person(person);
  if (!p) throw new Error(`unknown person ${person}; try: ${sim.pack.people.map((x) => x.id).join(", ")}`);
  await sim.kernel.start();
  console.log(`Chatting with ${p.name}, ${p.role.title}. World ${sim.worldId}. Empty line to quit.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const text = (await rl.question("you> ")).trim();
    if (!text) break;
    const replies = await sim.kernel.chat(person, text);
    if (replies.length === 0) console.log(`(${p.name} did not answer)`);
    for (const r of replies) {
      const who = sim.kernel.org.person(r.source.replace(/^agent:/, ""))?.name ?? r.source;
      console.log(`${who}> ${(r.payload as unknown as MessagePayload).body}`);
    }
  }
  rl.close();
  await sim.close();
}

async function main() {
  const [cmd, a, b] = positional;
  switch (cmd) {
    case "validate":
      if (!a) throw new Error("usage: sim validate <pack dir> (e.g. packs/<your-company>)");
      return validate(a);
    case "noise":
      if (!a) throw new Error("usage: sim noise <source.yaml> [--pack dir] [--noise-lib dir]");
      return noise(a);
    case "run":
      return run(a);
    case "chat":
      if (!a) throw new Error("usage: sim chat [company|test.yaml] <person-id>");
      return b ? chat(a, b) : chat(undefined, a);
    case "serve": {
      const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
      const srv = await startServer({
        scenario: resolveTarget(a),
        scenariosDir: path.resolve("scenarios"),
        port: Number(opt("port") ?? 4173),
        speed: Number(opt("speed") ?? 10),
        mode: mode(),
        runtime: opt("runtime") as "inproc" | "worker" | undefined,
        staticDir,
        watch: opt("watch"),
        runsDir: path.resolve(".runs"),
      });
      // Ctrl+C ends the run cleanly so it gets report.md and result.json (a watched run is left as it is).
      let closing = false;
      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        process.on(sig, () => {
          if (closing) process.exit(1);
          closing = true;
          srv.close().finally(() => process.exit(0));
        });
      }
      return;
    }
    case "init":
      return init();
    case "worlds": {
      const store = await createStore(path.resolve(".runs"));
      for (const w of await store.listWorlds()) console.log(w);
      return;
    }
    default:
      console.log(
        "usage (company = a folder or an id under packs/, default the selected one; test.yaml = a saved test):\n  sim validate <pack> [--noise-lib dir[,dir]]\n  sim noise <source.yaml> [--pack dir] [--noise-lib dir[,dir]]\n  sim run [company|test.yaml] [--input '<json>'] [--offline|--live] [--runtime inproc|worker] [--world id] [--quiet]\n  sim chat [company|test.yaml] <person-id> [--offline|--live]\n  sim serve [company|test.yaml] [--port 4173] [--speed 6] [--offline|--live]\n  sim serve [company] --watch <world>   (follow a world another process drives; read-only)\n  sim worlds\n  sim init",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
