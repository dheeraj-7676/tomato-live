import { config } from "../../config.js";
import { pool, query, tx } from "../../db/pool.js";
import { AppError, notFound } from "../../lib/errors.js";
import { haversineM } from "../../lib/geo.js";
import { etaFor, getOrderRow, markAssigned, type OrderRow } from "../orders/service.js";
import { nearbyOnline } from "../riders/locationStore.js";
import { publishOrder, publishRider, recordOrderEvent } from "../tracking/events.js";
import { enqueueDispatch, enqueueOfferTimeout } from "./queue.js";
import { surgeAt } from "./surge.js";

/**
 * DISPATCH — how double assignment is impossible
 * ------------------------------------------------
 * 1. One live offer per order: partial UNIQUE index offers(order_id) WHERE status='PENDING',
 *    and offers are created inside a txn holding the order row lock (SELECT ... FOR UPDATE).
 * 2. Offers never exceed capacity: the offer txn also locks the rider row and counts
 *    active_load + pending offers < capacity before inserting.
 * 3. Accept is one txn: lock order -> lock offer -> conditional UPDATEs:
 *      offer   PENDING and not expired          (else OFFER_EXPIRED / OFFER_NOT_PENDING)
 *      order   status READY AND rider_id IS NULL (else ORDER_ALREADY_ASSIGNED)
 *      rider   active_load < capacity            (else RIDER_AT_CAPACITY)
 *    plus CHECK (active_load <= capacity) and UNIQUE accepted-offer-per-order as a backstop.
 * Lock order is always order -> offer -> rider, so concurrent txns cannot deadlock.
 */

const RETRY_WINDOW_SEC = 120; // a rider who declined/expired is skipped for this long

export type DispatchOutcome =
  | { result: "offered"; offer_id: string; rider_id: string; distance_m: number; is_batch: boolean }
  | { result: "skipped"; reason: string }
  | { result: "no_rider"; radius_km: number };

interface Candidate {
  id: string;
  distance_m: number;
  capacity: number;
  active_load: number;
  pending: number;
  batchable: boolean;
  score: number;
}

export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  const order = await getOrderRow(orderId);
  if (!order) return { result: "skipped", reason: "not_found" };
  if (order.status !== "READY") return { result: "skipped", reason: `status_${order.status}` };
  if (order.rider_id) return { result: "skipped", reason: "already_assigned" };

  const live = await query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()", [orderId]);
  if (live.rowCount) return { result: "skipped", reason: "offer_pending" };

  const recent = await query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - make_interval(secs => $2)`,
    [orderId, RETRY_WINDOW_SEC],
  );
  const tried = new Set(recent.rows.map((r) => r.rider_id));
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const surge = await surgeAt(pickup);
  const radii = surge.multiplier >= 1.5 ? [...config.dispatchRadiiKm, Math.max(...config.dispatchRadiiKm) * 1.5] : config.dispatchRadiiKm;

  await query("UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, surge_multiplier = $2 WHERE id = $1", [orderId, surge.multiplier]);

  for (const radius of radii) {
    const near = (await nearbyOnline(pickup, radius, 60)).filter((n) => !tried.has(n.id));
    if (!near.length) continue;
    const candidates = await rankCandidates(order, near, surge.multiplier);
    for (const c of candidates) {
      const offer = await createOffer(order, c, surge.multiplier);
      if (offer) {
        return { result: "offered", offer_id: offer.id, rider_id: c.id, distance_m: c.distance_m, is_batch: c.batchable };
      }
    }
  }
  return { result: "no_rider", radius_km: radii[radii.length - 1] };
}

/**
 * Nearest-first, with two adjustments:
 *  - batching (bonus): a rider already carrying a not-yet-picked-up order whose pickup is
 *    within BATCH_PICKUP_KM and whose drop is within BATCH_DROP_KM of this one is preferred,
 *    so two orders on one route go to one rider;
 *  - free riders are preferred over busy non-batchable ones; under surge that penalty shrinks
 *    so spare capacity gets used.
 */
async function rankCandidates(order: OrderRow, near: { id: string; distance_m: number }[], surge: number): Promise<Candidate[]> {
  const ids = near.map((n) => n.id);
  const rows = await query<{ id: string; capacity: number; active_load: number; pending: number }>(
    `SELECT r.id, r.capacity, r.active_load,
            (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) AS pending
       FROM riders r WHERE r.id = ANY($1::uuid[])`,
    [ids],
  );
  const byId = new Map(rows.rows.map((r) => [r.id, r]));
  const busyIds = rows.rows.filter((r) => r.active_load > 0).map((r) => r.id);
  const batchableIds = new Set<string>();
  if (config.batchingEnabled && busyIds.length) {
    const active = await query<OrderRow>(
      `SELECT id, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
        WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`,
      [busyIds],
    );
    for (const a of active.rows) {
      const pk = haversineM({ lat: a.pickup_lat, lng: a.pickup_lng }, { lat: order.pickup_lat, lng: order.pickup_lng });
      const dr = haversineM({ lat: a.drop_lat, lng: a.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng });
      if (pk <= config.batchPickupKm * 1000 && dr <= config.batchDropKm * 1000) batchableIds.add(a.rider_id!);
    }
  }
  const busyPenaltyKm = surge >= 1.5 ? 0.5 : 2;
  const out: Candidate[] = [];
  for (const n of near) {
    const r = byId.get(n.id);
    if (!r) continue;
    if (r.active_load + r.pending >= r.capacity) continue; // no spare capacity
    const km = n.distance_m / 1000;
    const batchable = batchableIds.has(n.id);
    const score = batchable ? km - 2 : km + busyPenaltyKm * r.active_load;
    out.push({ id: n.id, distance_m: n.distance_m, capacity: r.capacity, active_load: r.active_load, pending: r.pending, batchable, score });
  }
  return out.sort((a, b) => a.score - b.score);
}

/** Create an offer atomically. Returns null if the order or rider is no longer eligible. */
async function createOffer(order: OrderRow, c: Candidate, surge: number): Promise<{ id: string; expires_at: Date } | null> {
  const offer = await tx(async (db) => {
    const o = await query(`SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`, [order.id], db);
    if (!o.rowCount || o.rows[0].status !== "READY" || o.rows[0].rider_id) return null;
    const live = await query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id], db);
    if (live.rowCount) return null;
    const r = await query(`SELECT capacity, active_load FROM riders WHERE id = $1 FOR UPDATE`, [c.id], db);
    if (!r.rowCount) return null;
    const p = await query<{ n: number }>(
      `SELECT count(*) AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()`,
      [c.id],
      db,
    );
    if (r.rows[0].active_load + p.rows[0].n >= r.rows[0].capacity) return null;
    const ins = await query<{ id: string; expires_at: Date }>(
      `INSERT INTO offers (order_id, rider_id, distance_m, is_batch, surge, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6)) RETURNING id, expires_at`,
      [order.id, c.id, c.distance_m, c.batchable, surge, config.offerTtlSec],
      db,
    );
    await recordOrderEvent(db, order.id, "OFFER_CREATED", {
      data: { offer_id: ins.rows[0].id, rider_id: c.id, distance_m: c.distance_m, is_batch: c.batchable, surge },
    });
    return ins.rows[0];
  });
  if (!offer) return null;
  await enqueueOfferTimeout(offer.id, config.offerTtlSec * 1000 + 250);
  await publishRider(c.id, {
    type: "offer",
    offer_id: offer.id,
    order_id: order.id,
    expires_at: new Date(offer.expires_at).toISOString(),
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.drop_lat, lng: order.drop_lng },
    distance_m: c.distance_m,
    is_batch: c.batchable,
    surge,
  });
  await publishOrder(order.id, { type: "dispatch", state: "offered", distance_m: c.distance_m });
  return offer;
}

type AcceptResult =
  | { ok: true; order: OrderRow; idempotent: boolean }
  | { ok: false; err: AppError; redispatch?: string };

/** Rider accepts an offer. Safe under any number of concurrent calls. */
export async function acceptOffer(riderId: string, offerId: string) {
  const pre = await query<{ order_id: string; rider_id: string }>("SELECT order_id, rider_id FROM offers WHERE id = $1", [offerId]);
  if (!pre.rowCount || pre.rows[0].rider_id !== riderId) throw notFound("Offer");
  const orderId = pre.rows[0].order_id;

  const res: AcceptResult = await tx(async (db) => {
    // lock order first (same order as createOffer) -> offer -> rider
    const o = await getOrderRow(orderId, db, true);
    if (!o) return { ok: false, err: notFound("Order") };
    const f = await query("SELECT *, expires_at <= now() AS expired FROM offers WHERE id = $1 FOR UPDATE", [offerId], db);
    const offer = f.rows[0];

    if (offer.status === "ACCEPTED") return { ok: true, order: o, idempotent: true }; // retry of the same accept
    if (offer.status === "EXPIRED" || (offer.status === "PENDING" && offer.expired)) {
      if (offer.status === "PENDING") {
        await query("UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1", [offerId], db);
      }
      return {
        ok: false,
        redispatch: orderId,
        err: new AppError(409, "OFFER_EXPIRED", `Offer expired after ${config.offerTtlSec}s and moved to another rider`, {
          expired_at: new Date(offer.expires_at).toISOString(),
        }),
      };
    }
    if (offer.status !== "PENDING") {
      return { ok: false, err: new AppError(409, "OFFER_NOT_PENDING", `Offer is ${offer.status}`) };
    }
    if (o.status !== "READY" || o.rider_id) {
      await query("UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1", [offerId], db);
      return { ok: false, err: new AppError(409, "ORDER_ALREADY_ASSIGNED", "Order is no longer available") };
    }
    const cap = await query(
      "UPDATE riders SET active_load = active_load + 1 WHERE id = $1 AND active_load < capacity RETURNING active_load, capacity",
      [riderId],
      db,
    );
    if (!cap.rowCount) {
      await query("UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1", [offerId], db);
      return { ok: false, redispatch: orderId, err: new AppError(409, "RIDER_AT_CAPACITY", "Rider is already carrying the maximum number of orders") };
    }
    const upd = await query(
      "UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL",
      [orderId, riderId],
      db,
    );
    if (!upd.rowCount) throw new AppError(409, "ORDER_ALREADY_ASSIGNED", "Order is no longer available"); // rolls back capacity
    await query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId], db);

    // Batching: link with the rider's other not-yet-picked-up order(s) from a nearby pickup.
    if (offer.is_batch) {
      const other = await query<{ id: string; batch_id: string | null }>(
        "SELECT id, batch_id FROM orders WHERE rider_id = $1 AND status = 'READY' AND id <> $2 ORDER BY assigned_at LIMIT 1",
        [riderId, orderId],
        db,
      );
      if (other.rowCount) {
        const batchId = other.rows[0].batch_id ?? other.rows[0].id;
        await query("UPDATE orders SET batch_id = $1 WHERE id = ANY($2::uuid[])", [batchId, [orderId, other.rows[0].id]], db);
      }
    }
    await recordOrderEvent(db, orderId, "RIDER_ASSIGNED", { actorId: riderId, actorRole: "rider", data: { offer_id: offerId, rider_id: riderId } });
    return { ok: true, order: (await getOrderRow(orderId, db))!, idempotent: false };
  });

  if (!res.ok) {
    if (res.redispatch) await enqueueDispatch(res.redispatch);
    throw res.err;
  }
  if (!res.idempotent) {
    await markAssigned(res.order);
    const { eta } = await etaFor(res.order);
    await publishOrder(orderId, { type: "rider_assigned", status: res.order.status, rider_id: riderId, batch_id: res.order.batch_id, eta });
  }
  return res;
}

export async function rejectOffer(riderId: string, offerId: string) {
  const r = await query<{ order_id: string }>(
    "UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id",
    [offerId, riderId],
  );
  if (!r.rowCount) {
    const ex = await query("SELECT status, rider_id FROM offers WHERE id = $1", [offerId]);
    if (!ex.rowCount || ex.rows[0].rider_id !== riderId) throw notFound("Offer");
    throw new AppError(409, "OFFER_NOT_PENDING", `Offer is ${ex.rows[0].status}`);
  }
  await recordOrderEvent(pool, r.rows[0].order_id, "OFFER_REJECTED", { actorId: riderId, actorRole: "rider", data: { offer_id: offerId } }).catch(() => {});
  await enqueueDispatch(r.rows[0].order_id);
  return { offer_id: offerId, status: "REJECTED" };
}

/** Called by the delayed offer-timeout job. */
export async function expireOffer(offerId: string): Promise<boolean> {
  const r = await query<{ order_id: string; rider_id: string }>(
    "UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING' AND expires_at <= now() RETURNING order_id, rider_id",
    [offerId],
  );
  if (!r.rowCount) return false;
  await afterExpiry(r.rows);
  return true;
}

/** Safety net for lost timeout jobs: expire every overdue offer. */
export async function expireOverdueOffers(): Promise<number> {
  const r = await query<{ order_id: string; rider_id: string }>(
    "UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE status = 'PENDING' AND expires_at <= now() RETURNING order_id, rider_id",
  );
  if (r.rowCount) await afterExpiry(r.rows);
  return r.rowCount ?? 0;
}

/** Riders that went offline lose their pending offers immediately. */
export async function expireOffersOfRiders(riderIds: string[]): Promise<number> {
  if (!riderIds.length) return 0;
  await query("UPDATE riders SET status = 'OFFLINE' WHERE id = ANY($1::uuid[])", [riderIds]);
  const r = await query<{ order_id: string; rider_id: string }>(
    "UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE status = 'PENDING' AND rider_id = ANY($1::uuid[]) RETURNING order_id, rider_id",
    [riderIds],
  );
  if (r.rowCount) await afterExpiry(r.rows);
  return r.rowCount ?? 0;
}

async function afterExpiry(rows: { order_id: string; rider_id: string }[]) {
  for (const row of rows) {
    await publishRider(row.rider_id, { type: "offer_expired", order_id: row.order_id });
    await enqueueDispatch(row.order_id);
  }
}

/** Re-enqueue every READY order without a rider or live offer (e.g. after riders free up). */
export async function sweepAwaitingOrders(limit = 1000): Promise<number> {
  const r = await query<{ id: string }>(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT $1`,
    [limit],
  );
  for (const row of r.rows) await enqueueDispatch(row.id);
  return r.rowCount ?? 0;
}

export async function listOffers(riderId: string) {
  const r = await query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.created_at, f.distance_m, f.is_batch, f.surge,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total, r.name AS restaurant_name
       FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.id = o.restaurant_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return r.rows.map((x) => ({
    offer_id: x.offer_id,
    order_id: x.order_id,
    expires_at: new Date(x.expires_at).toISOString(),
    expires_in_seconds: Math.max(0, Math.round((new Date(x.expires_at).getTime() - Date.now()) / 1000)),
    distance_m: x.distance_m,
    is_batch: x.is_batch,
    surge_multiplier: Number(x.surge),
    restaurant_name: x.restaurant_name,
    pickup: { lat: x.pickup_lat, lng: x.pickup_lng },
    dropoff: { lat: x.drop_lat, lng: x.drop_lng },
    order_total: Number(x.total),
  }));
}
