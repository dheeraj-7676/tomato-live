import { Queue } from "bullmq";
import { config } from "../../config.js";
import { bullConnection } from "../../redis.js";

/**
 * The dispatch queue. HTTP handlers only ENQUEUE; the worker process does the
 * matching. Two job kinds:
 *   dispatch-order  {orderId}  -> find nearest rider, create an offer
 *   offer-timeout   {offerId}  -> delayed OFFER_TTL; expire offer + redispatch
 * jobIds dedupe: one queued dispatch per order, one timeout per offer.
 */
export const QUEUE_NAME = "dispatch";
export const BULL_PREFIX = `${config.redisPrefix}-bull`;

let queue: Queue | null = null;
export function dispatchQueue(): Queue {
  if (!queue) {
    queue = new Queue(QUEUE_NAME, {
      connection: bullConnection(),
      prefix: BULL_PREFIX,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000, attempts: 3, backoff: { type: "fixed", delay: 500 } },
    });
  }
  return queue;
}

export async function enqueueDispatch(orderId: string, delayMs = 0): Promise<void> {
  await dispatchQueue().add("dispatch-order", { orderId }, { jobId: `d-${orderId}`, delay: delayMs });
}

export async function enqueueOfferTimeout(offerId: string, delayMs: number): Promise<void> {
  await dispatchQueue().add("offer-timeout", { offerId }, { jobId: `t-${offerId}`, delay: delayMs, attempts: 5 });
}

export async function closeQueue() {
  if (queue) await queue.close();
  queue = null;
}
