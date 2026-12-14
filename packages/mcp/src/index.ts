#!/usr/bin/env -S npx tsx
// sim-mcp: serve a Company Pack over MCP (stdio).
//   sim-mcp --pack packs/container-terminal [--noise-lib dir]...
// The pack can also come from SIM_PACK; extra noise libraries from
// SIM_NOISE_LIBS (path-separated).

import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createPackServer } from "./server.ts";

const argv = process.argv.slice(2);
let pack = process.env.SIM_PACK;
const noiseLibraries = (process.env.SIM_NOISE_LIBS ?? "").split(path.delimiter).filter(Boolean);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--pack") pack = argv[++i];
  else if (argv[i] === "--noise-lib") noiseLibraries.push(argv[++i] ?? "");
}
if (!pack) {
  console.error("usage: sim-mcp --pack <pack-dir> [--noise-lib <dir>]...");
  process.exit(1);
}

const server = createPackServer(pack, { noiseLibraries });
await server.connect(new StdioServerTransport());
// stdout carries the protocol; log to stderr only.
console.error(`company-sim pack server: ${path.resolve(pack)}`);
