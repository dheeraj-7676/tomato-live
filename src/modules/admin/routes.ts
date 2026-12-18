import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { query } from "../../db/pool.js";
import { requireAuth } from "../../lib/auth.js";
import { parse } from "../../lib/validate.js";
import { dispatchQueue } from "../dispatch/queue.js";
import { surgeAt } from "../dispatch/surge.js";
import { onlineCount, onlineRiders } from "../riders/locationStore.js";
import { classifyDelay, DELAY_REASONS, type DelayClassification } from "../support/delays.js";
import { gateway } from "../tracking/gateway.js";

export async function integrityReport() {
  const [doubleAccepted, riderMismatch, overCapacity, loadDrift, multiPending] = await Promise.all([
    query<{ n: number }>(`SELECT count(*) AS n FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x`),
    query<{ n: number }>(`SELECT count(*) AS n FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id AND o.status <> 'CANCELLED'`),
    query<{ n: number }>(`SELECT count(*) AS n FROM riders r WHERE (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')) > r.capacity`),
    query<{ n: number }>(`SELECT count(*) AS n FROM riders r WHERE r.active_load <> (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP'))`),
    query<{ n: number }>(`SELECT count(*) AS n FROM (SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) x`),
  ]);
  const report = {
    orders_with_multiple_accepted_offers: doubleAccepted.rows[0].n,
    orders_rider_mismatch: riderMismatch.rows[0].n,
    riders_over_capacity: overCapacity.rows[0].n,
    riders_load_counter_drift: loadDrift.rows[0].n,
    orders_with_multiple_pending_offers: multiPending.rows[0].n,
  };
  return { ok: Object.values(report).every((v) => v === 0), ...report };
}

export default async function adminRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireAuth("admin") };

  app.get("/api/admin/stats", admin, async () => {
    const [orders, offers, riders] = await Promise.all([
      query("SELECT status, count(*) AS n FROM orders GROUP BY status"),
      query("SELECT status, count(*) AS n FROM offers GROUP BY status"),
      query("SELECT count(*) AS total, sum(active_load) AS load, sum(capacity) AS capacity FROM riders"),
    ]);
    const counts = await dispatchQueue().getJobCounts("waiting", "active", "delayed", "failed");
    return {
      orders_by_status: Object.fromEntries(orders.rows.map((r) => [r.status, r.n])),
      offers_by_status: Object.fromEntries(offers.rows.map((r) => [r.status, r.n])),
      riders: { total: riders.rows[0].total, online: await onlineCount(), active_load: Number(riders.rows[0].load ?? 0), capacity: Number(riders.rows[0].capacity ?? 0) },
      dispatch_queue: counts,
      realtime: gateway.stats(),
    };
  });

  /** Online riders (from the Redis location store) with load, for the ops map. */
  app.get("/api/admin/riders", admin, async () => {
    const fixes = await onlineRiders();
    const db = fixes.length
      ? (await query("SELECT id, name, capacity, active_load FROM riders WHERE id = ANY($1::uuid[])", [fixes.map((f) => f.id)])).rows
      : [];
    const byId = new Map(db.map((r) => [r.id, r]));
    return {
      riders: fixes.map((f) => ({
        id: f.id,
        name: byId.get(f.id)?.name ?? null,
        capacity: byId.get(f.id)?.capacity ?? null,
        active_load: byId.get(f.id)?.active_load ?? null,
        lat: f.lat,
        lng: f.lng,
        speed_kmh: f.speed_kmh,
        last_ping_age_sec: Math.round((Date.now() - f.ts) / 1000),
      })),
    };
  });

  /** Invariant checks: all zeros means no double assignment and no over-capacity rider. */
  app.get("/api/admin/integrity", admin, async () => integrityReport());

  app.get("/api/admin/surge", admin, async (req) => {
    const q = parse(z.object({ lat: z.coerce.number(), lng: z.coerce.number() }), req.query);
    return surgeAt(q);
  });

  /** Ops view: late / at-risk orders, each classified, plus counts per reason. */
  app.get("/api/admin/delays", admin, async (req) => {
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), include_on_time: z.coerce.boolean().default(false) }), req.query);
    const r = await query(
      `SELECT o.*, r.name AS restaurant_name, r.avg_prep_sec FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
        WHERE o.status NOT IN ('DELIVERED','CANCELLED') OR (o.status = 'DELIVERED' AND o.delivered_at > now() - interval '2 hours' AND o.delivered_at > o.promised_at)
        ORDER BY o.placed_at LIMIT $1`,
      [q.limit],
    );
    const items: DelayClassification[] = [];
    for (const o of r.rows) items.push(await classifyDelay(o));
    const shown = q.include_on_time ? items : items.filter((i) => i.primary_reason !== "ON_TIME");
    const byReason: Record<string, number> = {};
    for (const i of shown) byReason[i.primary_reason] = (byReason[i.primary_reason] ?? 0) + 1;
    return { reasons: DELAY_REASONS, summary: byReason, orders: shown };
  });
}
