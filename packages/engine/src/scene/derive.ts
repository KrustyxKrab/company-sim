// The scene grammar: how any Company Pack becomes a drawing, by rule.
//
// The UI is one static app. It never gets code per company, only this spec,
// so a setup over MCP writes data (company.yaml `scene:`) and nothing else.
//
// Rules, in order:
//   1. Every team is a terrace; children sit outward from their parent
//      (layout is done by the web app from the org chart).
//   2. Every person is a figure on their team's terrace.
//   3. Props come from a fixed vocabulary. Each kind has keywords; a kind
//      scores one point per company topic, team name or summary word that
//      starts with one of them. The best `max_props` kinds with a score are
//      shown; nothing scores → one "office" tower beside the top team.
//   4. A prop stands beside the team that matches its keywords best (team id,
//      name, members' titles and subscriptions), else the biggest team.
//   5. A prop plays a cycle when an event carries one of its `reacts_to`
//      topics: the company topics that matched its keywords.
//   6. `scene:` in company.yaml overrides any of this: `area`, `props`
//      (replaces rule 3/4 for the kinds listed), `auto: false`, `theme`.

import { foldText } from "../util/text.ts";
import { SceneSchema, type CompanyPack, type Scene, type SceneProp } from "../pack/schema.ts";

export interface PropKindInfo {
  kind: string;
  /** The default label in the corner. */
  label: string;
  /** One line for a client offering the choice. */
  description: string;
  /** The corner label for a company this kind describes best. */
  area: string;
  keywords: string[];
}

/** The prop vocabulary. The web app has one figure per kind; add both together. */
export const PROP_KINDS: PropKindInfo[] = [
  {
    kind: "sts-crane",
    label: "Container crane",
    description: "Ship-to-shore crane over a quay; a ship brings boxes, the trolley hoists them ashore.",
    area: "Logistics",
    keywords: ["crane", "kran", "vessel", "ship", "schiff", "quay", "kai", "port", "hafen", "terminal", "berth", "liegeplatz"],
  },
  {
    kind: "container-stack",
    label: "Container stack",
    description: "Container yard: rows of stacked boxes that grow as work comes in.",
    area: "Logistics",
    keywords: ["container", "yard", "stack", "box", "freight", "fracht", "shipping", "logistic", "spedition"],
  },
  {
    kind: "warehouse-rack",
    label: "Warehouse racks",
    description: "Pallet racks with bays that fill and empty.",
    area: "Warehousing",
    keywords: ["warehouse", "lager", "inventory", "bestand", "stock", "pallet", "palette", "fulfil", "kommission", "picking"],
  },
  {
    kind: "server-rack",
    label: "Server racks",
    description: "Server racks whose units blink with load.",
    area: "Software",
    keywords: ["software", "saas", "cloud", "server", "platform", "plattform", "api", "deploy", "infrastructure", "devops", "data"],
  },
  {
    kind: "conveyor",
    label: "Production line",
    description: "Production line: crates ride a belt through a station.",
    area: "Manufacturing",
    keywords: ["production", "produktion", "manufactur", "fertigung", "factory", "fabrik", "assembly", "montage", "plant", "werk", "machine", "maschine"],
  },
  {
    kind: "storefront",
    label: "Storefront",
    description: "Shop counter with a queue that comes and goes.",
    area: "Retail",
    keywords: ["retail", "store", "shop", "laden", "filiale", "checkout", "kasse", "ecommerce", "commerce", "consumer"],
  },
  {
    kind: "office",
    label: "Office",
    description: "Office tower; the default when nothing else fits.",
    area: "Office",
    keywords: ["office", "büro", "consult", "beratung", "agency", "agentur", "finance", "legal", "service"],
  },
];

export const listPropKinds = (): PropKindInfo[] => PROP_KINDS.map((k) => ({ ...k, keywords: [...k.keywords] }));

/** The scene the web app draws. Always complete: every field resolved. */
export interface SceneSpec {
  area: string;
  props: Array<Required<Pick<SceneProp, "kind" | "near" | "reacts_to">> & { label: string; derived: boolean }>;
  theme: { mode: "auto" | "light" | "dark"; accent: string };
  /** Why each derived prop was chosen, for a client to explain it. */
  why: string[];
}

const words = (s: string) => ` ${foldText(s)}`;
const hits = (text: string, keywords: string[]) => keywords.filter((k) => text.includes(` ${foldText(k)}`)).length;

/** Checks a `scene:` block; returns the parsed value or the problems. */
export function validateScene(input: unknown): { ok: true; scene: Scene } | { ok: false; errors: string[] } {
  const r = SceneSchema.safeParse(input ?? {});
  if (!r.success) return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "scene"}: ${i.message}`) };
  const unknown = (r.data.props ?? []).filter((p) => !PROP_KINDS.some((k) => k.kind === p.kind)).map((p) => p.kind);
  if (unknown.length) return { ok: false, errors: unknown.map((k) => `props: unknown kind "${k}" (known: ${PROP_KINDS.map((x) => x.kind).join(", ")})`) };
  return { ok: true, scene: r.data };
}

export function deriveScene(pack: CompanyPack): SceneSpec {
  const c = pack.company;
  const over = c.scene ?? SceneSchema.parse({});
  const teams = pack.org.teams;
  const why: string[] = [];

  // rule 3: score every kind against the company's own words
  const companyText = words(
    [c.summary, c.identity.mission, ...c.topics.flatMap((t) => [t.id, ...t.keywords]), ...teams.map((t) => `${t.id} ${t.name}`)].join(" "),
  );
  const scored = PROP_KINDS.map((k) => ({ k, score: hits(companyText, k.keywords) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || PROP_KINDS.indexOf(a.k) - PROP_KINDS.indexOf(b.k));

  const teamText = new Map(
    teams.map((t) => {
      const people = pack.people.filter((p) => p.team === t.id);
      return [t.id, words([t.id, t.name, ...people.flatMap((p) => [p.role.title, ...p.subscriptions.topics])].join(" "))];
    }),
  );
  const size = (id: string) => pack.people.filter((p) => p.team === id).length;
  const root = teams.find((t) => !t.parent) ?? teams[0];
  const biggest = [...teams].sort((a, b) => size(b.id) - size(a.id) || (a === root ? 1 : b === root ? -1 : 0))[0];

  // a kind no team matches joins the first prop's team, so an industry's figures stand together
  const nearFor = (k: PropKindInfo, fallback?: string): string => {
    let best: string | undefined, bs = 0;
    for (const t of teams) {
      const s = hits(teamText.get(t.id)!, k.keywords);
      if (s > bs) { bs = s; best = t.id; }
    }
    return best ?? fallback ?? biggest?.id ?? root?.id ?? "";
  };
  const reactsFor = (k: PropKindInfo) =>
    c.topics.filter((t) => hits(words([t.id, ...t.keywords].join(" ")), k.keywords) > 0).map((t) => t.id);

  const props: SceneSpec["props"] = [];
  // rule 6: listed props first, filled in where they leave things out
  for (const p of over.props ?? []) {
    const k = PROP_KINDS.find((x) => x.kind === p.kind);
    if (!k) continue;
    props.push({
      kind: p.kind,
      near: p.near && teams.some((t) => t.id === p.near) ? p.near : nearFor(k, props[0]?.near),
      label: p.label ?? k.label,
      reacts_to: p.reacts_to.length ? p.reacts_to : reactsFor(k),
      derived: false,
    });
  }
  if (over.auto && over.props === undefined) {
    for (const { k, score } of scored.slice(0, over.max_props)) {
      const near = nearFor(k, props[0]?.near);
      props.push({ kind: k.kind, near, label: k.label, reacts_to: reactsFor(k), derived: true });
      why.push(`${k.kind}: ${score} keyword match${score === 1 ? "" : "es"} in the company's topics, teams and summary; beside "${near}"`);
    }
    if (!props.length && over.max_props > 0 && root) {
      props.push({ kind: "office", near: root.id, label: "Office", reacts_to: [], derived: true });
      why.push(`office: nothing matched the vocabulary, so the default stands beside "${root.id}"`);
    }
  }

  const lead = props[0] && PROP_KINDS.find((k) => k.kind === props[0]!.kind);
  return {
    area: over.area ?? (lead ? lead.area : c.name),
    props,
    theme: { mode: over.theme.mode, accent: over.theme.accent },
    why,
  };
}
