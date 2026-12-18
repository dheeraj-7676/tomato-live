/**
 * Load simulator: N moving riders + M orders against a running Tomato Live API.
 *
 *   npm run simulate                          # 100 riders, 200 orders, localhost
 *   BASE_URL=https://xxxx.ngrok-free.app RIDERS=100 ORDERS=300 ORDER_WINDOW_SEC=120 npm run simulate
 *
 * What it does
 *  - creates actors with POST /api/eval/actors
 *  - every rider pings its location every PING_SEC (5 s) and physically moves
 *    (towards the restaurant, then the customer; wanders when idle)
 *  - riders poll their offers and accept after a random delay; IGNORE_RATE of
 *    offers are deliberately ignored to exercise the 30 s timeout, and
 *    DUP_ACCEPT_RATE of accepts are fired twice concurrently to probe races
 *  - orders are placed over ORDER_WINDOW_SEC, paid via a signed webhook (the
 *    sim plays the payment provider), marked READY after a short prep time
 *  - riders mark PICKED_UP / DELIVERED on arrival
 *  - finally checks: no order accepted by two riders (client side), no rider
 *    over capacity, and the server's /api/admin/integrity report
 */
import crypto from "node:crypto";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const RESTAURANTS = Number(process.env.RESTAURANTS ?? 20);
const WINDOW = Number(process.env.ORDER_WINDOW_SEC ?? 60);
const PING_SEC = Number(process.env.PING_SEC ?? 5);
const SPEED_KMH = Number(process.env.SIM_SPEED_KMH ?? 150); // accelerated so the run finishes in minutes
const IGNORE_RATE = Number(process.env.IGNORE_RATE ?? 0.08);
const DUP_ACCEPT_RATE = Number(process.env.DUP_ACCEPT_RATE ?? 0.2);
const MAX_MINUTES = Number(process.env.MAX_MINUTES ?? 8);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@tomato.local";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "admin123";
const NEAR = { lat: Number(process.env.NEAR_LAT ?? 12.9716), lng: Number(process.env.NEAR_LNG ?? 77.5946) };

type LL = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const dist = (a: LL, b: LL) => {
  const R = 6371000, r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const step = (a: LL, b: LL, m: number): LL => {
  const d = dist(a, b);
  if (d <= m) return { ...b };
  return { lat: a.lat + ((b.lat - a.lat) * m) / d, lng: a.lng + ((b.lng - a.lng) * m) / d };
};

const stats = { requests: 0, errors: 0, http: {} as Record<string, number> };
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.requests++;
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(BASE + path, {
        method,
        headers: { "content-type": "application/json", "ngrok-skip-browser-warning": "1", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: raw,
      });
      const text = await r.text();
      let data: any = text;
      try {
        data = JSON.parse(text);
      } catch {}
      const key = `${r.status}${data?.error?.code ? " " + data.error.code : ""}`;
      stats.http[key] = (stats.http[key] ?? 0) + 1;
      return { status: r.status, data };
    } catch (e) {
      if (attempt >= 2) {
        stats.errors++;
        return { status: 0, data: { error: { code: "NETWORK", message: String(e) } } };
      }
      await sleep(200);
    }
  }
}

interface Rider { id: string; token: string; capacity: number; pos: LL; wander: LL; orders: Set<string>; busy: boolean }
interface Order { id: string; total: number; restaurant: LL; drop: LL; placedAt: number; readyAt?: number; assignedAt?: number; deliveredAt?: number; rider?: string; status: string }

async function main() {
  console.log(`Simulating ${RIDERS} riders, ${ORDERS} orders over ${WINDOW}s against ${BASE}`);
  const t0 = Date.now();
  const actors = await api("POST", "/api/eval/actors", undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: Math.min(ORDERS, 200), near: NEAR, rider_capacity: 2 });
  if (actors.status !== 201) throw new Error(`eval/actors failed: ${JSON.stringify(actors.data)}`);
  const riders: Rider[] = actors.data.riders.map((r: any) => ({ id: r.id, token: r.token, capacity: r.capacity, pos: r.location ?? NEAR, wander: r.location ?? NEAR, orders: new Set(), busy: false }));
  const restaurants = actors.data.restaurants as { id: string; token: string; location: LL }[];
  const customers = actors.data.customers as { id: string; token: string; location: LL }[];
  const orders = new Map<string, Order>();
  const acceptedBy = new Map<string, Set<string>>(); // order -> riders that got 200 on accept
  let stop = false;
  let ignored = 0;

  // ---- riders: move + ping every PING_SEC, poll offers every ~1.5 s
  const stepM = (SPEED_KMH / 3.6) * PING_SEC;
  const riderLoop = async (r: Rider) => {
    await sleep(rnd(0, PING_SEC * 1000));
    while (!stop) {
      // choose target: first carried order's next stop
      let target: LL = r.wander;
      let targetOrder: Order | undefined;
      for (const oid of r.orders) {
        const o = orders.get(oid)!;
        targetOrder = o;
        target = o.status === "PICKED_UP" ? o.drop : o.restaurant;
        if (o.status !== "PICKED_UP") break; // go collect pickups first (batching)
      }
      r.pos = step(r.pos, target, stepM);
      if (!targetOrder && dist(r.pos, r.wander) < 50) r.wander = { lat: NEAR.lat + rnd(-0.025, 0.025), lng: NEAR.lng + rnd(-0.025, 0.025) };
      await api("POST", `/api/riders/${r.id}/location`, r.token, { lat: r.pos.lat, lng: r.pos.lng, speed_kmh: SPEED_KMH });
      // arrivals
      for (const oid of [...r.orders]) {
        const o = orders.get(oid)!;
        if (o.status === "READY" && dist(r.pos, o.restaurant) < 60) {
          const res = await api("POST", `/api/orders/${oid}/status`, r.token, { status: "PICKED_UP" });
          if (res.status === 200) o.status = "PICKED_UP";
        } else if (o.status === "PICKED_UP" && dist(r.pos, o.drop) < 60) {
          const res = await api("POST", `/api/orders/${oid}/status`, r.token, { status: "DELIVERED" });
          if (res.status === 200) {
            o.status = "DELIVERED";
            o.deliveredAt = Date.now();
            r.orders.delete(oid);
          }
        }
      }
      await sleep(PING_SEC * 1000);
    }
  };
  const offerLoop = async (r: Rider) => {
    await sleep(rnd(0, 1500));
    const seen = new Set<string>();
    while (!stop) {
      if (r.orders.size < r.capacity) {
        const res = await api("GET", `/api/riders/${r.id}/offers`, r.token);
        for (const f of res.data?.offers ?? []) {
          if (seen.has(f.offer_id)) continue;
          seen.add(f.offer_id);
          if (Math.random() < IGNORE_RATE) {
            ignored++;
            continue; // let it time out -> next rider
          }
          (async () => {
            await sleep(rnd(300, 2500));
            const n = Math.random() < DUP_ACCEPT_RATE ? 2 : 1;
            const results = await Promise.all(Array.from({ length: n }, () => api("POST", `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token)));
            if (results.some((x) => x.status === 200)) {
              const o = orders.get(f.order_id);
              if (!acceptedBy.has(f.order_id)) acceptedBy.set(f.order_id, new Set());
              acceptedBy.get(f.order_id)!.add(r.id);
              if (o) {
                o.rider = r.id;
                o.assignedAt ??= Date.now();
              }
              r.orders.add(f.order_id);
            }
          })();
        }
      }
      await sleep(1500);
    }
  };
  const riderTasks = riders.flatMap((r) => [riderLoop(r), offerLoop(r)]);

  // ---- orders: place, pay (signed webhook), READY after prep
  const placeOne = async (i: number) => {
    const c = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const created = await api(
      "POST",
      "/api/orders",
      c.token,
      { restaurant_id: rest.id, items: [{ name: "Combo", quantity: 1 + (i % 3), unit_price: 150 }] },
      { "Idempotency-Key": crypto.randomUUID() },
    );
    if (created.status !== 201) return;
    const o: Order = { id: created.data.id, total: created.data.total, restaurant: created.data.pickup, drop: created.data.dropoff, placedAt: Date.now(), status: "PLACED" };
    orders.set(o.id, o);
    const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
    await api("POST", "/api/payments/webhook", undefined, raw, { "X-Signature": `t=${t},v1=${v1}` });
    await sleep(rnd(1000, 5000)); // kitchen prep (accelerated)
    const ready = await api("POST", `/api/orders/${o.id}/status`, rest.token, { status: "READY" });
    if (ready.status === 200) {
      o.status = "READY";
      o.readyAt = Date.now();
    }
  };
  const placing: Promise<void>[] = [];
  for (let i = 0; i < ORDERS; i++) {
    placing.push(placeOne(i));
    await sleep((WINDOW * 1000) / ORDERS);
  }
  await Promise.all(placing);
  console.log(`placed ${orders.size} orders in ${((Date.now() - t0) / 1000).toFixed(1)}s; waiting for deliveries...`);

  // ---- wait for completion
  const deadline = Date.now() + MAX_MINUTES * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    const all = [...orders.values()];
    const delivered = all.filter((o) => o.status === "DELIVERED").length;
    const assigned = all.filter((o) => o.rider).length;
    const line = `assigned ${assigned}/${all.length}  delivered ${delivered}/${all.length}`;
    if (line !== last) console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${line}`);
    last = line;
    if (delivered === all.length) break;
    await sleep(3000);
  }
  stop = true;
  await Promise.race([Promise.all(riderTasks), sleep(PING_SEC * 1000 + 2000)]);

  // ---- verdict
  const all = [...orders.values()];
  const doubles = [...acceptedBy.entries()].filter(([, s]) => s.size > 1);
  const lat = all.filter((o) => o.readyAt && o.assignedAt).map((o) => (o.assignedAt! - o.readyAt!) / 1000).sort((a, b) => a - b);
  const pct = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))].toFixed(1) : "n/a");
  const admin = await api("POST", "/api/auth/login", undefined, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  const integrity = admin.status === 200 ? await api("GET", "/api/admin/integrity", admin.data.token) : { data: "admin login failed" };
  const server = admin.status === 200 ? await api("GET", "/api/admin/stats", admin.data.token) : { data: null };

  console.log("\n================ RESULT ================");
  console.log(`orders placed            ${all.length}`);
  console.log(`orders assigned          ${all.filter((o) => o.rider).length}`);
  console.log(`orders delivered         ${all.filter((o) => o.status === "DELIVERED").length}`);
  console.log(`offers ignored (timeout) ${ignored}`);
  console.log(`ready->assigned seconds  p50=${pct(0.5)} p95=${pct(0.95)} max=${lat.length ? lat[lat.length - 1].toFixed(1) : "n/a"}`);
  console.log(`client-side double assignment: ${doubles.length}`);
  console.log(`server integrity: ${JSON.stringify(integrity.data)}`);
  console.log(`server offers: ${JSON.stringify(server.data?.offers_by_status)}`);
  console.log(`http requests ${stats.requests}, network errors ${stats.errors}`);
  console.log(`responses: ${JSON.stringify(stats.http)}`);
  const ok = doubles.length === 0 && (integrity.data as any)?.ok === true;
  console.log(ok ? "PASS: zero double assignment, no rider over capacity" : "FAIL");
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
