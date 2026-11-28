import twilio from "twilio";

/**
 * Twilio signs every webhook with the account auth token. In production the
 * token is required; without it the voice agent stays disabled.
 */
export function isValidTwilioRequest(req: any): boolean {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) return process.env.NODE_ENV !== "production";
  const signature = req.headers?.["x-twilio-signature"];
  if (typeof signature !== "string" || !signature) return false;
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https").toString().split(",")[0].trim();
  const url = `${proto}://${req.headers.host}${req.originalUrl}`;
  return twilio.validateRequest(authToken, signature, url, req.body || {});
}
