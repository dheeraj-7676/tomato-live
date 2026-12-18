import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { config } from "./config.js";
import { pool } from "./db/pool.js";
import { openapi } from "./docs/openapi.js";
import { AppError } from "./lib/errors.js";
import adminRoutes from "./modules/admin/routes.js";
import authRoutes from "./modules/auth/routes.js";
import evalRoutes from "./modules/eval/routes.js";
import orderRoutes from "./modules/orders/routes.js";
import paymentRoutes from "./modules/payments/routes.js";
import riderRoutes from "./modules/riders/routes.js";
import supportRoutes from "./modules/support/routes.js";
import { redis } from "./redis.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : { level: config.logLevel, transport: config.env === "development" ? { target: "pino-pretty", options: { singleLine: true } } : undefined },
    genReqId: () => crypto.randomUUID(),
    trustProxy: true, // behind ngrok
    bodyLimit: 1_000_000,
  });

  // Keep the raw body: the payment webhook signature is computed over the exact bytes.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = typeof body === "string" ? body : body.toString("utf8");
    (req as any).rawBody = raw;
    if (!raw.trim()) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      done(new AppError(400, "INVALID_JSON", "Request body is not valid JSON"), undefined);
    }
  });

  await app.register(cors, { origin: true, exposedHeaders: ["Idempotent-Replayed", "X-Request-Id"] });

  if (config.rateLimitEnabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.rateLimitMax,
      timeWindow: config.rateLimitWindowMs,
      redis,
      nameSpace: `${config.redisPrefix}:rl:`,
      // per authenticated user (cheap unverified decode just for bucketing), else per IP
      keyGenerator: (req) => {
        const h = req.headers.authorization;
        if (h?.startsWith("Bearer ")) {
          const sub = (jwt.decode(h.slice(7)) as any)?.sub;
          if (sub) return `u:${sub}`;
        }
        return `ip:${req.ip}`;
      },
      allowList: (req) => {
        const u = req.url;
        return u.startsWith("/api/eval") || u.startsWith("/docs") || u === "/health" || u.startsWith("/openapi");
      },
      errorResponseBuilder: (_req, ctx) =>
        new AppError(429, "RATE_LIMITED", `Too many requests, retry in ${Math.ceil(ctx.ttl / 1000)}s`, { limit: ctx.max }),
    });
  }

  await app.register(swagger, { mode: "static", specification: { document: openapi as any } });
  await app.register(swaggerUi, { routePrefix: "/docs", uiConfig: { docExpansion: "list", deepLinking: true } });
  app.get("/openapi.json", { schema: { hide: true } }, async () => openapi);

  app.addHook("onSend", async (req, reply) => {
    reply.header("X-Request-Id", req.id);
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let status = 500;
    let body: { code: string; message: string; details?: unknown };
    if (err instanceof AppError) {
      status = err.statusCode;
      body = { code: err.code, message: err.message, details: err.details };
    } else if ((err as any).code === "23514" && /rider_load_within_capacity/.test((err as any).constraint ?? "")) {
      status = 409;
      body = { code: "RIDER_AT_CAPACITY", message: "Rider is already carrying the maximum number of orders" };
    } else if ((err as any).code === "23505") {
      status = 409;
      body = { code: "CONFLICT", message: "Conflicting concurrent update, please retry" };
    } else if ((err as any).statusCode && (err as any).statusCode < 500) {
      status = (err as any).statusCode;
      const code = status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : status === 413 ? "PAYLOAD_TOO_LARGE" : status === 429 ? "RATE_LIMITED" : "BAD_REQUEST";
      body = { code, message: err.message };
    } else {
      req.log.error({ err }, "unhandled error");
      body = { code: "INTERNAL_ERROR", message: "Something went wrong" };
    }
    if (status === 429) reply.header("Retry-After", "1");
    reply.code(status).send({ error: { ...body, request_id: req.id } });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: "ROUTE_NOT_FOUND", message: `No route for ${req.method} ${req.url.split("?")[0]}`, request_id: req.id } });
  });

  app.get("/health", async () => {
    const [db, rd] = await Promise.allSettled([pool.query("SELECT 1"), redis.ping()]);
    return {
      status: db.status === "fulfilled" && rd.status === "fulfilled" ? "ok" : "degraded",
      postgres: db.status === "fulfilled" ? "up" : "down",
      redis: rd.status === "fulfilled" ? "up" : "down",
      role: config.role,
      eval_hooks: config.evalHooksEnabled,
      time: new Date().toISOString(),
    };
  });

  await app.register(fastifyStatic, { root: path.join(here, "..", "public"), prefix: "/", index: ["index.html"], wildcard: false });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(adminRoutes);
  await app.register(evalRoutes);
  return app;
}
