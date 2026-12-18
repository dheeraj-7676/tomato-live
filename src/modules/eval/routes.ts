import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { tx } from "../../db/pool.js";
import { signToken } from "../../lib/auth.js";
import { AppError } from "../../lib/errors.js";
import { randomNear } from "../../lib/geo.js";
import { parse } from "../../lib/validate.js";
import { recordPing } from "../riders/locationStore.js";

const schema = z.object({
  riders: z.coerce.number().int().min(0).max(2000).default(0),
  restaurants: z.coerce.number().int().min(0).max(2000).default(0),
  customers: z.coerce.number().int().min(0).max(5000).default(0),
  near: z.object({ lat: z.coerce.number().min(-85).max(85), lng: z.coerce.number().min(-180).max(180) }).optional(),
  rider_capacity: z.coerce.number().int().min(1).max(10).default(2),
});

/**
 * Test hook used by the automated evaluation. Enabled only when
 * EVAL_HOOKS_ENABLED=true. Creates actors in bulk with long-lived JWTs.
 * Riders get an initial location near `near` so they are immediately
 * dispatchable (they still go offline after 60 s without pings).
 */
export default async function evalRoutes(app: FastifyInstance) {
  app.post("/api/eval/actors", { config: { rateLimit: false } }, async (req, reply) => {
    if (!config.evalHooksEnabled) throw new AppError(404, "ROUTE_NOT_FOUND", "Eval hooks are disabled (set EVAL_HOOKS_ENABLED=true)");
    const b = parse(schema, req.body);
    const near = b.near ?? config.defaultCity;
    const stamp = Date.now().toString(36);

    const restaurants = Array.from({ length: b.restaurants }, (_, i) => ({ name: `Eval Restaurant ${stamp}-${i + 1}`, ...randomNear(near, 2000) }));
    const customers = Array.from({ length: b.customers }, (_, i) => ({ name: `Eval Customer ${stamp}-${i + 1}`, ...randomNear(near, 4000) }));
    const riders = Array.from({ length: b.riders }, (_, i) => ({ name: `Eval Rider ${stamp}-${i + 1}`, ...randomNear(near, 3000) }));

    const ids = await tx(async (c) => {
      const ins = async (role: string, rows: { name: string; lat: number; lng: number }[]) => {
        if (!rows.length) return [] as string[];
        const r = await c.query<{ id: string }>(
          `INSERT INTO users (role, name, lat, lng)
           SELECT $1, n, la, ln FROM unnest($2::text[], $3::float8[], $4::float8[]) AS t(n, la, ln) RETURNING id`,
          [role, rows.map((x) => x.name), rows.map((x) => x.lat), rows.map((x) => x.lng)],
        );
        return r.rows.map((x) => x.id);
      };
      const restIds = await ins("restaurant", restaurants);
      const custIds = await ins("customer", customers);
      const riderIds = await ins("rider", riders);
      if (restIds.length) {
        await c.query(
          `INSERT INTO restaurants (id, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])`,
          [restIds, restaurants.map((x) => x.name), restaurants.map((x) => x.lat), restaurants.map((x) => x.lng)],
        );
      }
      if (riderIds.length) {
        await c.query(
          `INSERT INTO riders (id, name, capacity, status, last_lat, last_lng, last_seen_at)
           SELECT id, n, $3, 'ONLINE', la, ln, now() FROM unnest($1::uuid[], $2::text[], $4::float8[], $5::float8[]) AS t(id, n, la, ln)`,
          [riderIds, riders.map((x) => x.name), b.rider_capacity, riders.map((x) => x.lat), riders.map((x) => x.lng)],
        );
      }
      return { restIds, custIds, riderIds };
    });
    await Promise.all(ids.riderIds.map((id, i) => recordPing(id, { lat: riders[i].lat, lng: riders[i].lng })));

    const ttl = "30d";
    reply.code(201);
    return {
      riders: ids.riderIds.map((id, i) => ({
        id,
        token: signToken({ id, role: "rider" }, ttl),
        capacity: b.rider_capacity,
        location: { lat: riders[i].lat, lng: riders[i].lng },
      })),
      restaurants: ids.restIds.map((id, i) => ({
        id,
        token: signToken({ id, role: "restaurant" }, ttl),
        location: { lat: restaurants[i].lat, lng: restaurants[i].lng },
      })),
      customers: ids.custIds.map((id, i) => ({
        id,
        token: signToken({ id, role: "customer" }, ttl),
        location: { lat: customers[i].lat, lng: customers[i].lng },
      })),
    };
  });
}
