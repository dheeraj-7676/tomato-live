import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool } from "../src/db/pool.js";
import { ensureAdmin } from "../src/modules/auth/routes.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { gateway } from "../src/modules/tracking/gateway.js";
import { redis } from "../src/redis.js";

export const NEAR = { lat: 12.9716, lng: 77.5946 };
export const SECRET = "whsec_aiopen_r2_test";

export async function setupApp(): Promise<FastifyInstance> {
  await migrate(() => {});
  await ensureAdmin();
  const app = await buildApp({ logger: false });
  await app.ready();
  return app;
}

export async function teardown(app?: FastifyInstance) {
  await app?.close();
  await gateway.close();
  await closeQueue();
  await redis.quit();
  await pool.end();
}

export async function call(app: FastifyInstance, method: string, url: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as any,
    url,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    payload: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  let json: any;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, body: json, headers: res.headers };
}

export async function actors(app: FastifyInstance, n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number; near?: { lat: number; lng: number } }) {
  const r = await call(app, "POST", "/api/eval/actors", null, { riders: 0, restaurants: 0, customers: 0, near: NEAR, ...n });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body as {
    riders: { id: string; token: string; capacity: number; location: { lat: number; lng: number } }[];
    restaurants: { id: string; token: string; location: { lat: number; lng: number } }[];
    customers: { id: string; token: string }[];
  };
}

export function signed(body: object, t = Math.floor(Date.now() / 1000), secret = SECRET) {
  const raw = JSON.stringify(body);
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return { raw, header: `t=${t},v1=${v1}` };
}

export async function placeOrder(app: FastifyInstance, customerToken: string, restaurantId: string, price = 200) {
  const r = await call(app, "POST", "/api/orders", customerToken, { restaurant_id: restaurantId, items: [{ name: "Thali", quantity: 1, unit_price: price }] }, { "idempotency-key": crypto.randomUUID() });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body;
}

export async function pay(app: FastifyInstance, orderId: string, amount: number) {
  const s = signed({ id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id: orderId, amount } });
  return call(app, "POST", "/api/payments/webhook", null, s.raw, { "x-signature": s.header });
}

/** Place + pay (auto-accept) + mark READY, without dispatching (no worker in tests). */
export async function readyOrder(app: FastifyInstance, customerToken: string, restaurant: { id: string; token: string }) {
  const o = await placeOrder(app, customerToken, restaurant.id);
  const p = await pay(app, o.id, o.total);
  if (p.status !== 200) throw new Error(JSON.stringify(p.body));
  const r = await call(app, "POST", `/api/orders/${o.id}/status`, restaurant.token, { status: "READY" });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body;
}
