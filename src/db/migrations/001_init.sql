-- Tomato Live schema. Postgres is the source of truth for orders, offers and
-- assignments. High-frequency rider locations live in Redis (GEO) and are
-- flushed here in batches (riders.last_*), never per ping.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  -- default delivery location for customers
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  lat           double precision NOT NULL,
  lng           double precision NOT NULL,
  avg_prep_sec  integer NOT NULL DEFAULT 900
);

CREATE TABLE IF NOT EXISTS riders (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  capacity      integer NOT NULL DEFAULT 2 CHECK (capacity > 0),
  -- number of orders currently assigned and not yet delivered/cancelled
  active_load   integer NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE','OFFLINE')),
  last_lat      double precision,
  last_lng      double precision,
  last_seen_at  timestamptz,
  -- hard invariant: a rider can never carry more than capacity
  CONSTRAINT rider_load_within_capacity CHECK (active_load >= 0 AND active_load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       uuid NOT NULL REFERENCES users(id),
  restaurant_id     uuid NOT NULL REFERENCES restaurants(id),
  rider_id          uuid REFERENCES riders(id),
  status            text NOT NULL DEFAULT 'PLACED'
                    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status    text NOT NULL DEFAULT 'PENDING'
                    CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
  items             jsonb NOT NULL,
  subtotal          numeric(12,2) NOT NULL,
  total             numeric(12,2) NOT NULL,
  currency          text NOT NULL DEFAULT 'INR',
  pickup_lat        double precision NOT NULL,
  pickup_lng        double precision NOT NULL,
  drop_lat          double precision NOT NULL,
  drop_lng          double precision NOT NULL,
  notes             text,
  cancel_reason     text,
  batch_id          uuid,
  surge_multiplier  numeric(4,2) NOT NULL DEFAULT 1.0,
  dispatch_attempts integer NOT NULL DEFAULT 0,
  promised_at       timestamptz NOT NULL,
  placed_at         timestamptz NOT NULL DEFAULT now(),
  paid_at           timestamptz,
  accepted_at       timestamptz,
  ready_at          timestamptz,
  assigned_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- an order can only have a rider once it is READY or later
  CONSTRAINT rider_only_after_ready CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'))
);

CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_idx ON orders (restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
-- the dispatch sweeper scans this tiny partial index
CREATE INDEX IF NOT EXISTS orders_awaiting_rider_idx ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id       uuid NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  order_id      uuid NOT NULL REFERENCES orders(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS offers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id),
  rider_id      uuid NOT NULL REFERENCES riders(id),
  status        text NOT NULL DEFAULT 'PENDING'
                CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED')),
  distance_m    integer,
  is_batch      boolean NOT NULL DEFAULT false,
  surge         numeric(4,2) NOT NULL DEFAULT 1.0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  responded_at  timestamptz
);

-- At most ONE live offer per order, and at most ONE accepted offer per order.
-- These are the database-level guarantees behind "never two riders for one order".
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id);
CREATE INDEX IF NOT EXISTS offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid,
  actor_role  text,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id           text PRIMARY KEY,           -- provider event id: replay protection
  type         text NOT NULL,
  order_id     uuid,
  amount       numeric(12,2),
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
