import { query } from "../../db/pool.js";
import type { LatLng } from "../../lib/geo.js";
import { k, redis } from "../../redis.js";
import { countOnlineNear } from "../riders/locationStore.js";

const ZONE_KM = 3;

/**
 * Surge = local demand / local supply around a point:
 *   demand = READY orders still waiting for a rider within ~3 km
 *   supply = online riders within 3 km
 * Clamped to [1.0, 3.0]. Cached per ~1 km grid cell for 5 s.
 *
 * Used by dispatch to (a) widen the search radius, (b) prefer batching onto
 * partly-loaded riders, and (c) tag offers with a rider incentive multiplier.
 */
export async function surgeAt(p: LatLng): Promise<{ multiplier: number; demand: number; supply: number }> {
  const cell = `${p.lat.toFixed(2)},${p.lng.toFixed(2)}`;
  const ck = k("surge", cell);
  const cached = await redis.get(ck);
  if (cached) return JSON.parse(cached);

  const dLat = ZONE_KM / 111.32;
  const dLng = ZONE_KM / (111.32 * Math.cos((p.lat * Math.PI) / 180));
  const d = await query<{ n: number }>(
    `SELECT count(*) AS n FROM orders
      WHERE status = 'READY' AND rider_id IS NULL
        AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
    [p.lat - dLat, p.lat + dLat, p.lng - dLng, p.lng + dLng],
  );
  const demand = d.rows[0].n;
  const supply = await countOnlineNear(p, ZONE_KM);
  const raw = demand / Math.max(1, supply);
  const multiplier = Math.round(Math.min(3, Math.max(1, raw)) * 10) / 10;
  const out = { multiplier, demand, supply };
  await redis.set(ck, JSON.stringify(out), "EX", 5);
  return out;
}
