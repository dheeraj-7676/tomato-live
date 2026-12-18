import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { requireAuth } from "../../lib/auth.js";
import { AppError } from "../../lib/errors.js";
import { parse, uuid } from "../../lib/validate.js";
import { loadViewableOrder } from "../orders/service.js";
import { processPaymentEvent } from "./service.js";
import { signatureHeader, verifySignature } from "./signature.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export default async function paymentRoutes(app: FastifyInstance) {
  /**
   * Mock-provider webhook. Signature is verified over the RAW body bytes before
   * the JSON is trusted; event ids are de-duplicated in the same DB transaction
   * that updates the order.
   */
  app.post("/api/payments/webhook", async (req, reply) => {
    const header = req.headers["x-signature"];
    const check = verifySignature(Array.isArray(header) ? header[0] : header, req.rawBody ?? "", config.webhookSecret, config.webhookToleranceSec);
    if (!check.ok) throw new AppError(401, check.code, check.message);
    const result = await processPaymentEvent(req.body);
    reply.code(200);
    return { received: true, ...result };
  });

  /**
   * Demo helper acting as the payment provider: signs a payment.succeeded
   * event for the caller's order and delivers it to the real webhook route.
   */
  app.post("/api/payments/mock/checkout", { preHandler: requireAuth("customer", "admin") }, async (req, reply) => {
    const { order_id } = parse(z.object({ order_id: uuid }), req.body);
    const o = await loadViewableOrder(order_id, req.user!);
    const body = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: "payment.succeeded", data: { order_id, amount: Number(o.total) } });
    const signature = signatureHeader(config.webhookSecret, body);
    const res = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": signature },
      payload: body,
    });
    reply.code(res.statusCode);
    // also return what was sent, so a demo UI can replay the exact signed request
    return { ...(res.json() as Record<string, unknown>), sent: { body, signature } };
  });
}
