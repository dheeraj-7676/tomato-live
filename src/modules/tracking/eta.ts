import { config } from "../../config.js";
import { roadM, travelSec, type LatLng } from "../../lib/geo.js";

export interface EtaInput {
  status: string;
  rider_id: string | null;
  pickup: LatLng;
  drop: LatLng;
  accepted_at?: Date | string | null;
  placed_at?: Date | string | null;
  prep_sec?: number;
}

export interface Eta {
  phase: "awaiting_payment" | "preparing" | "awaiting_rider" | "rider_to_restaurant" | "rider_to_customer" | "delivered" | "cancelled";
  eta_seconds: number | null;
  eta_at: string | null;
  distance_remaining_m: number | null;
  rider_speed_kmh: number | null;
  basis: string;
}

/** Typical wait for a rider to reach the restaurant when none is assigned yet. */
const UNASSIGNED_RIDER_SEC = 300;

const clampSpeed = (s?: number | null) =>
  s && Number.isFinite(s) && s > 0 ? Math.min(40, Math.max(8, s)) : config.avgSpeedKmh;

/**
 * ETA to the customer's door. Uses the rider's live position and measured
 * speed (EWMA from pings) once assigned, otherwise prep + typical pickup wait.
 */
export function computeEta(o: EtaInput, rider?: { lat: number; lng: number; speed_kmh?: number | null } | null): Eta {
  const now = Date.now();
  const speed = clampSpeed(rider?.speed_kmh);
  const leg2 = roadM(o.pickup, o.drop);
  const mk = (phase: Eta["phase"], sec: number | null, dist: number | null, basis: string): Eta => ({
    phase,
    eta_seconds: sec === null ? null : Math.max(0, Math.round(sec)),
    eta_at: sec === null ? null : new Date(now + Math.max(0, sec) * 1000).toISOString(),
    distance_remaining_m: dist === null ? null : Math.round(dist),
    rider_speed_kmh: rider ? Math.round(speed * 10) / 10 : null,
    basis,
  });

  const prep = o.prep_sec ?? config.defaultPrepSec;
  switch (o.status) {
    case "DELIVERED":
      return mk("delivered", 0, 0, "delivered");
    case "CANCELLED":
      return mk("cancelled", null, null, "cancelled");
    case "PLACED":
      return mk("awaiting_payment", prep + UNASSIGNED_RIDER_SEC + config.handoffSec + travelSec(leg2), leg2, "prep estimate + typical rider wait + road distance");
    case "ACCEPTED": {
      const since = o.accepted_at ? (now - new Date(o.accepted_at).getTime()) / 1000 : 0;
      const prepLeft = Math.max(60, prep - since);
      return mk("preparing", prepLeft + config.handoffSec + travelSec(leg2), leg2, "remaining prep time + road distance");
    }
    case "READY": {
      if (!o.rider_id || !rider) {
        return mk("awaiting_rider", UNASSIGNED_RIDER_SEC + config.handoffSec + travelSec(leg2), leg2, "typical rider wait + road distance");
      }
      const leg1 = roadM(rider, o.pickup);
      return mk("rider_to_restaurant", travelSec(leg1, speed) + config.handoffSec + travelSec(leg2, speed), leg1 + leg2, "live rider position and speed");
    }
    case "PICKED_UP": {
      if (!rider) return mk("rider_to_customer", travelSec(leg2), leg2, "road distance (no live position)");
      const d = roadM(rider, o.drop);
      return mk("rider_to_customer", travelSec(d, speed), d, "live rider position and speed");
    }
    default:
      return mk("preparing", null, null, "unknown");
  }
}
