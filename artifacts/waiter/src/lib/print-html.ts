/**
 * Helpers for HTML written into print windows (receipts, bills, cards).
 * The print window shares our origin, so any unescaped guest name, dish name
 * or receipt setting could run script with the staff member's token.
 * Keep this file dependency-free: it is copied to the waiter app and tested
 * from api-server.
 */
const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

/** Escape any value for HTML text or a quoted attribute. */
export function esc(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]);
}

/** URL for src/href: only http(s), same-origin paths or data:image; else "". */
export function safeUrl(value: unknown): string {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s) || /^\/(?!\/)/.test(s) || /^data:image\/(png|jpeg|gif|webp);/i.test(s)) return esc(s);
  return "";
}

/** True when a Wi-Fi network is already written in another printed text. */
export function wifiAlreadyPrinted(wifiName: unknown, ...texts: unknown[]): boolean {
  const name = String(wifiName ?? "").trim().toLowerCase();
  if (!name) return false;
  return texts.some((t) => String(t ?? "").toLowerCase().includes(name));
}
