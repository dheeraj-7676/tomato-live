import { Worker, type Job } from "bullmq";
import type { FastifyBaseLogger } from "fastify";
import { config } from "../../config.js";
import { bullConnection, withRedisLock } from "../../redis.js";
import { flushDirty, sweepOffline } from "../riders/locationStore.js";
import { dispatchOrder, expireOffer, expireOffersOfRiders, expireOverdueOffers, sweepAwaitingOrders } from "./dispatcher.js";
import { BULL_PREFIX, QUEUE_NAME } from "./queue.js";

/**
 * The async dispatch worker. Runs in its own process (PROCESS_ROLE=worker) or
 * alongside the API (PROCESS_ROLE=all). Any number of workers can run: all
 * correctness comes from Postgres transactions, not from single-threading.
 */
export function startWorker(log: FastifyBaseLogger | Console) {
  const worker = new Worker(
    QUEUE_NAME,
    async (job: Job) => {
      if (job.name === "dispatch-order") {
        const out = await dispatchOrder(job.data.orderId);
        if (out.result !== "skipped") (log as any).debug?.({ orderId: job.data.orderId, out }, "dispatch");
        return out;
      }
      if (job.name === "offer-timeout") return { expired: await expireOffer(job.data.offerId) };
      return null;
    },
    { connection: bullConnection(), prefix: BULL_PREFIX, concurrency: config.dispatchConcurrency },
  );
  worker.on("failed", (job, err) => log.error({ job: job?.name, data: job?.data, err: err.message }, "dispatch job failed"));

  // Periodic sweepers, each guarded by a Redis lock so only one instance runs a tick.
  const timers: NodeJS.Timeout[] = [];
  const every = (name: string, ms: number, fn: () => Promise<void>) => {
    let running = false;
    timers.push(
      setInterval(async () => {
        if (running) return;
        running = true;
        try {
          await withRedisLock(name, ms * 3, fn);
        } catch (e: any) {
          log.error({ sweeper: name, err: e.message }, "sweeper failed");
        } finally {
          running = false;
        }
      }, ms),
    );
  };

  every("offers-and-backlog", config.dispatchSweepMs, async () => {
    await expireOverdueOffers();
    await sweepAwaitingOrders();
  });
  every("rider-offline", 5000, async () => {
    const ids = await sweepOffline();
    if (ids.length) {
      await expireOffersOfRiders(ids);
      log.info({ count: ids.length }, "riders marked offline (silent > %ss)", config.riderOfflineSec);
    }
  });
  every("location-flush", 5000, async () => {
    await flushDirty();
  });

  return {
    async close() {
      timers.forEach(clearInterval);
      await worker.close();
    },
  };
}
