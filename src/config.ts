import "dotenv/config";

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function str(name: string, def: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? def : v;
}

/** Collect every configured Gemini key, de-duplicated, in order. */
function geminiKeys(): string[] {
  const raw = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEYS,
    ...Array.from({ length: 8 }, (_, i) => process.env[`GEMINI_API_KEY_${i + 2}`]),
    process.env.GOOGLE_API_KEY,
  ];
  const keys = raw.flatMap((v) => (v ?? "").split(",")).map((k) => k.trim()).filter(Boolean);
  return [...new Set(keys)];
}

export const config = {
  env: str("NODE_ENV", "development"),
  port: num("PORT", 3000),
  host: str("HOST", "0.0.0.0"),
  /** api = HTTP only, worker = queue worker + sweepers only, all = both in one process */
  role: str("PROCESS_ROLE", "all") as "api" | "worker" | "all",
  logLevel: str("LOG_LEVEL", "info"),

  databaseUrl: str("DATABASE_URL", "postgres://localhost:5432/tomato"),
  dbPoolMax: num("DB_POOL_MAX", 30),
  redisUrl: str("REDIS_URL", "redis://127.0.0.1:6379"),
  /** Prefix for every Redis key, so tests and dev can share one Redis safely. */
  redisPrefix: str("REDIS_PREFIX", "tomato"),

  jwtSecret: str("JWT_SECRET", "dev-only-change-me-please-32-bytes-min"),
  jwtTtl: str("JWT_TTL", "7d"),
  adminEmail: str("ADMIN_EMAIL", "admin@tomato.local"),
  adminPassword: str("ADMIN_PASSWORD", "admin123"),

  evalHooksEnabled: bool("EVAL_HOOKS_ENABLED", false),

  webhookSecret: str("PAYMENT_WEBHOOK_SECRET", "whsec_aiopen_r2_test"),
  webhookToleranceSec: num("WEBHOOK_TOLERANCE_SECONDS", 300),
  /** HTTP status returned for a replayed (already processed) event id. */
  webhookReplayStatus: num("WEBHOOK_REPLAY_STATUS", 409),
  /** If true, a successful payment moves PLACED -> ACCEPTED automatically. */
  autoAcceptOnPayment: bool("AUTO_ACCEPT_ON_PAYMENT", true),

  offerTtlSec: num("OFFER_TTL_SECONDS", 30),
  riderOfflineSec: num("RIDER_OFFLINE_SECONDS", 60),
  dispatchRadiiKm: str("DISPATCH_RADII_KM", "3,6,10")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => n > 0),
  dispatchConcurrency: num("DISPATCH_CONCURRENCY", 16),
  dispatchSweepMs: num("DISPATCH_SWEEP_MS", 2000),
  /** Batching: max distance between pickups / drops for two orders to share a rider. */
  batchPickupKm: num("BATCH_PICKUP_KM", 1.0),
  batchDropKm: num("BATCH_DROP_KM", 2.5),
  batchingEnabled: bool("BATCHING_ENABLED", true),

  avgSpeedKmh: num("AVG_RIDER_SPEED_KMH", 20),
  roadFactor: num("ROAD_FACTOR", 1.3),
  handoffSec: num("PICKUP_HANDOFF_SECONDS", 120),
  defaultPrepSec: num("DEFAULT_PREP_SECONDS", 900),

  rateLimitEnabled: bool("RATE_LIMIT_ENABLED", true),
  rateLimitMax: num("RATE_LIMIT_MAX", 1200),
  rateLimitWindowMs: num("RATE_LIMIT_WINDOW_MS", 60_000),
  locationRateLimitMax: num("LOCATION_RATE_LIMIT_MAX", 120),

  aiEnabled: bool("AI_ENABLED", true),
  /** auto | anthropic | gemini | openrouter | rules */
  aiProvider: str("AI_PROVIDER", "auto") as "auto" | "anthropic" | "gemini" | "openrouter" | "rules",
  // Google AI Studio key, via Gemini's OpenAI-compatible endpoint (GOOGLE_API_KEY also accepted)
  // one or more keys, used round robin: GEMINI_API_KEY (comma-separated allowed), GEMINI_API_KEY_2 … _9, GEMINI_API_KEYS
  geminiApiKeys: geminiKeys(),
  geminiModel: str("GEMINI_MODEL", "gemini-3.5-flash-lite"),
  /** tried in order when the main model is overloaded (503/429), errors (5xx) or times out */
  geminiFallbackModels: str("GEMINI_FALLBACK_MODELS", "gemini-3.1-flash-lite")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  aiRequestTimeoutMs: num("AI_REQUEST_TIMEOUT_MS", 20_000),
  geminiBaseUrl: str("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai"),
  anthropicModel: str("AI_MODEL", "claude-opus-5-5"),
  openrouterApiKey: str("OPENROUTER_API_KEY", ""),
  openrouterModel: str("OPENROUTER_MODEL", "anthropic/claude-opus-5.5"),
  openrouterBaseUrl: str("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
  openrouterReferer: str("OPENROUTER_REFERER", "http://localhost:3000"),

  defaultCity: {
    lat: num("DEFAULT_LAT", 12.9716),
    lng: num("DEFAULT_LNG", 77.5946),
  },
};

export type Config = typeof config;
