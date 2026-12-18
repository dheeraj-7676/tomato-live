import { buildApp } from "./app.js";
import { config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { ensureAdmin } from "./modules/auth/routes.js";
import { closeQueue } from "./modules/dispatch/queue.js";
import { startWorker } from "./modules/dispatch/worker.js";
import { gateway } from "./modules/tracking/gateway.js";
import { redis } from "./redis.js";

async function main() {
  await migrate((m) => console.log(m));
  await ensureAdmin();

  const app = config.role === "worker" ? null : await buildApp();
  const log = app?.log ?? console;
  const worker = config.role === "api" ? null : startWorker(log);

  if (app) await app.listen({ port: config.port, host: config.host });
  log.info(`Tomato Live started: role=${config.role} port=${config.port} eval_hooks=${config.evalHooksEnabled}`);

  const shutdown = async (sig: string) => {
    log.info(`${sig} received, shutting down`);
    await app?.close().catch(() => {});
    await worker?.close().catch(() => {});
    await gateway.close();
    await closeQueue();
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
