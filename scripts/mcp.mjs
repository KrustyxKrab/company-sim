#!/usr/bin/env node
// Zero-step launcher for the company-sim MCP server, used by .mcp.json.
// Clone the repo, open it in your AI client, done: if dependencies are not
// installed yet, this installs them once (via corepack's pnpm) before
// starting. stdout belongs to the MCP protocol, so everything else goes to
// stderr.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = (m) => process.stderr.write(`[company-sim] ${m}\n`);

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  log(`Node ${process.versions.node} is too old; install Node 22 or newer (https://nodejs.org).`);
  process.exit(1);
}

if (!existsSync(path.join(root, "node_modules", "tsx")) || !existsSync(path.join(root, "packages", "mcp", "node_modules", "@modelcontextprotocol"))) {
  log("first start: installing dependencies (one time, about a minute)...");
  const pnpm = spawnSync("corepack", ["pnpm", "install", "--frozen-lockfile"], { cwd: root, stdio: ["ignore", process.stderr, process.stderr], shell: process.platform === "win32" });
  if (pnpm.status !== 0) {
    log("install failed. Run `corepack enable && pnpm install` in the repo and restart your AI client.");
    process.exit(1);
  }
}

const { register } = await import(pathToFileURL(path.join(root, "node_modules", "tsx", "dist", "esm", "api", "index.mjs")).href);
register();
if (!process.argv.includes("--root")) process.argv.push("--root", root);
await import(pathToFileURL(path.join(root, "packages", "mcp", "src", "index.ts")).href);
