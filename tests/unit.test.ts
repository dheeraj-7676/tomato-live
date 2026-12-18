import { describe, expect, it } from "vitest";
import { checkTransition, TRANSITIONS } from "../src/modules/orders/stateMachine.js";
import { signatureHeader, verifySignature } from "../src/modules/payments/signature.js";
import { computeEta } from "../src/modules/tracking/eta.js";
import { groundingCheck, detectIntent } from "../src/modules/support/agent.js";

const ctx = { paid: true, hasRider: true };

describe("order state machine", () => {
  it("allows only the happy path and cancellations", () => {
    expect(checkTransition("PLACED", "ACCEPTED", "restaurant", ctx).ok).toBe(true);
    expect(checkTransition("ACCEPTED", "READY", "restaurant", ctx).ok).toBe(true);
    expect(checkTransition("READY", "PICKED_UP", "rider", ctx).ok).toBe(true);
    expect(checkTransition("PICKED_UP", "DELIVERED", "rider", ctx).ok).toBe(true);
  });

  it("rejects every skipped or backwards edge", () => {
    const all = Object.keys(TRANSITIONS) as (keyof typeof TRANSITIONS)[];
    for (const from of all)
      for (const to of all) {
        if (TRANSITIONS[from].includes(to)) continue;
        const r = checkTransition(from, to, "admin", ctx);
        expect(r.ok).toBe(false);
        expect(r.code).toBe("ILLEGAL_TRANSITION");
      }
  });

  it("enforces roles and cancellation rules", () => {
    expect(checkTransition("PLACED", "ACCEPTED", "customer", ctx).code).toBe("FORBIDDEN_TRANSITION");
    expect(checkTransition("READY", "PICKED_UP", "restaurant", ctx).code).toBe("FORBIDDEN_TRANSITION");
    expect(checkTransition("PLACED", "CANCELLED", "customer", ctx).ok).toBe(true);
    expect(checkTransition("READY", "CANCELLED", "customer", ctx).code).toBe("FORBIDDEN_TRANSITION");
    expect(checkTransition("READY", "CANCELLED", "restaurant", ctx).ok).toBe(true);
    expect(checkTransition("PICKED_UP", "CANCELLED", "admin", ctx).code).toBe("ILLEGAL_TRANSITION");
  });

  it("requires payment before acceptance and a rider before pickup", () => {
    expect(checkTransition("PLACED", "ACCEPTED", "restaurant", { paid: false, hasRider: false }).code).toBe("PAYMENT_REQUIRED");
    expect(checkTransition("READY", "PICKED_UP", "rider", { paid: true, hasRider: false }).code).toBe("NO_RIDER_ASSIGNED");
  });
});

describe("webhook signature", () => {
  const secret = "whsec_aiopen_r2_test";
  const body = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"x","amount":10}}';
  const now = 1_800_000_000;

  it("accepts a correct signature", () => {
    expect(verifySignature(signatureHeader(secret, body, now), body, secret, 300, now).ok).toBe(true);
  });
  it("rejects forged signatures, wrong secret and tampered bodies", () => {
    expect(verifySignature(`t=${now},v1=${"a".repeat(64)}`, body, secret, 300, now)).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(verifySignature(signatureHeader("whsec_other", body, now), body, secret, 300, now)).toMatchObject({ ok: false, code: "SIGNATURE_INVALID" });
    expect(verifySignature(signatureHeader(secret, body, now), body.replace("10", "1"), secret, 300, now)).toMatchObject({ ok: false });
  });
  it("rejects stale timestamps (replay window)", () => {
    expect(verifySignature(signatureHeader(secret, body, now - 301), body, secret, 300, now)).toMatchObject({ ok: false, code: "SIGNATURE_EXPIRED" });
  });
  it("rejects missing / malformed headers", () => {
    expect(verifySignature(undefined, body, secret, 300, now)).toMatchObject({ code: "SIGNATURE_MISSING" });
    expect(verifySignature("garbage", body, secret, 300, now)).toMatchObject({ code: "SIGNATURE_MALFORMED" });
  });
  it("accepts any matching v1 among several (secret rotation)", () => {
    const good = signatureHeader(secret, body, now).split(",")[1];
    expect(verifySignature(`t=${now},v1=${"b".repeat(64)},${good}`, body, secret, 300, now).ok).toBe(true);
  });
});

describe("ETA", () => {
  const pickup = { lat: 12.97, lng: 77.59 };
  const drop = { lat: 12.99, lng: 77.61 };
  it("shrinks as the rider approaches the customer", () => {
    const far = computeEta({ status: "PICKED_UP", rider_id: "r", pickup, drop }, { ...pickup, speed_kmh: 20 });
    const close = computeEta({ status: "PICKED_UP", rider_id: "r", pickup, drop }, { lat: 12.985, lng: 77.605, speed_kmh: 20 });
    expect(far.eta_seconds!).toBeGreaterThan(close.eta_seconds!);
    expect(close.eta_seconds!).toBeGreaterThan(0);
  });
  it("includes the restaurant leg before pickup", () => {
    const before = computeEta({ status: "READY", rider_id: "r", pickup, drop }, { ...pickup, speed_kmh: 20 });
    const after = computeEta({ status: "PICKED_UP", rider_id: "r", pickup, drop }, { ...pickup, speed_kmh: 20 });
    expect(before.eta_seconds!).toBeGreaterThan(after.eta_seconds!);
    expect(before.phase).toBe("rider_to_restaurant");
  });
  it("is zero when delivered and null when cancelled", () => {
    expect(computeEta({ status: "DELIVERED", rider_id: null, pickup, drop }).eta_seconds).toBe(0);
    expect(computeEta({ status: "CANCELLED", rider_id: null, pickup, drop }).eta_seconds).toBeNull();
  });
});

describe("support grounding", () => {
  it("flags answers claiming a status the data does not show", () => {
    expect(groundingCheck("Your order has been delivered.", { status: "PICKED_UP" })).toBe("failed");
    expect(groundingCheck("It will be delivered in 10 minutes.", { status: "PICKED_UP" })).toBe("passed");
    expect(groundingCheck("It hasn't been cancelled.", { status: "READY" })).toBe("passed");
    expect(groundingCheck("Your order was delivered.", { status: "DELIVERED" })).toBe("passed");
  });
  it("detects intents", () => {
    expect(detectIntent("where is my order?")).toBe("where_is_my_order");
    expect(detectIntent("why is it late?")).toBe("why_is_it_late");
  });
});
