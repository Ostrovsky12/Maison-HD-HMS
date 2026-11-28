/**
 * Signature verification for subscription payment callbacks.
 * Both functions are pure so they can be unit-tested without a gateway.
 */
import crypto from "crypto";

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** LiqPay: base64(sha1(private_key + data + private_key)). */
export function liqpaySignature(privateKey: string, data: string): string {
  return crypto.createHash("sha1").update(privateKey + data + privateKey).digest("base64");
}

export function verifyLiqpaySignature(privateKey: string, data: unknown, signature: unknown): boolean {
  if (!privateKey || typeof data !== "string" || typeof signature !== "string" || !data || !signature) return false;
  return safeEqual(liqpaySignature(privateKey, data), signature);
}

/**
 * Fondy (protocol 1.0): sha1(merchant_password + "|" + values joined by "|"),
 * lowercase hex. Values are taken in ascending key order, empty values are
 * skipped, and `signature` / `response_signature_string` are excluded.
 */
export function fondySignature(secretKey: string, params: Record<string, unknown>): string {
  const values = Object.keys(params)
    .filter(k => k !== "signature" && k !== "response_signature_string")
    .sort()
    .map(k => params[k])
    .filter(v => v !== undefined && v !== null && String(v) !== "")
    .map(v => (typeof v === "object" ? JSON.stringify(v) : String(v)));
  return crypto.createHash("sha1").update([secretKey, ...values].join("|")).digest("hex");
}

export function verifyFondySignature(secretKey: string, params: unknown): boolean {
  if (!secretKey || !params || typeof params !== "object") return false;
  const signature = (params as any).signature;
  if (typeof signature !== "string" || !signature) return false;
  return safeEqual(fondySignature(secretKey, params as Record<string, unknown>), signature.toLowerCase());
}
