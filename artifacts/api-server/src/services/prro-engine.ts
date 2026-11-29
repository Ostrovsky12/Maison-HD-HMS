import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  db, fiscalDocumentsTable, fiscalEventsTable, legalEntitiesTable, prroRegistersTable,
  prroShiftsTable, usersTable,
} from "@workspace/db";
import {
  DpsFiscalServerClient, FiscalServerError, DPS_ERROR, parseTicket, commandUid,
  type FiscalServerTransport, type FiscalTicket, type RegistrarState,
} from "./dps-fiscal-server.js";
import { mockFiscalServer } from "./dps-fiscal-server-mock.js";
import {
  buildOfflinePackage, documentHash, offlineBudget, offlineControlNumber, offlineFiscalNumber,
  offlineMonth, OFFLINE_PACKAGE_MAX_DOCUMENTS,
} from "./prro-offline.js";
import { prroMode, prroSigner, PrroSigningError } from "./prro-signer.js";
import { computeTaxes, lineLetters, sumTaxes, type TaxProfile, type VatCode } from "./prro-tax.js";
import {
  buildCheckXml, buildZReportXml, encodePrroXml, FINANCIAL_KINDS, money, prroDate, prroTime,
  toWindows1251Safe, type PrroCheckKind, type PrroDocumentKind, type PrroHeaderInput,
  type PrroLineInput, type PrroPaymentInput, type PrroTaxInput, type ZReportSection,
} from "./prro-xml.js";
import { validateAgainstOfficialDpsXsd } from "./prro-xsd.js";

/**
 * Software PRRO engine on the DPS fiscal-server protocol.
 *
 * Invariants:
 *  - one submission at a time per register (database lease), so the
 *    continuous local numbering (ORDERNUM) has no gaps or duplicates;
 *  - a local number is consumed only when DPS accepted the document or might
 *    have accepted it (outcome unknown). Such a document must be reconciled
 *    (DocumentInfoByLocalNum) before the next one is sent;
 *  - documents that could not reach the server are re-created in an offline
 *    session (if allowed for the register) with an offline fiscal number,
 *    control number and the PREVDOCHASH chain, and are delivered later in
 *    signed packages of up to 100 documents.
 */

type Register = typeof prroRegistersTable.$inferSelect;
type Shift = typeof prroShiftsTable.$inferSelect;
type Document = typeof fiscalDocumentsTable.$inferSelect;
type Seller = typeof legalEntitiesTable.$inferSelect;

export class PrroError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

const SUCCESS = ["fiscalized", "completed"];
const UNFINISHED = ["draft", "signing", "submitting", "pending_retry", "outcome_unknown", "failed", "failed_safe_to_retry"];

// ── transport ────────────────────────────────────────────────────────────────

let transportOverride: FiscalServerTransport | null = null;
let realTransport: DpsFiscalServerClient | null = null;

export function setFiscalTransportForTests(transport: FiscalServerTransport | null) {
  transportOverride = transport;
}

export function fiscalTransport(): FiscalServerTransport {
  if (transportOverride) return transportOverride;
  if (prroMode() === "mock") return mockFiscalServer;
  realTransport ??= new DpsFiscalServerClient();
  return realTransport;
}

// ── events ───────────────────────────────────────────────────────────────────

export async function addEvent(
  organizationId: number, documentId: number, eventType: string, eventStatus: string,
  payload: Record<string, unknown> = {}, requestId?: string,
) {
  await db.insert(fiscalEventsTable).values({
    organizationId, fiscalDocumentId: documentId, eventType, eventStatus, payload, requestId,
  });
}

// ── register lease ───────────────────────────────────────────────────────────

const heldLeases = new AsyncLocalStorage<Set<string>>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const LEASE_SECONDS = 120;

export async function withRegisterLease<T>(organizationId: number, registerId: number, fn: () => Promise<T>): Promise<T> {
  const key = `${organizationId}:${registerId}`;
  const held = heldLeases.getStore();
  if (held?.has(key)) return fn();
  const token = randomUUID();
  const deadline = Date.now() + Number(process.env.PRRO_LEASE_WAIT_MS ?? 60_000);
  for (;;) {
    const [row] = await db.update(prroRegistersTable).set({
      leaseToken: token, leaseUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
    }).where(and(
      eq(prroRegistersTable.id, registerId),
      eq(prroRegistersTable.organizationId, organizationId),
      sql`(${prroRegistersTable.leaseUntil} IS NULL OR ${prroRegistersTable.leaseUntil} < now())`,
    )).returning({ id: prroRegistersTable.id });
    if (row) break;
    const [exists] = await db.select({ id: prroRegistersTable.id }).from(prroRegistersTable).where(and(
      eq(prroRegistersTable.id, registerId), eq(prroRegistersTable.organizationId, organizationId),
    ));
    if (!exists) throw new PrroError("Касу не знайдено", 404);
    if (Date.now() > deadline) throw new PrroError("Документ уже обробляється іншим процесом");
    await sleep(25 + Math.random() * 50);
  }
  const next = new Set(held ?? []);
  next.add(key);
  try {
    return await heldLeases.run(next, fn);
  } finally {
    await db.update(prroRegistersTable).set({ leaseToken: null, leaseUntil: null }).where(and(
      eq(prroRegistersTable.id, registerId), eq(prroRegistersTable.leaseToken, token),
    ));
  }
}

// ── context ──────────────────────────────────────────────────────────────────

interface Context {
  organizationId: number;
  document: Document;
  register: Register;
  seller: Seller;
  shift: Shift | null;
}

async function loadRegister(organizationId: number, registerId: number): Promise<Register> {
  const [register] = await db.select().from(prroRegistersTable).where(and(
    eq(prroRegistersTable.id, registerId), eq(prroRegistersTable.organizationId, organizationId),
  ));
  if (!register) throw new PrroError("Касу не знайдено", 404);
  return register;
}

async function loadContext(organizationId: number, documentId: number): Promise<Context> {
  const [row] = await db.select({
    document: fiscalDocumentsTable, register: prroRegistersTable, seller: legalEntitiesTable, shift: prroShiftsTable,
  }).from(fiscalDocumentsTable)
    .innerJoin(prroRegistersTable, and(
      eq(prroRegistersTable.id, fiscalDocumentsTable.registerId),
      eq(prroRegistersTable.organizationId, organizationId),
      eq(prroRegistersTable.legalEntityId, fiscalDocumentsTable.legalEntityId),
    ))
    .innerJoin(legalEntitiesTable, and(
      eq(legalEntitiesTable.id, fiscalDocumentsTable.legalEntityId),
      eq(legalEntitiesTable.organizationId, organizationId),
    ))
    .leftJoin(prroShiftsTable, and(
      eq(prroShiftsTable.id, fiscalDocumentsTable.shiftId),
      eq(prroShiftsTable.organizationId, organizationId),
      eq(prroShiftsTable.registerId, fiscalDocumentsTable.registerId),
      eq(prroShiftsTable.legalEntityId, fiscalDocumentsTable.legalEntityId),
    ))
    .where(and(eq(fiscalDocumentsTable.id, documentId), eq(fiscalDocumentsTable.organizationId, organizationId)));
  if (!row) throw new PrroError("Фіскальний документ не знайдено", 404);
  return { organizationId, ...row };
}

function taxProfile(register: Register): TaxProfile {
  const letters = (register.taxLetters && typeof register.taxLetters === "object" ? register.taxLetters : {}) as Partial<Record<VatCode, string>>;
  return {
    vatPayer: register.vatPayer,
    letters,
    accommodationVat: (["20", "14", "7", "0", "exempt"].includes(register.accommodationVat)
      ? register.accommodationVat : "7") as VatCode,
  };
}

export function cashDeskNumber(register: Register): string {
  const value = register.cashDeskNumber ?? (/^[1-9][0-9]*$/.test(register.deviceId) ? register.deviceId : "");
  if (!value) throw new PrroError("Для каси не задано локальний номер ПРРО (CASHDESKNUM) з форми 1-ПРРО", 400);
  return value;
}

async function cashierName(shift: Shift | null, fallback?: unknown): Promise<string | undefined> {
  if (shift?.cashierUserId) {
    const [user] = await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, shift.cashierUserId));
    if (user?.name) return toWindows1251Safe(user.name);
  }
  return typeof fallback === "string" && fallback ? toWindows1251Safe(fallback) : undefined;
}

function scope(ctx: { organizationId: number; register: Register }, userId?: number | null) {
  return { organizationId: ctx.organizationId, legalEntityId: ctx.register.legalEntityId, registerId: ctx.register.id, userId: userId ?? undefined };
}

/** Key for commands and packages: the cashier key of the latest shift. */
async function registerKey(register: Register): Promise<string> {
  const [shift] = await db.select({ key: prroShiftsTable.signerKeyId }).from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, register.organizationId), eq(prroShiftsTable.registerId, register.id),
    sql`${prroShiftsTable.signerKeyId} IS NOT NULL`,
  )).orderBy(desc(prroShiftsTable.createdAt)).limit(1);
  if (!shift?.key) throw new PrroError("Для каси немає ключа КЕП касира", 409);
  return shift.key;
}

async function signedCommand<T>(register: Register, keyId: string, body: Record<string, unknown>): Promise<T | null> {
  const request = { ...body, UID: commandUid() };
  const signed = await prroSigner.sign(keyId, Buffer.from(JSON.stringify(request), "utf8"), {
    organizationId: register.organizationId, legalEntityId: register.legalEntityId, registerId: register.id,
  });
  return fiscalTransport().command<T>(request, signed);
}

// ── document content ─────────────────────────────────────────────────────────

const PAYMENT_FORMS: Record<string, { code: number; name: string }> = {
  cash: { code: 0, name: "ГОТІВКА" },
  pos_card: { code: 1, name: "КАРТКА" },
  online_card: { code: 1, name: "КАРТКА" },
  remote_banking: { code: 1, name: "БЕЗГОТІВКОВА" },
  money_transfer_service: { code: 1, name: "БЕЗГОТІВКОВА" },
  iban_transfer: { code: 1, name: "БЕЗГОТІВКОВА" },
  prepayment: { code: 2, name: "ПЕРЕДОПЛАТА" },
};

const UNIT_CODES: Record<string, number> = { "шт": 2009, "кг": 301, "г": 163, "л": 138, "мл": 111, "порц": 2009 };
const cents = (value: number) => Math.round(Number(value) * 100);

interface SourceLine {
  name: string; quantity?: number; unitPrice?: number; amount?: number; unitName?: string;
  taxCode?: string; vatRate?: string | number; productCode?: string; uktzed?: string; dkpp?: string;
  exciseLabels?: string[]; metadata?: Record<string, unknown>;
}

/**
 * Real quantity and price. COST must equal AMOUNT × PRICE; when an allocation
 * made that impossible (partial payment), the line is written as 1 × amount
 * and the original quantity stays in the name.
 */
export function toPrroLine(line: SourceLine, profile: TaxProfile, sourceType: string): PrroLineInput & { vatCategory?: string; taxCode?: string; vatRate?: string | number } {
  const quantity = Number(line.quantity ?? 1);
  const amount = Number(line.amount ?? quantity * Number(line.unitPrice ?? 0));
  let unitPrice = Number(line.unitPrice ?? amount / quantity);
  let amountQty = quantity;
  let name = toWindows1251Safe(String(line.name ?? "").trim());
  if (Math.abs(cents(quantity * unitPrice) - cents(amount)) > 1) {
    if (Number.isInteger(quantity) && cents(amount) % quantity === 0) {
      unitPrice = cents(amount) / quantity / 100;
    } else {
      name = `${name} (${quantity} ${line.unitName || "шт"})`;
      amountQty = 1;
      unitPrice = amount;
    }
  }
  const category = typeof line.metadata?.category === "string" ? line.metadata.category
    : sourceType === "booking" ? "accommodation" : undefined;
  const taxable = { cost: amount, vatRate: line.vatRate, taxCode: line.taxCode, category };
  const unitName = line.unitName || "шт";
  return {
    code: line.productCode ?? null,
    name,
    uktzed: line.uktzed && /^(?:\d{10}|\d{8}|\d{6}|\d{4}|00\d{3})$/.test(line.uktzed) ? line.uktzed : null,
    dkpp: line.dkpp ?? null,
    unitCode: UNIT_CODES[unitName] ?? null,
    unitName,
    quantity: amountQty,
    unitPrice,
    cost: amount,
    letters: lineLetters(taxable, profile) ?? null,
    exciseLabels: Array.isArray(line.exciseLabels) && line.exciseLabels.length ? line.exciseLabels.slice(0, 1000) : undefined,
    vatCategory: category,
    taxCode: line.taxCode,
    vatRate: line.vatRate,
  };
}

export function paymentRows(snapshot: any, channel: string, total: number): PrroPaymentInput[] {
  const split: { channel: string; amount: number }[] = Array.isArray(snapshot?.payments) && snapshot.payments.length
    ? snapshot.payments : [{ channel, amount: total }];
  const byCode = new Map<number, PrroPaymentInput>();
  for (const payment of split) {
    const form = PAYMENT_FORMS[payment.channel] ?? PAYMENT_FORMS.pos_card;
    const current = byCode.get(form.code) ?? { code: form.code, name: form.name, sum: 0 };
    current.sum = (cents(current.sum) + cents(payment.amount)) / 100;
    byCode.set(form.code, current);
  }
  const rows = [...byCode.values()].map(row => ({ ...row, provided: row.sum }));
  if (rows.reduce((sum, row) => sum + cents(row.sum), 0) !== cents(total)) {
    throw new PrroError("Форми оплати не сходяться із сумою чека", 400);
  }
  return rows;
}

export type DocumentContent = {
  kind: PrroDocumentKind;
  occurredAt: string;
  total?: number;
  lines?: (PrroLineInput & Record<string, unknown>)[];
  payments?: PrroPaymentInput[];
  taxes?: PrroTaxInput[];
  zreport?: ZReportTotals;
  returnFiscalNumber?: string;
  stornoFiscalNumber?: string;
};

async function originalFiscalNumber(ctx: Context): Promise<string | undefined> {
  const snapshot = ctx.document.payloadSnapshot as any;
  if (ctx.document.originalDocumentId) {
    const [original] = await db.select().from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.id, ctx.document.originalDocumentId),
      eq(fiscalDocumentsTable.organizationId, ctx.organizationId),
      eq(fiscalDocumentsTable.legalEntityId, ctx.document.legalEntityId),
    ));
    if (!original?.fiscalNumber || !SUCCESS.includes(original.status)) {
      throw new PrroError("Оригінальний чек не фіскалізовано", 409);
    }
    return original.fiscalNumber;
  }
  return snapshot?.originalFiscalNumber || snapshot?.originalDpsDocumentId || undefined;
}

async function buildContent(ctx: Context): Promise<DocumentContent> {
  const kind = ctx.document.documentType as PrroDocumentKind;
  const snapshot = ctx.document.payloadSnapshot as any;
  const occurredAt = (ctx.document.fiscalContent as any)?.occurredAt ?? ctx.document.createdAt.toISOString();
  const total = Number(ctx.document.totalAmount);
  if (kind === "sale" || kind === "refund") {
    const profile = taxProfile(ctx.register);
    const lines = (Array.isArray(snapshot.lines) ? snapshot.lines : []).map((line: SourceLine) =>
      toPrroLine(line, profile, String(snapshot.sourceType ?? ctx.document.sourceType)));
    const payments = paymentRows(snapshot, ctx.document.paymentChannel, total);
    const taxes = computeTaxes(lines.map((line: any) => ({
      cost: line.cost, vatRate: line.vatRate, taxCode: line.taxCode, category: line.vatCategory,
    })), profile);
    return {
      kind, occurredAt, total, lines, payments, taxes,
      ...(kind === "refund" ? { returnFiscalNumber: await originalFiscalNumber(ctx) } : {}),
    };
  }
  if (kind === "service_deposit" || kind === "service_issue") return { kind, occurredAt, total };
  if (kind === "storno") return { kind, occurredAt, stornoFiscalNumber: await originalFiscalNumber(ctx) };
  if (kind === "z_report") return { kind, occurredAt, zreport: snapshot.zreport };
  if (["open_shift", "close_shift", "offline_begin", "offline_end"].includes(kind)) return { kind, occurredAt };
  throw new PrroError(`Непідтримуваний тип документа ПРРО: ${kind}`, 400);
}

interface BuildOptions {
  localNumber: number;
  offline?: { fiscalNumber: string; prevDocHash?: string | null; revokeLastOnlineDoc?: boolean } | null;
}

async function headerFor(ctx: Context, content: DocumentContent, options: BuildOptions): Promise<PrroHeaderInput> {
  if (!ctx.register.fiscalNumber) throw new PrroError("Для каси не задано фіскальний номер ДПС", 400);
  if (!ctx.seller.edrpou) throw new PrroError("Для продавця не задано ЄДРПОУ/ДРФО", 400);
  const snapshot = ctx.document.payloadSnapshot as any;
  return {
    uid: ctx.document.uid ?? randomUUID(),
    sellerTaxId: ctx.seller.edrpou.trim(),
    sellerVatNumber: ctx.register.vatPayer ? ctx.register.vatNumber : null,
    sellerName: toWindows1251Safe(ctx.seller.name),
    pointName: toWindows1251Safe(ctx.register.locationName || ctx.register.name),
    pointAddress: toWindows1251Safe(ctx.register.locationAddress || ctx.seller.address || "") || null,
    occurredAt: new Date(content.occurredAt),
    localNumber: options.localNumber,
    cashDeskNumber: cashDeskNumber(ctx.register),
    fiscalNumber: ctx.register.fiscalNumber,
    cashierName: await cashierName(ctx.shift, snapshot?.cashierName),
    testing: ctx.register.testing || prroMode() === "mock",
    offline: options.offline ?? null,
    returnFiscalNumber: content.returnFiscalNumber,
    stornoFiscalNumber: content.stornoFiscalNumber,
  };
}

function renderXml(content: DocumentContent, header: PrroHeaderInput): string {
  if (content.kind === "z_report") {
    const z = content.zreport;
    if (!z) throw new PrroError("Z-звіт не містить підсумків", 500);
    return buildZReportXml({ header, realiz: z.realiz, ret: z.ret.count ? z.ret : null, serviceInput: z.serviceInput, serviceOutput: z.serviceOutput });
  }
  return buildCheckXml({
    kind: content.kind as PrroCheckKind, header, total: content.total,
    lines: content.lines, payments: content.payments, taxes: content.taxes,
  });
}

async function prepare(ctx: Context, options: BuildOptions) {
  const content = await buildContent(ctx);
  const header = await headerFor(ctx, content, options);
  const xml = renderXml(content, header);
  await validateAgainstOfficialDpsXsd(xml, content.kind);
  const bytes = encodePrroXml(xml);
  if (!ctx.shift?.signerKeyId) throw new PrroError("Зміна не має КЕП касира", 409);
  const signed = await prroSigner.sign(ctx.shift.signerKeyId, bytes, scope(ctx, ctx.document.createdBy));
  return { content, header, xml, signed, hash: documentHash(signed) };
}

// ── side effects of accepted documents ───────────────────────────────────────

async function applyAccepted(tx: any, ctx: Context, kind: PrroDocumentKind, fiscalNumber: string, ticket?: FiscalTicket) {
  const { organizationId, document } = ctx;
  if (kind === "open_shift" && document.shiftId) {
    await tx.update(prroShiftsTable).set({ status: "open", dpsShiftId: fiscalNumber, openedAt: new Date() })
      .where(and(eq(prroShiftsTable.id, document.shiftId), eq(prroShiftsTable.organizationId, organizationId)));
  }
  if (kind === "close_shift" && document.shiftId) {
    await tx.update(prroShiftsTable).set({ status: "closed", closedAt: new Date() })
      .where(and(eq(prroShiftsTable.id, document.shiftId), eq(prroShiftsTable.organizationId, organizationId)));
  }
  if (ticket?.offlineSessionId && ticket.offlineSeed) {
    await tx.update(prroRegistersTable).set({
      offlineSessionId: ticket.offlineSessionId, offlineSeed: ticket.offlineSeed, offlineNextNumber: 1,
    }).where(eq(prroRegistersTable.id, ctx.register.id));
  }
}

// ── submission ───────────────────────────────────────────────────────────────

function backoff(attempt: number) {
  return new Date(Date.now() + Math.min(300_000, 5_000 * 2 ** Math.max(0, attempt - 1)));
}

async function failDocument(ctx: Context, status: string, error: unknown, extra: Record<string, unknown> = {}, requestId?: string) {
  const message = error instanceof Error ? error.message : String(error);
  const attempt = ctx.document.attemptCount;
  const nextRetryAt = status === "pending_retry" ? backoff(attempt) : null;
  await db.update(fiscalDocumentsTable).set({
    status, lastError: message, nextRetryAt, updatedAt: new Date(),
    dpsResponse: error instanceof FiscalServerError
      ? { outcome: error.outcome, httpStatus: error.httpStatus, errorCode: error.errorCode }
      : { outcome: "not_sent" },
    ...extra,
  }).where(and(eq(fiscalDocumentsTable.id, ctx.document.id), eq(fiscalDocumentsTable.organizationId, ctx.organizationId)));
  await addEvent(ctx.organizationId, ctx.document.id, "submission_failed", status, {
    attempt, error: message, nextRetryAt: nextRetryAt?.toISOString(),
    outcome: error instanceof FiscalServerError ? error.outcome : "not_sent",
    dpsErrorCode: error instanceof FiscalServerError ? error.errorCode : undefined,
  }, requestId);
}

async function reload(organizationId: number, documentId: number): Promise<Document> {
  const [document] = await db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.id, documentId), eq(fiscalDocumentsTable.organizationId, organizationId),
  ));
  if (!document) throw new PrroError("Фіскальний документ не знайдено", 404);
  return document;
}

/** Documents stuck in signing/submitting after a crash are possibly delivered. */
async function recoverStale(register: Register) {
  const stale = await db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, register.organizationId),
    eq(fiscalDocumentsTable.registerId, register.id),
    sql`${fiscalDocumentsTable.status} in ('signing', 'submitting')`,
  ));
  for (const document of stale) {
    if (document.status === "signing" || document.localNumber === null || !document.signedPayload) {
      await db.update(fiscalDocumentsTable).set({ status: "failed_safe_to_retry", localNumber: null, updatedAt: new Date(), lastError: "Перервано до надсилання" })
        .where(eq(fiscalDocumentsTable.id, document.id));
      continue;
    }
    await db.update(fiscalDocumentsTable).set({ status: "outcome_unknown", updatedAt: new Date(), lastError: "Перервано під час надсилання" })
      .where(eq(fiscalDocumentsTable.id, document.id));
    await db.update(prroRegistersTable).set({
      pendingReconcileDocumentId: document.id,
      nextLocalNumber: sql`GREATEST(${prroRegistersTable.nextLocalNumber}, ${document.localNumber + 1})`,
    }).where(eq(prroRegistersTable.id, register.id));
  }
}

export async function submitDocument(organizationId: number, documentId: number, requestId?: string): Promise<Document> {
  const initial = await reload(organizationId, documentId);
  if (SUCCESS.includes(initial.status)) return initial;
  if (!initial.registerId) throw new PrroError("Документ не прив'язаний до каси", 409);
  return withRegisterLease(organizationId, initial.registerId, async () => {
    const current = await reload(organizationId, documentId);
    if (SUCCESS.includes(current.status)) return current;
    let register = await loadRegister(organizationId, current.registerId!);
    await recoverStale(register);
    register = await loadRegister(organizationId, register.id);
    const ctx = await loadContext(organizationId, documentId);
    const kind = ctx.document.documentType as PrroDocumentKind;
    if (!ctx.seller.isActive) throw new PrroError("Продавець неактивний");
    if (!register.isActive || !["registered", "active"].includes(register.status)) throw new PrroError("Каса неактивна або не зареєстрована");
    if (!ctx.shift?.signerKeyId) throw new PrroError("Зміна не належить продавцю або не має scoped КЕП");
    const shiftOk = kind === "open_shift" ? ["opening", "open"].includes(ctx.shift.status)
      : ["z_report", "close_shift"].includes(kind) ? ["open", "closing"].includes(ctx.shift.status)
        : ["offline_begin", "offline_end"].includes(kind) ? true
          : ctx.shift.status === "open";
    if (!shiftOk) throw new PrroError("Для фіскального документа потрібна відкрита зміна");

    if (ctx.document.status === "outcome_unknown") {
      return reconcileDocument(ctx, requestId);
    }
    if (register.pendingReconcileDocumentId && register.pendingReconcileDocumentId !== ctx.document.id && register.mode === "online") {
      const resolved = await reconcilePending(register, requestId);
      if (!resolved) {
        if (canGoOffline(register).allowed) {
          await enterOffline(register, ctx.shift, requestId);
        } else {
          throw new PrroError("Попередній документ каси має невідомий статус у ДПС; потрібна звірка");
        }
      }
      register = await loadRegister(organizationId, register.id);
    }

    const attempt = ctx.document.attemptCount + 1;
    const [claimed] = await db.update(fiscalDocumentsTable).set({
      status: "signing", attemptCount: attempt, lastError: null, nextRetryAt: null, updatedAt: new Date(),
      uid: ctx.document.uid ?? randomUUID(), localNumber: null,
    }).where(and(
      eq(fiscalDocumentsTable.id, ctx.document.id),
      eq(fiscalDocumentsTable.organizationId, organizationId),
      sql`${fiscalDocumentsTable.status} in ('draft', 'failed_safe_to_retry', 'pending_retry')`,
    )).returning();
    if (!claimed) throw new PrroError("Документ не очікує надсилання (статус " + ctx.document.status + ")");
    ctx.document = claimed;
    ctx.register = register;
    await addEvent(organizationId, claimed.id, attempt > 1 ? "retry_started" : "submission_started", "signing", { attempt, mode: register.mode }, requestId);

    if (register.mode === "offline") return createOfflineDocument(ctx, requestId);
    return sendOnline(ctx, requestId);
  });
}

async function sendOnline(ctx: Context, requestId?: string): Promise<Document> {
  const { organizationId } = ctx;
  const kind = ctx.document.documentType as PrroDocumentKind;
  const localNumber = ctx.register.nextLocalNumber;
  let prepared;
  try {
    prepared = await prepare(ctx, { localNumber });
  } catch (error) {
    await failDocument(ctx, "failed_safe_to_retry", error, {}, requestId);
    throw error;
  }
  const { xml, signed, hash, content } = prepared;
  await db.update(fiscalDocumentsTable).set({
    status: "submitting", localNumber, xmlPayload: xml, signedPayload: signed.toString("base64"),
    signedHash: hash, previousHash: await lastRegisterHash(ctx.register),
    fiscalContent: content as any, testing: ctx.register.testing || prroMode() === "mock",
    submittedAt: new Date(), updatedAt: new Date(),
  }).where(eq(fiscalDocumentsTable.id, ctx.document.id));
  await addEvent(organizationId, ctx.document.id, "document_signed", "submitting", {
    localNumber, xmlSha256: createHash("sha256").update(encodePrroXml(xml)).digest("hex"), signedSha256: hash,
  }, requestId);

  let ticketBytes: Buffer;
  try {
    ticketBytes = await fiscalTransport().sendDocument(signed);
  } catch (error) {
    if (!(error instanceof FiscalServerError)) {
      await failDocument(ctx, "outcome_unknown", error, {}, requestId);
      await markPending(ctx.register, ctx.document.id, localNumber);
      throw error;
    }
    if (error.outcome === "not_sent") {
      await db.update(fiscalDocumentsTable).set({ localNumber: null }).where(eq(fiscalDocumentsTable.id, ctx.document.id));
      if (canGoOffline(ctx.register).allowed && !["offline_begin", "offline_end"].includes(kind)) {
        await addEvent(organizationId, ctx.document.id, "offline_fallback", "signing", { error: error.message }, requestId);
        await enterOffline(ctx.register, ctx.shift, requestId);
        ctx.register = await loadRegister(organizationId, ctx.register.id);
        await db.update(fiscalDocumentsTable).set({ status: "signing" }).where(eq(fiscalDocumentsTable.id, ctx.document.id));
        ctx.document = await reload(organizationId, ctx.document.id);
        return createOfflineDocument(ctx, requestId);
      }
      const canRetry = ctx.document.attemptCount < 5;
      await failDocument(ctx, canRetry ? "pending_retry" : "failed_safe_to_retry", error, {}, requestId);
      throw error;
    }
    if (error.outcome === "unknown") {
      await failDocument(ctx, "outcome_unknown", error, {}, requestId);
      await markPending(ctx.register, ctx.document.id, localNumber);
      throw error;
    }
    await handleRejection(ctx, error, requestId);
    throw error;
  }

  let ticket: FiscalTicket;
  try {
    ticket = parseTicket(await prroSigner.verify(ticketBytes));
  } catch (error) {
    await failDocument(ctx, "outcome_unknown", error, {}, requestId);
    await markPending(ctx.register, ctx.document.id, localNumber);
    throw error;
  }
  if (ticket.errorCode) {
    const rejection = new FiscalServerError(ticket.errorText || `ДПС відхилила документ (${ticket.errorCode})`, "rejected", 200, ticket.errorCode);
    await handleRejection(ctx, rejection, requestId);
    throw rejection;
  }
  const fiscalNumber = ticket.fiscalNumber;
  if (!fiscalNumber) {
    const error = new FiscalServerError("Квитанція ДПС не містить фіскального номера", "unknown");
    await failDocument(ctx, "outcome_unknown", error, {}, requestId);
    await markPending(ctx.register, ctx.document.id, localNumber);
    throw error;
  }
  return db.transaction(async tx => {
    const [saved] = await tx.update(fiscalDocumentsTable).set({
      status: "fiscalized", fiscalNumber, dpsDocumentId: fiscalNumber,
      dpsSignedData: ticketBytes.toString("base64"),
      dpsResponse: { ticket: { fiscalNumber, localNumber: ticket.localNumber, offlineSessionId: ticket.offlineSessionId } },
      fiscalizedAt: new Date(), deliveredAt: new Date(), lastError: null, nextRetryAt: null, updatedAt: new Date(),
    }).where(eq(fiscalDocumentsTable.id, ctx.document.id)).returning();
    await tx.update(prroRegistersTable).set({
      nextLocalNumber: localNumber + 1, lastSyncAt: new Date(),
    }).where(eq(prroRegistersTable.id, ctx.register.id));
    await applyAccepted(tx, ctx, kind, fiscalNumber, ticket);
    await tx.insert(fiscalEventsTable).values({
      organizationId, fiscalDocumentId: ctx.document.id, eventType: "dps_accepted", eventStatus: "fiscalized",
      requestId, payload: { fiscalNumber, localNumber },
    });
    return saved;
  });
}

async function lastRegisterHash(register: Register): Promise<string | null> {
  const [last] = await db.select({ hash: fiscalDocumentsTable.signedHash }).from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, register.organizationId),
    eq(fiscalDocumentsTable.registerId, register.id),
    sql`${fiscalDocumentsTable.localNumber} IS NOT NULL`,
    sql`${fiscalDocumentsTable.signedHash} IS NOT NULL`,
    inArray(fiscalDocumentsTable.status, SUCCESS),
  )).orderBy(desc(fiscalDocumentsTable.localNumber)).limit(1);
  return last?.hash ?? null;
}

async function markPending(register: Register, documentId: number, localNumber: number) {
  await db.update(prroRegistersTable).set({
    pendingReconcileDocumentId: documentId,
    nextLocalNumber: sql`GREATEST(${prroRegistersTable.nextLocalNumber}, ${localNumber + 1})`,
  }).where(eq(prroRegistersTable.id, register.id));
}

async function handleRejection(ctx: Context, error: FiscalServerError, requestId?: string) {
  await db.update(fiscalDocumentsTable).set({ localNumber: null }).where(eq(fiscalDocumentsTable.id, ctx.document.id));
  if (error.errorCode === DPS_ERROR.CheckLocalNumberInvalid) {
    // Another device or a lost answer moved the numbering: take DPS's value.
    await syncRegisterState(ctx.register).catch(() => undefined);
    await failDocument(ctx, "failed_safe_to_retry", error, {}, requestId);
    return;
  }
  await failDocument(ctx, "failed", error, {}, requestId);
}

// ── reconciliation of unknown outcomes ───────────────────────────────────────

async function reconcileDocument(ctx: Context, requestId?: string): Promise<Document> {
  const { document, register } = ctx;
  if (document.localNumber === null || !document.signedPayload || !register.fiscalNumber) {
    throw new PrroError("Документ не можна звірити: немає локального номера або підпису");
  }
  const keyId = ctx.shift?.signerKeyId ?? await registerKey(register);
  const info = await signedCommand<{ NumFiscal?: string; Revoked?: boolean; Storned?: boolean }>(register, keyId, {
    Command: "DocumentInfoByLocalNum", NumFiscal: register.fiscalNumber, NumLocal: document.localNumber,
  });
  if (info?.NumFiscal && !info.Revoked) {
    return db.transaction(async tx => {
      const [saved] = await tx.update(fiscalDocumentsTable).set({
        status: "fiscalized", fiscalNumber: String(info.NumFiscal), dpsDocumentId: String(info.NumFiscal),
        dpsResponse: { reconciled: true, info }, fiscalizedAt: new Date(), deliveredAt: new Date(),
        lastError: null, updatedAt: new Date(),
      }).where(and(eq(fiscalDocumentsTable.id, document.id), eq(fiscalDocumentsTable.status, "outcome_unknown"))).returning();
      if (!saved) throw new PrroError("Документ уже звірено іншим процесом");
      await tx.update(prroRegistersTable).set({ pendingReconcileDocumentId: null })
        .where(and(eq(prroRegistersTable.id, register.id), eq(prroRegistersTable.pendingReconcileDocumentId, document.id)));
      await applyAccepted(tx, ctx, document.documentType as PrroDocumentKind, String(info.NumFiscal));
      await tx.insert(fiscalEventsTable).values({
        organizationId: ctx.organizationId, fiscalDocumentId: document.id, eventType: "dps_reconciled",
        eventStatus: "fiscalized", requestId, payload: { localNumber: document.localNumber, fiscalNumber: info.NumFiscal },
      });
      return saved;
    });
  }
  // DPS has no document with this local number: the identical signed bytes
  // can be delivered now without any risk of a duplicate.
  const signed = Buffer.from(document.signedPayload, "base64");
  let ticketBytes: Buffer;
  try {
    ticketBytes = await fiscalTransport().sendDocument(signed);
  } catch (error) {
    await addEvent(ctx.organizationId, document.id, "reconciliation_failed", "outcome_unknown", {
      error: error instanceof Error ? error.message : String(error),
    }, requestId);
    throw error;
  }
  const ticket = parseTicket(await prroSigner.verify(ticketBytes));
  if (ticket.errorCode || !ticket.fiscalNumber) {
    await db.update(fiscalDocumentsTable).set({ status: "failed", lastError: ticket.errorText ?? "ДПС відхилила документ", updatedAt: new Date() })
      .where(eq(fiscalDocumentsTable.id, document.id));
    throw new PrroError(ticket.errorText ?? "ДПС відхилила документ під час звірки");
  }
  return db.transaction(async tx => {
    const [saved] = await tx.update(fiscalDocumentsTable).set({
      status: "fiscalized", fiscalNumber: ticket.fiscalNumber, dpsDocumentId: ticket.fiscalNumber,
      dpsSignedData: ticketBytes.toString("base64"), dpsResponse: { reconciled: true, resent: true },
      fiscalizedAt: new Date(), deliveredAt: new Date(), lastError: null, updatedAt: new Date(),
    }).where(eq(fiscalDocumentsTable.id, document.id)).returning();
    await tx.update(prroRegistersTable).set({ pendingReconcileDocumentId: null })
      .where(and(eq(prroRegistersTable.id, register.id), eq(prroRegistersTable.pendingReconcileDocumentId, document.id)));
    await applyAccepted(tx, ctx, document.documentType as PrroDocumentKind, ticket.fiscalNumber!, ticket);
    await tx.insert(fiscalEventsTable).values({
      organizationId: ctx.organizationId, fiscalDocumentId: document.id, eventType: "dps_reconciled",
      eventStatus: "fiscalized", requestId, payload: { localNumber: document.localNumber, fiscalNumber: ticket.fiscalNumber, resent: true },
    });
    return saved;
  });
}

async function reconcilePending(register: Register, requestId?: string): Promise<boolean> {
  if (!register.pendingReconcileDocumentId) return true;
  const document = await reload(register.organizationId, register.pendingReconcileDocumentId).catch(() => null);
  if (!document || document.status !== "outcome_unknown") {
    await db.update(prroRegistersTable).set({ pendingReconcileDocumentId: null }).where(eq(prroRegistersTable.id, register.id));
    return true;
  }
  try {
    await reconcileDocument(await loadContext(register.organizationId, document.id), requestId);
    return true;
  } catch (error) {
    if (error instanceof FiscalServerError && error.outcome !== "rejected") return false;
    throw error;
  }
}

export async function reconcile(organizationId: number, documentId: number, requestId?: string) {
  const document = await reload(organizationId, documentId);
  if (document.status !== "outcome_unknown" || !document.registerId) {
    throw new PrroError("Документ не потребує звірки невідомого результату");
  }
  return withRegisterLease(organizationId, document.registerId, async () =>
    reconcileDocument(await loadContext(organizationId, documentId), requestId));
}

// ── register state ───────────────────────────────────────────────────────────

export async function syncRegisterState(register: Register, keyId?: string): Promise<RegistrarState | null> {
  if (!register.fiscalNumber) throw new PrroError("Для каси не задано фіскальний номер ДПС", 400);
  const state = await signedCommand<RegistrarState>(register, keyId ?? await registerKey(register), {
    Command: "TransactionsRegistrarState", NumFiscal: register.fiscalNumber,
    ...(register.offlineSessionId ? { OfflineSessionId: Number(register.offlineSessionId), OfflineSeed: Number(register.offlineSeed) } : {}),
  });
  if (!state) return null;
  const patch: Partial<Register> = { lastSyncAt: new Date() };
  if (Number.isInteger(state.NextLocalNum) && register.mode === "online" && !register.pendingReconcileDocumentId) {
    patch.nextLocalNumber = Number(state.NextLocalNum);
  }
  if (state.OfflineSessionId != null && state.OfflineSeed != null && register.mode === "online") {
    patch.offlineSessionId = String(state.OfflineSessionId);
    patch.offlineSeed = String(state.OfflineSeed);
    if (Number.isInteger(state.OfflineNextLocalNum)) patch.offlineNextNumber = Number(state.OfflineNextLocalNum);
  }
  if (Number.isInteger(state.OfflineSessionsMonthlyDuration)) {
    patch.offlineMonth = offlineMonth(new Date());
    patch.offlineMonthMinutes = Number(state.OfflineSessionsMonthlyDuration);
  }
  await db.update(prroRegistersTable).set(patch).where(eq(prroRegistersTable.id, register.id));
  return state;
}

// ── offline mode ─────────────────────────────────────────────────────────────

export function canGoOffline(register: Register) {
  if (!register.offlineAllowed) return { allowed: false, reason: "Офлайн-режим для каси вимкнено" };
  if (!register.offlineSessionId || !register.offlineSeed) {
    return { allowed: false, reason: "ДПС ще не видала ідентифікатор офлайн сесії (відкрийте зміну онлайн)" };
  }
  const budget = offlineBudget({
    startedAt: register.offlineStartedAt, now: new Date(),
    usedMonthMinutes: register.offlineMonthMinutes, usedMonth: register.offlineMonth,
  });
  return budget.allowed ? { allowed: true as const, budget } : { allowed: false, reason: budget.reason, budget };
}

async function createSystemDocument(input: {
  organizationId: number; register: Register; shiftId: number; documentType: PrroDocumentKind;
  sourceId: string; totalAmount?: number; snapshot?: Record<string, unknown>; createdBy?: number | null;
  originalDocumentId?: number; requestId?: string;
}): Promise<Document> {
  const snapshot = {
    legalEntityId: input.register.legalEntityId, registerId: input.register.id, shiftId: input.shiftId,
    sourceType: "prro_operation", sourceId: input.sourceId, documentType: input.documentType,
    totalAmount: input.totalAmount ?? 0, currency: "UAH", lines: [], ...(input.snapshot ?? {}),
  };
  const idempotencyKey = `${input.documentType}:${input.register.id}:${input.sourceId}`;
  const [created] = await db.insert(fiscalDocumentsTable).values({
    organizationId: input.organizationId, legalEntityId: input.register.legalEntityId,
    registerId: input.register.id, shiftId: input.shiftId,
    sourceType: "prro_operation", sourceId: input.sourceId, documentType: input.documentType,
    paymentChannel: "cash", policyDecision: "fiscalize", policyCode: "prro_operation",
    policyReason: "Операційний документ ПРРО", policyVersion: "2026-11-28.1",
    status: "draft", currency: "UAH", totalAmount: (input.totalAmount ?? 0).toFixed(2),
    idempotencyKey, contentHash: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    payloadSnapshot: snapshot, createdBy: input.createdBy ?? null, uid: randomUUID(),
    originalDocumentId: input.originalDocumentId ?? null,
  }).onConflictDoNothing().returning();
  if (created) {
    await addEvent(input.organizationId, created.id, "document_created", "draft", { documentType: input.documentType }, input.requestId);
    return created;
  }
  const [existing] = await db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, input.organizationId), eq(fiscalDocumentsTable.idempotencyKey, idempotencyKey),
  ));
  return existing;
}

async function enterOffline(register: Register, shift: Shift | null, requestId?: string) {
  const check = canGoOffline(register);
  if (!check.allowed) throw new PrroError(check.reason ?? "Офлайн-режим недоступний");
  if (register.mode === "offline") return;
  const shiftId = shift?.id ?? (await currentShift(register))?.id;
  if (!shiftId) throw new PrroError("Немає зміни для початку офлайн сесії");
  const begin = await createSystemDocument({
    organizationId: register.organizationId, register, shiftId, documentType: "offline_begin",
    sourceId: `${register.offlineSessionId}:${Date.now()}`, requestId,
  });
  await db.update(prroRegistersTable).set({ mode: "offline", offlineStartedAt: new Date(), offlineLastHash: null })
    .where(eq(prroRegistersTable.id, register.id));
  await db.update(fiscalDocumentsTable).set({ status: "signing", attemptCount: 1 }).where(eq(fiscalDocumentsTable.id, begin.id));
  const ctx = await loadContext(register.organizationId, begin.id);
  ctx.register = await loadRegister(register.organizationId, register.id);
  await createOfflineDocument(ctx, requestId);
}

async function currentShift(register: Register): Promise<Shift | undefined> {
  const [shift] = await db.select().from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, register.organizationId), eq(prroShiftsTable.registerId, register.id),
  )).orderBy(desc(prroShiftsTable.createdAt)).limit(1);
  return shift;
}

async function createOfflineDocument(ctx: Context, requestId?: string): Promise<Document> {
  const { organizationId, register } = ctx;
  const kind = ctx.document.documentType as PrroDocumentKind;
  const check = canGoOffline(register);
  if (!check.allowed && kind !== "offline_end") {
    await failDocument(ctx, "failed_safe_to_retry", new PrroError(check.reason ?? "Офлайн-режим недоступний"), { localNumber: null }, requestId);
    throw new PrroError(check.reason ?? "Офлайн-режим недоступний");
  }
  const localNumber = register.nextLocalNumber;
  const numberInSession = register.offlineNextNumber;
  const financial = FINANCIAL_KINDS.includes(kind);
  const prevDocHash = financial ? register.offlineLastHash : null;
  let prepared;
  try {
    const content = await buildContent(ctx);
    // A document re-created offline cannot predate its offline session.
    if (register.offlineStartedAt && new Date(content.occurredAt) < register.offlineStartedAt) {
      content.occurredAt = new Date().toISOString();
    }
    const occurredAt = new Date(content.occurredAt);
    const control = offlineControlNumber({
      seed: register.offlineSeed!, date: prroDate(occurredAt), time: prroTime(occurredAt), localNumber,
      fiscalNumber: register.fiscalNumber!, cashDeskNumber: cashDeskNumber(register),
      total: ["sale", "refund", "service_deposit", "service_issue"].includes(kind) ? money(content.total ?? 0) : null,
      prevDocHash,
    });
    const fiscalNumber = offlineFiscalNumber(register.offlineSessionId!, numberInSession, control);
    const header = await headerFor(ctx, content, { localNumber, offline: { fiscalNumber, prevDocHash } });
    const xml = renderXml(content, header);
    await validateAgainstOfficialDpsXsd(xml, kind);
    if (!ctx.shift?.signerKeyId) throw new PrroError("Зміна не має КЕП касира");
    const signed = await prroSigner.sign(ctx.shift.signerKeyId, encodePrroXml(xml), scope(ctx, ctx.document.createdBy));
    prepared = { content, xml, signed, fiscalNumber, hash: documentHash(signed) };
  } catch (error) {
    await failDocument(ctx, "failed_safe_to_retry", error, { localNumber: null }, requestId);
    throw error;
  }
  return db.transaction(async tx => {
    const [saved] = await tx.update(fiscalDocumentsTable).set({
      status: "fiscalized", offline: true, offlineSessionId: register.offlineSessionId,
      localNumber, fiscalNumber: prepared.fiscalNumber, dpsDocumentId: null,
      xmlPayload: prepared.xml, signedPayload: prepared.signed.toString("base64"), signedHash: prepared.hash,
      prevDocHash, previousHash: await lastRegisterHash(register), fiscalContent: prepared.content as any,
      testing: register.testing || prroMode() === "mock",
      submittedAt: new Date(), fiscalizedAt: new Date(), deliveredAt: null, lastError: null, nextRetryAt: null, updatedAt: new Date(),
    }).where(eq(fiscalDocumentsTable.id, ctx.document.id)).returning();
    await tx.update(prroRegistersTable).set({
      nextLocalNumber: localNumber + 1, offlineNextNumber: numberInSession + 1,
      ...(financial ? { offlineLastHash: prepared.hash } : kind === "offline_begin" ? { offlineLastHash: null } : {}),
    }).where(eq(prroRegistersTable.id, register.id));
    await applyAccepted(tx, ctx, kind, prepared.fiscalNumber);
    await tx.insert(fiscalEventsTable).values({
      organizationId, fiscalDocumentId: ctx.document.id, eventType: "offline_registered", eventStatus: "fiscalized",
      requestId, payload: { localNumber, fiscalNumber: prepared.fiscalNumber, prevDocHash },
    });
    return saved;
  });
}

/** Deliver the current offline session when the fiscal server is reachable. */
export async function syncOffline(organizationId: number, registerId: number, requestId?: string) {
  return withRegisterLease(organizationId, registerId, async () => {
    let register = await loadRegister(organizationId, registerId);
    if (register.mode !== "offline") return { mode: register.mode, delivered: 0 };
    try {
      await fiscalTransport().command({ Command: "ServerState", UID: commandUid() });
    } catch (error) {
      if (error instanceof FiscalServerError && error.outcome !== "rejected") return { mode: "offline", delivered: 0, reachable: false };
      throw error;
    }
    if (register.pendingReconcileDocumentId) {
      const resolved = await reconcilePending(register, requestId);
      if (!resolved) return { mode: "offline", delivered: 0, reachable: false };
      register = await loadRegister(organizationId, registerId);
    }
    const sessionId = register.offlineSessionId!;
    const [end] = await db.select().from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.registerId, registerId),
      eq(fiscalDocumentsTable.documentType, "offline_end"), eq(fiscalDocumentsTable.offlineSessionId, sessionId),
    ));
    if (!end) {
      const shift = await currentShift(register);
      const created = await createSystemDocument({
        organizationId, register, shiftId: shift!.id, documentType: "offline_end", sourceId: `${sessionId}`, requestId,
      });
      await db.update(fiscalDocumentsTable).set({ status: "signing", attemptCount: 1 }).where(eq(fiscalDocumentsTable.id, created.id));
      const ctx = await loadContext(organizationId, created.id);
      ctx.register = register;
      await createOfflineDocument(ctx, requestId);
      register = await loadRegister(organizationId, registerId);
    }
    const pending = await db.select().from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.registerId, registerId),
      eq(fiscalDocumentsTable.offline, true), eq(fiscalDocumentsTable.offlineSessionId, sessionId),
      isNull(fiscalDocumentsTable.deliveredAt), eq(fiscalDocumentsTable.status, "fiscalized"),
    )).orderBy(asc(fiscalDocumentsTable.localNumber));
    const keyId = await registerKey(register);
    let delivered = 0;
    let next: { offlineSessionId?: string; offlineSeed?: string } = {};
    for (let i = 0; i < pending.length; i += OFFLINE_PACKAGE_MAX_DOCUMENTS) {
      const chunk = pending.slice(i, i + OFFLINE_PACKAGE_MAX_DOCUMENTS);
      const body = buildOfflinePackage(chunk.map(document => Buffer.from(document.signedPayload!, "base64")));
      const signed = await prroSigner.sign(keyId, body, { organizationId, legalEntityId: register.legalEntityId, registerId });
      next = await fiscalTransport().sendPackage(signed);
      await db.update(fiscalDocumentsTable).set({ deliveredAt: new Date(), updatedAt: new Date() })
        .where(inArray(fiscalDocumentsTable.id, chunk.map(document => document.id)));
      for (const document of chunk) {
        await addEvent(organizationId, document.id, "offline_delivered", "fiscalized", { package: i / OFFLINE_PACKAGE_MAX_DOCUMENTS + 1 }, requestId);
      }
      delivered += chunk.length;
    }
    const minutes = register.offlineStartedAt ? Math.ceil((Date.now() - register.offlineStartedAt.getTime()) / 60_000) : 0;
    const month = offlineMonth(new Date());
    await db.update(prroRegistersTable).set({
      mode: "online", offlineStartedAt: null, offlineLastHash: null, offlineNextNumber: 1,
      offlineSessionId: next.offlineSessionId ?? null, offlineSeed: next.offlineSeed ?? null,
      offlineMonth: month, offlineMonthMinutes: (register.offlineMonth === month ? register.offlineMonthMinutes : 0) + minutes,
      lastSyncAt: new Date(),
    }).where(eq(prroRegistersTable.id, registerId));
    if (!next.offlineSessionId) await syncRegisterState(await loadRegister(organizationId, registerId), keyId).catch(() => undefined);
    return { mode: "online", delivered };
  });
}

// ── shifts, service operations, reports ──────────────────────────────────────

export async function openShift(input: { organizationId: number; registerId: number; signerKeyId: string; userId?: number; requestId?: string }) {
  const register = await loadRegister(input.organizationId, input.registerId);
  if (!register.isActive || !["registered", "active"].includes(register.status)) throw new PrroError("Касу не знайдено", 404);
  if (!register.fiscalNumber) throw new PrroError("Для каси не задано фіскальний номер ДПС", 400);
  cashDeskNumber(register);
  await prroSigner.authorize(input.signerKeyId, {
    organizationId: input.organizationId, legalEntityId: register.legalEntityId, registerId: register.id,
  }).catch(error => { throw new PrroError(error instanceof Error ? error.message : "КЕП не авторизовано", 403); });
  return withRegisterLease(input.organizationId, input.registerId, async () => {
    const [active] = await db.select().from(prroShiftsTable).where(and(
      eq(prroShiftsTable.organizationId, input.organizationId), eq(prroShiftsTable.registerId, input.registerId),
      sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
    )).limit(1);
    if (active && active.status !== "opening") throw new PrroError("Для цієї каси вже є активна зміна");
    const shift = active ?? (await db.insert(prroShiftsTable).values({
      organizationId: input.organizationId, legalEntityId: register.legalEntityId, registerId: register.id,
      cashierUserId: input.userId ?? null, signerKeyId: input.signerKeyId, status: "opening",
    }).returning())[0];
    if (register.mode === "online") {
      try {
        const state = await syncRegisterState(register, input.signerKeyId);
        if (state?.ShiftState === 1) {
          throw new PrroError("На фіскальному сервері для цієї каси вже відкрита зміна (можливо, з іншого пристрою). Закрийте її Z-звітом.");
        }
      } catch (error) {
        if (!(error instanceof FiscalServerError) || error.outcome === "rejected") throw error;
        // Server unreachable: the open-shift document itself goes offline if allowed.
      }
    }
    const document = await createSystemDocument({
      organizationId: input.organizationId, register, shiftId: shift.id, documentType: "open_shift",
      sourceId: String(shift.id), createdBy: input.userId, requestId: input.requestId,
    });
    const fiscalized = await submitDocument(input.organizationId, document.id, input.requestId);
    const [opened] = await db.select().from(prroShiftsTable).where(eq(prroShiftsTable.id, shift.id));
    return { shift: opened, document: fiscalized };
  });
}

export interface ZReportTotals {
  realiz: ZReportSection;
  ret: ZReportSection;
  serviceInput: number;
  serviceOutput: number;
  documents: number;
}

function emptySection(): ZReportSection {
  return { sum: 0, count: 0, payForms: [], taxes: [] };
}

/** Shift totals computed from the documents exactly as they were signed. */
export function computeShiftTotals(documents: Pick<Document, "id" | "documentType" | "status" | "fiscalContent" | "totalAmount" | "originalDocumentId">[]): ZReportTotals {
  const storned = new Set(documents.filter(d => d.documentType === "storno" && SUCCESS.includes(d.status)).map(d => d.originalDocumentId));
  const realiz = emptySection();
  const ret = emptySection();
  const taxes: Record<"realiz" | "ret", PrroTaxInput[][]> = { realiz: [], ret: [] };
  const forms: Record<"realiz" | "ret", Map<number, { code: number; name: string; sum: number }>> = { realiz: new Map(), ret: new Map() };
  let serviceInput = 0;
  let serviceOutput = 0;
  let count = 0;
  for (const document of documents) {
    if (!SUCCESS.includes(document.status) || storned.has(document.id)) continue;
    const content = (document.fiscalContent ?? {}) as DocumentContent;
    if (document.documentType === "service_deposit") { serviceInput += cents(Number(document.totalAmount)); count++; continue; }
    if (document.documentType === "service_issue") { serviceOutput += cents(Number(document.totalAmount)); count++; continue; }
    if (document.documentType !== "sale" && document.documentType !== "refund") continue;
    const key = document.documentType === "sale" ? "realiz" : "ret";
    const section = key === "realiz" ? realiz : ret;
    section.sum = (cents(section.sum) + cents(content.total ?? Number(document.totalAmount))) / 100;
    section.count += 1;
    count++;
    for (const payment of content.payments ?? []) {
      const current = forms[key].get(payment.code) ?? { code: payment.code, name: payment.name, sum: 0 };
      current.sum = (cents(current.sum) + cents(payment.sum)) / 100;
      forms[key].set(payment.code, current);
    }
    taxes[key].push(content.taxes ?? []);
  }
  realiz.payForms = [...forms.realiz.values()].sort((a, b) => a.code - b.code);
  ret.payForms = [...forms.ret.values()].sort((a, b) => a.code - b.code);
  realiz.taxes = sumTaxes(taxes.realiz);
  ret.taxes = sumTaxes(taxes.ret);
  return { realiz, ret, serviceInput: serviceInput / 100, serviceOutput: serviceOutput / 100, documents: count };
}

async function shiftDocuments(organizationId: number, shiftId: number) {
  return db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.shiftId, shiftId),
  )).orderBy(asc(fiscalDocumentsTable.localNumber));
}

export async function xReport(organizationId: number, registerId: number) {
  const register = await loadRegister(organizationId, registerId);
  const [shift] = await db.select().from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, organizationId), eq(prroShiftsTable.registerId, registerId), eq(prroShiftsTable.status, "open"),
  )).orderBy(desc(prroShiftsTable.openedAt)).limit(1);
  if (!shift) throw new PrroError("Немає відкритої зміни");
  const documents = await shiftDocuments(organizationId, shift.id);
  const totals = computeShiftTotals(documents);
  return {
    report: {
      type: "x_report", registerId, shiftId: shift.id, fiscalNumber: register.fiscalNumber,
      mode: register.mode, generatedAt: new Date().toISOString(), totals,
      pending: documents.filter(d => UNFINISHED.includes(d.status)).length,
      cashInDrawer: (cents(totals.serviceInput) - cents(totals.serviceOutput)
        + cents(totals.realiz.payForms.find(f => f.code === 0)?.sum ?? 0)
        - cents(totals.ret.payForms.find(f => f.code === 0)?.sum ?? 0)) / 100,
    },
  };
}

export async function closeShift(input: { organizationId: number; registerId: number; shiftId: number; userId?: number; requestId?: string }) {
  return withRegisterLease(input.organizationId, input.registerId, async () => {
    const register = await loadRegister(input.organizationId, input.registerId);
    const [shift] = await db.select().from(prroShiftsTable).where(and(
      eq(prroShiftsTable.id, input.shiftId), eq(prroShiftsTable.organizationId, input.organizationId),
      eq(prroShiftsTable.registerId, input.registerId), sql`${prroShiftsTable.status} in ('open', 'closing')`,
    ));
    if (!shift) throw new PrroError("Відкриту зміну не знайдено");
    let documents = await shiftDocuments(input.organizationId, shift.id);
    const unfinished = documents.filter(d => UNFINISHED.includes(d.status) && d.documentType !== "close_shift" && d.documentType !== "z_report");
    if (unfinished.length) throw new PrroError(`У зміні є незавершені фіскальні документи (${unfinished.length})`);
    await db.update(prroShiftsTable).set({ status: "closing" }).where(eq(prroShiftsTable.id, shift.id));
    let z = documents.find(d => d.documentType === "z_report" && SUCCESS.includes(d.status));
    try {
      if (!z) {
        const totals = computeShiftTotals(documents);
        const draft = documents.find(d => d.documentType === "z_report" && UNFINISHED.includes(d.status));
        const zDoc = draft ?? await createSystemDocument({
          organizationId: input.organizationId, register, shiftId: shift.id, documentType: "z_report",
          sourceId: `${shift.id}:${Date.now()}`, totalAmount: totals.realiz.sum,
          snapshot: { zreport: totals }, createdBy: input.userId, requestId: input.requestId,
        });
        if (draft) {
          await db.update(fiscalDocumentsTable).set({ payloadSnapshot: { ...(draft.payloadSnapshot as object), zreport: totals } as any })
            .where(eq(fiscalDocumentsTable.id, draft.id));
        }
        z = await submitDocument(input.organizationId, zDoc.id, input.requestId);
      }
      documents = await shiftDocuments(input.organizationId, shift.id);
      const closeDraft = documents.find(d => d.documentType === "close_shift");
      const close = closeDraft && SUCCESS.includes(closeDraft.status) ? closeDraft
        : await submitDocument(input.organizationId, (closeDraft ?? await createSystemDocument({
          organizationId: input.organizationId, register, shiftId: shift.id, documentType: "close_shift",
          sourceId: String(shift.id), createdBy: input.userId, requestId: input.requestId,
        })).id, input.requestId);
      return { zReport: z, closeDocument: close, totals: (z.fiscalContent as any)?.zreport ?? (z.payloadSnapshot as any)?.zreport };
    } catch (error) {
      const [still] = await db.select().from(prroShiftsTable).where(eq(prroShiftsTable.id, shift.id));
      if (still?.status === "closing" && !z) await db.update(prroShiftsTable).set({ status: "open" }).where(eq(prroShiftsTable.id, shift.id));
      throw error;
    }
  });
}

async function openShiftFor(organizationId: number, registerId: number) {
  const [shift] = await db.select().from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, organizationId), eq(prroShiftsTable.registerId, registerId),
    eq(prroShiftsTable.status, "open"), sql`${prroShiftsTable.signerKeyId} IS NOT NULL`,
  )).orderBy(desc(prroShiftsTable.openedAt)).limit(1);
  if (!shift) throw new PrroError("Спочатку відкрийте зміну");
  return shift;
}

export async function serviceCash(input: {
  organizationId: number; registerId: number; kind: "service_deposit" | "service_issue"; amount: number;
  idempotencyKey: string; userId?: number; requestId?: string;
}) {
  if (!Number.isFinite(input.amount) || cents(input.amount) <= 0) throw new PrroError("Сума має бути додатною", 400);
  const register = await loadRegister(input.organizationId, input.registerId);
  const shift = await openShiftFor(input.organizationId, input.registerId);
  if (input.kind === "service_issue") {
    const { report } = await xReport(input.organizationId, input.registerId);
    if (cents(input.amount) > cents(report.cashInDrawer)) {
      throw new PrroError(`Службова видача перевищує готівку в касі (${money(report.cashInDrawer)} грн)`, 409);
    }
  }
  const document = await createSystemDocument({
    organizationId: input.organizationId, register, shiftId: shift.id, documentType: input.kind,
    sourceId: input.idempotencyKey, totalAmount: Math.round(input.amount * 100) / 100,
    createdBy: input.userId, requestId: input.requestId,
  });
  if (Number(document.totalAmount) !== Math.round(input.amount * 100) / 100 || document.documentType !== input.kind) {
    throw new PrroError("Ключ ідемпотентності вже використано для іншої операції");
  }
  return submitDocument(input.organizationId, document.id, input.requestId);
}

/** Storno of the last check of the register (DOCSUBTYPE 5, ORDERSTORNUM). */
export async function stornoLastCheck(input: { organizationId: number; documentId: number; userId?: number; requestId?: string }) {
  const original = await reload(input.organizationId, input.documentId);
  if (!original.registerId || !SUCCESS.includes(original.status) || !original.fiscalNumber || original.localNumber === null) {
    throw new PrroError("Сторнувати можна лише фіскалізований чек");
  }
  if (!["sale", "refund", "service_deposit", "service_issue"].includes(original.documentType)) {
    throw new PrroError("Сторнувати можна лише чек");
  }
  return withRegisterLease(input.organizationId, original.registerId, async () => {
    const register = await loadRegister(input.organizationId, original.registerId!);
    const [later] = await db.select({ id: fiscalDocumentsTable.id }).from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.organizationId, input.organizationId), eq(fiscalDocumentsTable.registerId, register.id),
      sql`${fiscalDocumentsTable.localNumber} > ${original.localNumber}`,
      sql`${fiscalDocumentsTable.documentType} in ('sale', 'refund', 'service_deposit', 'service_issue', 'storno', 'z_report')`,
    )).limit(1);
    if (later) throw new PrroError("Сторнувати можна лише останній чек каси; для інших використовуйте повернення");
    const shift = await openShiftFor(input.organizationId, register.id);
    if (original.shiftId !== shift.id) throw new PrroError("Чек належить іншій зміні");
    const document = await createSystemDocument({
      organizationId: input.organizationId, register, shiftId: shift.id, documentType: "storno",
      sourceId: `storno:${original.id}`, originalDocumentId: original.id, createdBy: input.userId, requestId: input.requestId,
    });
    return submitDocument(input.organizationId, document.id, input.requestId);
  });
}

/** Requisites for the guest receipt and the DPS check verification link. */
export async function receiptData(organizationId: number, documentId: number) {
  const ctx = await loadContext(organizationId, documentId);
  const { document, register, seller } = ctx;
  if (!SUCCESS.includes(document.status) || !document.fiscalNumber) throw new PrroError("Документ не фіскалізовано");
  const content = (document.fiscalContent ?? {}) as DocumentContent;
  const occurredAt = new Date(content.occurredAt ?? document.createdAt);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(occurredAt).map(part => [part.type, part.value]));
  const url = new URL("https://cabinet.tax.gov.ua/cashregs/check");
  url.searchParams.set("fn", register.fiscalNumber ?? "");
  url.searchParams.set("id", document.fiscalNumber);
  url.searchParams.set("date", `${p.year}${p.month}${p.day}`);
  url.searchParams.set("time", `${p.hour}${p.minute}`);
  if (content.total !== undefined) url.searchParams.set("sm", money(content.total));
  return {
    sellerName: seller.name, sellerTaxId: seller.edrpou, vatNumber: register.vatPayer ? register.vatNumber : null,
    pointName: register.locationName || register.name, pointAddress: register.locationAddress || seller.address,
    registerFiscalNumber: register.fiscalNumber, cashDeskNumber: register.cashDeskNumber,
    documentFiscalNumber: document.fiscalNumber, localNumber: document.localNumber,
    offline: document.offline, testing: document.testing,
    testingNotice: document.testing ? "ТЕСТОВИЙ НЕФІСКАЛЬНИЙ ДОКУМЕНТ" : null,
    occurredAt: occurredAt.toISOString(), documentType: document.documentType,
    lines: content.lines ?? [], payments: content.payments ?? [], taxes: content.taxes ?? [], total: content.total,
    checkUrl: url.toString(),
  };
}

export function readiness() {
  const mode = prroMode();
  const missing = mode === "mock" ? [] : [
    !process.env.PRRO_SIGNER_URL && "PRRO_SIGNER_URL",
    !process.env.PRRO_SIGNER_AUTH_TOKEN && "PRRO_SIGNER_AUTH_TOKEN",
  ].filter(Boolean) as string[];
  return {
    ready: mode !== "mock" && missing.length === 0,
    mode,
    fiscalServer: mode === "mock" ? "in-process mock (documents are not fiscal)" : process.env.PRRO_DPS_FS_URL || "https://fs.tax.gov.ua:8643/fs",
    protocol: "DPS fiscal server API (ЄВПЕЗ), check01.xsd / zrep01.xsd v1",
    ...(missing.length ? { missing } : {}),
  };
}

export { PrroSigningError };
