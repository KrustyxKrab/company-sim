#!/usr/bin/env -S npx tsx
// sim-mcp: the company simulator as an MCP server (stdio).
//   sim-mcp --pack packs/container-terminal [--scenarios scenarios] [--runs .runs] [--noise-lib dir]...
// Env: SIM_PACK, SIM_NOISE_LIBS (path-separated). A provider key (e.g.
// OPENCODE_API_KEY) is optional: without one, runs use the client's model via
// MCP sampling or client turns.

import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSimServer } from "./server.ts";

const argv = process.argv.slice(2);
let pack = process.env.SIM_PACK;
let scenariosDir: string | undefined;
let runsDir: string | undefined;
const noiseLibraries = (process.env.SIM_NOISE_LIBS ?? "").split(path.delimiter).filter(Boolean);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--pack") pack = argv[++i];
  else if (argv[i] === "--noise-lib") noiseLibraries.push(argv[++i] ?? "");
  else if (argv[i] === "--scenarios") scenariosDir = argv[++i];
  else if (argv[i] === "--runs") runsDir = argv[++i];
}
if (!pack) {
  console.error("usage: sim-mcp --pack <pack-dir> [--scenarios dir] [--runs dir] [--noise-lib dir]...");
  process.exit(1);
}

const server = createSimServer(pack, { noiseLibraries, scenariosDir, runsDir });
await server.connect(new StdioServerTransport());
// stdout carries the protocol; log to stderr only.
console.error(`company-sim MCP server: pack ${path.resolve(pack)}`);
