import type { CompanyPack, Person } from "./schema.ts";

/** Org graph helpers used by the rule filter and the social score. */
export class OrgGraph {
  private byId: Map<string, Person>;

  constructor(private readonly pack: CompanyPack) {
    this.byId = new Map(pack.people.map((p) => [p.id, p]));
  }

  person(id: string): Person | undefined {
    return this.byId.get(id);
  }

  get people(): Person[] {
    return this.pack.people;
  }

  manager(id: string): string | null {
    return this.byId.get(id)?.reports_to ?? null;
  }

  reports(id: string): string[] {
    return this.pack.people.filter((p) => p.reports_to === id).map((p) => p.id);
  }

  sameTeam(a: string, b: string): boolean {
    const pa = this.byId.get(a);
    const pb = this.byId.get(b);
    return !!pa && !!pb && pa.team === pb.team;
  }

  /** Number of reporting levels below the top (0 = top of the company). */
  depth(id: string): number {
    let d = 0;
    let cur = this.manager(id);
    while (cur && d < 50) {
      d++;
      cur = this.manager(cur);
    }
    return d;
  }

  /** Authority in 0..1: higher for people closer to the top. */
  authority(id: string): number {
    const maxDepth = Math.max(1, ...this.pack.people.map((p) => this.depth(p.id)));
    return 1 - this.depth(id) / (maxDepth + 1);
  }

  /** Resolve a free-text name/title/id to a person id (used for tool arguments). */
  resolve(ref: string): string | null {
    const r = ref.trim().toLowerCase();
    if (this.byId.has(r)) return r;
    const hit = this.pack.people.find(
      (p) => p.name.toLowerCase() === r || p.role.title.toLowerCase() === r || p.name.toLowerCase().split(" ")[0] === r,
    );
    return hit?.id ?? null;
  }
}
