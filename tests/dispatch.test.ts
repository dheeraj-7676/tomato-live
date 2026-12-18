import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { integrityReport } from "../src/modules/admin/routes.js";
import { acceptOffer, dispatchOrder, expireOverdueOffers } from "../src/modules/dispatch/dispatcher.js";
import { nearbyOnline, recordPing, sweepOffline } from "../src/modules/riders/locationStore.js";
import { k, redis } from "../src/redis.js";
import { actors, call, readyOrder, setupApp, teardown } from "./helpers.js";

let app: FastifyInstance;
beforeAll(async () => {
  app = await setupApp();
});
afterAll(() => teardown(app));

/** Pending offers for one order. */
const pendingFor = async (orderId: string) =>
  (await pool.query("SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId])).rows as { id: string; rider_id: string }[];

/** Each rider gets a far-away location so only the riders we position count. */
async function isolate(riderIds: string[], lat: number, lng: number) {
  await Promise.all(riderIds.map((id) => recordPing(id, { lat, lng })));
}

describe("dispatch under concurrency", () => {
  it("50 parallel dispatches of one order create exactly one offer", async () => {
    const A = await actors(app, { riders: 5, restaurants: 1, customers: 1, near: { lat: 10, lng: 70 } });
    const o = await readyOrder(app, A.customers[0].token, A.restaurants[0]);
    const results = await Promise.all(Array.from({ length: 50 }, () => dispatchOrder(o.id)));
    expect(results.filter((r) => r.result === "offered")).toHaveLength(1);
    expect(await pendingFor(o.id)).toHaveLength(1);
  });

  it("the database refuses a second live offer for the same order", async () => {
    const A = await actors(app, { riders: 2, restaurants: 1, customers: 1, near: { lat: 11, lng: 70 } });
    const o = await readyOrder(app, A.customers[0].token, A.restaurants[0]);
    await dispatchOrder(o.id);
    const [p] = await pendingFor(o.id);
    const other = A.riders.find((r) => r.id !== p.rider_id)!;
    await expect(
      pool.query("INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')", [o.id, other.id]),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("after an offer expires and moves on, only the new rider can win the order", async () => {
    const A = await actors(app, { riders: 2, restaurants: 1, customers: 1, near: { lat: 12, lng: 70 } });
    const o = await readyOrder(app, A.customers[0].token, A.restaurants[0]);
    await dispatchOrder(o.id);
    const [p] = await pendingFor(o.id);
    // forge a competing offer for the second rider by retiring the first and creating another
    const other = A.riders.find((r) => r.id !== p.rider_id)!;
    await pool.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [p.id]);
    const ins = await pool.query("INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1,$2, now() + interval '30 s') RETURNING id", [o.id, other.id]);
    const results = await Promise.allSettled([
      acceptOffer(p.rider_id, p.id),
      acceptOffer(other.id, ins.rows[0].id),
      acceptOffer(other.id, ins.rows[0].id),
    ]);
    const winners = results.filter((r) => r.status === "fulfilled");
    expect(winners.length).toBeGreaterThanOrEqual(1);
    const row = (await pool.query("SELECT rider_id FROM orders WHERE id = $1", [o.id])).rows[0];
    expect(row.rider_id).toBe(other.id);
    const accepted = await pool.query("SELECT count(*) FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'", [o.id]);
    expect(accepted.rows[0].count).toBe(1);
  });

  it("a rider at capacity cannot accept more, even with offers accepted in parallel", async () => {
    const A = await actors(app, { riders: 1, restaurants: 1, customers: 3, rider_capacity: 1, near: { lat: 13, lng: 70 } });
    const rider = A.riders[0];
    const orders = [];
    for (const c of A.customers) orders.push(await readyOrder(app, c.token, A.restaurants[0]));
    // bypass the dispatcher's own capacity check: hand the rider 3 live offers directly
    const offers = [];
    for (const o of orders) {
      offers.push(
        (await pool.query("INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1,$2, now() + interval '30 s') RETURNING id", [o.id, rider.id])).rows[0].id,
      );
    }
    const res = await Promise.allSettled(offers.map((id) => acceptOffer(rider.id, id)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = res.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected.every((r) => r.reason.code === "RIDER_AT_CAPACITY")).toBe(true);
    const load = (await pool.query("SELECT active_load FROM riders WHERE id = $1", [rider.id])).rows[0].active_load;
    expect(load).toBe(1);
  });

  it("accepting after the 30 s window fails with OFFER_EXPIRED and the order moves on", async () => {
    const A = await actors(app, { riders: 2, restaurants: 1, customers: 1, near: { lat: 14, lng: 70 } });
    const o = await readyOrder(app, A.customers[0].token, A.restaurants[0]);
    await dispatchOrder(o.id);
    const [p] = await pendingFor(o.id);
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [p.id]);
    await expect(acceptOffer(p.rider_id, p.id)).rejects.toMatchObject({ code: "OFFER_EXPIRED", statusCode: 409 });
    const out = await dispatchOrder(o.id);
    expect(out.result).toBe("offered");
    if (out.result === "offered") expect(out.rider_id).not.toBe(p.rider_id);
    // the expired rider's endpoint says the same over HTTP
    const r = A.riders.find((x) => x.id === p.rider_id)!;
    const http = await call(app, "POST", `/api/riders/${r.id}/offers/${p.id}/accept`, r.token);
    expect(http.status).toBe(409);
    expect(http.body.error.code).toBe("OFFER_EXPIRED");
  });

  it("overdue offers are swept even if the timeout job is lost", async () => {
    const A = await actors(app, { riders: 1, restaurants: 1, customers: 1, near: { lat: 15, lng: 70 } });
    const o = await readyOrder(app, A.customers[0].token, A.restaurants[0]);
    await dispatchOrder(o.id);
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE order_id = $1", [o.id]);
    expect(await expireOverdueOffers()).toBeGreaterThanOrEqual(1);
    expect(await pendingFor(o.id)).toHaveLength(0);
  });

  it("stress: 40 orders, 10 riders (cap 2), parallel dispatch and greedy parallel accepts -> zero violations", async () => {
    const near = { lat: 30, lng: 75 };
    const A = await actors(app, { riders: 10, restaurants: 4, customers: 40, near });
    const orders = await Promise.all(A.customers.map((c, i) => readyOrder(app, c.token, A.restaurants[i % 4])));
    const tokenOf = new Map(A.riders.map((r) => [r.id, r]));
    for (let round = 0; round < 6; round++) {
      await Promise.all(orders.flatMap((o) => [dispatchOrder(o.id), dispatchOrder(o.id)]));
      // every rider accepts every offer they see, twice, all at once
      const offers = (await pool.query("SELECT id, rider_id FROM offers WHERE status = 'PENDING'")).rows;
      await Promise.allSettled(
        offers.flatMap((f) => [1, 2].map(() => call(app, "POST", `/api/riders/${f.rider_id}/offers/${f.id}/accept`, tokenOf.get(f.rider_id)?.token))),
      );
    }
    const assigned = (await pool.query("SELECT rider_id, count(*) AS n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL GROUP BY rider_id", [orders.map((o) => o.id)])).rows;
    expect(assigned.reduce((s, r) => s + r.n, 0)).toBe(20); // 10 riders x capacity 2
    expect(assigned.every((r) => r.n <= 2)).toBe(true);
    const integrity = await integrityReport();
    expect(integrity.ok).toBe(true);
  });
});

describe("rider locations", () => {
  it("finds nearest riders and drops riders silent for 60 s", async () => {
    const A = await actors(app, { riders: 3, near: { lat: 20.0, lng: 80.0 } });
    await isolate([A.riders[0].id], 20.0, 80.0);
    await isolate([A.riders[1].id], 20.01, 80.0);
    await isolate([A.riders[2].id], 20.05, 80.0);
    const near = await nearbyOnline({ lat: 20.0, lng: 80.0 }, 3);
    expect(near.map((n) => n.id)).toEqual([A.riders[0].id, A.riders[1].id]);
    // make rider 0 silent for 61 s
    await redis.zadd(k("riders", "lastseen"), Date.now() - 61_000, A.riders[0].id);
    expect((await nearbyOnline({ lat: 20.0, lng: 80.0 }, 3)).map((n) => n.id)).toEqual([A.riders[1].id]);
    const swept = await sweepOffline();
    expect(swept).toContain(A.riders[0].id);
    // a new ping brings them back
    const ping = await call(app, "POST", `/api/riders/${A.riders[0].id}/location`, A.riders[0].token, { lat: 20.0, lng: 80.0 });
    expect(ping.status).toBe(202);
    expect(ping.body.came_online).toBe(true);
  });
});
