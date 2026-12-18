import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { pool, query, tx } from "../../db/pool.js";
import { hashPassword, requireAuth, signToken, verifyPassword } from "../../lib/auth.js";
import { AppError, unauthorized } from "../../lib/errors.js";
import { parse } from "../../lib/validate.js";

const registerSchema = z
  .object({
    role: z.enum(["customer", "restaurant", "rider"]),
    name: z.string().min(1).max(120),
    email: z.string().email().max(200),
    password: z.string().min(6).max(200),
    lat: z.coerce.number().min(-85).max(85).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    capacity: z.coerce.number().int().min(1).max(5).optional(),
    avg_prep_minutes: z.coerce.number().int().min(1).max(120).optional(),
  })
  .refine((b) => b.role !== "restaurant" || (b.lat !== undefined && b.lng !== undefined), {
    message: "restaurants need lat and lng",
    path: ["lat"],
  });

export async function ensureAdmin() {
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [config.adminEmail.toLowerCase(), hashPassword(config.adminPassword)],
  );
}

export default async function authRoutes(app: FastifyInstance) {
  app.post("/api/auth/register", async (req, reply) => {
    const b = parse(registerSchema, req.body);
    const email = b.email.toLowerCase();
    const user = await tx(async (c) => {
      const exists = await query("SELECT 1 FROM users WHERE email = $1", [email], c);
      if (exists.rowCount) throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
      const u = await query<{ id: string }>(
        "INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        [b.role, b.name, email, hashPassword(b.password), b.lat ?? null, b.lng ?? null],
        c,
      );
      const id = u.rows[0].id;
      if (b.role === "restaurant") {
        await query("INSERT INTO restaurants (id, name, lat, lng, avg_prep_sec) VALUES ($1,$2,$3,$4,$5)", [id, b.name, b.lat, b.lng, (b.avg_prep_minutes ?? 15) * 60], c);
      }
      if (b.role === "rider") {
        await query("INSERT INTO riders (id, name, capacity) VALUES ($1,$2,$3)", [id, b.name, b.capacity ?? 2], c);
      }
      return { id, role: b.role, name: b.name, email };
    });
    reply.code(201);
    return { user, token: signToken({ id: user.id, role: user.role }) };
  });

  app.post("/api/auth/login", async (req) => {
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
    const r = await query("SELECT id, role, name, email, password_hash FROM users WHERE email = $1", [b.email.toLowerCase()]);
    const u = r.rows[0];
    if (!u || !verifyPassword(b.password, u.password_hash)) throw unauthorized("Invalid email or password");
    return { user: { id: u.id, role: u.role, name: u.name, email: u.email }, token: signToken({ id: u.id, role: u.role }) };
  });

  app.get("/api/auth/me", { preHandler: requireAuth() }, async (req) => {
    const r = await query("SELECT id, role, name, email, lat, lng, created_at FROM users WHERE id = $1", [req.user!.id]);
    if (!r.rowCount) throw unauthorized("User no longer exists");
    return { user: r.rows[0] };
  });
}
