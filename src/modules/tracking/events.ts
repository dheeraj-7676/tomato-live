import type { Db } from "../../db/pool.js";
import { query } from "../../db/pool.js";
import { k, redis } from "../../redis.js";

export const orderChannel = (orderId: string) => k("ch", "order", orderId);
export const riderChannel = (riderId: string) => k("ch", "rider", riderId);

export interface RealtimeEvent {
  type: string;
  [key: string]: unknown;
}

/** Fan out over Redis pub/sub so every API instance's SSE clients receive it. */
export async function publishOrder(orderId: string, ev: RealtimeEvent): Promise<void> {
  await redis.publish(orderChannel(orderId), JSON.stringify({ ...ev, order_id: orderId, at: new Date().toISOString() }));
}

export async function publishRider(riderId: string, ev: RealtimeEvent): Promise<void> {
  await redis.publish(riderChannel(riderId), JSON.stringify({ ...ev, rider_id: riderId, at: new Date().toISOString() }));
}

/** Append to the durable order timeline (used by GET /orders/:id, support bot and delay classifier). */
export async function recordOrderEvent(
  db: Db,
  orderId: string,
  type: string,
  opts: { from?: string | null; to?: string | null; actorId?: string | null; actorRole?: string | null; data?: unknown } = {},
): Promise<void> {
  await query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [orderId, type, opts.from ?? null, opts.to ?? null, opts.actorId ?? null, opts.actorRole ?? null, JSON.stringify(opts.data ?? {})],
    db,
  );
}
