// MCP server for a Company Pack: create, edit, list and delete employees and
// noise profiles by hand. Employee tools take exactly the person file schema
// (`PersonFileSchema`, the same one `sim validate` uses), so anything created
// here is a normal people/<id>.yaml file and vice versa.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NoiseSourceSchema, OrgSchema, PackEditError, PackEditor, PersonFileSchema, type PackLoadOptions } from "@company-sim/engine";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (problems: string[]): CallToolResult => ({ isError: true, content: [{ type: "text", text: `Rejected, nothing was written:\n- ${problems.join("\n- ")}` }] });

/** Run a tool body; validation problems come back as a tool error, not a protocol error. */
function guard(fn: () => unknown): CallToolResult {
  try {
    return ok(fn());
  } catch (err) {
    if (err instanceof PackEditError) return fail(err.problems);
    throw err;
  }
}

const NOISE_HELP =
  "`noise` is any noise source: a full profile (mbti as four 0..1 preference strengths, traits, biases, slips, voice), " +
  "or real personality data that is compiled into one: `mbti` as a letter type (\"INTJ\", \"ENFP-T\") or test percentages with `range: [0, 100]`, " +
  "`big_five` or `hexaco` domain scores with their `range` (e.g. [1, 5]), and `interview` estimates with quotes and evidence. " +
  "`profile: <id>` extends a saved noise profile. Explicit fields win over derived ones; every derived field is recorded in provenance.";

export function createPackServer(packDir: string, opts: PackLoadOptions = {}): McpServer {
  const editor = new PackEditor(packDir, opts);
  const server = new McpServer({ name: "company-sim-pack", version: "0.1.0" });

  server.registerTool(
    "list_employees",
    {
      title: "List employees",
      description: "List the employees (people) of the Company Pack with id, name, title, team, manager, MBTI type and model tier.",
      inputSchema: { team: z.string().optional().describe("Only this team id"), reports_to: z.string().optional().describe("Only direct reports of this person id") },
      annotations: { readOnlyHint: true },
    },
    async (args) => guard(() => editor.listEmployees(args)),
  );

  server.registerTool(
    "get_employee",
    {
      title: "Get employee",
      description: "One employee: `source` is the file as written, `resolved` is the Person the simulator uses (noise compiled, defaults filled).",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => guard(() => editor.getEmployee(id)),
  );

  server.registerTool(
    "create_employee",
    {
      title: "Create employee",
      description:
        "Create an employee as people/<id>.yaml. Fields are 1:1 the person schema: id, name, team, reports_to, role, subscriptions, " +
        "working_hours, attention_budget, tier, relationships, state_scope, noise. The team must exist (see list_teams) and every " +
        "referenced person must exist. Nothing is written if the pack would become invalid. " +
        NOISE_HELP,
      inputSchema: PersonFileSchema.shape,
    },
    async (person) => guard(() => ({ created: editor.createEmployee(person), file: `people/${person.id}.yaml` })),
  );

  server.registerTool(
    "update_employee",
    {
      title: "Edit employee",
      description:
        "Edit an employee. `patch` has the same fields as create_employee but only the ones to change: objects merge key by key " +
        "(e.g. { role: { approval_limit_eur: 5000 } }), arrays and values replace. Set `replace: true` to send the whole employee " +
        "instead. The id cannot change. Nothing is written if the pack would become invalid. " +
        NOISE_HELP,
      inputSchema: {
        id: z.string(),
        patch: z.record(z.unknown()).describe("Fields to change, same shape as create_employee"),
        replace: z.boolean().default(false),
      },
    },
    async ({ id, patch, replace }) => guard(() => ({ updated: editor.updateEmployee(id, patch, { replace }) })),
  );

  server.registerTool(
    "delete_employee",
    {
      title: "Delete employee",
      description: "Delete an employee's file. Refused while anyone still reports to them, has a relationship with them, or a team names them as lead.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) =>
      guard(() => {
        editor.deleteEmployee(id);
        return { deleted: id };
      }),
  );

  server.registerTool(
    "list_teams",
    {
      title: "List teams",
      description: "Teams from org.yaml (id, name, lead, parent). An employee's `team` must be one of these ids.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      guard(() => {
        const file = path.join(editor.dir, "org.yaml");
        return existsSync(file) ? OrgSchema.parse(YAML.parse(readFileSync(file, "utf8"))).teams : [];
      }),
  );

  server.registerTool(
    "list_noise_profiles",
    {
      title: "List noise profiles",
      description: "Saved noise profiles (pack noise/ folder plus extra library folders) that employees can extend with `noise: { profile: <id> }`.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => editor.listNoiseProfiles()),
  );

  server.registerTool(
    "preview_noise",
    {
      title: "Preview noise",
      description: "Compile a noise source without saving it and return the resulting profile with provenance. " + NOISE_HELP,
      inputSchema: { noise: NoiseSourceSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ noise }) => guard(() => editor.previewNoise(noise)),
  );

  server.registerTool(
    "save_noise_profile",
    {
      title: "Save noise profile",
      description: "Save a noise source as noise/<id>.yaml in the pack, e.g. from a personality test or interview, so employees can reuse it. " + NOISE_HELP,
      inputSchema: { id: z.string(), noise: NoiseSourceSchema, overwrite: z.boolean().default(false) },
    },
    async ({ id, noise, overwrite }) => guard(() => ({ saved: `noise/${id}.yaml`, profile: editor.saveNoiseProfile(id, noise, { overwrite }) })),
  );

  server.registerTool(
    "validate_pack",
    {
      title: "Validate pack",
      description: "Check the whole Company Pack as it is on disk and list every problem (empty list means valid).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(() => ({ problems: editor.validate() })),
  );

  return server;
}
