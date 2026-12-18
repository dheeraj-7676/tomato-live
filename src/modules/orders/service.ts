import crypto from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { config } from "../../config.js";
import { pool, query, tx } from "../../db/pool.js";
import type { AuthUser } from "../../lib/auth.js";
import { AppError, badRequest, forbidden, notFound } from "../../lib/errors.js";
import { randomNear, roadM, travelSec } from "../../lib/geo.js";
import { parse } from "../../lib/validate.js";
import { enqueueDispatch } from "../dispatch/queue.js";
import { activeOrders, addActiveOrder, getFix, removeActiveOrder } from "../riders/locationStore.js";
import { setTracking } from "../tracking/cache.js";
import { computeEta } from "../tracking/eta.js";
import { publishOrder, publishRider, recordOrderEvent } from "../tracking/events.js";
import { checkTransition, isStatus, type OrderStatus } from "./stateMachine.js";

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: string;
  items: { name: string; quantity: number; unit_price: number }[];
  subtotal: number;
  total: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  notes: string | null;
  cancel_reason: string | null;
  batch_id: string | null;
  surge_multiplier: number;
  dispatch_attempts: number;
  promised_at: Date;
  placed_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  updated_at: Date;
  restaurant_name?: string;
  avg_prep_sec?: number;
}

const ORDER_SELECT = `SELECT o.*, r.name AS restaurant_name, r.avg_prep_sec
                        FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

export async function getOrderRow(id: string, db: pg.Pool | pg.PoolClient = pool, lock = false): Promise<OrderRow | null> {
  const sql = lock
    ? `SELECT o.*, (SELECT name FROM restaurants WHERE id = o.restaurant_id) AS restaurant_name,
              (SELECT avg_prep_sec FROM restaurants WHERE id = o.restaurant_id) AS avg_prep_sec
         FROM orders o WHERE o.id = $1 FOR UPDATE`
    : `${ORDER_SELECT} WHERE o.id = $1`;
  const r = await query<OrderRow>(sql, [id], db);
  return r.rows[0] ?? null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Public order JSON. Always includes id, status and total. */
export function serializeOrder<E extends Record<string, unknown>>(o: OrderRow, extra: E = {} as E) {
  const base = {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    subtotal: Number(o.subtotal),
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    restaurant_name: o.restaurant_name,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    notes: o.notes,
    cancel_reason: o.cancel_reason,
    batch_id: o.batch_id,
    surge_multiplier: Number(o.surge_multiplier),
    promised_at: iso(o.promised_at),
    timestamps: {
      placed_at: iso(o.placed_at),
      paid_at: iso(o.paid_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    },
    created_at: iso(o.placed_at),
    updated_at: iso(o.updated_at),
  };
  return { ...base, ...extra };
}

export function trackingSnapshot(o: OrderRow) {
  return {
    status: o.status,
    rider_id: o.rider_id,
    customer_id: o.customer_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    accepted_at: iso(o.accepted_at),
    prep_sec: o.avg_prep_sec ?? config.defaultPrepSec,
  };
}

/** Current ETA for an order (reads the rider's live fix from Redis). */
export async function etaFor(o: OrderRow) {
  const fix = o.rider_id ? await getFix(o.rider_id) : null;
  const eta = computeEta(
    {
      status: o.status,
      rider_id: o.rider_id,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      drop: { lat: o.drop_lat, lng: o.drop_lng },
      accepted_at: o.accepted_at,
      prep_sec: o.avg_prep_sec,
    },
    fix,
  );
  return { eta, fix };
}

// ---------------------------------------------------------------- access

export async function canView(user: AuthUser, o: OrderRow): Promise<boolean> {
  switch (user.role) {
    case "admin":
      return true;
    case "customer":
      return o.customer_id === user.id;
    case "restaurant":
      return o.restaurant_id === user.id;
    case "rider": {
      if (o.rider_id === user.id) return true;
      const r = await query("SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 LIMIT 1", [o.id, user.id]);
      return r.rowCount! > 0;
    }
  }
}

export async function loadViewableOrder(id: string, user: AuthUser): Promise<OrderRow> {
  const o = await getOrderRow(id);
  if (!o) throw notFound("Order");
  if (!(await canView(user, o))) throw notFound("Order"); // don't leak existence
  return o;
}

// ---------------------------------------------------------------- create

const num = z.coerce.number();
const createSchema = z.object({
  restaurant_id: z.string().uuid({ message: "restaurant_id must be a UUID" }),
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        quantity: z.coerce.number().int().min(1).max(100),
        unit_price: num.min(0).max(100_000),
      }),
    )
    .min(1, "at least one item is required")
    .max(100),
  delivery_location: z.object({ lat: num.min(-85).max(85), lng: num.min(-180).max(180) }).optional(),
  notes: z.string().max(500).optional(),
  customer_id: z.string().uuid().optional(),
});
export type CreateOrderInput = z.infer<typeof createSchema>;

/** Deterministic "menu" price for items sent without a price (simulated menu lookup). */
function menuPrice(name: string): number {
  const h = crypto.createHash("sha1").update(name).digest();
  return 100 + (h[0] % 31) * 10; // 100..400
}

/** Accepts common field aliases so clients aren't rejected for naming, then validates strictly. */
export function normalizeCreateBody(body: any): CreateOrderInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Body must be a JSON object");
  const rawItems = Array.isArray(body.items) ? body.items : [];
  let items = rawItems.map((i: any) => {
    if (!i || typeof i !== "object") return i;
    const name = String(i.name ?? i.item_name ?? i.title ?? i.item_id ?? i.id ?? "item");
    const price = i.unit_price ?? i.price ?? i.amount;
    return { name, quantity: i.quantity ?? i.qty ?? 1, unit_price: price ?? menuPrice(name) };
  });
  const givenTotal = body.total ?? body.amount;
  if (!items.length && givenTotal !== undefined) items = [{ name: "Order", quantity: 1, unit_price: givenTotal }];

  let loc = body.delivery_location ?? body.dropoff ?? body.delivery ?? body.drop_location ?? body.drop ?? body.address ?? body.location;
  if (!loc && body.delivery_lat !== undefined) loc = { lat: body.delivery_lat, lng: body.delivery_lng };
  if (!loc && body.drop_lat !== undefined) loc = { lat: body.drop_lat, lng: body.drop_lng };
  if (loc && typeof loc === "object") loc = { lat: loc.lat ?? loc.latitude, lng: loc.lng ?? loc.lon ?? loc.longitude };

  return parse(createSchema, {
    restaurant_id: body.restaurant_id ?? body.restaurantId,
    items,
    delivery_location: loc,
    notes: body.notes,
    customer_id: body.customer_id,
  });
}

class IdempotentReplay extends Error {
  constructor(public orderId: string, public sameRequest: boolean) {
    super("replay");
  }
}

export async function createOrder(
  user: AuthUser,
  body: unknown,
  idemKey: string | undefined,
): Promise<{ order: OrderRow; replayed: boolean }> {
  if (!idemKey || !idemKey.trim()) {
    throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required");
  }
  if (idemKey.length > 255) throw badRequest("Idempotency-Key must be at most 255 characters");
  if (user.role !== "customer" && user.role !== "admin") throw forbidden("Only customers can place orders");

  const input = normalizeCreateBody(body);
  const customerId = user.role === "admin" ? input.customer_id : user.id;
  if (!customerId) throw badRequest("customer_id is required when an admin places an order");
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");

  // Fast path: key already used.
  const existing = await query("SELECT order_id, request_hash FROM idempotency_keys WHERE user_id = $1 AND key = $2", [user.id, idemKey]);
  if (existing.rowCount) return replay(existing.rows[0].order_id, existing.rows[0].request_hash === requestHash);

  const rest = await query("SELECT id, lat, lng, avg_prep_sec FROM restaurants WHERE id = $1", [input.restaurant_id]);
  if (!rest.rowCount) throw notFound("Restaurant");
  const r = rest.rows[0];
  const cust = await query("SELECT lat, lng FROM users WHERE id = $1 AND role = 'customer'", [customerId]);
  if (!cust.rowCount) throw notFound("Customer");

  const drop =
    input.delivery_location ??
    (cust.rows[0].lat != null ? { lat: cust.rows[0].lat, lng: cust.rows[0].lng } : randomNear({ lat: r.lat, lng: r.lng }, 3000));
  const subtotal = Math.round(input.items.reduce((s, i) => s + i.quantity * i.unit_price, 0) * 100) / 100;
  const total = subtotal;
  const promisedSec = r.avg_prep_sec + 300 + config.handoffSec + travelSec(roadM({ lat: r.lat, lng: r.lng }, drop)) + 300;
  const orderId = crypto.randomUUID();

  try {
    await tx(async (c) => {
      await query(
        `INSERT INTO orders (id, customer_id, restaurant_id, items, subtotal, total, pickup_lat, pickup_lng, drop_lat, drop_lng, notes, promised_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12))`,
        [orderId, customerId, r.id, JSON.stringify(input.items), subtotal, total, r.lat, r.lng, drop.lat, drop.lng, input.notes ?? null, Math.round(promisedSec)],
        c,
      );
      // Concurrent requests with the same key block here on the PK until the first commits, then conflict.
      const ins = await query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash, order_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING order_id`,
        [user.id, idemKey, requestHash, orderId],
        c,
      );
      if (!ins.rowCount) {
        const ex = await query("SELECT order_id, request_hash FROM idempotency_keys WHERE user_id = $1 AND key = $2", [user.id, idemKey], c);
        throw new IdempotentReplay(ex.rows[0].order_id, ex.rows[0].request_hash === requestHash);
      }
      await recordOrderEvent(c, orderId, "ORDER_PLACED", { to: "PLACED", actorId: user.id, actorRole: user.role, data: { total } });
    });
  } catch (e) {
    if (e instanceof IdempotentReplay) return replay(e.orderId, e.sameRequest);
    throw e;
  }
  const order = (await getOrderRow(orderId))!;
  await setTracking(order.id, trackingSnapshot(order));
  return { order, replayed: false };
}

async function replay(orderId: string, sameRequest: boolean) {
  if (!sameRequest) {
    throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request body", {
      order_id: orderId,
    });
  }
  return { order: (await getOrderRow(orderId))!, replayed: true };
}

// ---------------------------------------------------------------- transitions

export interface Actor {
  id: string | null;
  role: AuthUser["role"];
}

/**
 * Apply a status transition to an order row that the caller has already
 * locked (SELECT ... FOR UPDATE) inside transaction `c`. Returns the updated
 * row. Rider capacity is released here on DELIVERED / CANCELLED.
 */
export async function transitionInTx(
  c: pg.PoolClient,
  o: OrderRow,
  to: OrderStatus,
  actor: Actor,
  reason?: string,
): Promise<OrderRow> {
  const chk = checkTransition(o.status, to, actor.role, { paid: o.payment_status === "PAID", hasRider: !!o.rider_id });
  if (!chk.ok) throw new AppError(chk.status!, chk.code!, chk.message!, { from: o.status, to });

  const tsCol: Record<string, string> = {
    ACCEPTED: "accepted_at",
    READY: "ready_at",
    PICKED_UP: "picked_up_at",
    DELIVERED: "delivered_at",
    CANCELLED: "cancelled_at",
  };
  const extra =
    to === "CANCELLED"
      ? `, cancel_reason = $3, payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END`
      : "";
  const params: unknown[] = [o.id, to];
  if (to === "CANCELLED") params.push(reason ?? `cancelled by ${actor.role}`);
  await query(`UPDATE orders SET status = $2, ${tsCol[to]} = now(), updated_at = now() ${extra} WHERE id = $1`, params, c);

  if ((to === "DELIVERED" || to === "CANCELLED") && o.rider_id) {
    await query("UPDATE riders SET active_load = active_load - 1 WHERE id = $1 AND active_load > 0", [o.rider_id], c);
  }
  if (to === "CANCELLED") {
    await query("UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'", [o.id], c);
  }
  await recordOrderEvent(c, o.id, "STATUS_CHANGED", { from: o.status, to, actorId: actor.id, actorRole: actor.role, data: reason ? { reason } : {} });
  return (await getOrderRow(o.id, c))!;
}

/** Side effects after commit: realtime events, tracking cache, dispatch triggers. */
export async function afterTransition(o: OrderRow, from: OrderStatus): Promise<void> {
  await setTracking(o.id, trackingSnapshot(o));
  const { eta } = await etaFor(o);
  await publishOrder(o.id, { type: "status", status: o.status, from, rider_id: o.rider_id, eta });
  if (o.status === "READY" && !o.rider_id) await enqueueDispatch(o.id);
  if ((o.status === "DELIVERED" || o.status === "CANCELLED") && o.rider_id) {
    await removeActiveOrder(o.rider_id, o.id);
    await publishRider(o.rider_id, { type: "order_closed", order_id: o.id, status: o.status });
  }
}

export async function transitionOrder(orderId: string, toRaw: unknown, user: AuthUser, reason?: string) {
  const to = typeof toRaw === "string" ? toRaw.trim().toUpperCase() : toRaw;
  if (!isStatus(to)) {
    throw badRequest("status must be one of PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED", [{ path: "status", message: "invalid enum value" }]);
  }
  let from: OrderStatus = "PLACED";
  let changed = true;
  const order = await tx(async (c) => {
    const o = await getOrderRow(orderId, c, true);
    if (!o || !(await canView(user, o))) throw notFound("Order");
    // ownership: restaurant must own it, rider must be the assigned one, customer must own it
    if (user.role === "restaurant" && o.restaurant_id !== user.id) throw forbidden();
    if (user.role === "rider" && o.rider_id !== user.id) throw forbidden("Only the assigned rider can update this order");
    if (user.role === "customer" && o.customer_id !== user.id) throw forbidden();
    from = o.status;
    if (o.status === to) {
      // Idempotent retry of the same transition (e.g. ACCEPTED after payment auto-accept).
      changed = false;
      return o;
    }
    return transitionInTx(c, o, to, { id: user.id, role: user.role }, reason);
  });
  if (changed) await afterTransition(order, from);
  return { order, changed };
}

/** Riders' active orders: used by location fan-out. */
export async function riderActiveOrderIds(riderId: string) {
  return activeOrders(riderId);
}

export async function markAssigned(o: OrderRow) {
  await addActiveOrder(o.rider_id!, o.id);
  await setTracking(o.id, trackingSnapshot(o));
}
