import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../../lib/auth.js";
import { parse, uuid } from "../../lib/validate.js";
import { loadViewableOrder } from "../orders/service.js";
import { ask } from "./agent.js";
import { classifyDelay } from "./delays.js";

export default async function supportRoutes(app: FastifyInstance) {
  /** "Where is my order?" / "Why is it late?" — answered from real data via tool calls. */
  app.post(
    "/api/support/ask",
    { preHandler: requireAuth(), config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (req) => {
      const b: any = req.body ?? {};
      const p = parse(
        z.object({ question: z.string().min(1).max(1000), order_id: uuid.optional() }),
        { question: b.question ?? b.message ?? b.query, order_id: b.order_id ?? b.orderId },
      );
      return ask(req.user!, p.question, p.order_id);
    },
  );

  /** Delay classification for one order (rule-based, from stored facts). */
  app.post("/api/support/classify-delay", { preHandler: requireAuth() }, async (req) => {
    const { order_id } = parse(z.object({ order_id: uuid }), req.body);
    return classifyDelay(await loadViewableOrder(order_id, req.user!));
  });
}
