import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { haversineM, type LatLng } from "../../lib/geo.js";
import { k, redis } from "../../redis.js";

/**
 * Rider location store (Redis).
 *
 *   riders:geo        GEO set  member=riderId            -> nearest-rider queries (GEOSEARCH)
 *   riders:lastseen   ZSET     score=last ping ms        -> offline detection (ZRANGEBYSCORE)
 *   rider:{id}:loc    HASH     lat,lng,ts,speed,heading  -> latest fix for ETA/tracking
 *   riders:dirty      SET      riderIds with new fixes   -> batched write-behind to Postgres
 *
 * A ping is one Lua call: O(log N) writes, no Postgres. Postgres gets one
 * multi-row UPDATE every few seconds with only the latest fix per rider.
 */
const GEO = () => k("riders", "geo");
const SEEN = () => k("riders", "lastseen");
const DIRTY = () => k("riders", "dirty");
const LOC = (id: string) => k("rider", id, "loc");
export const RIDER_ORDERS = (id: string) => k("rider", id, "orders");

const PING_LUA = `
local prev = redis.call('HMGET', KEYS[3], 'lat', 'lng', 'ts', 'speed')
prev[5] = redis.call('ZSCORE', KEYS[2], ARGV[1])
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[2], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'ts', ARGV[4], 'speed', ARGV[5], 'heading', ARGV[6])
redis.call('SADD', KEYS[4], ARGV[1])
return prev
`;

export interface RiderFix {
  lat: number;
  lng: number;
  ts: number;
  speed_kmh: number | null;
  heading: number | null;
}

export interface PingResult {
  fix: RiderFix;
  cameOnline: boolean;
}

/** Record one location ping. Speed is an EWMA of the measured speed between pings. */
export async function recordPing(
  riderId: string,
  p: { lat: number; lng: number; ts?: number; speed_kmh?: number | null; heading?: number | null },
): Promise<PingResult> {
  const ts = p.ts ?? Date.now();
  // Optimistically store the client speed (or blank); corrected below once we know the previous fix.
  const prev = (await redis.eval(
    PING_LUA,
    4,
    GEO(),
    SEEN(),
    LOC(riderId),
    DIRTY(),
    riderId,
    String(p.lat),
    String(p.lng),
    String(ts),
    p.speed_kmh != null ? String(p.speed_kmh) : "",
    p.heading != null ? String(p.heading) : "",
  )) as (string | null)[];

  const [pLat, pLng, pTs, pSpeed, pSeen] = prev;
  let speed: number | null = p.speed_kmh ?? null;
  const prevTs = pTs ? Number(pTs) : null;
  if (speed == null && pLat && pLng && prevTs && ts > prevTs) {
    const dt = (ts - prevTs) / 1000;
    if (dt >= 1 && dt <= 120) {
      const measured = (haversineM({ lat: Number(pLat), lng: Number(pLng) }, p) / dt) * 3.6;
      if (measured < 120) {
        const old = pSpeed ? Number(pSpeed) : null;
        speed = old && Number.isFinite(old) ? 0.6 * old + 0.4 * measured : measured;
      }
    }
    if (speed == null && pSpeed) speed = Number(pSpeed);
    if (speed != null) await redis.hset(LOC(riderId), "speed", speed.toFixed(2));
  }
  // lastseen is the source of truth for presence (the offline sweeper removes riders from it)
  const seen = pSeen ? Number(pSeen) : null;
  const cameOnline = !seen || Date.now() - seen > config.riderOfflineSec * 1000;
  return { fix: { lat: p.lat, lng: p.lng, ts, speed_kmh: speed, heading: p.heading ?? null }, cameOnline };
}

export async function getFix(riderId: string): Promise<RiderFix | null> {
  const h = await redis.hgetall(LOC(riderId));
  if (!h || !h.lat) return null;
  return {
    lat: Number(h.lat),
    lng: Number(h.lng),
    ts: Number(h.ts),
    speed_kmh: h.speed ? Number(h.speed) : null,
    heading: h.heading ? Number(h.heading) : null,
  };
}

export async function isOnline(riderId: string): Promise<boolean> {
  const s = await redis.zscore(SEEN(), riderId);
  return !!s && Date.now() - Number(s) <= config.riderOfflineSec * 1000;
}

export interface NearbyRider {
  id: string;
  distance_m: number;
}

/** Online riders within radiusKm of a point, nearest first (GEOSEARCH + lastseen filter). */
export async function nearbyOnline(c: LatLng, radiusKm: number, count = 50): Promise<NearbyRider[]> {
  const res = (await redis.call(
    "GEOSEARCH",
    GEO(),
    "FROMLONLAT",
    String(c.lng),
    String(c.lat),
    "BYRADIUS",
    String(radiusKm),
    "km",
    "ASC",
    "COUNT",
    String(count),
    "WITHDIST",
  )) as [string, string][];
  if (!res.length) return [];
  const ids = res.map((r) => r[0]);
  const seen = (await redis.call("ZMSCORE", SEEN(), ...ids)) as (string | null)[];
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const out: NearbyRider[] = [];
  res.forEach(([id, dist], i) => {
    const s = seen[i];
    if (s && Number(s) >= cutoff) out.push({ id, distance_m: Math.round(Number(dist) * 1000) });
  });
  return out;
}

export async function countOnlineNear(c: LatLng, radiusKm: number): Promise<number> {
  return (await nearbyOnline(c, radiusKm, 500)).length;
}

export async function onlineCount(): Promise<number> {
  return redis.zcount(SEEN(), Date.now() - config.riderOfflineSec * 1000, "+inf");
}

/** Remove riders silent for longer than RIDER_OFFLINE_SECONDS from the GEO index. Returns their ids. */
export async function sweepOffline(): Promise<string[]> {
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const ids = await redis.zrangebyscore(SEEN(), "-inf", cutoff, "LIMIT", 0, 5000);
  if (!ids.length) return [];
  const m = redis.multi();
  m.zrem(GEO(), ...ids);
  // only remove from lastseen if still stale (a ping may have landed meanwhile)
  m.zremrangebyscore(SEEN(), "-inf", cutoff);
  await m.exec();
  return ids;
}

/** Write-behind: flush latest fixes of riders that pinged since last flush, in ONE statement. */
export async function flushDirty(max = 5000): Promise<number> {
  const ids = (await redis.spop(DIRTY(), max)) as unknown as string[];
  if (!ids || !ids.length) return 0;
  const p = redis.pipeline();
  ids.forEach((id) => p.hmget(LOC(id), "lat", "lng", "ts"));
  const rows = (await p.exec()) ?? [];
  const idArr: string[] = [];
  const lats: number[] = [];
  const lngs: number[] = [];
  const tss: string[] = [];
  rows.forEach(([err, v], i) => {
    const [la, ln, ts] = (v as (string | null)[]) ?? [];
    if (err || !la || !ln || !ts) return;
    idArr.push(ids[i]);
    lats.push(Number(la));
    lngs.push(Number(ln));
    tss.push(new Date(Number(ts)).toISOString());
  });
  if (!idArr.length) return 0;
  await pool.query(
    `UPDATE riders r SET last_lat = u.lat, last_lng = u.lng, last_seen_at = u.ts, status = 'ONLINE'
       FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::timestamptz[]) AS u(id, lat, lng, ts)
      WHERE r.id = u.id`,
    [idArr, lats, lngs, tss],
  );
  return idArr.length;
}

export async function addActiveOrder(riderId: string, orderId: string) {
  await redis.sadd(RIDER_ORDERS(riderId), orderId);
}
export async function removeActiveOrder(riderId: string, orderId: string) {
  await redis.srem(RIDER_ORDERS(riderId), orderId);
}
export async function activeOrders(riderId: string): Promise<string[]> {
  return redis.smembers(RIDER_ORDERS(riderId));
}

/** Online riders with their latest fix (admin map). */
export async function onlineRiders(limit = 1000): Promise<({ id: string } & RiderFix)[]> {
  const ids = await redis.zrangebyscore(SEEN(), Date.now() - config.riderOfflineSec * 1000, "+inf", "LIMIT", 0, limit);
  if (!ids.length) return [];
  const p = redis.pipeline();
  ids.forEach((id) => p.hgetall(LOC(id)));
  const rows = (await p.exec()) ?? [];
  const out: ({ id: string } & RiderFix)[] = [];
  rows.forEach(([err, h]: [Error | null, any], i) => {
    if (err || !h?.lat) return;
    out.push({ id: ids[i], lat: Number(h.lat), lng: Number(h.lng), ts: Number(h.ts), speed_kmh: h.speed ? Number(h.speed) : null, heading: h.heading ? Number(h.heading) : null });
  });
  return out;
}
