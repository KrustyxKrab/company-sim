// Local, zero-setup durable store: one append-only JSONL file per world.
// Single-writer per world (the kernel); readers may tail the file.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SimEventSchema, type SimEvent } from "./types.ts";
import { MemoryEventStore } from "./memory-store.ts";
import type { NewEvent } from "./types.ts";

export class JsonlEventStore extends MemoryEventStore {
  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
  }

  private file(world: string): string {
    return path.join(this.dir, `${world}.events.jsonl`);
  }

  private load(world: string): void {
    if (this.streams.has(world)) return;
    const f = this.file(world);
    const events: SimEvent[] = [];
    if (existsSync(f)) {
      const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
      for (const [i, line] of lines.entries()) {
        const parsed = SimEventSchema.safeParse(JSON.parse(line));
        if (!parsed.success) throw new Error(`corrupt event at ${f}:${i + 1}: ${parsed.error.message}`);
        events.push(parsed.data as SimEvent);
      }
    }
    this.streams.set(world, events);
  }

  override async append(world: string, events: NewEvent[], opts?: { expectedHead?: number }): Promise<SimEvent[]> {
    this.load(world);
    const out = await super.append(world, events, opts);
    appendFileSync(this.file(world), out.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return out;
  }

  override async read(world: string, filter?: Parameters<MemoryEventStore["read"]>[1]): Promise<SimEvent[]> {
    this.load(world);
    return super.read(world, filter);
  }

  override async head(world: string): Promise<number> {
    this.load(world);
    return super.head(world);
  }

  override async listWorlds(): Promise<string[]> {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".events.jsonl"))
      .map((f) => f.replace(/\.events\.jsonl$/, ""));
  }
}
