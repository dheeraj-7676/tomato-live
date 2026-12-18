/** Hand-written OpenAPI 3.0 document served at /docs (Swagger UI) and /openapi.json. */
const bearer = [{ bearerAuth: [] }];
const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema: unknown) => ({ "application/json": { schema } });
const err = (description: string) => ({ description, content: json(ref("Error")) });
const uuidParam = (name: string, description = "") => ({ name, in: "path", required: true, description, schema: { type: "string", format: "uuid" } });

export const openapi = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description: [
      "Order dispatch and live tracking backend.",
      "",
      "**Auth**: `Authorization: Bearer <JWT>`. Roles: customer, restaurant, rider, admin. Get tokens from `/api/auth/register`, `/api/auth/login` or the eval hook `/api/eval/actors`.",
      "",
      "**Errors** always look like `{\"error\": {\"code\": \"ORDER_NOT_FOUND\", \"message\": \"...\", \"details\": ..., \"request_id\": \"...\"}}`.",
      "",
      "**Order lifecycle**: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED; CANCELLED from PLACED/ACCEPTED (customer, restaurant, admin) or READY (restaurant, admin). A successful payment webhook auto-accepts a PLACED order; ACCEPTED is refused before payment.",
      "",
      "**Realtime**: `GET /api/orders/{id}/track` is a Server-Sent Events stream (token via header or `?token=`). Events: `snapshot`, `status`, `dispatch`, `rider_assigned`, `location` (with `eta`), `payment`.",
    ].join("\n"),
  },
  servers: [{ url: "/" }],
  tags: [
    { name: "Auth" },
    { name: "Orders" },
    { name: "Tracking" },
    { name: "Riders" },
    { name: "Payments" },
    { name: "Support (AI)" },
    { name: "Admin" },
    { name: "Eval hooks" },
  ],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    schemas: {
      Error: {
        type: "object",
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string", example: "ILLEGAL_TRANSITION" },
              message: { type: "string" },
              details: {},
              request_id: { type: "string" },
            },
          },
        },
      },
      LatLng: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } },
      OrderStatus: { type: "string", enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
      Eta: {
        type: "object",
        properties: {
          phase: { type: "string", enum: ["awaiting_payment", "preparing", "awaiting_rider", "rider_to_restaurant", "rider_to_customer", "delivered", "cancelled"] },
          eta_seconds: { type: "integer", nullable: true },
          eta_at: { type: "string", format: "date-time", nullable: true },
          distance_remaining_m: { type: "integer", nullable: true },
          rider_speed_kmh: { type: "number", nullable: true },
          basis: { type: "string" },
        },
      },
      Order: {
        type: "object",
        required: ["id", "status", "total"],
        properties: {
          id: { type: "string", format: "uuid" },
          status: ref("OrderStatus"),
          total: { type: "number", example: 450 },
          subtotal: { type: "number" },
          currency: { type: "string", example: "INR" },
          payment_status: { type: "string", enum: ["PENDING", "PAID", "FAILED", "REFUND_PENDING"] },
          customer_id: { type: "string", format: "uuid" },
          restaurant_id: { type: "string", format: "uuid" },
          rider_id: { type: "string", format: "uuid", nullable: true },
          items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, quantity: { type: "integer" }, unit_price: { type: "number" } } } },
          pickup: ref("LatLng"),
          dropoff: ref("LatLng"),
          batch_id: { type: "string", format: "uuid", nullable: true, description: "Set when batched with another order on the same rider" },
          surge_multiplier: { type: "number" },
          promised_at: { type: "string", format: "date-time" },
          timestamps: { type: "object", additionalProperties: { type: "string", format: "date-time", nullable: true } },
          eta: ref("Eta"),
          rider_location: { type: "object", nullable: true, properties: { lat: { type: "number" }, lng: { type: "number" }, updated_at: { type: "string" } } },
        },
      },
      CreateOrder: {
        type: "object",
        required: ["restaurant_id", "items"],
        properties: {
          restaurant_id: { type: "string", format: "uuid" },
          items: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["name"],
              properties: {
                name: { type: "string" },
                quantity: { type: "integer", minimum: 1, default: 1, description: "alias: qty" },
                unit_price: { type: "number", minimum: 0, description: "alias: price. If omitted, priced from the (simulated) menu." },
              },
            },
          },
          delivery_location: { allOf: [ref("LatLng")], description: "Defaults to the customer's saved location. Aliases: dropoff, delivery, drop_location." },
          notes: { type: "string" },
        },
        example: { restaurant_id: "6f1c...", items: [{ name: "Paneer Tikka", quantity: 2, unit_price: 220 }], delivery_location: { lat: 12.97, lng: 77.6 } },
      },
      Offer: {
        type: "object",
        required: ["offer_id", "order_id"],
        properties: {
          offer_id: { type: "string", format: "uuid" },
          order_id: { type: "string", format: "uuid" },
          expires_at: { type: "string", format: "date-time" },
          expires_in_seconds: { type: "integer" },
          distance_m: { type: "integer" },
          is_batch: { type: "boolean" },
          surge_multiplier: { type: "number" },
          pickup: ref("LatLng"),
          dropoff: ref("LatLng"),
        },
      },
    },
  },
  paths: {
    "/api/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Register a customer, restaurant or rider",
        requestBody: {
          required: true,
          content: json({
            type: "object",
            required: ["role", "name", "email", "password"],
            properties: {
              role: { type: "string", enum: ["customer", "restaurant", "rider"] },
              name: { type: "string" },
              email: { type: "string" },
              password: { type: "string", minLength: 6 },
              lat: { type: "number", description: "required for restaurants" },
              lng: { type: "number" },
              capacity: { type: "integer", description: "riders, default 2" },
              avg_prep_minutes: { type: "integer", description: "restaurants, default 15" },
            },
          }),
        },
        responses: { 201: { description: "Created, returns {user, token}" }, 400: err("Validation error"), 409: err("EMAIL_TAKEN") },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Log in (admin credentials come from ADMIN_EMAIL / ADMIN_PASSWORD)",
        requestBody: { required: true, content: json({ type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string" } } }) },
        responses: { 200: { description: "{user, token}" }, 401: err("Invalid credentials") },
      },
    },
    "/api/auth/me": { get: { tags: ["Auth"], security: bearer, summary: "Current user", responses: { 200: { description: "OK" }, 401: err("Unauthorized") } } },
    "/api/orders": {
      post: {
        tags: ["Orders"],
        security: bearer,
        summary: "Place an order (customer). Idempotent per Idempotency-Key.",
        description:
          "Same key + same body returns the original order (201, header `Idempotent-Replayed: true`); same key + different body → 422 IDEMPOTENCY_KEY_REUSED. Concurrent duplicates are serialized on a unique key, so exactly one order is created.",
        parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 255 } }],
        requestBody: { required: true, content: json(ref("CreateOrder")) },
        responses: {
          201: { description: "Order created (or idempotent replay)", content: json(ref("Order")) },
          400: err("VALIDATION_ERROR / IDEMPOTENCY_KEY_REQUIRED"),
          401: err("UNAUTHORIZED"),
          403: err("FORBIDDEN"),
          404: err("RESTAURANT_NOT_FOUND"),
          422: err("IDEMPOTENCY_KEY_REUSED"),
        },
      },
      get: {
        tags: ["Orders"],
        security: bearer,
        summary: "List my orders (scoped by role; admin sees all)",
        parameters: [
          { name: "status", in: "query", schema: ref("OrderStatus") },
          { name: "limit", in: "query", schema: { type: "integer", default: 50 } },
        ],
        responses: { 200: { description: "{orders: Order[]}" } },
      },
    },
    "/api/orders/{id}": {
      get: {
        tags: ["Orders"],
        security: bearer,
        summary: "Get an order with live rider location and ETA",
        parameters: [uuidParam("id")],
        responses: { 200: { description: "OK", content: json(ref("Order")) }, 404: err("ORDER_NOT_FOUND") },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        tags: ["Orders"],
        security: bearer,
        summary: "Move an order through the state machine",
        description:
          "Restaurant: ACCEPTED (requires payment), READY, CANCELLED (before pickup). Assigned rider: PICKED_UP, DELIVERED. Customer: CANCELLED while PLACED/ACCEPTED. Admin: any legal edge. Illegal edges → 409 ILLEGAL_TRANSITION; wrong role → 403 FORBIDDEN_TRANSITION. Re-sending the current status is an idempotent no-op (`changed: false`). READY enqueues dispatch.",
        parameters: [uuidParam("id")],
        requestBody: { required: true, content: json({ type: "object", required: ["status"], properties: { status: ref("OrderStatus"), reason: { type: "string" } } }) },
        responses: {
          200: { description: "Updated order", content: json(ref("Order")) },
          400: err("VALIDATION_ERROR"),
          403: err("FORBIDDEN / FORBIDDEN_TRANSITION"),
          404: err("ORDER_NOT_FOUND"),
          409: err("ILLEGAL_TRANSITION / PAYMENT_REQUIRED / NO_RIDER_ASSIGNED"),
        },
      },
    },
    "/api/orders/{id}/events": {
      get: { tags: ["Orders"], security: bearer, summary: "Order timeline (audit log)", parameters: [uuidParam("id")], responses: { 200: { description: "{events: [...]}" } } },
    },
    "/api/orders/{id}/track": {
      get: {
        tags: ["Tracking"],
        security: bearer,
        summary: "Live tracking stream (Server-Sent Events)",
        description:
          "`curl -N -H 'Authorization: Bearer <customer token>' /api/orders/<id>/track` or `new EventSource('/api/orders/<id>/track?token=<jwt>')`.\n\nEvents (each `data:` is JSON):\n- `snapshot`: full order + rider_location + eta on connect\n- `status`: {status, from, eta}\n- `dispatch`: {state: 'offered', distance_m}\n- `rider_assigned`: {rider_id, eta}\n- `location`: {lat, lng, speed_kmh, eta} on every rider ping (~5 s)\n- `payment`: {payment_status}\nHeartbeat comments every 15 s.",
        parameters: [uuidParam("id"), { name: "token", in: "query", schema: { type: "string" }, description: "JWT, alternative to the Authorization header" }],
        responses: { 200: { description: "text/event-stream", content: { "text/event-stream": { schema: { type: "string" } } } }, 404: err("ORDER_NOT_FOUND") },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        tags: ["Riders"],
        security: bearer,
        summary: "Location ping (every ~5 s). Stored in Redis GEO; never a synchronous Postgres write.",
        parameters: [uuidParam("id", "rider id (must be the caller)")],
        requestBody: { required: true, content: json({ type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" }, speed_kmh: { type: "number" }, heading: { type: "number" } } }) },
        responses: { 202: { description: "Accepted" }, 400: err("VALIDATION_ERROR"), 403: err("FORBIDDEN"), 429: err("RATE_LIMITED") },
      },
    },
    "/api/riders/{id}": {
      get: { tags: ["Riders"], security: bearer, summary: "Rider state: online, load/capacity, location, active orders", parameters: [uuidParam("id")], responses: { 200: { description: "OK" } } },
    },
    "/api/riders/{id}/offers": {
      get: {
        tags: ["Riders"],
        security: bearer,
        summary: "Pending (unexpired) offers for this rider",
        parameters: [uuidParam("id")],
        responses: { 200: { description: "OK", content: json({ type: "object", properties: { offers: { type: "array", items: ref("Offer") } } }) } },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        tags: ["Riders"],
        security: bearer,
        summary: "Accept an offer (atomic; safe under concurrency)",
        description:
          "Exactly one rider can ever hold an order and no rider exceeds capacity. Accepting after the 30 s window → 409 OFFER_EXPIRED (the order has already moved on). Re-accepting an offer you already accepted is idempotent.",
        parameters: [uuidParam("id"), uuidParam("offerId")],
        responses: {
          200: { description: "{offer_id, order_id, status: 'ACCEPTED', order}" },
          404: err("OFFER_NOT_FOUND"),
          409: err("OFFER_EXPIRED / OFFER_NOT_PENDING / ORDER_ALREADY_ASSIGNED / RIDER_AT_CAPACITY"),
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/reject": {
      post: { tags: ["Riders"], security: bearer, summary: "Decline an offer; it moves to the next rider immediately", parameters: [uuidParam("id"), uuidParam("offerId")], responses: { 200: { description: "OK" }, 409: err("OFFER_NOT_PENDING") } },
    },
    "/api/riders/{id}/stream": {
      get: { tags: ["Tracking"], security: bearer, summary: "Rider SSE stream: offer, offer_expired, order_closed", parameters: [uuidParam("id")], responses: { 200: { description: "text/event-stream" } } },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Payment provider webhook (signed)",
        description:
          "Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>`. Rejected: missing/malformed (401 SIGNATURE_MISSING/MALFORMED), wrong signature (401 SIGNATURE_INVALID), timestamp older than 5 min (401 SIGNATURE_EXPIRED), already-processed event id (409 WEBHOOK_REPLAYED, no side effects). Amount must equal the order total (major or minor units) else 422 AMOUNT_MISMATCH.",
        parameters: [{ name: "X-Signature", in: "header", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: json({
            type: "object",
            required: ["id", "type", "data"],
            properties: {
              id: { type: "string", example: "evt_123" },
              type: { type: "string", enum: ["payment.succeeded", "payment.failed"] },
              data: { type: "object", properties: { order_id: { type: "string", format: "uuid" }, amount: { type: "number" } } },
            },
          }),
        },
        responses: { 200: { description: "Processed" }, 401: err("Bad signature"), 404: err("ORDER_NOT_FOUND"), 409: err("WEBHOOK_REPLAYED"), 422: err("AMOUNT_MISMATCH") },
      },
    },
    "/api/payments/mock/checkout": {
      post: {
        tags: ["Payments"],
        security: bearer,
        summary: "Demo: act as the payment provider and send a signed payment.succeeded webhook for my order",
        requestBody: { required: true, content: json({ type: "object", required: ["order_id"], properties: { order_id: { type: "string", format: "uuid" } } }) },
        responses: { 200: { description: "Webhook result" } },
      },
    },
    "/api/support/ask": {
      post: {
        tags: ["Support (AI)"],
        security: bearer,
        summary: "Ask 'where is my order?' / 'why is it late?' — answered via tool calls over real order data",
        description:
          "Uses Claude with tools (get_order_status, get_live_tracking, get_order_timeline, classify_delay, list_my_recent_orders). Each answer returns `tool_calls` and the `facts` it is grounded on; a post-check replaces any answer claiming a status the data doesn't show. Without an API key a deterministic engine answers from the same tools.",
        requestBody: { required: true, content: json({ type: "object", required: ["question"], properties: { question: { type: "string" }, order_id: { type: "string", format: "uuid" } } }) },
        responses: { 200: { description: "{answer, intent, order_id, engine, facts, tool_calls, grounding_check}" } },
      },
    },
    "/api/support/classify-delay": {
      post: {
        tags: ["Support (AI)"],
        security: bearer,
        summary: "Classify why an order is late (rule-based from timestamps, offers, rider pings)",
        requestBody: { required: true, content: json({ type: "object", required: ["order_id"], properties: { order_id: { type: "string", format: "uuid" } } }) },
        responses: { 200: { description: "{is_late, minutes_late, primary_reason, contributing, evidence}" } },
      },
    },
    "/api/admin/delays": {
      get: { tags: ["Admin"], security: bearer, summary: "Ops: late / at-risk orders with classified delay reasons", responses: { 200: { description: "OK" } } },
    },
    "/api/admin/riders": { get: { tags: ["Admin"], security: bearer, summary: "Online riders with live location and load (ops map)", responses: { 200: { description: "OK" } } } },
    "/api/admin/stats": { get: { tags: ["Admin"], security: bearer, summary: "Counts, rider load, queue depth", responses: { 200: { description: "OK" } } } },
    "/api/admin/integrity": {
      get: { tags: ["Admin"], security: bearer, summary: "Invariant check: double assignment / over-capacity counts (all must be 0)", responses: { 200: { description: "OK" } } },
    },
    "/api/admin/surge": {
      get: {
        tags: ["Admin"],
        security: bearer,
        summary: "Surge multiplier around a point",
        parameters: [
          { name: "lat", in: "query", required: true, schema: { type: "number" } },
          { name: "lng", in: "query", required: true, schema: { type: "number" } },
        ],
        responses: { 200: { description: "OK" } },
      },
    },
    "/api/eval/actors": {
      post: {
        tags: ["Eval hooks"],
        summary: "Create test actors (enabled with EVAL_HOOKS_ENABLED=true)",
        requestBody: {
          required: true,
          content: json({
            type: "object",
            properties: {
              riders: { type: "integer" },
              restaurants: { type: "integer" },
              customers: { type: "integer" },
              near: ref("LatLng"),
              rider_capacity: { type: "integer", default: 2 },
            },
            example: { riders: 5, restaurants: 2, customers: 3, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
          }),
        },
        responses: { 201: { description: "{riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}]}" }, 404: err("Disabled") },
      },
    },
    "/health": { get: { tags: ["Admin"], summary: "Liveness + dependency check", responses: { 200: { description: "OK" } } } },
  },
};
