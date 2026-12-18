import { Redis } from "ioredis";
import { config } from "./config.js";

/** Main command connection. */
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });

/** Builds a namespaced key. */
export const k = (...parts: (string | number)[]) => [config.redisPrefix, ...parts].join(":");

/** BullMQ needs its own connections with maxRetriesPerRequest = null. */
export function bullConnection(): Redis {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

/** Dedicated subscriber connection for pub/sub (realtime gateway). */
export function subscriberConnection(): Redis {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

/**
 * Cross-instance mutual exclusion for periodic jobs (sweepers): only one
 * process runs a given tick even with several workers deployed.
 */
export async function withRedisLock(name: string, ttlMs: number, fn: () => Promise<void>): Promise<boolean> {
  const key = k("lock", name);
  const token = Math.random().toString(36).slice(2);
  const ok = await redis.set(key, token, "PX", ttlMs, "NX");
  if (!ok) return false;
  try {
    await fn();
  } finally {
    // release only if we still own it
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      key,
      token,
    );
  }
  return true;
}
