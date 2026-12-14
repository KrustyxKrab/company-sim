#!/usr/bin/env -S npx tsx
// sim-mcp: the company simulator as an MCP server.
//   sim-mcp [--pack packs/<id>] [--root .] [--scenarios dir] [--runs dir] [--noise-lib dir]... [--http [host:]port]
// `--http` alone listens on 0.0.0.0:$PORT (default 8787), as container hosts expect.
// With no --pack, the server starts in workspace mode: the guided setup
// (setup_status, the `setup` prompt) creates or selects a company.
// Default transport is stdio (your AI client starts the server). --http
// serves MCP over Streamable HTTP at /mcp for hosted use; it requires the
// SIM_MCP_TOKEN bearer token unless bound to localhost.
// Env: SIM_PACK, SIM_NOISE_LIBS (path-separated), SIM_MCP_TOKEN, optional
// provider keys (e.g. OPENCODE_API_KEY); without a key, runs use the
// client's model via MCP sampling or client turns.

import { randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createShared, createSimServer, type ServerOptions } from "./server.ts";

const argv = process.argv.slice(2);
const opts: ServerOptions = { pack: process.env.SIM_PACK, noiseLibraries: (process.env.SIM_NOISE_LIBS ?? "").split(path.delimiter).filter(Boolean) };
let httpAddr: string | undefined;
for (let i = 0; i < argv.length; i++) {
  const v = () => argv[++i] ?? "";
  if (argv[i] === "--pack") opts.pack = v();
  else if (argv[i] === "--root") opts.root = v();
  else if (argv[i] === "--noise-lib") opts.noiseLibraries!.push(v());
  else if (argv[i] === "--scenarios") opts.scenariosDir = v();
  else if (argv[i] === "--runs") opts.runsDir = v();
  else if (argv[i] === "--http") httpAddr = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? v() : "auto";
  else {
    console.error(`unknown option ${argv[i]}\nusage: sim-mcp [--pack dir] [--root dir] [--scenarios dir] [--runs dir] [--noise-lib dir]... [--http host:port]`);
    process.exit(1);
  }
}

if (!httpAddr) {
  const server = createSimServer(opts);
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; log to stderr only.
  console.error(`company-sim MCP server (stdio)${opts.pack ? `: pack ${path.resolve(opts.pack)}` : ": workspace mode, call setup_status"}`);
} else {
  // "--http" alone: all interfaces on $PORT (what container hosts set) or 8787.
  if (httpAddr === "auto") httpAddr = `0.0.0.0:${process.env.PORT ?? 8787}`;
  const [host, portStr] = httpAddr.includes(":") ? httpAddr.split(/:(?=\d+$)/) : ["127.0.0.1", httpAddr];
  const port = Number(portStr);
  const token = process.env.SIM_MCP_TOKEN;
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!token && !local) {
    console.error("refusing to serve MCP on a public address without SIM_MCP_TOKEN");
    process.exit(1);
  }
  const authorized = (req: http.IncomingMessage) => {
    if (!token) return true;
    const got = Buffer.from(String(req.headers.authorization ?? ""));
    const want = Buffer.from(`Bearer ${token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  // One MCP server per session over one shared workspace and run manager, so
  // a client that reconnects (or a second client) sees the same runs.
  const shared = createShared(opts);
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const readBody = (req: http.IncomingMessage) =>
    new Promise<unknown>((resolve, reject) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        try {
          resolve(data ? JSON.parse(data) : undefined);
        } catch (e) {
          reject(e);
        }
      });
      req.on("error", reject);
    });

  http
    .createServer(async (req, res) => {
      try {
        if (req.url === "/health") return void res.writeHead(200).end("ok");
        if (!req.url?.startsWith("/mcp")) return void res.writeHead(404).end();
        if (!authorized(req)) return void res.writeHead(401, { "www-authenticate": "Bearer" }).end();
        const sid = req.headers["mcp-session-id"] as string | undefined;
        const body = req.method === "POST" ? await readBody(req) : undefined;
        let transport = sid ? sessions.get(sid) : undefined;
        if (!transport) {
          if (sid || req.method !== "POST" || !isInitializeRequest(body)) {
            return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "no valid session" }, id: null }));
          }
          const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => void sessions.set(id, t),
          });
          t.onclose = () => {
            if (t.sessionId) sessions.delete(t.sessionId);
          };
          await createSimServer(opts, shared).connect(t);
          transport = t;
        }
        await transport.handleRequest(req, res, body);
      } catch (err) {
        if (!res.headersSent) res.writeHead(500).end(String((err as Error).message));
      }
    })
    .listen(port, host, () => console.error(`company-sim MCP server: http://${host}:${port}/mcp${token ? " (bearer token required)" : ""}`));
}
