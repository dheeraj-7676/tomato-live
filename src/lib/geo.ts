import { config } from "../config.js";

export interface LatLng {
  lat: number;
  lng: number;
}

const R = 6371_000; // metres
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Initial bearing a -> b in degrees [0, 360). */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Road-distance estimate from straight-line distance. */
export const roadM = (a: LatLng, b: LatLng) => haversineM(a, b) * config.roadFactor;

/** Seconds to travel `metres` at `speedKmh`. */
export const travelSec = (metres: number, speedKmh = config.avgSpeedKmh) => metres / ((speedKmh * 1000) / 3600);

/** Random point within `radiusM` of a centre (uniform over the disc). */
export function randomNear(c: LatLng, radiusM: number): LatLng {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(t)) / 111_320;
  const dLng = (r * Math.sin(t)) / (111_320 * Math.cos(rad(c.lat)));
  return { lat: c.lat + dLat, lng: c.lng + dLng };
}

/** Move from `from` towards `to` by `metres` (straight line); returns `to` if within reach. */
export function stepTowards(from: LatLng, to: LatLng, metres: number): LatLng {
  const d = haversineM(from, to);
  if (d <= metres || d === 0) return { ...to };
  const f = metres / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}
