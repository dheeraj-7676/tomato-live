# How to test Tomato Live, step by step

Everything runs on your Mac. Evaluators get an ngrok link to the same server.

## 0. One-time setup

You need Node 22, PostgreSQL 14+ and Redis 7+ (on this Mac: Homebrew Postgres 14 and Redis are already installed).

```bash
cd tomato-live            # the project folder
nvm use                   # Node 22 (from .nvmrc)
npm install
cp .env.example .env      # only the first time; then edit .env
createdb tomato           # main database (first time only)
createdb tomato_test      # database the automated tests use (first time only)
```

In `.env`, set the AI key (optional; without one the support endpoint answers with its rule engine):

```
GEMINI_API_KEY=your-google-ai-studio-key
GEMINI_API_KEY_2=optional-second-key     # rotated round robin with the first
```

## 1. Start the server

```bash
./scripts/start-local.sh
```

This starts Postgres and Redis if they are down, builds, runs migrations and starts the API and the dispatch worker on **http://localhost:3000**. Leave this terminal open. Logs also go to `logs/server.log`.

Quick check, in a second terminal:

```bash
curl localhost:3000/health
```

You should see `"status":"ok","postgres":"up","redis":"up"`.

## 2. Automated tests (44 tests)

```bash
npm test
```

They cover auth and roles, validation and the error format, the order state machine, idempotent creation, the signed webhook (forged, stale, replayed, wrong amount), Redis GEO and the 60 s offline rule, dispatch and the 30 s timeout, **race tests** (many riders accepting the same order at once, a rider at capacity, accept after timeout), SSE tracking, and the AI support (Gemini, OpenRouter, key round robin, model fallback, grounding check). The tests use the `tomato_test` database, not your main one.

Expected end: `Tests  44 passed (44)`.

## 3. End-to-end smoke check against the running server

```bash
npm run smoke
```

About 33 PASS/FAIL checks through the real HTTP API: create actors with the eval hook, place an order twice with the same Idempotency-Key, try to accept before payment, forged / valid / replayed / stale webhooks, dispatch offer, a second rider trying to steal the offer, double accept, the SSE stream, ETA, AI support, the integrity check and the 404 error format.

Expected end: `ALL CHECKS PASSED`. With a Gemini key the two AI lines start with `[gemini:gemini-3.5-flash-lite]`.

To run it against the ngrok URL instead:

```bash
BASE_URL=https://your-name.ngrok-free.app npm run smoke
```

## 4. Click through it in the browser (test console)

Open **http://localhost:3000/**. Work through the tabs from left to right. The black log panel under the map shows every API call and SSE event.

1. **Setup**: click **Create demo world**. This creates 6 riders, 3 restaurants and 3 customers through `POST /api/eval/actors`, and logs in as admin. The header should read `fleet: 6 riders pinging`: this browser tab sends each rider's location every 3 s, so they stay online.
2. **Customer**: click **Place order**. The order shows `PLACED`, the map draws pickup and drop-off.
   - Click **Re-send same request (idempotency test)**: the message says *replay: same order returned, nothing new created*.
   - Click **Pay (signed webhook)**: the order turns `ACCEPTED`, payment `PAID`.
   - Click **Replay last webhook**: log shows `409 WEBHOOK_REPLAYED`.
   - Click **Send forged webhook**: log shows `401 SIGNATURE_INVALID`.
3. **Restaurant**: click **Mark READY** on the order. The dispatch worker offers it to the nearest free rider (log: `SSE dispatch offered`).
4. **Rider**: the console switches to the rider that got the offer (`● offer waiting`) with a countdown from 30 s. Click **Accept**.
   - If you wait more than 30 s instead, the offer expires and goes to the next nearest rider.
   - With *Auto-drive* on (Setup tab) the rider drives to the restaurant, marks `PICKED_UP`, drives to the customer and marks `DELIVERED`. Raise *Simulated speed* to 200 to make it quicker.
5. **Customer** again: watch **your rider** move on the map and the ETA count down (live over SSE). In **AI support** ask *Where is my order?* or *Why is it late?*. The answer shows the engine (for example `gemini:gemini-3.5-flash-lite (key 1/2)`), the tools it called and `grounding: passed`.
6. **Admin**: **Integrity** must show `OK: no double assignment, no rider over capacity` with all zeros. Also live stats, delayed orders with their classified reason, and every online rider on the map.

Extra checks:

- **Rider goes offline**: on the Rider tab tick *Make this rider silent*. After 60 s its status turns `offline` and it gets no more offers.
- **Customer tracking page**: header link *Customer tracking page* (`/track.html`) is the plain customer view of the SSE stream.
- **API docs**: http://localhost:3000/docs lets you try every endpoint (click *Authorize* and paste a token from the Setup world or from `POST /api/auth/login`).

## 5. Load simulator (200 orders, 100 riders)

With the server running:

```bash
RIDERS=100 ORDERS=200 npm run simulate
```

It creates the actors, keeps 100 riders pinging and moving, places 200 paid orders, lets riders accept (some ignore offers so timeouts happen, some send duplicate accepts on purpose), delivers them, then prints latency figures and the integrity check. Expected end: `client-side double assignment: 0` and `PASS: zero double assignment, no rider over capacity`.

## 6. Share it with the evaluators (ngrok)

In a second terminal, with the server running:

```bash
npm run tunnel
```

(or `./scripts/tunnel.sh`, which also accepts a fixed `NGROK_DOMAIN`)

Give them the `https://….ngrok-free.app` URL it prints. Useful paths for them:

| What | Path |
|---|---|
| Test console | `/` |
| API docs | `/docs` |
| Health | `/health` |
| Eval hook | `POST /api/eval/actors` |
| Webhook | `POST /api/payments/webhook` (secret `whsec_aiopen_r2_test`) |

Keep both terminals (server and tunnel) open while they test.

## 7. Manual API test with curl (optional)

```bash
B=http://localhost:3000
A=$(curl -s -X POST $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
CT=$(echo "$A" | node -pe 'JSON.parse(require("fs").readFileSync(0)).customers[0].token')
RID=$(echo "$A" | node -pe 'JSON.parse(require("fs").readFileSync(0)).restaurants[0].id')

curl -s -X POST $B/api/orders -H "authorization: Bearer $CT" -H 'content-type: application/json' \
  -H 'Idempotency-Key: demo-1' \
  -d "{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Dosa\",\"quantity\":2,\"unit_price\":90}]}"
```

Running the last command twice returns the same order id both times. The README has the full curl walkthrough (payment webhook signing, status changes, offers, tracking).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `health` shows postgres or redis `down` | `brew services start postgresql@14` / `brew services start redis`, then restart the server |
| No offers appear | Riders must be online: keep the console tab open with *Keep all riders online* ticked, and the order must be `READY` and paid |
| AI answer shows `rules (gemini unavailable: …)` | The text in brackets is Google's error: check the key, or set another `GEMINI_MODEL` in `.env` |
| Port 3000 in use | Another copy of the server is running: stop it, or set `PORT` in `.env` |
