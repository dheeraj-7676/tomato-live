import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { actors, call, pay, placeOrder, setupApp, signed, teardown } from "./helpers.js";

let app: FastifyInstance;
let A: Awaited<ReturnType<typeof actors>>;

beforeAll(async () => {
  app = await setupApp();
  A = await actors(app, { riders: 2, restaurants: 2, customers: 2 });
});
afterAll(() => teardown(app));

describe("auth, validation and error format", () => {
  it("rejects missing / bad tokens with the standard error shape", async () => {
    const r = await call(app, "GET", "/api/orders/00000000-0000-4000-8000-000000000000");
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({ code: "UNAUTHORIZED" });
    expect(r.body.error.request_id).toBeTruthy();
    expect((await call(app, "GET", "/api/auth/me", "not-a-jwt")).status).toBe(401);
  });
  it("enforces roles", async () => {
    const r = await call(app, "POST", "/api/orders", A.riders[0].token, {}, { "idempotency-key": "k" });
    expect(r.status).toBe(403);
    const r2 = await call(app, "GET", `/api/riders/${A.riders[1].id}/offers`, A.riders[0].token);
    expect(r2.status).toBe(403);
  });
  it("validates input", async () => {
    const r = await call(app, "POST", "/api/orders", A.customers[0].token, { restaurant_id: "nope", items: [] }, { "idempotency-key": "v1" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_ERROR");
    expect(r.body.error.details.length).toBeGreaterThan(0);
    const bad = await call(app, "POST", "/api/orders", A.customers[0].token, "{not json", { "idempotency-key": "v2" });
    expect(bad.status).toBe(400);
    const loc = await call(app, "POST", `/api/riders/${A.riders[0].id}/location`, A.riders[0].token, { lat: 999, lng: 0 });
    expect(loc.status).toBe(400);
  });
  it("registers and logs in", async () => {
    const email = `c${Date.now()}@x.io`;
    const reg = await call(app, "POST", "/api/auth/register", null, { role: "customer", name: "C", email, password: "secret1" });
    expect(reg.status).toBe(201);
    const login = await call(app, "POST", "/api/auth/login", null, { email, password: "secret1" });
    expect(login.status).toBe(200);
    expect((await call(app, "POST", "/api/auth/login", null, { email, password: "wrong" })).status).toBe(401);
  });
  it("serves OpenAPI docs", async () => {
    expect((await call(app, "GET", "/openapi.json")).body.paths["/api/orders"]).toBeTruthy();
    expect((await app.inject({ method: "GET", url: "/docs/" })).statusCode).toBe(200);
  });
});

describe("idempotent order creation", () => {
  it("returns the same order for the same key and refuses key reuse with another body", async () => {
    const key = crypto.randomUUID();
    const body = { restaurant_id: A.restaurants[0].id, items: [{ name: "Dosa", qty: 2, price: 80 }] };
    const a = await call(app, "POST", "/api/orders", A.customers[0].token, body, { "idempotency-key": key });
    const b = await call(app, "POST", "/api/orders", A.customers[0].token, body, { "idempotency-key": key });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ status: "PLACED", total: 160 });
    expect(b.body.id).toBe(a.body.id);
    expect(b.headers["idempotent-replayed"]).toBe("true");
    const c = await call(app, "POST", "/api/orders", A.customers[0].token, { ...body, items: [{ name: "Idli", price: 50 }] }, { "idempotency-key": key });
    expect(c.status).toBe(422);
  });

  it("creates exactly one order under 20 concurrent duplicates", async () => {
    const key = crypto.randomUUID();
    const body = { restaurant_id: A.restaurants[0].id, items: [{ name: "Vada", quantity: 1, unit_price: 40 }] };
    const res = await Promise.all(Array.from({ length: 20 }, () => call(app, "POST", "/api/orders", A.customers[1].token, body, { "idempotency-key": key })));
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    const n = await pool.query("SELECT count(*) FROM idempotency_keys WHERE key = $1", [key]);
    expect(n.rows[0].count).toBe(1);
  });

  it("requires the Idempotency-Key header", async () => {
    const r = await call(app, "POST", "/api/orders", A.customers[0].token, { restaurant_id: A.restaurants[0].id, items: [{ name: "x", price: 1 }] });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });
});

describe("state machine over HTTP", () => {
  it("rejects illegal transitions and acceptance before payment", async () => {
    const o = await placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = A.restaurants[0].token;
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "ACCEPTED" })).body.error.code).toBe("PAYMENT_REQUIRED");
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "READY" })).status).toBe(409);
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "DELIVERED" })).body.error.code).toBe("ILLEGAL_TRANSITION");
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "FLYING" })).status).toBe(400);
    // another restaurant cannot touch it
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, A.restaurants[1].token, { status: "CANCELLED" })).status).toBe(404);
    await pay(app, o.id, o.total);
    const ready = await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "READY" });
    expect(ready.body.status).toBe("READY");
    // customer can no longer cancel once READY; nobody can go back
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, A.customers[0].token, { status: "CANCELLED" })).status).toBe(403);
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, r, { status: "ACCEPTED" })).body.error.code).toBe("ILLEGAL_TRANSITION");
    // rider without assignment cannot pick up
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, A.riders[0].token, { status: "PICKED_UP" })).status).toBeGreaterThanOrEqual(403);
  });

  it("lets a customer cancel before preparation is done", async () => {
    const o = await placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const c = await call(app, "POST", `/api/orders/${o.id}/status`, A.customers[0].token, { status: "cancelled", reason: "changed my mind" });
    expect(c.body.status).toBe("CANCELLED");
    expect((await call(app, "POST", `/api/orders/${o.id}/status`, A.restaurants[0].token, { status: "ACCEPTED" })).status).toBe(409);
  });
});

describe("payment webhook", () => {
  it("rejects forged, tampered, stale and replayed webhooks; processes valid ones once", async () => {
    const o = await placeOrder(app, A.customers[0].token, A.restaurants[0].id, 300);
    const ev = { id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id: o.id, amount: 300 } };
    const good = signed(ev);
    const forged = signed(ev, undefined, "whsec_attacker");
    expect((await call(app, "POST", "/api/payments/webhook", null, good.raw, { "x-signature": forged.header })).status).toBe(401);
    expect((await call(app, "POST", "/api/payments/webhook", null, good.raw.replace("300", "1"), { "x-signature": good.header })).status).toBe(401);
    expect((await call(app, "POST", "/api/payments/webhook", null, good.raw)).status).toBe(401);
    const stale = signed(ev, Math.floor(Date.now() / 1000) - 3600);
    expect((await call(app, "POST", "/api/payments/webhook", null, stale.raw, { "x-signature": stale.header })).body.error.code).toBe("SIGNATURE_EXPIRED");

    const ok = await call(app, "POST", "/api/payments/webhook", null, good.raw, { "x-signature": good.header });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ payment_status: "PAID", order_status: "ACCEPTED" });

    const replay = await call(app, "POST", "/api/payments/webhook", null, good.raw, { "x-signature": good.header });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("WEBHOOK_REPLAYED");
    const n = await pool.query("SELECT count(*) FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'", [o.id]);
    expect(n.rows[0].count).toBe(1);
  });

  it("processes concurrent duplicate deliveries exactly once", async () => {
    const o = await placeOrder(app, A.customers[1].token, A.restaurants[1].id, 120);
    const s = signed({ id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id: o.id, amount: 120 } });
    const res = await Promise.all(Array.from({ length: 10 }, () => call(app, "POST", "/api/payments/webhook", null, s.raw, { "x-signature": s.header })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(9);
  });

  it("rejects amount mismatches", async () => {
    const o = await placeOrder(app, A.customers[1].token, A.restaurants[1].id, 120);
    const r = await pay(app, o.id, 1);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("AMOUNT_MISMATCH");
  });
});

describe("support assistant (deterministic engine)", () => {
  it("answers from real data and never leaks other users' orders", async () => {
    const o = await placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = await call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    expect(r.status).toBe(200);
    expect(r.body.facts.status).toBe("PLACED");
    expect(r.body.answer).toMatch(/waiting for payment/);
    expect(r.body.tool_calls.map((t: any) => t.name)).toContain("get_order_status");
    const other = await call(app, "POST", "/api/support/ask", A.customers[1].token, { question: "where is my order?", order_id: o.id });
    expect(other.body.answer).toMatch(/couldn't find/);
    const late = await call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "why is it late?", order_id: o.id });
    expect(late.body.intent).toBe("why_is_it_late");
    expect(late.body.tool_calls.map((t: any) => t.name)).toContain("classify_delay");
  });
});
