/**
 * PrivatBank "Автоклієнт" statement sync (ported from maisonhd-paynow).
 * GET https://acp.privatbank.ua/api/statements/transactions?acc=&startDate=&endDate=&limit=100[&followId=]
 * Headers: token (+ optional id). Pages through next_page_id. Every row goes
 * through the same ingestBankEvent pipeline as webhook events.
 */
import { pool } from "@workspace/db";
import { decrypt } from "./encrypt.js";
import {
  ingestBankEvent,
  normalizeIban,
  parseBankEvent,
  type AppliedPayment,
  type BankSource,
} from "./bank-feed.js";

const DEFAULT_BASE_URL = "https://acp.privatbank.ua/api";
const API_TIMEOUT_MS = 15_000;
const MAX_PAGES = 50;

export const privatDate = (d: Date) => {
  // The API expects Kyiv calendar dates.
  const kyiv = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
  return `${String(kyiv.getDate()).padStart(2, "0")}-${String(kyiv.getMonth() + 1).padStart(2, "0")}-${kyiv.getFullYear()}`;
};

/** From last successful sync minus one day (boundary overlap), at most 31 days back. */
export function syncStartDate(lastSyncAt: Date | null, now: Date): Date {
  const floor = new Date(now.getTime() - 31 * 86_400_000);
  if (!lastSyncAt) return floor;
  return new Date(Math.max(lastSyncAt.getTime() - 86_400_000, floor.getTime()));
}

export type FetchLike = (url: string, init: any) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export async function fetchPrivatStatement(
  input: { token: string; iban: string; start: Date; end: Date; baseUrl?: string },
  fetchImpl: FetchLike = fetch as any,
): Promise<{ rows: Record<string, unknown>[]; pages: number }> {
  const rows: Record<string, unknown>[] = [];
  let followId: string | undefined;
  let pages = 0;
  do {
    const params = new URLSearchParams({ acc: input.iban, startDate: privatDate(input.start), endDate: privatDate(input.end), limit: "100" });
    if (followId) params.set("followId", followId);
    const response = await fetchImpl(`${(input.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "")}/statements/transactions?${params}`, {
      method: "GET",
      headers: { Accept: "application/json", "Content-Type": "application/json;charset=utf-8", "User-Agent": "MaisonHD/1.0", token: input.token },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const body = await response.text();
    // Never surface the raw body: it can echo credentials.
    if (!response.ok) throw new Error(response.status === 401 ? "ПриватБанк: токен не прийнято (401)" : `ПриватБанк: HTTP ${response.status}`);
    let parsed: any;
    try { parsed = body ? JSON.parse(body) : {}; } catch { throw new Error("ПриватБанк повернув не JSON"); }
    if (String(parsed?.status || "").toUpperCase() === "ERROR") throw new Error("ПриватБанк повернув помилку запиту");
    for (const row of Array.isArray(parsed?.transactions) ? parsed.transactions : []) {
      if (row && typeof row === "object") rows.push(row);
    }
    pages += 1;
    const hasNext = parsed?.exist_next_page === true;
    followId = hasNext && typeof parsed?.next_page_id === "string" && parsed.next_page_id ? parsed.next_page_id : undefined;
    if (hasNext && !followId) throw new Error("ПриватБанк не повернув next_page_id");
  } while (followId && pages < MAX_PAGES);
  if (followId) throw new Error(`Виписка перевищує ${MAX_PAGES * 100} операцій за один запуск`);
  return { rows, pages };
}

export type SyncSummary = { sourceId: number; fetched: number; matched: number; review: number; ignored: number; duplicates: number };

export async function syncPrivatSource(
  sourceRow: any,
  onApplied: (orgId: number, transactionId: number, applied: AppliedPayment, notifyGuest: boolean) => Promise<void>,
  deps: { fetchImpl?: FetchLike; db?: any; now?: Date } = {},
): Promise<SyncSummary> {
  const db = deps.db ?? pool;
  const now = deps.now ?? new Date();
  const iban = normalizeIban(sourceRow.account_iban);
  const token = sourceRow.api_token ? decrypt(sourceRow.api_token) : null;
  if (!iban || !token) throw new Error("Для джерела ПриватБанку потрібні IBAN і токен Автоклієнта");
  const source: BankSource = {
    id: Number(sourceRow.id),
    organizationId: Number(sourceRow.organization_id),
    legalEntityId: sourceRow.legal_entity_id == null ? null : Number(sourceRow.legal_entity_id),
    accountIban: iban,
    notifyGuest: sourceRow.notify_guest !== false,
    isEnabled: sourceRow.is_enabled !== false,
    secret: "",
  };
  const summary: SyncSummary = { sourceId: source.id, fetched: 0, matched: 0, review: 0, ignored: 0, duplicates: 0 };
  await db.query(`UPDATE bank_feed_sources SET sync_status = 'running' WHERE id = $1`, [source.id]);
  try {
    const start = syncStartDate(sourceRow.last_sync_at ? new Date(sourceRow.last_sync_at) : null, now);
    const { rows } = await fetchPrivatStatement({ token, iban, start, end: now }, deps.fetchImpl);
    summary.fetched = rows.length;
    for (const row of rows) {
      const event = parseBankEvent({ ...row, AUT_MY_ACC: row.AUT_MY_ACC ?? iban });
      if ("error" in event) { summary.ignored += 1; continue; }
      const result = await ingestBankEvent(source, event, deps.db ? { connect: async () => deps.db } : undefined);
      if (result.outcome === "matched") {
        summary.matched += 1;
        await onApplied(source.organizationId, result.transactionId, result.applied, source.notifyGuest).catch(() => {});
      } else if (result.outcome === "needs_review") summary.review += 1;
      else if (result.outcome === "duplicate") summary.duplicates += 1;
      else summary.ignored += 1;
    }
    await db.query(
      `UPDATE bank_feed_sources SET sync_status = 'ok', sync_error = NULL, last_sync_at = $2, updated_at = NOW() WHERE id = $1`,
      [source.id, now],
    );
    return summary;
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).replace(token, "***").slice(0, 300);
    await db.query(`UPDATE bank_feed_sources SET sync_status = 'error', sync_error = $2, updated_at = NOW() WHERE id = $1`, [source.id, message]);
    throw new Error(message);
  }
}

let running = false;

/** Syncs every enabled PrivatBank source; one run at a time per process. */
export async function syncAllPrivatSources(
  onApplied: (orgId: number, transactionId: number, applied: AppliedPayment, notifyGuest: boolean) => Promise<void>,
  log?: { warn: (...a: any[]) => void },
): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { rows } = await pool.query(
      `SELECT * FROM bank_feed_sources WHERE provider = 'privatbank_autoclient' AND is_enabled = true AND api_token IS NOT NULL`,
    );
    for (const row of rows) {
      await syncPrivatSource(row, onApplied).catch((err) =>
        log?.warn({ sourceId: row.id, organizationId: row.organization_id, error: String(err?.message || err) }, "PrivatBank sync failed"));
    }
  } finally {
    running = false;
  }
}

export function startPrivatBankSync(
  onApplied: (orgId: number, transactionId: number, applied: AppliedPayment, notifyGuest: boolean) => Promise<void>,
  log: { warn: (...a: any[]) => void },
) {
  const minutes = Math.max(5, Number(process.env.BANK_SYNC_INTERVAL_MIN || 10));
  const timer = setInterval(() => { void syncAllPrivatSources(onApplied, log); }, minutes * 60_000);
  timer.unref();
  return timer;
}
