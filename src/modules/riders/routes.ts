import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { requireAuth } from "../../lib/auth.js";
import { forbidden, notFound } from "../../lib/errors.js";
import { openSse } from "../../lib/sse.js";
import { parse, uuid } from "../../lib/validate.js";
import { acceptOffer, listOffers, rejectOffer } from "../dispatch/dispatcher.js";
import { etaFor, getOrderRow, serializeOrder, trackingSnapshot } from "../orders/service.js";
import { getTracking, setTracking } from "../tracking/cache.js";
import { computeEta } from "../tracking/eta.js";
import { publishOrder, riderChannel } from "../tracking/events.js";
import { gateway } from "../tracking/gateway.js";
import { activeOrders, getFix, isOnline, recordPing } from "./locationStore.js";

const riderParam = z.object({ id: uuid });
const offerParam = z.object({ id: uuid, offerId: uuid });

/** Only the rider themself (or an admin) may act on /riders/:id/* */
function assertSelf(req: FastifyRequest, riderId: string) {
  const u = req.user!;
  if (u.role === "admin") return;
  if (u.role !== "rider" || u.id !== riderId) throw forbidden("You can only act as yourself");
}

const pingSchema = z.object({
  lat: z.coerce.number().min(-85).max(85),
  lng: z.coerce.number().min(-180).max(180),
  speed_kmh: z.coerce.number().min(0).max(150).optional(),
  heading: z.coerce.number().min(0).max(360).optional(),
});

/** Push a live location + fresh ETA to every order this rider is carrying. */
async function fanOutLocation(riderId: string, fix: { lat: number; lng: number; speed_kmh: number | null; ts: number }) {
  const orderIds = await activeOrders(riderId);
  await Promise.all(
    orderIds.map(async (orderId) => {
      let snap = await getTracking(orderId);
      if (!snap) {
        const o = await getOrderRow(orderId);
        if (!o) return;
        snap = trackingSnapshot(o);
        await setTracking(orderId, snap);
      }
      if (snap.rider_id !== riderId) return;
      const eta = computeEta({ status: snap.status, rider_id: riderId, pickup: snap.pickup, drop: snap.drop, accepted_at: snap.accepted_at, prep_sec: snap.prep_sec }, fix);
      await publishOrder(orderId, {
        type: "location",
        status: snap.status,
        rider_id: riderId,
        lat: fix.lat,
        lng: fix.lng,
        speed_kmh: fix.speed_kmh,
        eta,
      });
    }),
  );
}

export default async function riderRoutes(app: FastifyInstance) {
  app.post(
    "/api/riders/:id/location",
    {
      preHandler: requireAuth("rider", "admin"),
      config: { rateLimit: { max: config.locationRateLimitMax, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const { id } = parse(riderParam, req.params);
      assertSelf(req, id);
      const b: any = req.body ?? {};
      const p = parse(pingSchema, {
        lat: b.lat ?? b.latitude,
        lng: b.lng ?? b.lon ?? b.longitude,
        speed_kmh: b.speed_kmh ?? b.speed,
        heading: b.heading ?? b.bearing,
      });
      const { fix, cameOnline } = await recordPing(id, p);
      if (cameOnline) await query("UPDATE riders SET status = 'ONLINE', last_seen_at = now() WHERE id = $1", [id]);
      fanOutLocation(id, fix).catch((e) => req.log.warn({ err: e.message }, "location fan-out failed"));
      reply.code(202);
      return { accepted: true, rider_id: id, online: true, came_online: cameOnline, at: new Date(fix.ts).toISOString() };
    },
  );

  app.get("/api/riders/:id/offers", { preHandler: requireAuth("rider", "admin") }, async (req) => {
    const { id } = parse(riderParam, req.params);
    assertSelf(req, id);
    return { offers: await listOffers(id) };
  });

  app.post("/api/riders/:id/offers/:offerId/accept", { preHandler: requireAuth("rider", "admin") }, async (req) => {
    const { id, offerId } = parse(offerParam, req.params);
    assertSelf(req, id);
    const res = await acceptOffer(id, offerId);
    return {
      offer_id: offerId,
      order_id: res.order.id,
      status: "ACCEPTED",
      idempotent_replay: res.idempotent,
      order: serializeOrder(res.order),
    };
  });

  app.post("/api/riders/:id/offers/:offerId/reject", { preHandler: requireAuth("rider", "admin") }, async (req) => {
    const { id, offerId } = parse(offerParam, req.params);
    assertSelf(req, id);
    return rejectOffer(id, offerId);
  });

  app.get("/api/riders/:id", { preHandler: requireAuth("rider", "admin") }, async (req) => {
    const { id } = parse(riderParam, req.params);
    assertSelf(req, id);
    const r = await query("SELECT id, name, capacity, active_load, status, last_seen_at FROM riders WHERE id = $1", [id]);
    if (!r.rowCount) throw notFound("Rider");
    const orders = await query(
      "SELECT o.*, rs.name AS restaurant_name, rs.avg_prep_sec FROM orders o JOIN restaurants rs ON rs.id = o.restaurant_id WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP') ORDER BY o.assigned_at",
      [id],
    );
    const fix = await getFix(id);
    return {
      ...r.rows[0],
      online: await isOnline(id),
      location: fix ? { lat: fix.lat, lng: fix.lng, updated_at: new Date(fix.ts).toISOString(), speed_kmh: fix.speed_kmh } : null,
      active_orders: await Promise.all(orders.rows.map(async (o) => serializeOrder(o, { eta: (await etaFor(o)).eta }))),
    };
  });

  /** Rider-side live stream: new offers, expiries, closed orders. */
  app.get("/api/riders/:id/stream", { preHandler: requireAuth("rider", "admin"), config: { rateLimit: false } }, async (req, reply) => {
    const { id } = parse(riderParam, req.params);
    assertSelf(req, id);
    const sse = openSse(req, reply);
    const unsub = await gateway.subscribe(riderChannel(id), (m) => {
      try {
        const ev = JSON.parse(m);
        sse.send(ev.type ?? "message", ev);
      } catch {
        /* ignore */
      }
    });
    sse.onClose(unsub);
    sse.send("snapshot", { type: "snapshot", offers: await listOffers(id) });
  });
}
