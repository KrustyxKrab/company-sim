// Live server for Watch and Talk. Runs one world at a paced speed and streams
// committed events plus a small people/clock view over WebSocket. The UI never
// holds simulation state: it renders what it receives and sends commands back
// over plain HTTP.
//
// Watch mode (`watch: <world>`) runs nothing: it follows a world that another
// process drives (a CLI run, an MCP client answering the turns), tails its
// event log and rebuilds the view from it. Inputs are refused there, and the
// UI hides its send controls.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createSim,
  describeMbti,
  fmtSim,
  mbtiType,
  ScenarioInputSchema,
  SuccessCheckSchema,
  inputsFromEvents,
  scenarioYaml,
  type ScenarioInput,
  type Scenario,
  type SimEvent,
  deriveScene,
  personalityCard,
  describeCompany,
  describePerson,
  PackEditor,
  watchWorld,
  createStore,
} from "@company-sim/engine";

export interface ServerOptions {
  /** What to simulate: a company alone (openScenario) or a saved test. */
  scenario: Scenario;
  /** Where "Save as test" writes scenario files. Default: <cwd>/scenarios. */
  scenariosDir?: string;
  port?: number;
  mode?: "auto" | "offline" | "live";
  runtime?: "inproc" | "worker";
  /** Folder with the built web app (packages/web/dist). */
  staticDir?: string;
  /** Simulated minutes per real second. */
  speed?: number;
  /** Follow this existing world read-only instead of running one. */
  watch?: string;
  /** Where worlds live (default <cwd>/.runs). */
  runsDir?: string;
  /** How often watch mode reads the log, in ms. Default 250. */
  pollMs?: number;
  log?: (line: string) => void;
}

/** Keep internal noise out of the stream; the UI needs these types only. */
const STREAMED = new Set([
  "world.started",
  "world.day_started",
  "input.injected",
  "feed.item",
  "user.chat",
  "message.sent",
  "state.patched",
  "state.conflict",
  "memory.written",
  "routing.decided",
  "agent.woke",
  "agent.thought",
  "agent.ignored",
  "agent.blocked",
  "agent.digest_read",
  "context.requested",
  "profile.change_proposed",
  "people.daily_state",
  "run.degraded",
  "run.ended",
]);

/** What watch mode refuses: everything that would change the world or the clock. */
const READ_ONLY = new Set(["/api/control", "/api/chat", "/api/inject", "/api/reset"]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 256_000) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export async function startServer(o: ServerOptions) {
  const log = o.log ?? ((l: string) => console.log(l));
  const clients = new Set<WebSocket>();
  const recent: SimEvent[] = [];
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const c of clients) if (c.readyState === 1) c.send(data);
  };

  let sim: Awaited<ReturnType<typeof createSim>>;
  /** Set in watch mode: the followed world, rebuilt from its log. */
  let watched: Awaited<ReturnType<typeof watchWorld>> | null = null;
  const runsDir = path.resolve(o.runsDir ?? ".runs");
  const keep = (e: SimEvent) => {
    if (!STREAMED.has(e.type)) return;
    recent.push(e);
    if (recent.length > 3000) recent.splice(0, recent.length - 3000);
    broadcast({ type: "event", event: e });
  };
  const pack = () => (watched ? watched.pack : sim.pack);
  const worldId = () => (watched ? watched.world : sim.worldId);
  const worldState = () => (watched ? watched.watcher.state : sim.kernel.state);
  let playing = true;
  let speed = o.speed ?? 10;
  let skipQuiet = true;
  let stopReason: string | null = null;
  let busy = false;
  /** Paused because nobody has anything left to react to; the next input resumes. */
  let idle = false;

  /** New input from the user: resume a world that paused itself for being idle. */
  function wakeUp() {
    if (idle) {
      idle = false;
      playing = true;
    }
    broadcast({ type: "clock", clock: clock(), people: people() });
  }

  /** Close the run in the log and write report.md + result.json. finish() is idempotent. */
  async function endRun(reason: string) {
    if (watched) return; // not ours to end
    try {
      const { reportFile } = await sim.finish({ reason });
      log(`run ${sim.worldId} ended (${reason}): ${path.dirname(reportFile)}`);
    } catch (err) {
      log(`! could not end run: ${(err as Error).message}`);
    }
  }

  async function boot() {
    recent.length = 0;
    stopReason = null;
    if (o.watch) {
      watched = await watchWorld({
        world: o.watch,
        scenario: o.scenario,
        runsDir,
        store: process.env.DATABASE_URL ? await createStore(runsDir) : undefined,
      });
      for (const e of watched.events) keep(e);
      playing = false;
      log(`watching world ${watched.world} (${watched.watcher.count} events so far, read-only)`);
      return;
    }
    sim = await createSim({
      scenario: o.scenario,
      mode: o.mode ?? "auto",
      runtime: o.runtime,
      worldId: `${o.scenario.id}-live-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`,
      onEvent: keep,
    });
    sim.kernel.paced = true;
    idle = false;
    playing = true;
    await sim.kernel.start();
    broadcast({ type: "hello", ...hello() });
    log(`world ${sim.worldId} (${sim.gateway.offline ? "offline" : "live models"})`);
  }

  function people() {
    const out: Record<string, unknown> = {};
    for (const p of pack().people) {
      const ps = worldState().people.get(p.id);
      out[p.id] = {
        mood: ps?.daily?.mood ?? 0.5,
        energy: ps?.daily?.energy ?? 0.6,
        stress: ps?.daily?.stress ?? 0.3,
        absent: ps?.daily?.absent ?? null,
        wakesToday: ps?.wakesToday ?? 0,
        budget: p.attention_budget,
        unread: ps?.unread.length ?? 0,
        digest: ps?.digest.length ?? 0,
        memory: (ps?.memory ?? []).slice(-12),
      };
    }
    return out;
  }

  function clock() {
    if (watched) {
      const w = watched.watcher;
      return {
        now: w.now,
        label: fmtSim(w.now),
        // "Running" while the driving process may still append; stopped once the log says it ended.
        playing: !w.ended,
        speed,
        skipQuiet,
        idle: false,
        stopReason: w.ended?.stop_reason ?? null,
        cost_usd: w.meter.cost_usd,
        calls: w.meter.calls,
        stats: w.stats,
      };
    }
    return {
      now: sim.kernel.now,
      label: fmtSim(sim.kernel.now),
      playing,
      speed,
      skipQuiet,
      idle,
      stopReason,
      cost_usd: sim.gateway.meter.cost_usd,
      calls: sim.gateway.meter.calls,
      stats: sim.kernel.stats,
    };
  }

  /** The pack files as written, to tell hand-written values from defaults. */
  function raw(): PackEditor | undefined {
    try {
      return new PackEditor(pack().dir);
    } catch {
      return undefined;
    }
  }
  function rawPerson(id: string): unknown {
    try {
      return raw()?.getEmployee(id).source;
    } catch {
      return undefined;
    }
  }

  /** What was sent into this world, as replayable inputs (for "Save as test"). */
  function savedInputs(): ScenarioInput[] {
    return inputsFromEvents(recent);
  }

  function hello() {
    const pk = pack();
    return {
      world: worldId(),
      offline: watched ? watched.offline : sim.gateway.offline,
      /** Watch mode: this page follows a world someone else drives; it cannot send anything in. */
      watch: watched ? { world: watched.world } : null,
      scenario: { id: o.scenario.id, title: o.scenario.title, task: o.scenario.task },
      company: { id: pk.company.id, name: pk.company.name, summary: pk.company.summary, language: pk.company.language, profile: describeCompany(pk, raw()?.getCompany()) },
      scene: deriveScene(pk),
      teams: pk.org.teams,
      people: pk.people.map((p) => ({
        id: p.id,
        name: p.name,
        title: p.role.title,
        team: p.team,
        reports_to: p.reports_to,
        goal: p.role.goal,
        mbti: mbtiType(p.noise.mbti),
        style: describeMbti(p.noise.mbti),
        voice: p.noise.voice,
        approval_limit_eur: p.role.approval_limit_eur,
        working_hours: p.working_hours,
        personality: personalityCard(p),
        profile: describePerson(p, rawPerson(p.id)),
      })),
      events: recent.slice(-1500),
      clock: clock(),
      peopleState: people(),
    };
  }

  await boot();

  /** Watch mode: read what the driving process appended and pass it on. */
  async function follow() {
    if (!watched || busy) return;
    busy = true;
    try {
      for (const e of await watched.poll()) keep(e);
    } catch (err) {
      log(`! could not read the log: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
    broadcast({ type: "clock", clock: clock(), people: people() });
  }

  // Paced loop: advance the simulated clock by speed x real seconds.
  let last = Date.now();
  const timer = setInterval(async () => {
    if (watched) return follow();
    const now = Date.now();
    const dt = (now - last) / 1000;
    last = now;
    if (!playing || busy || stopReason) {
      broadcast({ type: "clock", clock: clock(), people: people() });
      return;
    }
    busy = true;
    try {
      if (skipQuiet && sim.kernel.isIdle()) {
        // Nothing left to react to: wait for the user instead of fast-forwarding for months.
        playing = false;
        idle = true;
      } else {
        let target = sim.kernel.now + speed * dt;
        // Fast-forward: jump over stretches where nobody has anything to react to.
        const live = sim.kernel.nextLiveAt();
        if (skipQuiet && (live === null || live > target + 60)) target = Math.max(target, Math.min(live ?? target + 120, sim.kernel.now + 240));
        stopReason = await sim.kernel.runUntil(target);
        if (stopReason) await endRun(stopReason);
      }
    } catch (err) {
      log(`! tick failed: ${(err as Error).message}`);
      playing = false;
    } finally {
      busy = false;
    }
    broadcast({ type: "clock", clock: clock(), people: people() });
  }, o.watch ? (o.pollMs ?? 250) : 250);

  const staticDir = o.staticDir && existsSync(o.staticDir) ? o.staticDir : null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/api/state" && req.method === "GET") return json(200, hello());
      if (watched && READ_ONLY.has(url.pathname) && req.method === "POST") {
        return json(409, { error: `read-only: this page watches world ${watched.world}, which another process drives. Send inputs through that process.` });
      }
      if (url.pathname === "/api/control" && req.method === "POST") {
        const b = await readJson(req);
        if (typeof b.playing === "boolean") playing = b.playing;
        if (typeof b.speed === "number") speed = Math.max(0.5, Math.min(240, b.speed));
        if (typeof b.skipQuiet === "boolean") skipQuiet = b.skipQuiet;
        broadcast({ type: "clock", clock: clock(), people: people() });
        return json(200, clock());
      }
      if (url.pathname === "/api/chat" && req.method === "POST") {
        const b = await readJson(req);
        if (!sim.kernel.org.person(String(b.agent))) return json(400, { error: "unknown person" });
        const text = String(b.text ?? "").trim().slice(0, 4000);
        if (!text) return json(400, { error: "empty message" });
        const e = await sim.kernel.say(String(b.agent), text);
        wakeUp();
        return json(200, { event_id: e.id });
      }
      if (url.pathname === "/api/inject" && req.method === "POST") {
        const parsed = ScenarioInputSchema.safeParse({ at: { day: 0, hour: 0 }, ...(await readJson(req)) });
        if (!parsed.success) return json(400, { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
        const unknown = parsed.data.to.filter((id) => !sim.kernel.org.person(id));
        if (unknown.length) return json(400, { error: `unknown recipient(s): ${unknown.join(", ")}` });
        const e = await sim.kernel.inject(parsed.data);
        wakeUp();
        return json(200, { event_id: e.id });
      }
      if (url.pathname === "/api/save-test" && req.method === "POST") {
        const b = await readJson(req);
        const id = String(b.id ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
        if (!id) return json(400, { error: "name the test" });
        const inputs = savedInputs();
        if (!inputs.length) return json(400, { error: "nothing to save yet: send an email, offer, news or message first" });
        const checks = SuccessCheckSchema.array().safeParse(b.success ?? []);
        if (!checks.success) return json(400, { error: checks.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
        const dir = path.resolve(o.scenariosDir ?? "scenarios");
        const file = path.join(dir, `${id}.yaml`);
        if (existsSync(file) && !b.overwrite) return json(409, { error: `a test named ${id} exists` });
        const scenario: Scenario = { ...o.scenario, id, title: String(b.title ?? id), task: String(b.task ?? o.scenario.task ?? ""), inputs, success: checks.data, file: undefined };
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, scenarioYaml(scenario, file));
        return json(200, { file: path.relative(process.cwd(), file), inputs: inputs.length });
      }
      if (url.pathname === "/api/reset" && req.method === "POST") {
        await endRun("replaced by a new world");
        await sim.close();
        await boot();
        return json(200, { world: sim.worldId });
      }
      if (!staticDir) return json(404, { error: "web app not built: run pnpm --filter @company-sim/web build" });
      const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
      let file = path.join(staticDir, rel);
      if (!file.startsWith(staticDir) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(staticDir, "index.html");
      res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync(file));
    } catch (err) {
      json(500, { error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: "hello", ...hello() }));
    ws.on("close", () => clients.delete(ws));
  });

  await new Promise<void>((resolve) => server.listen(o.port ?? 4173, "127.0.0.1", resolve));
  // The bound port (differs from o.port when that is 0: any free port).
  const port = (server.address() as { port: number }).port;
  log(`Watch & Talk UI on http://localhost:${port}`);
  return {
    port,
    /** Watch mode: read the log now instead of waiting for the next poll (tests). */
    follow,
    async close() {
      clearInterval(timer);
      for (const c of clients) c.close();
      wss.close();
      await new Promise((r) => server.close(r));
      if (watched) return;
      await endRun("server closed");
      await sim.close();
    },
  };
}
