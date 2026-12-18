import type { Role } from "../../lib/auth.js";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** The only legal edges. Terminal states have none. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

/**
 * Who may drive each edge. Ownership (the restaurant of the order, the
 * assigned rider, the ordering customer) is checked separately.
 *
 * Cancellation rules:
 *  - customer: only before the kitchen finishes (PLACED, ACCEPTED)
 *  - restaurant: before pickup (PLACED, ACCEPTED, READY)
 *  - admin: any non-terminal state before pickup
 *  - nobody can cancel once the food is PICKED_UP
 */
const ACTORS: Record<string, Role[]> = {
  "PLACED>ACCEPTED": ["restaurant", "admin"],
  "ACCEPTED>READY": ["restaurant", "admin"],
  "READY>PICKED_UP": ["rider", "admin"],
  "PICKED_UP>DELIVERED": ["rider", "admin"],
  "PLACED>CANCELLED": ["customer", "restaurant", "admin"],
  "ACCEPTED>CANCELLED": ["customer", "restaurant", "admin"],
  "READY>CANCELLED": ["restaurant", "admin"],
};

export interface TransitionCheck {
  ok: boolean;
  code?: string;
  message?: string;
  status?: number;
}

export function isStatus(s: unknown): s is OrderStatus {
  return typeof s === "string" && (ORDER_STATUSES as readonly string[]).includes(s);
}

/** Pure rule check (no I/O) so it is trivially unit-testable. */
export function checkTransition(
  from: OrderStatus,
  to: OrderStatus,
  role: Role,
  ctx: { paid: boolean; hasRider: boolean },
): TransitionCheck {
  if (!TRANSITIONS[from].includes(to)) {
    return {
      ok: false,
      status: 409,
      code: "ILLEGAL_TRANSITION",
      message: `Cannot move order from ${from} to ${to}. Allowed from ${from}: ${TRANSITIONS[from].join(", ") || "none (terminal)"}`,
    };
  }
  const roles = ACTORS[`${from}>${to}`] ?? [];
  if (!roles.includes(role)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_TRANSITION",
      message: `Role '${role}' cannot move an order from ${from} to ${to}`,
    };
  }
  if (to === "ACCEPTED" && !ctx.paid) {
    return { ok: false, status: 409, code: "PAYMENT_REQUIRED", message: "Order cannot be accepted before payment succeeds" };
  }
  if (to === "PICKED_UP" && !ctx.hasRider) {
    return { ok: false, status: 409, code: "NO_RIDER_ASSIGNED", message: "Order has no assigned rider yet" };
  }
  return { ok: true };
}
