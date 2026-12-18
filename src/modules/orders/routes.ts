import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { query } from "../../db/pool.js";
import { requireAuth } from "../../lib/auth.js";
import { openSse } from "../../lib/sse.js";
import { idParam, parse } from "../../lib/validate.js";
import { getFix } from "../riders/locationStore.js";
import { gateway } from "../tracking/gateway.js";
import { orderChannel } from "../tracking/events.js";
import { createOrder, etaFor, loadViewableOrder, serializeOrder, transitionOrder } from "./service.js";
import { ORDER_STATUSES } from "./stateMachine.js";

async function orderView(o: Awaited<ReturnType<typeof loadViewableOrder>>) {
  const { eta, fix } = await etaFor(o);
  return serializeOrder(o, {
    eta,
    rider_location: fix ? { lat: fix.lat, lng: fix.lng, updated_at: new Date(fix.ts).toISOString(), speed_kmh: fix.speed_kmh } : null,
  });
}

export default async function orderRoutes(app: FastifyInstance) {
  app.post("/api/orders", { preHandler: requireAuth("customer", "admin") }, async (req, reply) => {
    const key = req.headers["idempotency-key"];
    const { order, replayed } = await createOrder(req.user!, req.body, Array.isArray(key) ? key[0] : key);
    reply.code(201).header("Idempotent-Replayed", String(replayed));
    return serializeOrder(order, { idempotent_replay: replayed });
  });

  app.get("/api/orders", { preHandler: requireAuth() }, async (req) => {
    const q = parse(
      z.object({ status: z.enum(ORDER_STATUSES).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
      req.query,
    );
    const u = req.user!;
    const col = { customer: "o.customer_id", restaurant: "o.restaurant_id", rider: "o.rider_id", admin: null }[u.role];
    const where: string[] = [];
    const params: unknown[] = [];
    if (col) {
      params.push(u.id);
      where.push(`${col} = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      where.push(`o.status = $${params.length}`);
    }
    params.push(q.limit);
    const r = await query(
      `SELECT o.*, r.name AS restaurant_name, r.avg_prep_sec FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY o.placed_at DESC LIMIT $${params.length}`,
      params,
    );
    return { orders: r.rows.map((o) => serializeOrder(o)) };
  });

  app.get("/api/orders/:id", { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParam, req.params);
    return orderView(await loadViewableOrder(id, req.user!));
  });

  app.get("/api/orders/:id/events", { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParam, req.params);
    await loadViewableOrder(id, req.user!);
    const r = await query(
      "SELECT id, type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id",
      [id],
    );
    return { events: r.rows };
  });

  app.post("/api/orders/:id/status", { preHandler: requireAuth() }, async (req) => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ status: z.string().min(1), reason: z.string().max(300).optional() }), req.body);
    const { order, changed } = await transitionOrder(id, b.status, req.user!, b.reason);
    return { ...(await orderView(order)), changed };
  });

  /**
   * Live tracking over SSE. Auth: Authorization: Bearer <token> or ?token=<token>.
   * Events: snapshot (on connect), status, rider_assigned, dispatch, location (with eta), payment.
   */
  app.get("/api/orders/:id/track", { preHandler: requireAuth(), config: { rateLimit: false } }, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const o = await loadViewableOrder(id, req.user!);
    const sse = openSse(req, reply);
    // subscribe BEFORE sending the snapshot so no event can fall in between
    const unsubscribe = await gateway.subscribe(orderChannel(id), (msg) => {
      try {
        const ev = JSON.parse(msg);
        sse.send(ev.type ?? "message", ev);
      } catch {
        /* ignore */
      }
    });
    sse.onClose(unsubscribe);
    const view = await orderView(o);
    sse.send("snapshot", { type: "snapshot", order_id: id, status: view.status, rider_id: view.rider_id, rider_location: view.rider_location, eta: view.eta, order: view });
    if (o.rider_id && !(await getFix(o.rider_id))) sse.send("notice", { type: "notice", message: "waiting for rider location" });
  });
}
