const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
const API = BASE.replace(/\/maison-hd$/, "") + "/api/fb/excise";

/** JSON fetch to /api/fb/excise; keeps the HTTP status and body on errors. */
export async function exciseFetch<T = any>(path: string, opts: RequestInit = {}): Promise<{ ok: boolean; status: number; data: T }> {
  const r = await fetch(API + path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("hms_token") || ""}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

/** Excise mode: "strict" blocks payment until stamps are scanned, "warn" lets the cashier continue. */
export async function loadExciseMode(): Promise<"strict" | "warn"> {
  const r = await fetch(API.replace(/\/excise$/, "/config/section/excise"), {
    headers: { Authorization: `Bearer ${localStorage.getItem("hms_token") || ""}` },
  }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => ({})) : {};
  return d?.data?.mode === "warn" ? "warn" : "strict";
}

export async function saveExciseMode(mode: "strict" | "warn"): Promise<boolean> {
  const r = await fetch(API.replace(/\/excise$/, "/config/section/excise"), {
    method: "PUT",
    headers: { Authorization: `Bearer ${localStorage.getItem("hms_token") || ""}`, "Content-Type": "application/json" },
    body: JSON.stringify({ data: { mode } }),
  }).catch(() => null);
  return !!r?.ok;
}

export type UktzedSuggestion = { code: string; title: string; source: "history" | "dictionary"; hint: string; alcohol: boolean };

export type ExciseNeed =
  | { type: "open_bottle"; ingredientId: number; ingredientName: string }
  | { type: "unit_stamps"; required: number; scanned: number; ingredientId: number | null; itemId: number | null; name: string }
  | { type: "uktzed"; itemId: number | null; name: string }
  | { type: "tech_card"; itemId: number | null; name: string };

export type ExciseLine = {
  orderItemId: number; itemId: number | null; name: string; quantity: number;
  mode: "pour" | "unit"; uktzed: string | null; uktzedSource: "item" | "ingredient" | null;
  labels: string[]; openStampIds: number[]; unitStampIds: number[]; missing: ExciseNeed[];
};

export type OrderExcise = { lines: ExciseLine[]; missing: ExciseNeed[]; complete: boolean; mode?: "strict" | "warn" };

/** "2208601100" → "2208 60 11 00" for display. */
export function formatUktzed(code?: string | null): string {
  if (!code) return "";
  const d = String(code).replace(/\D/g, "");
  return [d.slice(0, 4), d.slice(4, 6), d.slice(6, 8), d.slice(8, 10)].filter(Boolean).join(" ");
}

export function isValidUktzed(code?: string | null): boolean {
  const d = String(code || "").replace(/[\s.\-]/g, "");
  return /^(?:\d{10}|\d{8}|\d{6}|\d{4}|00\d{3})$/.test(d);
}
