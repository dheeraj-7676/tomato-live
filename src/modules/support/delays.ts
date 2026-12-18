import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { roadM, travelSec } from "../../lib/geo.js";
import { surgeAt } from "../dispatch/surge.js";
import type { OrderRow } from "../orders/service.js";
import { getFix } from "../riders/locationStore.js";

/**
 * Delay classification for ops. Deterministic and computed only from stored
 * facts (timestamps, offers, rider pings), so it is explainable and testable;
 * the LLM only phrases it.
 */
export const DELAY_REASONS = {
  PAYMENT_PENDING: "Customer payment has not been confirmed yet",
  RESTAURANT_ACCEPTANCE_DELAY: "Restaurant is slow to accept the order",
  KITCHEN_PREP_DELAY: "Food preparation is taking longer than the restaurant's usual prep time",
  NO_RIDERS_NEARBY: "No online riders are near the restaurant",
  RIDERS_DECLINING: "Offers to nearby riders were declined or timed out",
  WAITING_FOR_RIDER: "Order is ready and dispatch is still finding a rider",
  HIGH_DEMAND: "Demand near the restaurant is higher than available riders (surge)",
  RIDER_PICKUP_DELAY: "Assigned rider is taking longer than expected to reach the restaurant",
  RIDER_OFFLINE: "Assigned rider's location updates have stopped",
  IN_TRANSIT_DELAY: "Rider is taking longer than expected on the way to the customer",
  ON_TIME: "Order is on track",
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayClassification {
  order_id: string;
  status: string;
  is_late: boolean;
  minutes_late: number;
  promised_at: string;
  primary_reason: DelayReason;
  primary_reason_text: string;
  contributing: DelayReason[];
  evidence: Record<string, unknown>;
}

const sec = (a: Date | null, b: Date | number | null) => (a && b ? (new Date(b).getTime() - new Date(a).getTime()) / 1000 : null);

export async function classifyDelay(o: OrderRow): Promise<DelayClassification> {
  const now = Date.now();
  const end = o.delivered_at ? new Date(o.delivered_at).getTime() : now;
  const promised = new Date(o.promised_at).getTime();
  const minutesLate = Math.max(0, Math.round((end - promised) / 60000));
  const prep = o.avg_prep_sec ?? config.defaultPrepSec;

  const offers = await query<{ status: string; n: number }>(
    "SELECT status, count(*) AS n FROM offers WHERE order_id = $1 GROUP BY status",
    [o.id],
  );
  const offerCounts = Object.fromEntries(offers.rows.map((r) => [r.status, r.n]));
  const declined = (offerCounts.EXPIRED ?? 0) + (offerCounts.REJECTED ?? 0);
  const fix = o.rider_id ? await getFix(o.rider_id) : null;
  const pingAgeSec = fix ? Math.round((now - fix.ts) / 1000) : null;
  const surge = await surgeAt({ lat: o.pickup_lat, lng: o.pickup_lng });

  // overrun (seconds beyond expectation) for each stage reached so far
  const overruns: Partial<Record<DelayReason, number>> = {};
  const add = (r: DelayReason, v: number | null) => {
    if (v !== null && v > 0) overruns[r] = Math.max(overruns[r] ?? 0, v);
  };

  const payWait = sec(o.placed_at, o.paid_at ?? (o.status === "PLACED" ? now : null));
  add("PAYMENT_PENDING", payWait !== null ? payWait - 300 : null);
  if (o.paid_at) add("RESTAURANT_ACCEPTANCE_DELAY", (sec(o.paid_at, o.accepted_at ?? (o.status === "PLACED" ? now : null)) ?? 0) - 300);
  if (o.accepted_at) add("KITCHEN_PREP_DELAY", (sec(o.accepted_at, o.ready_at ?? (o.status === "ACCEPTED" ? now : null)) ?? 0) - prep - 300);
  if (o.ready_at) {
    const waitRider = sec(o.ready_at, o.assigned_at ?? (o.status === "READY" ? now : null)) ?? 0;
    const over = waitRider - 180;
    if (over > 0) {
      const nearby = surge.supply;
      if (!o.assigned_at && nearby === 0) add("NO_RIDERS_NEARBY", over);
      else if (declined >= 2) add("RIDERS_DECLINING", over);
      else add("WAITING_FOR_RIDER", over);
    }
  }
  if (o.assigned_at) {
    const expected = 600 + config.handoffSec;
    add("RIDER_PICKUP_DELAY", (sec(o.assigned_at, o.picked_up_at ?? (o.status === "READY" ? now : null)) ?? 0) - expected - 300);
  }
  if (o.picked_up_at) {
    const expected = travelSec(roadM({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng }));
    add("IN_TRANSIT_DELAY", (sec(o.picked_up_at, o.delivered_at ?? (o.status === "PICKED_UP" ? now : null)) ?? 0) - expected - 300);
  }
  if (o.rider_id && (o.status === "READY" || o.status === "PICKED_UP") && pingAgeSec !== null && pingAgeSec > config.riderOfflineSec) {
    overruns.RIDER_OFFLINE = Math.max(overruns.RIDER_OFFLINE ?? 0, pingAgeSec, 1e6); // dominant when present
  }

  const ranked = (Object.entries(overruns) as [DelayReason, number][]).sort((a, b) => b[1] - a[1]).map(([r]) => r);
  if (surge.multiplier >= 1.5 && !ranked.includes("HIGH_DEMAND")) ranked.push("HIGH_DEMAND");
  const atRisk = ranked.length > 0;
  const primary: DelayReason = minutesLate > 0 || atRisk ? ranked[0] ?? "HIGH_DEMAND" : "ON_TIME";

  return {
    order_id: o.id,
    status: o.status,
    is_late: minutesLate > 0,
    minutes_late: minutesLate,
    promised_at: new Date(o.promised_at).toISOString(),
    primary_reason: ranked.length || minutesLate > 0 ? primary : "ON_TIME",
    primary_reason_text: DELAY_REASONS[ranked.length || minutesLate > 0 ? primary : "ON_TIME"],
    contributing: ranked.slice(1),
    evidence: {
      stage_overruns_sec: Object.fromEntries(Object.entries(overruns).map(([k, v]) => [k, Math.min(Math.round(v as number), 86400)])),
      offers: offerCounts,
      rider_last_ping_age_sec: pingAgeSec,
      surge,
      dispatch_attempts: o.dispatch_attempts,
    },
  };
}
