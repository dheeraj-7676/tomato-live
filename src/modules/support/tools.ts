import { query } from "../../db/pool.js";
import type { AuthUser } from "../../lib/auth.js";
import { canView, etaFor, getOrderRow, type OrderRow } from "../orders/service.js";
import { classifyDelay } from "./delays.js";

/**
 * Tools the support assistant may call. Every tool reads real data and is
 * scoped to what the asking user can see; the model never gets data it
 * did not fetch through one of these.
 */
export const TOOL_DEFS = [
  {
    name: "get_order_status",
    description:
      "Get the current status, payment status, timestamps, restaurant and rider assignment of one order. Always call this before stating any order status.",
    input_schema: {
      type: "object" as const,
      properties: { order_id: { type: "string", description: "Order UUID" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_live_tracking",
    description:
      "Get the live rider position, how old the last location ping is, and the current ETA to the customer for one order.",
    input_schema: {
      type: "object" as const,
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_order_timeline",
    description: "Get the chronological event history of an order (status changes, payment, rider offers and assignment).",
    input_schema: {
      type: "object" as const,
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "classify_delay",
    description:
      "Diagnose whether an order is late or at risk and why, from stored timestamps, rider offers and pings. Use for 'why is my order late?'.",
    input_schema: {
      type: "object" as const,
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_my_recent_orders",
    description: "List the asking user's 5 most recent orders with their status. Use when no order id was given.",
    input_schema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function load(user: AuthUser, id: unknown): Promise<OrderRow | { error: string }> {
  if (typeof id !== "string" || !UUID.test(id)) return { error: "invalid order_id" };
  const o = await getOrderRow(id);
  if (!o || !(await canView(user, o))) return { error: "order not found for this user" };
  return o;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export async function runTool(user: AuthUser, name: string, input: any): Promise<unknown> {
  if (name === "list_my_recent_orders") {
    const col = user.role === "restaurant" ? "restaurant_id" : user.role === "rider" ? "rider_id" : "customer_id";
    const where = user.role === "admin" ? "" : `WHERE o.${col} = $1`;
    const r = await query(
      `SELECT o.id, o.status, o.total, o.placed_at, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       ${where} ORDER BY o.placed_at DESC LIMIT 5`,
      user.role === "admin" ? [] : [user.id],
    );
    return { orders: r.rows.map((x) => ({ ...x, total: Number(x.total), placed_at: iso(x.placed_at) })) };
  }
  const o = await load(user, input?.order_id);
  if ("error" in o) return o;
  switch (name) {
    case "get_order_status":
      return {
        order_id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        restaurant: o.restaurant_name,
        rider_assigned: !!o.rider_id,
        total: Number(o.total),
        promised_delivery_by: iso(o.promised_at),
        cancel_reason: o.cancel_reason,
        timestamps: {
          placed_at: iso(o.placed_at),
          paid_at: iso(o.paid_at),
          accepted_at: iso(o.accepted_at),
          ready_at: iso(o.ready_at),
          rider_assigned_at: iso(o.assigned_at),
          picked_up_at: iso(o.picked_up_at),
          delivered_at: iso(o.delivered_at),
          cancelled_at: iso(o.cancelled_at),
        },
        now: new Date().toISOString(),
      };
    case "get_live_tracking": {
      const { eta, fix } = await etaFor(o);
      return {
        order_id: o.id,
        status: o.status,
        rider_assigned: !!o.rider_id,
        rider_location: fix ? { lat: fix.lat, lng: fix.lng } : null,
        last_ping_age_seconds: fix ? Math.round((Date.now() - fix.ts) / 1000) : null,
        eta_minutes: eta.eta_seconds === null ? null : Math.round(eta.eta_seconds / 60),
        eta_at: eta.eta_at,
        phase: eta.phase,
        distance_remaining_km: eta.distance_remaining_m === null ? null : Math.round(eta.distance_remaining_m / 100) / 10,
      };
    }
    case "get_order_timeline": {
      const ev = await query("SELECT type, from_status, to_status, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id", [o.id]);
      return {
        order_id: o.id,
        events: ev.rows.map((e) => ({
          type: e.type,
          from: e.from_status,
          to: e.to_status,
          at: iso(e.created_at),
          detail: e.type.startsWith("OFFER") ? { distance_m: e.data?.distance_m } : undefined,
        })),
      };
    }
    case "classify_delay":
      return classifyDelay(o);
    default:
      return { error: `unknown tool ${name}` };
  }
}
