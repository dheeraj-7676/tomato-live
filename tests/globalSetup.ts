import { Redis } from "ioredis";
import pg from "pg";

/** Fresh schema + empty Redis namespace before the suite. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/tomato_test";
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, "/postgres") });
  await admin.connect();
  const db = url.split("/").pop()!;
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();

  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await c.end();

  const r = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
  const keys = await r.keys("tomato_test*");
  if (keys.length) await r.del(...keys);
  await r.quit();
}
