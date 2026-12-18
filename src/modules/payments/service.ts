import { z } from "zod";
import { config } from "../../config.js";
import { query, tx } from "../../db/pool.js";
import { AppError, notFound } from "../../lib/errors.js";
import { parse } from "../../lib/validate.js";
import { afterTransition, getOrderRow, transitionInTx, type OrderRow } from "../orders/service.js";
import type { OrderStatus } from "../orders/stateMachine.js";
import { publishOrder, recordOrderEvent } from "../tracking/events.js";

const eventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z
    .object({
      order_id: z.string().uuid().optional(),
      amount: z.coerce.number().nonnegative().optional(),
    })
    .passthrough()
    .default({}),
});

/** amount may be sent in major (rupees) or minor (paise) units */
function amountMatches(amount: number, total: number): boolean {
  return Math.abs(amount - total) < 0.005 || Math.abs(amount - Math.round(total * 100)) < 0.5;
}

/**
 * Process a verified webhook event exactly once. The event id is inserted
 * into payment_events in the SAME transaction as the order update, so a
 * replay (same id) can never apply twice, even concurrently.
 */
export async function processPaymentEvent(body: unknown) {
  const ev = parse(eventSchema, body);
  let transitioned: { order: OrderRow; from: OrderStatus } | null = null;

  const result = await tx(async (c) => {
    const ins = await query(
      `INSERT INTO payment_events (id, type, order_id, amount, payload) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [ev.id, ev.type, ev.data.order_id ?? null, ev.data.amount ?? null, JSON.stringify(body)],
      c,
    );
    if (!ins.rowCount) {
      throw new AppError(config.webhookReplayStatus, "WEBHOOK_REPLAYED", `Event ${ev.id} was already processed`, { event_id: ev.id });
    }
    if (ev.type !== "payment.succeeded" && ev.type !== "payment.failed") {
      return { event_id: ev.id, status: "ignored", reason: `unhandled event type ${ev.type}` };
    }
    if (!ev.data.order_id) throw new AppError(400, "VALIDATION_ERROR", "data.order_id is required");
    const o = await getOrderRow(ev.data.order_id, c, true);
    if (!o) throw notFound("Order");

    if (ev.type === "payment.failed") {
      if (o.payment_status !== "PAID") {
        await query("UPDATE orders SET payment_status = 'FAILED', updated_at = now() WHERE id = $1", [o.id], c);
        await recordOrderEvent(c, o.id, "PAYMENT_FAILED", { data: { event_id: ev.id } });
      }
      return { event_id: ev.id, status: "processed", order_id: o.id, payment_status: o.payment_status === "PAID" ? "PAID" : "FAILED" };
    }

    if (ev.data.amount === undefined || !amountMatches(ev.data.amount, Number(o.total))) {
      throw new AppError(422, "AMOUNT_MISMATCH", `Payment amount ${ev.data.amount} does not match order total ${o.total}`, {
        expected: Number(o.total),
        received: ev.data.amount ?? null,
      });
    }
    if (o.payment_status === "PAID") {
      return { event_id: ev.id, status: "already_paid", order_id: o.id, order_status: o.status };
    }
    if (o.status === "CANCELLED") {
      await query("UPDATE orders SET payment_status = 'REFUND_PENDING', paid_at = now() WHERE id = $1", [o.id], c);
      await recordOrderEvent(c, o.id, "PAYMENT_SUCCEEDED_AFTER_CANCEL", { data: { event_id: ev.id, amount: ev.data.amount } });
      return { event_id: ev.id, status: "processed", order_id: o.id, payment_status: "REFUND_PENDING" };
    }
    await query("UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now() WHERE id = $1", [o.id], c);
    await recordOrderEvent(c, o.id, "PAYMENT_SUCCEEDED", { data: { event_id: ev.id, amount: ev.data.amount } });
    let order = (await getOrderRow(o.id, c))!;
    if (config.autoAcceptOnPayment && order.status === "PLACED") {
      order = await transitionInTx(c, order, "ACCEPTED", { id: null, role: "admin" }, "auto-accepted after payment");
      transitioned = { order, from: "PLACED" };
    }
    return { event_id: ev.id, status: "processed", order_id: o.id, payment_status: "PAID", order_status: order.status };
  });

  if (result.status === "processed" && "order_id" in result && result.order_id) {
    await publishOrder(result.order_id, { type: "payment", payment_status: (result as any).payment_status });
  }
  if (transitioned) {
    const t = transitioned as { order: OrderRow; from: OrderStatus };
    await afterTransition(t.order, t.from);
  }
  return result;
}
