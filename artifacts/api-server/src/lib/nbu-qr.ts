/**
 * NBU payment QR, format 002 (same layout as maisonhd-paynow):
 * LF-separated fields, Base64URL(UTF-8) appended to https://qr.bank.gov.ua/.
 * Opening that link (or scanning the QR) starts a prefilled IBAN transfer in
 * the payer's banking app.
 */
import QRCode from "qrcode";

export type NbuQrInput = {
  recipientName: string;
  iban: string;
  taxId: string;
  amount: number;
  purpose: string;
};

export function invoicePaymentPurpose(invoiceNumber: string): string {
  return `Оплата за рахунком № ${invoiceNumber}`;
}

export function validateNbuQrInput(input: NbuQrInput): string | null {
  if (!input.recipientName?.trim()) return "recipient_name_missing";
  if (!/^UA\d{27}$/.test(input.iban)) return "iban_invalid";
  if (!/^\d{8,10}$/.test(input.taxId)) return "tax_id_invalid";
  if (!Number.isFinite(input.amount) || input.amount <= 0) return "amount_invalid";
  if (!input.purpose?.trim()) return "purpose_missing";
  return null;
}

export function buildNbuQrPayload(input: NbuQrInput): string {
  return [
    "BCD",
    "002",
    "1",
    "UCT",
    "",
    input.recipientName.trim().slice(0, 140),
    input.iban,
    `UAH${input.amount.toFixed(2)}`,
    input.taxId,
    "",
    "",
    input.purpose.trim().slice(0, 420),
    "",
  ].join("\n");
}

export const buildNbuQrUrl = (payload: string) =>
  `https://qr.bank.gov.ua/${Buffer.from(payload, "utf8").toString("base64url")}`;

export async function nbuQrPngDataUrl(url: string): Promise<string> {
  return QRCode.toDataURL(url, { width: 720, margin: 2, errorCorrectionLevel: "M" });
}
