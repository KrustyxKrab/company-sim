// Postgres event store: one table, (world, seq) primary key, append in one
// transaction with an optimistic head check. LISTEN/NOTIFY lets UIs and
// other workers follow a world live.

import pg from "pg";
import type { EventFilter, EventStore } from "./store.ts";
import { ConcurrencyError } from "./store.ts";
import { materialize } from "./memory-store.ts";
import type { NewEvent, SimEvent } from "./types.ts";

const DDL = `
CREATE TABLE IF NOT EXISTS sim_events (
  world       text        NOT NULL,
  seq         bigint      NOT NULL,
  id          text        NOT NULL UNIQUE,
  ts_sim      double precision NOT NULL,
  type        text        NOT NULL,
  source      text        NOT NULL,
  audience    text[]      NOT NULL DEFAULT '{}',
  body        jsonb       NOT NULL,
  PRIMARY KEY (world, seq)
);
CREATE INDEX IF NOT EXISTS sim_events_type ON sim_events (world, type);
CREATE INDEX IF NOT EXISTS sim_events_audience ON sim_events USING gin (audience);
`;

export class PostgresEventStore implements EventStore {
  private pool: pg.Pool;
  private ready: Promise<void>;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
    this.ready = this.pool.query(DDL).then(() => undefined);
  }

  async append(world: string, events: NewEvent[], opts?: { expectedHead?: number }): Promise<SimEvent[]> {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialise writers per world.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [world]);
      const { rows } = await client.query<{ head: string }>(
        "SELECT COALESCE(MAX(seq) + 1, 0) AS head FROM sim_events WHERE world = $1",
        [world],
      );
      const head = Number(rows[0]?.head ?? 0);
      if (opts?.expectedHead !== undefined && opts.expectedHead !== head) {
        throw new ConcurrencyError(opts.expectedHead, head);
      }
      const out = events.map((e, i) => materialize(world, head + i, e));
      for (const e of out) {
        await client.query(
          "INSERT INTO sim_events (world, seq, id, ts_sim, type, source, audience, body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [world, e.seq, e.id, e.ts_sim, e.type, e.source, e.audience, JSON.stringify(e)],
        );
      }
      await client.query("SELECT pg_notify('sim_events', $1)", [`${world}:${head + out.length}`]);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async read(world: string, f?: EventFilter): Promise<SimEvent[]> {
    await this.ready;
    const where = ["world = $1"];
    const args: unknown[] = [world];
    if (f?.fromSeq !== undefined) where.push(`seq >= $${args.push(f.fromSeq)}`);
    if (f?.toSeq !== undefined) where.push(`seq <= $${args.push(f.toSeq)}`);
    if (f?.types?.length) where.push(`type = ANY($${args.push(f.types)})`);
    if (f?.agent) {
      const i = args.push(f.agent);
      where.push(`(source = 'agent:' || $${i} OR $${i} = ANY(audience))`);
    }
    const limit = f?.limit ? `LIMIT ${Math.floor(f.limit)}` : "";
    const { rows } = await this.pool.query<{ body: SimEvent }>(
      `SELECT body FROM sim_events WHERE ${where.join(" AND ")} ORDER BY seq ${limit}`,
      args,
    );
    return rows.map((r) => r.body);
  }

  async head(world: string): Promise<number> {
    await this.ready;
    const { rows } = await this.pool.query<{ head: string }>(
      "SELECT COALESCE(MAX(seq) + 1, 0) AS head FROM sim_events WHERE world = $1",
      [world],
    );
    return Number(rows[0]?.head ?? 0);
  }

  async listWorlds(): Promise<string[]> {
    await this.ready;
    const { rows } = await this.pool.query<{ world: string }>("SELECT DISTINCT world FROM sim_events");
    return rows.map((r) => r.world);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
