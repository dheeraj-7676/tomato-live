# 🍅 Tomato Live: order dispatch and live tracking backend

This backend takes food orders, sends each ready order to the nearest free rider within seconds, and streams the rider's position and ETA to the customer.

* **Stack:** Node 22 + TypeScript, Fastify, PostgreSQL (source of truth), Redis (GEO location store, pub/sub, BullMQ queue), AI support on Gemini, Claude or OpenRouter.
* **Docs:** OpenAPI at **`/docs`** (Swagger UI) and `/openapi.json`. A browser test console is at **`/`** and a customer tracking page at `/track.html`.
* **How it is designed:** see **[ARCHITECTURE.md](ARCHITECTURE.md)**.
* **How to test, step by step:** see **[TESTING.md](TESTING.md)**.
* **Verified locally:** 44 automated tests pass. The bundled simulator ran 100 riders and 300 orders in 2 minutes and finished with **0 double assignments and 0 riders over capacity**. See [Results](#results).

---

## 1. Architecture

There is one deployable with clear modules. The same binary runs as `api`, `worker` or `all` (`PROCESS_ROLE`). The full design (data model, Redis keys, flows, failure handling) is in [ARCHITECTURE.md](ARCHITECTURE.md).

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app] -- REST / SSE --> API
    R[Rider app] -- pings every 5s, offers --> API
    K[Restaurant] -- status --> API
    P[Payment provider] -- signed webhook --> API
  end
  subgraph "Tomato Live (one deployable)"
    API[HTTP API<br/>auth, validation, state machine]
    W[Dispatch worker<br/>BullMQ consumer + sweepers]
    GW[Realtime gateway<br/>SSE fan-out]
    AI[Support assistant<br/>LLM + tools]
  end
  API -- enqueue dispatch --> Q[(Redis: BullMQ)]
  Q --> W
  API -- GEOADD / ZADD --> RG[(Redis: GEO + lastseen)]
  W -- GEOSEARCH nearest --> RG
  API & W -- txns --> PG[(PostgreSQL)]
  API & W -- PUBLISH --> PS[(Redis pub/sub)]
  PS --> GW --> C
  AI -- tool calls --> PG
```

| Module | Path | Responsibility |
|---|---|---|
| Auth | `src/lib/auth.ts`, `src/modules/auth` | JWT (HS256), roles customer / restaurant / rider / admin, scrypt passwords |
| Orders | `src/modules/orders` | Validation, idempotent creation, state machine (`stateMachine.ts`, pure and unit-tested) |
| Riders | `src/modules/riders` | Location ingestion (Redis GEO + Lua), offers API |
| Dispatch | `src/modules/dispatch` | Queue, worker, matching, offers, timeouts, batching, surge |
| Tracking | `src/modules/tracking` | Redis pub/sub gateway, SSE, ETA |
| Payments | `src/modules/payments` | HMAC verification, replay protection, idempotent processing |
| Support | `src/modules/support` | Tool-calling AI assistant (Gemini, Claude, OpenRouter), delay classifier |
| Admin / Eval | `src/modules/admin`, `src/modules/eval` | Stats, integrity check, delay dashboard, test hooks |

Every error uses one format:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move order from PLACED to DELIVERED ...", "details": {...}, "request_id": "..." } }
```

---

## 2. Run it locally

Requirements: Node 20+ (22 recommended), PostgreSQL 14+, Redis 6.2+ (Homebrew is fine). Docker is not needed.

```bash
cp .env.example .env        # then edit secrets; EVAL_HOOKS_ENABLED=true for the evaluation
npm install
npm run build
npm start                   # migrates the DB, seeds the admin, serves on :3000
```

You can also run everything in one step. This starts Postgres and Redis through Homebrew if they are down, then builds and runs the app:

```bash
./scripts/start-local.sh
```

Dev mode with reload: `npm run dev`.

### Expose it for evaluation (ngrok)

```bash
./scripts/tunnel.sh                         # random URL
NGROK_DOMAIN=your-name.ngrok-free.app ./scripts/tunnel.sh   # your static domain, so the URL never changes
```

Submit `https://<your-ngrok-domain>`. Check these before handing in the link:

* `https://<domain>/health` returns `"status":"ok"` and `"eval_hooks":true`.
* SSE works through ngrok. The stream sends a heartbeat every 15 s so the tunnel stays open.
* The ngrok browser warning page only appears in browsers. API clients and test harnesses never see it.
* **Mind your ngrok plan's request limits.** A full 100-rider / 300-order simulation sends about 30,000 requests, mostly 5-second location pings and offer polling.
* Keep the laptop awake and the server and tunnel running for the whole evaluation window, for example with `caffeinate -dims` in another terminal.

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` / `REDIS_URL` | local | Stores |
| `JWT_SECRET` | dev value | **Change it** |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@tomato.local` / `admin123` | Seeded admin, used with `POST /api/auth/login` |
| `EVAL_HOOKS_ENABLED` | `false` | Enables `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Webhook HMAC secret |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay window for signature timestamps |
| `WEBHOOK_REPLAY_STATUS` | `409` | Status returned for an already-processed event id |
| `AUTO_ACCEPT_ON_PAYMENT` | `true` | `payment.succeeded` moves PLACED to ACCEPTED |
| `OFFER_TTL_SECONDS` | `30` | Time a rider has to accept |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence before a rider counts as offline |
| `DISPATCH_RADII_KM` | `3,6,10` | Expanding search rings |
| `PROCESS_ROLE` | `all` | `api`, `worker` or `all` |
| `AI_PROVIDER` | `auto` | `auto` = the first key that is set: Anthropic, then Gemini, then OpenRouter; else the rules engine. Or force `anthropic`, `gemini`, `openrouter`, `rules`. |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | none / `gemini-3.5-flash-lite` | Google AI Studio key. Runs the assistant through Gemini's OpenAI-compatible endpoint. |
| `GEMINI_API_KEY_2` … `_9` | none | Extra keys. Requests rotate round robin; a key that is rate-limited (429) or rejected hands the request to the next key. |
| `GEMINI_FALLBACK_MODELS` | `gemini-3.1-flash-lite` | Tried in order when the main model is overloaded (503), erroring or slower than `AI_REQUEST_TIMEOUT_MS` (20 s). |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | none / `anthropic/claude-opus-5.5` | Run the support assistant through OpenRouter. Any OpenRouter model that supports tool calling works. |
| `ANTHROPIC_API_KEY` / `AI_MODEL` | none / `claude-opus-5-5` | Run the support assistant on the Anthropic API directly. |

---

## 3. API contract

The full schema is at `/docs`. All `/api/*` routes except the webhook and eval hooks need `Authorization: Bearer <jwt>`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/orders` | customer | **`Idempotency-Key` header required.** Returns 201 and the Order. |
| GET | `/api/orders/:id` | owner, restaurant, rider, admin | Order plus `eta` and `rider_location` |
| POST | `/api/orders/:id/status` | depends on the edge | `{"status": "ACCEPTED" \| "READY" \| "PICKED_UP" \| "DELIVERED" \| "CANCELLED", "reason"?}` |
| GET | `/api/orders/:id/track` | owner, admin | **SSE** live tracking (see below) |
| GET | `/api/orders/:id/events` | owner, admin | Timeline / audit log |
| POST | `/api/riders/:id/location` | that rider | `{"lat","lng","speed_kmh"?,"heading"?}`, returns 202 |
| GET | `/api/riders/:id/offers` | that rider | `{"offers":[{"offer_id","order_id","expires_at",...}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider | Atomic accept |
| POST | `/api/riders/:id/offers/:offerId/reject` | that rider | Moves the order to the next rider at once |
| GET | `/api/riders/:id/stream` | that rider | SSE: `offer`, `offer_expired`, `order_closed` |
| POST | `/api/payments/webhook` | provider | Signed with `X-Signature: t=..,v1=..` |
| POST | `/api/payments/mock/checkout` | customer | Demo: the server acts as the provider and sends itself a signed webhook |
| POST | `/api/support/ask` | any | `{"question","order_id"?}` |
| POST | `/api/support/classify-delay` | any (own orders) | Delay reason for one order |
| GET | `/api/admin/delays` | admin | Late and at-risk orders with classified reasons |
| GET | `/api/admin/integrity` | admin | Double-assignment and capacity invariants (all must be 0) |
| GET | `/api/admin/stats`, `/api/admin/surge` | admin | Ops |
| POST | `/api/auth/register`, `/api/auth/login`; GET `/api/auth/me` | | |
| POST | `/api/eval/actors` | none (flag-gated) | Test hook, response shape exactly as specified |

**Order JSON** always includes `id`, `status` and `total`. It also includes `payment_status`, `rider_id`, `items`, `pickup`, `dropoff`, `batch_id`, `promised_at`, `timestamps.*`, and on GET also `eta` and `rider_location`.

**Create order body**

```json
{ "restaurant_id": "uuid", "items": [{ "name": "Biryani", "quantity": 2, "unit_price": 250 }], "delivery_location": { "lat": 12.97, "lng": 77.60 } }
```

Common aliases are accepted: `qty`, `price`, `dropoff` and `delivery`. `delivery_location` defaults to the customer's saved location. `total` is the sum of the items.

### Live tracking (SSE)

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" https://<host>/api/orders/$ORDER_ID/track
# browser: new EventSource(`/api/orders/${id}/track?token=${jwt}`)
```

| event | data |
|---|---|
| `snapshot` | On connect: full order, `rider_location`, `eta` |
| `status` | `{status, from, rider_id, eta}` on every transition |
| `dispatch` | `{state:"offered", distance_m}` when an offer goes out |
| `rider_assigned` | `{rider_id, batch_id, eta}` |
| `location` | `{lat, lng, speed_kmh, status, eta}` on **every rider ping**, about every 5 s |
| `payment` | `{payment_status}` |

`eta` = `{phase, eta_seconds, eta_at, distance_remaining_m, rider_speed_kmh, basis}`.

* **Before pickup:** rider to restaurant + 2 min handoff + restaurant to customer.
* **After pickup:** rider to customer.
* Distances are haversine × 1.3 road factor. Speed is the rider's measured EWMA speed from consecutive pings, clamped to 8–40 km/h, with 20 km/h as the default.
* Before a rider is assigned, the ETA uses remaining prep time plus a typical rider wait.

Events go through Redis pub/sub, so any API instance can serve any subscriber. The connection subscribes before the snapshot is sent, so no event is lost in between. A comment heartbeat goes out every 15 s.

---

## 4. Design decisions (walkthrough answers)

### How double assignment is prevented

Correctness lives in **Postgres transactions and constraints**, never in a single-threaded worker. Any number of workers and API instances can run in parallel.

1. **At most one live offer per order.** The offer is created in a transaction that locks the order row (`SELECT … FOR UPDATE`) and re-checks `status='READY' AND rider_id IS NULL AND no PENDING offer`. A partial unique index backs this up: `offers(order_id) WHERE status='PENDING'`.
2. **Offers never exceed rider capacity.** The same transaction locks the rider row and requires `active_load + pending_offers < capacity`.
3. **Accept is one atomic transaction.** It locks the order, then the offer, then runs conditional updates:
   * offer `PENDING AND expires_at > now()`
   * `UPDATE riders SET active_load = active_load + 1 WHERE active_load < capacity`
   * `UPDATE orders SET rider_id = $r WHERE status = 'READY' AND rider_id IS NULL`

   If any update matches 0 rows, the whole transaction rolls back with a precise 409 (`OFFER_EXPIRED`, `ORDER_ALREADY_ASSIGNED` or `RIDER_AT_CAPACITY`).
4. **Backstops in the schema:**
   * `CHECK (active_load <= capacity)`
   * unique index on `offers(order_id) WHERE status='ACCEPTED'`
   * `orders.rider_id` is a single column, so an order can hold only one rider
5. **No deadlocks:** lock order is always order → offer → rider. `tx()` also retries 40001 and 40P01 errors.
6. **Idempotent accept:** a rider re-sending accept for an offer they already won gets 200 again, with `idempotent_replay: true`.

`GET /api/admin/integrity` re-checks every invariant from the raw tables. The simulator calls it at the end of every run.

### What happens when a rider accepts after the timeout

Each offer stores `expires_at = now() + 30s`, and two mechanisms move the order on:

* A delayed BullMQ job (`offer-timeout`) fires at 30 s, flips the offer `PENDING → EXPIRED` and enqueues the order for the next rider.
* A sweeper runs every 2 s and expires any overdue offer, in case a job is lost.

The accept transaction checks `expires_at > now()` itself, so even if the job is late, a late accept gets **`409 OFFER_EXPIRED`** and the offer is marked expired. By then the order has usually been offered to another rider. Riders who let an offer expire, or reject one, are skipped for that order for 2 minutes. Riders who go offline lose their pending offers at once.

### How location writes scale

* **One ping is one Redis Lua call**, with no Postgres write. The call does `GEOADD riders:geo`, `ZADD riders:lastseen`, `HSET rider:{id}:loc` and `SADD riders:dirty`, all O(log N) and atomic.
* At 50,000 orders a day, a few thousand active riders pinging every 5 s is about 1,000 writes/s. A single Redis handles 100k+ ops/s.
* **Nearest-rider** queries use `GEOSEARCH … BYRADIUS … ASC COUNT 60`, filtered by `ZMSCORE` on lastseen, in expanding rings of 3, 6 and 10 km.
* **Offline detection:** riders silent for 60 s fall out of the online filter immediately, because `lastseen` is checked at query time. A sweeper also removes them from the GEO set every 5 s and expires their offers.
* **Write-behind:** every 5 s, the dirty riders' latest fix is flushed to Postgres in **one** `UPDATE … FROM unnest(...)` statement. That is the latest point per rider, not every point.
* **Live fan-out reads no Postgres.** Each rider has a Redis set of active orders, and each order has a cached tracking snapshot, so a ping becomes a `PUBLISH` with a freshly computed ETA.
* **Scaling further:** shard the GEO key by city or geohash prefix, run API and worker as separate processes (`PROCESS_ROLE`), and use Redis Cluster. Per-rider rate limiting (120 pings/min) protects the ingest path.

### Order state machine

```
PLACED ──pay──▶ ACCEPTED ──▶ READY ──(dispatch, accept)──▶ PICKED_UP ──▶ DELIVERED
  │               │            │
  └──────────────┴────────────┴──▶ CANCELLED
```

| Edge | Allowed actors | Guard |
|---|---|---|
| PLACED → ACCEPTED | restaurant, admin, or a payment webhook (auto) | payment must be PAID |
| ACCEPTED → READY | restaurant, admin | enqueues dispatch |
| READY → PICKED_UP | assigned rider, admin | rider assigned |
| PICKED_UP → DELIVERED | assigned rider, admin | releases capacity |
| PLACED / ACCEPTED → CANCELLED | customer, restaurant, admin | |
| READY → CANCELLED | restaurant, admin | releases the rider; the customer can't cancel food that is already made |
| PICKED_UP → CANCELLED | nobody | |

Any other edge returns `409 ILLEGAL_TRANSITION`. The wrong role returns `403 FORBIDDEN_TRANSITION`. Re-sending the current status returns 200 with `changed:false`, which makes retries and the "payment auto-accepted, restaurant also sends ACCEPTED" case safe.

### Idempotent order creation

The order row and the `(customer, Idempotency-Key)` row are written in the **same transaction**, with `INSERT … ON CONFLICT DO NOTHING` on the key.

* Concurrent duplicates block on the unique key until the first transaction commits, then return the **same** order (201, `Idempotent-Replayed: true`). The test fires 20 at once and gets exactly 1 order.
* The same key with a different body returns `422 IDEMPOTENCY_KEY_REUSED`.

### Payments (M6)

* **Signature:** `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` is verified over the **raw bytes** with a constant-time compare. Several `v1` values are allowed, which supports secret rotation.
* **Rejected requests:**
  * missing, malformed or forged signature, or a tampered body: **401**
  * timestamp more than 5 minutes off: **401 `SIGNATURE_EXPIRED`** (a replay of a captured request)
  * an event `id` that was already processed: **409 `WEBHOOK_REPLAYED`**, with no side effects
* **Idempotency:** the event id is inserted into `payment_events` in the same transaction as the order update. Ten concurrent deliveries of one event give exactly one 200.
* The amount must equal the order total, in rupees or paise. Otherwise the webhook returns `422 AMOUNT_MISMATCH`.
* The order can only reach ACCEPTED after payment succeeds. It is auto-accepted on `payment.succeeded`, and a restaurant ACCEPT before payment returns `409 PAYMENT_REQUIRED`.
* A payment that arrives after a cancellation becomes `REFUND_PENDING`.

### AI support (M7)

`POST /api/support/ask` runs a Claude tool-use loop (`claude-opus-5-5`, adaptive thinking, low effort, server-side refusal fallback enabled) over five tools that read **real data**, scoped to the asking user:

* `get_order_status`
* `get_live_tracking`
* `get_order_timeline`
* `classify_delay`
* `list_my_recent_orders`

Three safeguards keep it from inventing a status:

1. The system prompt forbids stating anything the tools did not return.
2. The response includes the `tool_calls` made and the `facts` (status, ETA) the answer rests on.
3. A **grounding post-check** replaces any answer that claims a terminal status (delivered or cancelled) the data does not show with a templated answer from the same facts.

**Providers:** the same loop runs on the Anthropic API (`ANTHROPIC_API_KEY`), on **Google Gemini** with an AI Studio key (`GEMINI_API_KEY`, through Gemini's OpenAI-compatible endpoint, default model `gemini-3.5-flash-lite`, several keys rotated round robin, overloaded models fall back to the next one), or on **OpenRouter** (`OPENROUTER_API_KEY`, default model `anthropic/claude-opus-5.5`). Gemini and OpenRouter share one OpenAI-style function-calling path (`src/modules/support/openaiCompat.ts`); for Gemini the tool schemas are reduced to the JSON-schema subset it accepts. The `engine` field in each response says which one answered (for example `openrouter:anthropic/claude-opus-5.5`). With no key, or if the provider call fails, a deterministic engine answers from the same tools and `engine` says why (for example `rules (openrouter unavailable: ...)`), so the endpoint never makes things up and never fails.

**Delay classification** (`classify_delay`, `GET /api/admin/delays`) is rule-based and explainable. It works from stage timestamps, offer outcomes, rider ping age and surge, and returns one of these reasons with evidence:

`PAYMENT_PENDING`, `RESTAURANT_ACCEPTANCE_DELAY`, `KITCHEN_PREP_DELAY`, `NO_RIDERS_NEARBY`, `RIDERS_DECLINING`, `WAITING_FOR_RIDER`, `HIGH_DEMAND`, `RIDER_PICKUP_DELAY`, `RIDER_OFFLINE`, `IN_TRANSIT_DELAY`, `ON_TIME`

### Bonus features

* **Batching:** a rider already carrying a not-yet-picked-up order is preferred for a new order when both pickups are within 1 km and both drops within 2.5 km. Both orders then share a `batch_id`. Capacity is 2, so two orders on one route go to one rider.
* **Surge-aware assignment:** surge = waiting READY orders ÷ online riders within 3 km, clamped to 1–3×. Under surge (≥1.5), dispatch adds an outer 15 km ring, lowers the penalty for already-loaded riders so spare capacity gets used, and tags offers with `surge_multiplier`. You can see it at `GET /api/admin/surge`.
* **Rate limiting:** Redis-backed and keyed per user (per IP when anonymous): 1,200 requests/min overall, 120 location pings/min per rider, and 30 support questions/min. A violation returns `429 RATE_LIMITED`.

---

## 5. Tests and simulator

```bash
npm run smoke       # PASS/FAIL for every requirement against a running server (BASE_URL=https://<ngrok-domain> to check the tunnel)
npm test            # 44 tests: unit + HTTP integration + dispatch races (uses DB tomato_test, Redis prefix tomato_test)
npm run simulate    # 100 riders, 200 orders against http://localhost:3000
BASE_URL=https://<ngrok-domain> RIDERS=100 ORDERS=300 ORDER_WINDOW_SEC=120 npm run simulate
```

**Dispatch race tests** (`tests/dispatch.test.ts`):

* 50 parallel dispatches of one order produce exactly one offer.
* The database rejects a second live offer for the same order.
* A capacity-1 rider accepting 3 offers in parallel wins exactly 1.
* Accepting after expiry returns `OFFER_EXPIRED` and the order is offered to another rider.
* The overdue-offer sweeper works.
* A stress run (40 orders, 10 riders, parallel dispatch, every offer accepted twice concurrently) leaves exactly 20 assigned (10 × capacity 2) and the integrity report clean.
* Offline detection and coming back online.

**Simulator** (`scripts/simulate.ts`):

* Riders physically move and ping every 5 s, poll their offers, and accept after a random delay.
* 8% of offers are ignored on purpose, to exercise the 30 s timeout.
* 20% of accepts are fired twice concurrently.
* Orders are paid through signed webhooks and marked READY by the restaurant.
* Riders mark PICKED_UP and DELIVERED when they arrive.
* At the end it checks for client-side double accepts and reads the server's integrity report.

### Results

Run locally on a MacBook with 100 riders, 300 orders placed over 120 s, and simulated rider speed accelerated so it finishes in minutes:

```
orders placed            300
orders assigned          300
offers ignored (timeout) 18      -> all 18 expired after 30 s and moved to another rider
ready->assigned seconds  p50=2.6 p95=65.5   (p95 = waiting for capacity: 300 orders > 100 riders × 2)
client-side double assignment: 0
server integrity: {"ok":true,"orders_with_multiple_accepted_offers":0,"orders_rider_mismatch":0,
                   "riders_over_capacity":0,"riders_load_counter_drift":0,"orders_with_multiple_pending_offers":0}
http requests 31556, network errors 0
PASS: zero double assignment, no rider over capacity
```

---

## 6. Quick manual walkthrough (curl)

```bash
H=http://localhost:3000
A=$(curl -s -XPOST $H/api/eval/actors -H 'content-type: application/json' \
   -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
CUST=$(echo $A | jq -r .customers[0].token); REST=$(echo $A | jq -r .restaurants[0].token)
RID=$(echo $A | jq -r .restaurants[0].id)

ORDER=$(curl -s -XPOST $H/api/orders -H "authorization: Bearer $CUST" -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Biryani\",\"quantity\":2,\"unit_price\":250}]}")
OID=$(echo $ORDER | jq -r .id)

curl -N "$H/api/orders/$OID/track?token=$CUST" &          # live stream
curl -s -XPOST $H/api/payments/mock/checkout -H "authorization: Bearer $CUST" -H 'content-type: application/json' -d "{\"order_id\":\"$OID\"}"
curl -s -XPOST $H/api/orders/$OID/status -H "authorization: Bearer $REST" -H 'content-type: application/json' -d '{"status":"READY"}'
# then, as a rider: GET /api/riders/:id/offers -> POST .../offers/:offerId/accept -> pings -> PICKED_UP -> DELIVERED
```

Open `http://localhost:3000/track.html?order=$OID&token=$CUST` to watch the rider on a map.

---

## 7. Project layout

```
src/
  server.ts            entry: migrate, seed admin, start API and/or worker
  app.ts               Fastify wiring: JSON + raw body, CORS, rate limit, docs, error format
  config.ts            env config
  db/                  pg pool, tx() with retry, SQL migrations
  lib/                 auth (JWT, roles), errors, geo, validation, SSE
  modules/
    orders/            service (create, idempotency, transitions), stateMachine, routes
    dispatch/          queue, worker + sweepers, dispatcher (offers, accept, batching), surge
    riders/            locationStore (Redis GEO/Lua), routes
    tracking/          events (pub/sub), gateway, eta, cache
    payments/          signature, service, routes
    support/           agent (provider choice + Claude tool loop + rules engine), openaiCompat (Gemini, OpenRouter), tools, delays
    admin/ eval/ auth/
  docs/openapi.ts      OpenAPI 3 document
scripts/               simulate.ts, start-local.sh, tunnel.sh
tests/                 unit, api, dispatch (races)
public/                index.html, track.html (demo)
```
