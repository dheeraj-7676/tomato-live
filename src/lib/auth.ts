import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { forbidden, unauthorized } from "./errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export interface AuthUser {
  id: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export function signToken(user: AuthUser, ttl: string = config.jwtTtl): string {
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    subject: user.id,
    expiresIn: ttl as any,
    issuer: "tomato-live",
  });
}

export function verifyToken(token: string): AuthUser {
  try {
    const p = jwt.verify(token, config.jwtSecret, { issuer: "tomato-live" }) as jwt.JwtPayload;
    if (!p.sub || !p.role) throw new Error("bad claims");
    return { id: p.sub, role: p.role as Role };
  } catch {
    throw unauthorized("Invalid or expired token");
  }
}

/** Reads the bearer token from the Authorization header, or ?token= (needed by browser EventSource). */
export function tokenFrom(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, "").trim();
  const q = (req.query as any)?.token;
  return typeof q === "string" && q ? q : undefined;
}

/** preHandler factory: authenticate, then require one of the roles (if given). */
export function requireAuth(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const t = tokenFrom(req);
    if (!t) throw unauthorized();
    req.user = verifyToken(t);
    if (roles.length && !roles.includes(req.user.role)) {
      throw forbidden(`This endpoint requires role: ${roles.join(" or ")}`);
    }
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 32);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, "hex"));
}
