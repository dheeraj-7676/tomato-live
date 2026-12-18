import { k, redis } from "../../redis.js";

/**
 * Compact per-order tracking snapshot kept in Redis so that a rider's
 * location ping can fan out ETA updates without touching Postgres.
 */
export interface TrackingSnapshot {
  status: string;
  rider_id: string | null;
  customer_id: string;
  pickup: { lat: number; lng: number };
  drop: { lat: number; lng: number };
  accepted_at: string | null;
  prep_sec: number;
}

const KEY = (orderId: string) => k("order", orderId, "trk");

export async function setTracking(orderId: string, s: TrackingSnapshot): Promise<void> {
  await redis.set(KEY(orderId), JSON.stringify(s), "EX", 24 * 3600);
}

export async function getTracking(orderId: string): Promise<TrackingSnapshot | null> {
  const v = await redis.get(KEY(orderId));
  return v ? (JSON.parse(v) as TrackingSnapshot) : null;
}
