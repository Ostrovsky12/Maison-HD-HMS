const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
export const API_ROOT = BASE.replace(/\/maison-hd$/, "") + "/api";

/** JSON fetch under /api; keeps the HTTP status and body on errors. */
export async function kFetch<T = any>(path: string, opts: RequestInit = {}): Promise<{ ok: boolean; status: number; data: T }> {
  const r = await fetch(API_ROOT + path, {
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

export const money = (n: any) => (Number(n) || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const qty = (n: any, d = 3) => (Number(n) || 0).toLocaleString("uk-UA", { maximumFractionDigits: d });

/** Same model as the server: brutto → cold loss → netto → hot loss → output. */
export function processLine(gross: number, coldPct: number, hotPct: number) {
  const net = gross * (1 - (coldPct || 0) / 100);
  const output = net * (1 - (hotPct || 0) / 100);
  return { net: Math.round(net * 1000) / 1000, output: Math.round(output * 1000) / 1000 };
}

/** Per-portion divisor: tech cards in portions/pieces are written for `yield_quantity` portions. */
export function portionsOf(recipe: any): number {
  const u = String(recipe?.yield_unit || "пор").toLowerCase();
  const q = Number(recipe?.yield_quantity) || 1;
  return u === "пор" || u === "шт" ? q : 1;
}

export interface CostingSettings { vat_payer: boolean; vat_payer_from: string | null; auto_stop_list: boolean }
