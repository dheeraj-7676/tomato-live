# Tomato Live: architecture

This document explains how the system is put together and why. The README covers running it and the API. [TESTING.md](TESTING.md) covers testing it.

## 1. Goals that shaped the design

| Requirement | What it forced |
|---|---|
| Never two riders on one order, never a rider over capacity, under any concurrency | Correctness enforced by **PostgreSQL transactions and constraints**, not by a single-threaded process |
| Riders ping often; nearest-rider search must be fast | Locations in **Redis GEO**, not in Postgres |
| 30 s to accept, 60 s silence = offline | Timers that survive restarts (**BullMQ delayed jobs**) plus periodic sweepers |
| Customers watch the rider live | **SSE** fed by **Redis pub/sub**, so any instance can serve any customer |
| Payments arrive as webhooks, possibly forged, replayed or duplicated | HMAC over the raw body, timestamp window, event id as a primary key in the same transaction |
| AI answers must be true | AI reads data **only through scoped tools**, and a grounding check runs on its answer |

## 2. System overview

```mermaid
flowchart LR
  subgraph Clients
    C[Customer] -- REST + SSE --> API
    R[Rider] -- location pings, offers --> API
    K[Restaurant] -- status --> API
    P[Payment provider] -- signed webhook --> API
  end
  subgraph App["Tomato Live (one codebase, PROCESS_ROLE = api | worker | all)"]
    API[HTTP API<br/>auth, validation, state machine]
    W[Dispatch worker<br/>BullMQ consumer + sweepers]
    GW[Realtime gateway<br/>SSE fan-out]
    AI[Support assistant<br/>LLM + tools, rules fallback]
  end
  API -- enqueue dispatch --> Q[(Redis: BullMQ)]
  Q --> W
  API -- Lua: GEOADD / ZADD / HSET --> RG[(Redis: GEO, lastseen, latest fix)]
  W -- GEOSEARCH nearest --> RG
  API & W -- transactions --> PG[(PostgreSQL)]
  API & W -- PUBLISH --> PS[(Redis pub/sub)]
  PS --> GW --> C
  AI -- tool calls --> PG
  AI -- HTTPS --> LLM[(Gemini / Claude / OpenRouter)]
```

* **One deployable, two roles.** The same build runs the HTTP API, the dispatch worker, or both (`PROCESS_ROLE`). Locally it runs as `all`; in production you would scale API and worker separately.
* **PostgreSQL is the source of truth** for users, orders, offers, payments and the order event log.
* **Redis holds fast, disposable state:** rider positions, last-seen times, job queue, pub/sub, rate-limit counters, tracking cache. Losing it loses no orders or payments.

## 3. Modules

| Module | Path | Responsibility |
|---|---|---|
| Config | `src/config.ts` | All environment settings in one typed object |
| Database | `src/db` | Pool, `tx()` with retry on serialization/deadlock errors, migrations under an advisory lock |
| Shared libs | `src/lib` | Errors, JWT auth and roles, zod validation, geo maths, SSE helper |
| Auth | `src/modules/auth` | Register, login, seeded admin |
| Orders | `src/modules/orders` | Idempotent creation, state machine (`stateMachine.ts`), viewing rules, tracking stream |
| Riders | `src/modules/riders` | Location ingest (`locationStore.ts`), offers, accept/reject, rider stream |
| Dispatch | `src/modules/dispatch` | Queue, worker, matching and offers (`dispatcher.ts`), surge, sweepers |
| Tracking | `src/modules/tracking` | Order events, pub/sub gateway, ETA, tracking cache |
| Payments | `src/modules/payments` | Signature check, idempotent processing, mock checkout |
| Support | `src/modules/support` | AI agent, tools, providers, delay classifier |
| Admin / Eval | `src/modules/admin`, `src/modules/eval` | Stats, integrity check, delays, online riders; eval actor hook |
| Docs / UI | `src/docs/openapi.ts`, `public/` | OpenAPI at `/docs`, test console at `/`, tracking page |

The HTTP layer (`app.ts`) adds CORS, Redis-backed rate limiting, a raw-body JSON parser (needed for webhook signatures), one error handler and one 404 handler, so **every error has the same shape**:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "…", "details": {}, "request_id": "…" } }
```

## 4. Data model (PostgreSQL)

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : "places (customer)"
  restaurants ||--o{ orders : receives
  riders ||--o{ orders : delivers
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : "history"
  orders ||--o{ payment_events : "paid by"
  users ||--o{ idempotency_keys : sends
```

Constraints that carry correctness, not just indexes for speed:

| Constraint | Guarantees |
|---|---|
| `riders: CHECK (active_load >= 0 AND active_load <= capacity)` | A rider can never be over capacity, whatever the code does |
| `offers: UNIQUE (order_id) WHERE status='PENDING'` | At most one live offer per order |
| `offers: UNIQUE (order_id) WHERE status='ACCEPTED'` | At most one accepted offer per order |
| `orders.rider_id` single column + `CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'))` | One rider per order, and only once the food is ready |
| `orders.status`, `payment_status` CHECKs | No invalid states stored |
| `idempotency_keys PRIMARY KEY (user_id, key)` | One order per client key |
| `payment_events PRIMARY KEY (id)` (provider event id) | Each webhook event is processed once |

`order_events` is an append-only timeline (placed, paid, offer created, rider assigned, status changes). It feeds the AI's timeline tool and the delay classifier.

## 5. Redis keys

All keys are prefixed with `REDIS_PREFIX` (`tomato`; tests use `tomato_test`).

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO (sorted set) | Rider positions for `GEOSEARCH` |
| `riders:lastseen` | sorted set (score = ms) | Online filter and offline sweeper |
| `rider:{id}:loc` | hash | Latest fix: lat, lng, ts, speed, heading |
| `riders:dirty` | set | Riders whose position still has to be written to Postgres |
| `rider:{id}:orders` | set | Orders the rider is carrying, for fan-out without a DB read |
| `order:{id}:trk` | string (JSON) | Cached tracking snapshot for ETA on each ping |
| `ch:order:{id}`, `ch:rider:{id}` | pub/sub channels | Live events to SSE streams |
| `surge:{cell}` | string | Cached surge multiplier per area |
| `lock:{name}` | string | Sweeper locks so only one instance runs each tick |
| `tomato-bull:*` | BullMQ | Dispatch jobs and offer-timeout jobs |

## 6. Main flows

### 6.1 Order to delivery

```mermaid
sequenceDiagram
  participant Cu as Customer
  participant API
  participant PG as Postgres
  participant Pay as Payment provider
  participant Re as Restaurant
  participant Q as BullMQ
  participant W as Worker
  participant RG as Redis GEO
  participant Ri as Rider

  Cu->>API: POST /api/orders (Idempotency-Key)
  API->>PG: tx: insert order + key
  API-->>Cu: 201 PLACED
  Pay->>API: POST /api/payments/webhook (X-Signature)
  API->>PG: tx: insert event id, mark PAID, PLACED→ACCEPTED
  Re->>API: status READY
  API->>Q: enqueue dispatch
  Q->>W: dispatch job
  W->>RG: GEOSEARCH near pickup (3, 6, 10 km), online only
  W->>PG: tx: lock order + rider, insert offer (expires in 30 s)
  W->>Q: delayed job: offer timeout
  W-->>Ri: offer (rider stream / GET offers)
  Ri->>API: POST accept
  API->>PG: tx: lock order→offer→rider, conditional updates
  API-->>Ri: 200 assigned
  Ri->>API: location pings, PICKED_UP, DELIVERED
  API-->>Cu: SSE: rider_assigned, location + ETA, status
```

### 6.2 Dispatch and matching (`dispatcher.ts`)

1. Skip if the order is not `READY`, already has a rider, or has a live offer.
2. Compute **surge** near the pickup (waiting orders ÷ online riders within 3 km, clamped 1–3).
3. Search rings of **3, 6, 10 km** (plus 15 km under surge ≥ 1.5) with `GEOSEARCH`, keeping only riders seen in the last 60 s and skipping riders who declined or let this order expire in the last 2 minutes.
4. Drop riders whose `active_load + pending offers >= capacity`.
5. Rank by distance with two adjustments: a **batching** bonus for a rider already carrying a not-yet-picked-up order with a pickup within 1 km and drop within 2.5 km; a penalty for busy riders (smaller under surge, so spare capacity is used).
6. Create an offer for the best rider in a transaction. If that rider is no longer eligible, try the next.
7. No rider? The order stays `READY`; a sweeper retries every 2 s.

Offers go to **one rider at a time**. This keeps the invariant simple and is what makes "one live offer per order" enforceable by a unique index.

### 6.3 Accept, and why double assignment cannot happen

`acceptOffer` runs one transaction, locking rows in a fixed order **order → offer → rider**:

| Step | Statement | If it fails |
|---|---|---|
| Offer still live | offer `PENDING` and `expires_at > now()` (database clock) | `409 OFFER_EXPIRED` (order re-dispatched) or `409 OFFER_NOT_PENDING` |
| Order still free | order `READY` and `rider_id IS NULL` | `409 ORDER_ALREADY_ASSIGNED` |
| Rider has room | `UPDATE riders SET active_load = active_load + 1 WHERE id=$1 AND active_load < capacity` | `409 RIDER_AT_CAPACITY` (order re-dispatched) |
| Assign | `UPDATE orders SET rider_id=$r WHERE id=$o AND status='READY' AND rider_id IS NULL` | 0 rows → whole transaction rolls back |
| Close offer | offer → `ACCEPTED` | unique index allows only one per order |

* Row locks serialize concurrent accepts for the same order; conditional updates mean the loser changes nothing.
* The fixed lock order means two transactions never wait on each other in a cycle. `tx()` still retries Postgres errors 40001/40P01.
* Schema constraints (section 4) are the last line of defence.
* Accepting an offer you already won returns 200 again (idempotent retry).
* `GET /api/admin/integrity` re-checks every invariant from raw tables; the simulator calls it after every run.

### 6.4 Timeouts and offline riders

| Mechanism | Interval | Does |
|---|---|---|
| BullMQ delayed job per offer | 30 s after the offer | `PENDING → EXPIRED`, re-dispatch |
| Offer/backlog sweeper | every 2 s | Expires overdue offers (in case a job is lost), re-dispatches waiting orders |
| Offline sweeper | every 5 s | Riders silent > 60 s: removed from GEO, pending offers expired |
| Location flush | every 5 s | Writes dirty riders' latest fix to Postgres in one statement |

Each sweeper takes a Redis lock, so with several worker instances only one runs each tick. Expiry is a conditional update on `status='PENDING'`, so an expiry and a simultaneous accept cannot both win. A late accept is rejected by the `expires_at` check itself, even if every timer is late.

### 6.5 Location ingest and scaling

A ping (`POST /api/riders/:id/location`) is **one Redis Lua call**: `GEOADD` + `ZADD lastseen` + `HSET` latest fix + `SADD dirty`, atomic and O(log N). The API answers `202` without touching Postgres. If the rider carries orders, an ETA is computed from the cached tracking snapshot and `PUBLISH`ed to those orders' channels.

* Postgres gets only the **latest** fix per rider, batched every 5 s with `UPDATE … FROM unnest(...)`.
* Rate limit: 120 pings/min per rider.
* Scale-out path: stateless API instances behind a load balancer; worker as its own process; GEO keys sharded by city (dispatch never crosses cities) on Redis Cluster; read replicas for history reads.

### 6.6 Live tracking (SSE)

`GET /api/orders/:id/track` (token in header or `?token=`, because `EventSource` cannot set headers):

1. Checks the caller may view the order.
2. Sends a `snapshot` event (order, ETA, rider position).
3. Subscribes to `ch:order:{id}` through the gateway, which holds **one Redis subscription per channel per process** with reference counting, however many browsers watch.
4. Streams `status`, `payment`, `dispatch`, `rider_assigned`, `location` events; heartbeat comment every 15 s keeps proxies and ngrok from closing the connection; `retry:` makes the browser reconnect, and it gets a fresh snapshot.

Because events travel through Redis, a customer connected to instance A sees events produced by instance B.

### 6.7 ETA

`src/modules/tracking/eta.ts` returns a phase and seconds remaining:

* distance = haversine × **1.3** road factor;
* speed = EWMA of the rider's reported speed, clamped to **8–40 km/h** (20 km/h default before pings);
* **120 s** handoff at the restaurant; **15 min** default prep time;
* phases: `awaiting_payment`, `preparing`, `awaiting_rider`, `rider_to_restaurant`, `rider_to_customer`, `delivered`, `cancelled`.

It is recomputed on every ping and pushed over SSE. Known limit: no road network or traffic.

### 6.8 Payments

1. Read **raw body bytes** (kept by the custom JSON parser).
2. Parse `X-Signature: t=<unix>,v1=<hex>`; reject missing/malformed (401).
3. Reject if `|now − t| > 300 s` (401 `SIGNATURE_EXPIRED`): a captured request cannot be replayed later.
4. Compute `HMAC-SHA256(secret, "<t>.<raw body>")`, compare with `crypto.timingSafeEqual` (401 `SIGNATURE_INVALID`). Several `v1` values are accepted, for secret rotation.
5. In one transaction: insert the event id into `payment_events` (conflict → 409 `WEBHOOK_REPLAYED`, no side effects), check the amount (422 `AMOUNT_MISMATCH`), mark the order `PAID`, move it `PLACED → ACCEPTED`.

The state machine refuses `ACCEPTED` without `PAID` (`PAYMENT_REQUIRED`), so "accepted only after payment" holds whichever path tries it.

### 6.9 Order state machine

```
PLACED ──pay──▶ ACCEPTED ──▶ READY ──(dispatch + accept)──▶ PICKED_UP ──▶ DELIVERED
  │               │            │
  └───────────────┴────────────┴──▶ CANCELLED
```

Transitions, allowed roles and guards live in one pure module (`stateMachine.ts`), unit-tested on its own. Each transition runs under the order row lock. Illegal edge → 409, wrong role → 403, same status → 200 `changed:false`. `DELIVERED` / `CANCELLED` release the rider's capacity; `READY` enqueues dispatch.

### 6.10 Idempotent order creation

The order row and the `(user, Idempotency-Key)` row are written in the **same transaction** (`INSERT … ON CONFLICT DO NOTHING` on the key). A concurrent duplicate waits on the key, then rolls back its own order and returns the first one. Same key with a different body (request hash differs) → 422 `IDEMPOTENCY_KEY_REUSED`.

## 7. AI support

```mermaid
flowchart LR
  Q[POST /api/support/ask] --> P{Provider}
  P -->|key set| LLM[Gemini / Claude / OpenRouter<br/>tool-calling loop]
  P -->|no key or failure| RU[Rules engine]
  LLM -- tool calls --> T[5 tools, scoped to the caller]
  RU --> T
  T --> PG[(Postgres + live tracking)]
  LLM --> G[Grounding check]
  G --> A[answer + engine + tool_calls + facts]
  RU --> A
```

* **Tools:** `get_order_status`, `get_live_tracking`, `get_order_timeline`, `classify_delay`, `list_my_recent_orders`. Each checks the caller may see the order; the model cannot read other users' data.
* **Grounding check:** if the answer claims delivered or cancelled and the data disagrees, it is replaced with an answer built from the facts.
* **Providers:** Anthropic Messages API, or any OpenAI-compatible endpoint (`openaiCompat.ts`) for Gemini and OpenRouter. For Gemini the tool schemas are reduced to the subset it accepts. Several Gemini keys rotate round robin; a rate-limited key passes the request to the next; an overloaded or slow model falls back to the next model; any remaining failure falls back to the rules engine. The `engine` field says who answered.
* **Delay classifier** (`delays.ts`) is deterministic: stage timestamps, offer outcomes, ping age and surge produce reasons such as `KITCHEN_PREP_DELAY`, `NO_RIDERS_NEARBY`, `RIDERS_DECLINING`, `HIGH_DEMAND`, `RIDER_OFFLINE`, `IN_TRANSIT_DELAY`, with evidence. Rules rather than the LLM, so the result is consistent and testable; the LLM only explains it.

## 8. Security

* JWT (HS256) with issuer check; roles customer, restaurant, rider, admin; `requireAuth(...roles)` per route.
* Ownership checks on every read and action; another user's resource returns **404**, so ids cannot be probed.
* Passwords hashed with scrypt; admin seeded from env.
* zod validation on every body and query (400 `VALIDATION_ERROR` with field details).
* Rate limiting in Redis per user (per IP if anonymous): 1,200/min overall, 120/min location, 30/min support.
* Eval hook `POST /api/eval/actors` exists only when `EVAL_HOOKS_ENABLED=true`.
* Secrets come from `.env`, which is not committed.

## 9. Failure behaviour

| Failure | Effect | Recovery |
|---|---|---|
| Worker crash during dispatch | Job retried by BullMQ; sweeper re-dispatches waiting orders | Automatic |
| Offer-timeout job lost | 2 s sweeper expires the offer; accept checks `expires_at` anyway | Automatic |
| Rider app stops pinging | Out of search immediately after 60 s; offers expired within 5 s | Automatic |
| Duplicate / concurrent requests | Idempotency key, event id PK, conditional updates | By design |
| Redis down | Dispatch and live tracking pause; `/health` reports it; no data lost | Resumes on reconnect; sweepers catch up |
| Postgres down | API returns errors; nothing is half-written (transactions) | Resumes on reconnect |
| LLM provider down or slow | Next key → next model → rules engine | Automatic |

## 10. Verification

* **44 automated tests** (`npm test`): unit (state machine, signature, ETA, delays), API, and **race tests** (parallel accepts, capacity, accept after expiry, concurrent duplicate orders and webhooks), plus AI provider tests against fake servers.
* **Smoke check** (`npm run smoke`): about 33 end-to-end checks against a running server.
* **Simulator** (`npm run simulate`): 100 riders, 300 orders in 2 minutes, with ignored offers and duplicate accepts on purpose: 300/300 assigned, **0 double assignments**, integrity check all zeros.

## 11. Trade-offs and next steps

| Choice | Why | Next step |
|---|---|---|
| Straight-line × 1.3 for ETA | No external dependency | Routing service with traffic |
| One offer at a time per order | Simple, enforceable invariant | Parallel offers with first-accept-wins if acceptance is slow |
| Greedy nearest-rider matching | Fast and explainable | Batch optimisation over a short window |
| Single Redis | Enough for this scale | Redis Cluster, keys sharded by city |
| Latest position only in Postgres | Cheap writes | Stream full traces to a time-series store if needed |
| Mock payment checkout | Evaluation uses signed test webhooks | Real provider SDK and refunds |
