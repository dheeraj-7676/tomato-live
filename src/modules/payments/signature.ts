import crypto from "node:crypto";

export type SignatureCheck =
  | { ok: true; timestamp: number }
  | { ok: false; code: "SIGNATURE_MISSING" | "SIGNATURE_MALFORMED" | "SIGNATURE_EXPIRED" | "SIGNATURE_INVALID"; message: string };

/** v1 = hex(HMAC-SHA256(secret, `${t}.${rawBody}`)) */
export function sign(secret: string, t: number, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
}

export function signatureHeader(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${sign(secret, t, rawBody)}`;
}

/**
 * Verify `X-Signature: t=<unix>,v1=<hex>[,v1=<hex>...]` over the RAW request body.
 * Rejects: missing / malformed header, timestamp outside the tolerance window
 * (stops replay of captured requests), and any signature mismatch
 * (constant-time comparison).
 */
export function verifySignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): SignatureCheck {
  if (!header) return { ok: false, code: "SIGNATURE_MISSING", message: "X-Signature header is required" };
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) t = Number(val);
    if (key === "v1" && /^[0-9a-fA-F]{64}$/.test(val)) v1.push(val.toLowerCase());
  }
  if (t === null || v1.length === 0) {
    return { ok: false, code: "SIGNATURE_MALFORMED", message: "X-Signature must look like t=<unix seconds>,v1=<hex sha256>" };
  }
  if (Math.abs(nowSec - t) > toleranceSec) {
    return { ok: false, code: "SIGNATURE_EXPIRED", message: `Signature timestamp is outside the ${toleranceSec}s tolerance window` };
  }
  const expected = Buffer.from(sign(secret, t, rawBody), "hex");
  const match = v1.some((s) => {
    const b = Buffer.from(s, "hex");
    return b.length === expected.length && crypto.timingSafeEqual(b, expected);
  });
  if (!match) return { ok: false, code: "SIGNATURE_INVALID", message: "Signature does not match payload" };
  return { ok: true, timestamp: t };
}
