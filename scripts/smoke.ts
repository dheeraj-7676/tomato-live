/**
 * One-command health check of every requirement against a running server.
 *
 *   npm run smoke                                   # http://localhost:3000
 *   BASE_URL=https://xxxx.ngrok-free.app npm run smoke
 *
 * Prints PASS / FAIL per check and exits non-zero if anything failed.
 */
import crypto from "node:crypto";

const B = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@tomato.local";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "admin123";

let failed = 0;
const check = (name: string, ok: boolean, info: unknown = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info !== "" ? `  -> ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
};
const section = (t: string) => console.log(`\n== ${t}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function j(method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(B + path, {
    method,
    headers: { "content-type": "application/json", "ngrok-skip-browser-warning": "1", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const t = await r.text();
  let d: any = t;
  try {
    d = JSON.parse(t);
  } catch {}
  return { s: r.status, d, h: r.headers };
}
const sign = (raw: string, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;

async function main() {
  console.log(`Checking ${B}`);
  section("Health & docs");
  const h = await j("GET", "/health");
  check("GET /health is ok", h.s === 200 && h.d.status === "ok", h.d);
  check("eval hooks enabled", h.d.eval_hooks === true);
  check("GET /docs serves Swagger UI", (await fetch(B + "/docs/", { headers: { "ngrok-skip-browser-warning": "1" } })).status === 200);

  section("Eval hook");
  const a = await j("POST", "/api/eval/actors", null, { riders: 3, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 });
  check("POST /api/eval/actors -> riders/restaurants/customers with id+token", a.s === 201 && a.d.riders?.[0]?.token && a.d.riders[0].capacity === 2 && a.d.restaurants?.[0]?.token && a.d.customers?.[0]?.token);
  if (a.s !== 201) return;
  const [cust, cust2] = a.d.customers;
  const rest = a.d.restaurants[0];
  const riders = a.d.riders as any[];

  section("M1 Auth, roles, validation, error format");
  const noAuth = await j("GET", `/api/orders/${crypto.randomUUID()}`);
  check("no token -> 401 with {error:{code,message}}", noAuth.s === 401 && noAuth.d.error?.code === "UNAUTHORIZED");
  check("rider cannot place an order -> 403", (await j("POST", "/api/orders", riders[0].token, {}, { "Idempotency-Key": "x" })).s === 403);
  const bad = await j("POST", "/api/orders", cust.token, { items: [] }, { "Idempotency-Key": crypto.randomUUID() });
  check("invalid body -> 400 VALIDATION_ERROR with details", bad.s === 400 && bad.d.error?.code === "VALIDATION_ERROR" && Array.isArray(bad.d.error.details));

  section("M2 Idempotency & state machine");
  const key = crypto.randomUUID();
  const body = { restaurant_id: rest.id, items: [{ name: "Biryani", quantity: 2, unit_price: 250 }] };
  const [o1, o2] = await Promise.all([
    j("POST", "/api/orders", cust.token, body, { "Idempotency-Key": key }),
    j("POST", "/api/orders", cust.token, body, { "Idempotency-Key": key }),
  ]);
  check("order JSON has id, status, total", o1.s === 201 && o1.d.id && o1.d.status === "PLACED" && o1.d.total === 500, { status: o1.d.status, total: o1.d.total });
  check("same Idempotency-Key twice (concurrently) -> same order", o2.d.id === o1.d.id);
  check("missing Idempotency-Key -> 400", (await j("POST", "/api/orders", cust.token, body)).s === 400);
  const id = o1.d.id;
  check("ACCEPTED before payment -> 409 PAYMENT_REQUIRED", (await j("POST", `/api/orders/${id}/status`, rest.token, { status: "ACCEPTED" })).d.error?.code === "PAYMENT_REQUIRED");
  check("PLACED -> DELIVERED -> 409 ILLEGAL_TRANSITION", (await j("POST", `/api/orders/${id}/status`, rest.token, { status: "DELIVERED" })).d.error?.code === "ILLEGAL_TRANSITION");

  section("M6 Payment webhook");
  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id: id, amount: o1.d.total } });
  check("forged signature -> 401", (await j("POST", "/api/payments/webhook", null, raw, { "X-Signature": sign(raw, undefined, "whsec_wrong") })).s === 401);
  check("tampered body -> 401", (await j("POST", "/api/payments/webhook", null, raw.replace("500", "5"), { "X-Signature": sign(raw) })).s === 401);
  check("stale timestamp (1h old) -> 401", (await j("POST", "/api/payments/webhook", null, raw, { "X-Signature": sign(raw, Math.floor(Date.now() / 1000) - 3600) })).s === 401);
  const sig = sign(raw);
  const ok = await j("POST", "/api/payments/webhook", null, raw, { "X-Signature": sig });
  check("valid webhook -> 200, order PAID and ACCEPTED", ok.s === 200 && ok.d.payment_status === "PAID" && ok.d.order_status === "ACCEPTED", ok.d);
  check("replayed event -> 409, no double processing", (await j("POST", "/api/payments/webhook", null, raw, { "X-Signature": sig })).s === 409);

  section("M5 Live tracking (SSE) + M4 Dispatch");
  const events: string[] = [];
  const ctrl = new AbortController();
  (async () => {
    try {
      const r = await fetch(`${B}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${cust.token}`, "ngrok-skip-browser-warning": "1" }, signal: ctrl.signal });
      const rd = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        buf += dec.decode(value);
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const ev = buf.slice(0, i).match(/^event: (.*)$/m)?.[1];
          if (ev) events.push(ev);
          buf = buf.slice(i + 2);
        }
      }
    } catch {}
  })();
  await sleep(500);
  check("restaurant marks READY", (await j("POST", `/api/orders/${id}/status`, rest.token, { status: "READY" })).d.status === "READY");
  let offer: any, rider: any;
  for (let i = 0; i < 40 && !offer; i++) {
    await sleep(250);
    for (const r of riders) {
      const of = await j("GET", `/api/riders/${r.id}/offers`, r.token);
      if (of.d.offers?.length) [offer, rider] = [of.d.offers[0], r];
    }
  }
  check("dispatch worker offered the order to a nearby rider (async, via queue)", !!offer, offer ? { distance_m: offer.distance_m } : "no offer within 10s");
  if (!offer) return;
  const other = riders.find((r) => r.id !== rider.id);
  check("another rider cannot accept someone else's offer", (await j("POST", `/api/riders/${other.id}/offers/${offer.offer_id}/accept`, other.token)).s === 404);
  const [x1, x2] = await Promise.all([1, 2].map(() => j("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token)));
  check("accept (sent twice concurrently) assigns exactly this rider", x1.s === 200 && x2.s === 200 && x1.d.order.rider_id === rider.id);

  section("M3 Rider locations + ETA");
  const near = rest.location ?? offer.pickup;
  for (let i = 0; i < 3; i++) {
    const p = await j("POST", `/api/riders/${rider.id}/location`, rider.token, { lat: near.lat + 0.002 * (2 - i), lng: near.lng });
    if (i === 0) check("POST /api/riders/:id/location -> 202", p.s === 202);
    await sleep(400);
  }
  check("PICKED_UP by assigned rider", (await j("POST", `/api/orders/${id}/status`, rider.token, { status: "PICKED_UP" })).d.status === "PICKED_UP");
  await j("POST", `/api/riders/${rider.id}/location`, rider.token, { lat: near.lat + 0.004, lng: near.lng + 0.003 });
  await sleep(500);
  const g = await j("GET", `/api/orders/${id}`, cust.token);
  check("GET /api/orders/:id shows rider location and ETA", g.s === 200 && g.d.rider_location && g.d.eta?.eta_seconds > 0, g.d.eta);
  check("other customer cannot see the order -> 404", (await j("GET", `/api/orders/${id}`, cust2.token)).s === 404);

  section("M7 AI support");
  const sup = await j("POST", "/api/support/ask", cust.token, { question: "where is my order?", order_id: id });
  check("answer grounded in real status (facts.status = PICKED_UP)", sup.s === 200 && sup.d.facts?.status === "PICKED_UP" && sup.d.tool_calls?.length > 0, `[${sup.d.engine}] ${sup.d.answer}`);
  const late = await j("POST", "/api/support/ask", cust.token, { question: "why is it late?", order_id: id });
  check("'why is it late?' uses the delay classifier", late.s === 200 && late.d.intent === "why_is_it_late", `[${late.d.engine}] ${late.d.answer}`);

  section("Finish");
  check("DELIVERED by assigned rider", (await j("POST", `/api/orders/${id}/status`, rider.token, { status: "DELIVERED" })).d.status === "DELIVERED");
  check("cancel after delivery -> 409", (await j("POST", `/api/orders/${id}/status`, cust.token, { status: "CANCELLED" })).s === 409);
  await sleep(500);
  ctrl.abort();
  const need = ["snapshot", "status", "rider_assigned", "location"];
  check("SSE stream delivered live events", need.every((e) => events.includes(e)), events.join(","));
  const adm = await j("POST", "/api/auth/login", null, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  check("admin login", adm.s === 200);
  const integ = await j("GET", "/api/admin/integrity", adm.d.token);
  check("integrity: no double assignment, no rider over capacity", integ.d.ok === true, integ.d);
}

main()
  .catch((e) => {
    failed++;
    console.error("FAIL  crashed:", e?.message ?? e);
  })
  .finally(() => {
    console.log(`\n${failed === 0 ? "ALL CHECKS PASSED" : `${failed} CHECK(S) FAILED`}`);
    process.exit(failed ? 1 : 0);
  });
