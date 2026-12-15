// Grounding over MCP: build a faithful copy of a real company from evidence.
//
// The AI client does the reading through its own connectors (web, Drive,
// Notion, Slack, mail, calendar) and follows the playbook below. This server
// stores evidence and claims in a local ledger, applies the privacy policy,
// resolves claims into the Company Pack with per-field grounding, and tells
// the client what to fetch next (ingest_status).

import path from "node:path";
import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ClaimInputSchema,
  compileGrounding,
  EvidenceInputSchema,
  explainField,
  GroundingError,
  GroundingLedger,
  GroundingPolicySchema,
  groundingStatus,
  PackEditError,
  resolveClaims,
} from "@company-sim/engine";
import type { Workspace } from "./workspace.ts";

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
async function guard(fn: () => unknown): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof PackEditError || err instanceof GroundingError) return { isError: true, content: [{ type: "text", text: `Rejected, nothing was written:\n- ${err.problems.join("\n- ")}` }] };
    if (err instanceof Error) return { isError: true, content: [{ type: "text", text: err.message }] };
    throw err;
  }
}

export const PLAYBOOK = `# Grounding playbook: copy a real company into the simulator

Goal: a Company Pack where every value can be traced to evidence, so simulated outcomes are worth acting on. You read sources with your own tools; this server stores evidence and claims, enforces the privacy policy and compiles the pack. Call \`ingest_status\` at any time: it lists the next steps.

## Rules
- One claim per fact. Every claim cites evidence ids (only method \`prior\` may cite none).
- Methods: \`stated\` (a source says it), \`observed\` (seen in a document or photo), \`aggregated\` (computed from many items), \`inferred\` (reasoned from other facts), \`prior\` (role or industry default). Confidence 0..1 is your honest estimate; the method caps it.
- Prefer stated over inferred. If you looked and found nothing, store that as evidence too (kind \`note\`), so nobody looks again.
- Never claim health, religion, politics, union membership, sexuality, ethnicity or similar about a person. The server rejects it.
- Excerpts: only the relevant sentence or two (max 280 characters). Do not paste whole emails or documents. From mail, calendar and chat store numbers only.
- Conflicts: when sources disagree, ask the user or find a stronger source, then add a claim with \`supersedes\`.
- Outside-in, never automate LinkedIn or similar sites: use what the user pastes or exports.

## Steps
1. **Frame.** Ask the user: which company, the mode, and what they want to test. \`set_grounding_policy { company_id, mode, question }\`.
   - \`outside_in\`: a company you look at from outside (a prospect, partner, competitor). Public sources only. People's personality and behaviour come from role and culture priors (method \`prior\`), never from their personal traces. Below management, model roles ("Head of Procurement"), not named individuals.
   - \`inside_out\`: your own company, or a client who hired you. Internal sources are allowed. Email, calendar and chat analysis needs a works agreement (Betriebsvereinbarung, \`works_agreement: true\`) or the consent of each person; interviews and tests need consent (\`consented\`). Names are pseudonymised by default.
2. **Company skeleton.** Website, annual report, filings (Handelsregister, Bundesanzeiger), press. Claims on subject \`company\`: name, summary, identity.mission, identity.culture, identity.tone, bmc.<key>, financials.<key>, topics, language.
3. **Org map.** Management page, job posts ("reports to ..."), org-chart photos or whiteboards. Claims on \`team:<id>\` (name, parent, lead) and \`person:<id>\` (name, team, title, reports_to).
4. **Roles and limits.** Job posts, role descriptions, SOPs, signature policies. \`person:<id>\`: goal, responsibilities, approval_limit_eur, role.not_allowed, role.coordination, topics.
5. **Behaviour (inside_out).** Use the user's own connectors (Gmail or Outlook, Google or Microsoft Calendar, Slack or Teams); this server has no importers. Read metadata, not bodies: senders, recipients, CCs, timestamps, thread lengths, meeting attendees and durations. Sample a representative window (e.g. the last 8 weeks) instead of everything. Compute the numbers yourself and store only them: one \`email_aggregate\` / \`calendar_aggregate\` / \`chat_aggregate\` evidence item per person or pair, with the figures in \`data\` (e.g. { median_reply_hours: 21, unanswered_vendor_share: 0.4, threads: 312, window: "2026-10-01..2026-11-30" }) and no message text. Then claims: \`relation:<a>-><b>\` weight -1..1 from how often and how quickly they answer each other, working_hours from first/last activity, attention_budget from meeting load, noise.slips.delay and noise.slips.no_reply from reply times and unanswered shares.
6. **Personality.** inside_out with consent: noise.mbti (e.g. "INTJ"), noise.big_five / noise.interview via update_employee as today, or claims on noise.traits.<trait>. outside_in: \`prior\` claims from the role and culture, low confidence (0.2-0.3).
7. **Voice and processes.** voice: the person's own published or consented quotes. Processes: \`process:<id>\` with title and steps (a list), e.g. how a vendor request is handled, who approves capex.
8. **Compile and review.** \`compile_grounding\`. It creates the company if it does not exist yet (needs company name, summary, identity.mission and at least one team name). It keeps values a person typed by hand unless \`overwrite\` is set, and reports conflicts. Show the user the conflicts and the coverage.
9. **Run.** Continue with scenarios as usual (\`setup_status\`). Prefer \`start_ensemble\` (5 or more runs) over a single run: values you are unsure about are drawn anew per run, and \`get_ensemble_result\` names the unknowns that changed the outcome. Ground those next. \`explain_field\` answers "why is this value what it is".

Erasure: \`forget_subject { subject: "person:<id>" }\` deletes everything about a person from the ledger.
`;

export function registerGroundingTools(server: McpServer, ws: Workspace) {
  const ledgerFor = (id: string) => new GroundingLedger(path.join(ws.root, ".company-sim", "grounding", id));
  /** The ledger of the target named in the active policy, or of the active company. */
  const current = (): { id: string; ledger: GroundingLedger } => {
    const target = ws.state().grounding_target ?? (ws.activeDir() ? path.basename(ws.activeDir()!) : undefined);
    if (!target) throw new GroundingError(["no grounding target: call set_grounding_policy with company_id first"]);
    return { id: target, ledger: ledgerFor(target) };
  };
  const editorFor = (id: string) => {
    if (!existsSync(path.join(ws.packsDir, id, "company.yaml"))) return undefined;
    return ws.activeDir() === path.join(ws.packsDir, id) ? ws.editor() : ws.select(id);
  };

  server.registerTool(
    "set_grounding_policy",
    {
      title: "Set grounding policy",
      description:
        "Start or change grounding a real company: which company (company_id, the pack id it will have), the mode and the lawful basis. " +
        "outside_in = a company seen from outside, public sources only, people's personality from priors only. inside_out = your own company with internal data: " +
        "behaviour data (email, calendar, chat aggregates) needs works_agreement or each person's consent. Read company-sim://playbook first.",
      inputSchema: {
        company_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe("Pack id, e.g. acme-logistics. An existing company to enrich, or a new one"),
        ...GroundingPolicySchema.omit({ set_at: true }).shape,
      },
    },
    async ({ company_id, ...policy }) =>
      guard(() => {
        const p = ledgerFor(company_id).setPolicy(policy);
        ws.saveState({ grounding_target: company_id });
        return { company_id, policy: p, next: "Follow company-sim://playbook from step 2; ingest_status lists what to fetch." };
      }),
  );

  server.registerTool(
    "add_evidence",
    {
      title: "Add evidence",
      description:
        "Store source items (web page, press, filing, job post, review, public profile, talk, whiteboard, doc, chat/email/calendar aggregate, interview, test result, note). " +
        "Keep excerpts to the relevant sentence (max 280 characters); aggregates go in data. Returns ids to cite in claims. The privacy policy rejects what it does not allow, with the reason.",
      inputSchema: { items: z.array(EvidenceInputSchema).min(1) },
    },
    async ({ items }) => guard(() => current().ledger.addEvidence(items)),
  );

  server.registerTool(
    "add_claims",
    {
      title: "Add claims",
      description:
        "Store facts about the company (subject company), a team (team:<id>), a person (person:<id>), a relation (relation:<a>-><b>, field weight -1..1) or a process (process:<id>, fields title and steps). " +
        "field is the pack path: e.g. identity.mission, financials.revenue_eur, name, team, title, reports_to, responsibilities, approval_limit_eur, topics, working_hours, noise.mbti, noise.traits.risk_appetite, voice. " +
        "Each claim: value, method (stated|observed|aggregated|inferred|prior), confidence 0..1, evidence ids, why (one sentence). Nothing changes in the pack until compile_grounding.",
      inputSchema: { claims: z.array(ClaimInputSchema).min(1) },
    },
    async ({ claims }) =>
      guard(() => {
        const r = current().ledger.addClaims(claims, "mcp-client");
        return { added: r.added.map((c) => ({ id: c.id, subject: c.subject, field: c.field })), rejected: r.rejected };
      }),
  );

  server.registerTool(
    "compile_grounding",
    {
      title: "Compile grounding into the company",
      description:
        "Resolve all claims and write them into the Company Pack, with a grounding record per field (value, confidence, why, evidence). Creates the company if it does not exist yet " +
        "(needs claims for company name, summary, identity.mission and at least one team name). Values typed by hand are kept unless overwrite is true. Returns what was written, kept, conflicts and problems.",
      inputSchema: { overwrite: z.boolean().default(false).describe("Replace hand-written values that differ from the evidence") },
    },
    async ({ overwrite }) =>
      guard(() => {
        const { id, ledger } = current();
        let editor = editorFor(id);
        let created = false;
        if (!editor) {
          const resolved = resolveClaims(ledger.claims(), ledger.evidence());
          const val = (s: string, f: string) => resolved.find((r) => r.subject === s && r.field === f)?.grounding.value;
          const teams = resolved.filter((r) => r.subject.startsWith("team:") && r.field === "name").map((r) => ({ id: r.subject.slice(5), name: String(r.grounding.value), lead: null, parent: null }));
          const missing = [
            typeof val("company", "name") !== "string" && "company name",
            typeof val("company", "summary") !== "string" && "company summary",
            typeof val("company", "identity.mission") !== "string" && "company identity.mission",
            !teams.length && "at least one team name",
          ].filter(Boolean);
          if (missing.length) throw new GroundingError([`company ${id} does not exist yet; claims needed to create it: ${missing.join(", ")}`]);
          editor = ws.create({ id, name: String(val("company", "name")), summary: String(val("company", "summary")), identity: { mission: String(val("company", "identity.mission")) }, teams });
          created = true;
        }
        const result = compileGrounding(ledger, editor, { overwrite });
        return { company: id, created_company: created, ...result, problems_in_pack: editor.validate() };
      }),
  );

  server.registerTool(
    "ingest_status",
    {
      title: "Grounding status",
      description:
        "How much of the company is grounded in evidence (company fields, each person's fields), open conflicts, and the next sources to fetch, most important first (people with the most authority first). Call it after each round.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      guard(() => {
        const target = ws.state().grounding_target ?? (ws.activeDir() ? path.basename(ws.activeDir()!) : undefined);
        if (!target) {
          return {
            company: null,
            next: [{ step: "set_grounding_policy", why: "No company yet. Ask the user which company to copy, outside_in or inside_out, and what they want to test." }],
            playbook: "company-sim://playbook",
          };
        }
        const { id, ledger } = current();
        return { company: id, ...groundingStatus(ledger, editorFor(id)), playbook: "company-sim://playbook" };
      }),
  );

  server.registerTool(
    "explain_field",
    {
      title: "Explain a grounded value",
      description: "Why a value is what it is: the winning claims, their evidence, competing values and their scores. subject: company, team:<id>, person:<id>, relation:<a>-><b>.",
      inputSchema: { subject: z.string(), field: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ subject, field }) => guard(() => explainField(current().ledger, subject, field)),
  );

  server.registerTool(
    "forget_subject",
    {
      title: "Forget a person or subject",
      description:
        "Right to erasure: delete every claim about the subject (for a person also relations from and to them) and every evidence item only about them from the ledger. " +
        "Values already compiled into the pack stay until you edit or delete the employee.",
      inputSchema: { subject: z.string().describe("person:<id>, team:<id> or company") },
      annotations: { destructiveHint: true },
    },
    async ({ subject }) => guard(() => ({ removed: current().ledger.forgetSubject(subject), note: "Delete or edit the employee in the pack too if the person must disappear entirely (delete_employee)." })),
  );

  server.registerResource("playbook", "company-sim://playbook", { title: "Grounding playbook", mimeType: "text/markdown" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: PLAYBOOK }],
  }));

  server.registerPrompt(
    "ground_company",
    {
      title: "Copy a real company into the simulator",
      description: "Agent-guided grounding: collects evidence from public and (with consent) internal sources and builds the company with provenance for every value.",
      argsSchema: {
        company: z.string().describe("The company: name, website or a sentence"),
        question: z.string().optional().describe("What you want to test against it"),
      },
    },
    ({ company, question }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Build a grounded copy of this company in the simulator: ${company}.${question ? ` I want to test: ${question}.` : ""}\n\n` +
              `Follow this playbook exactly. Ask me for the mode (outside_in or inside_out) and, for inside_out, which internal sources I can provide and on what basis, before collecting anything.\n\n${PLAYBOOK}`,
          },
        },
      ],
    }),
  );
}
