import pg from "pg";
import { config } from "../config.js";

// numeric -> JS number (money values are small; 2 decimals)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// int8 (count(*)) -> number
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  idleTimeoutMillis: 30_000,
});

export type Db = pg.Pool | pg.PoolClient;

export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  db: Db = pool,
): Promise<pg.QueryResult<T>> {
  return db.query<T>(text, params as any[]);
}

/**
 * Run fn inside a transaction. Retries on serialization failures and
 * deadlocks (40001 / 40P01), which Postgres can raise under heavy contention.
 */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      if ((err?.code === "40001" || err?.code === "40P01") && attempt < retries) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
