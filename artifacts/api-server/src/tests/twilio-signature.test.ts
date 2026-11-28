import { afterEach, describe, expect, it } from "vitest";
import twilio from "twilio";
import { isValidTwilioRequest } from "../lib/twilio-signature.js";

const token = "twilio-auth-token";
const body = { CallSid: "CA1", From: "+380500000000", To: "+380440000000" };
const request = (signature?: string) => ({
  headers: { host: "api.example.com", "x-forwarded-proto": "https", ...(signature ? { "x-twilio-signature": signature } : {}) },
  originalUrl: "/api/telephony/twilio/incoming",
  protocol: "http",
  body,
});

describe("Twilio webhook signature", () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });

  it("accepts a request signed with the account token", () => {
    process.env.TWILIO_AUTH_TOKEN = token;
    const signature = twilio.getExpectedTwilioSignature(token, "https://api.example.com/api/telephony/twilio/incoming", body);
    expect(isValidTwilioRequest(request(signature))).toBe(true);
  });

  it("rejects missing or wrong signatures", () => {
    process.env.TWILIO_AUTH_TOKEN = token;
    expect(isValidTwilioRequest(request())).toBe(false);
    expect(isValidTwilioRequest(request("forged"))).toBe(false);
  });

  it("refuses every call in production when no token is configured", () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.NODE_ENV = "production";
    expect(isValidTwilioRequest(request("anything"))).toBe(false);
  });
});
