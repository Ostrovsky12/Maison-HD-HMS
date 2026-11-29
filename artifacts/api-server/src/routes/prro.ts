import { createHash } from "node:crypto";
import { Router, type IRouter } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  db, fiscalDocumentsTable, fiscalEventsTable, legalEntitiesTable, prroRegistersTable,
  prroShiftsTable, prroSignerKeysTable, usersTable,
} from "@workspace/db";
import { encrypt } from "../lib/encrypt.js";
import {
  certificateChecks, certificateColumns, checkLegalEntity, checkSignerKey, inspectKey, KEY_ROLES, type KeyRole,
} from "../services/prro-key-check.js";
import { materialOf, parseStoredKeyRef, storedKeyRef, type KeyMaterial } from "../services/prro-key-store.js";
import { requireAuth, requireRole } from "../lib/auth.js";
import { logger } from "../lib/logger.js";
import { reclassificationError, summarizeRegisterReports } from "../services/prro-accountant.js";
import {
  closeShift, openShift, PrroError, readiness, receiptData, reconcile, serviceCash, stornoLastCheck,
  submitDocument as engineSubmit, syncOffline, xReport,
} from "../services/prro-engine.js";
import { FiscalServerError } from "../services/dps-fiscal-server.js";
import { decideFiscalization, type FiscalPolicyInput } from "../services/prro-policy.js";

/**
 * Software PRRO API. The fiscal logic lives in services/prro-engine.ts; this
 * router validates input, enforces roles and tenant scope.
 */

const router: IRouter = Router();
const orgId = (req: any): number | undefined => req.user?.organizationId;
const userId = (req: any): number | undefined => req.user?.userId;
const clean = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : undefined;
const positiveInt = (value: unknown): number | undefined => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};
const inSet = (value: unknown, values: readonly string[]): value is string =>
  typeof value === "string" && values.includes(value);
const FISCAL_ROLES = ["super_admin", "owner", "admin", "manager", "accountant"] as const;
const CASHIER_ROLES = [...FISCAL_ROLES, "cashier", "receptionist", "front_desk", "waiter"] as const;

export const submitDocument = engineSubmit;

function fail(res: any, error: unknown, fallback = "Помилка ПРРО", extra: Record<string, unknown> = {}) {
  if (error instanceof PrroError) return void res.status(error.status).json({ error: error.message, ...extra });
  if (error instanceof FiscalServerError) {
    return void res.status(502).json({ error: error.message, outcome: error.outcome, dpsErrorCode: error.errorCode, ...extra });
  }
  res.status(502).json({ error: error instanceof Error ? error.message : fallback, ...extra });
}

router.get("/readiness", requireAuth, requireRole("super_admin", "owner", "admin", "manager"), (_req, res): void => {
  const state = readiness();
  res.status(state.ready ? 200 : 503).json(state);
});

function parsePolicy(body: any): FiscalPolicyInput | null {
  if (!body || !inSet(body.itemKind, ["goods", "service", "mixed"]) ||
      !inSet(body.paymentChannel, ["cash", "pos_card", "online_card", "iban_transfer", "remote_banking", "money_transfer_service"])) return null;
  if (body.exemptionAuthority !== undefined &&
      !inSet(body.exemptionAuthority, ["individual_tax_consultation", "statutory"])) return null;
  return {
    itemKind: body.itemKind,
    paymentChannel: body.paymentChannel,
    exclusivelyRemoteServicePayments: body.exclusivelyRemoteServicePayments === true,
    exemptionAuthority: body.exemptionAuthority,
    exemptionReference: clean(body.exemptionReference, 500),
  };
}

router.post("/classify", requireAuth, (req, res): void => {
  const parsed = parsePolicy(req.body);
  if (!parsed) return void res.status(400).json({ error: "Некоректні параметри фіскальної політики" });
  res.json(decideFiscalization(parsed));
});

router.get("/registers", requireAuth, async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const registers = await db.select().from(prroRegistersTable)
    .where(eq(prroRegistersTable.organizationId, organizationId)).orderBy(desc(prroRegistersTable.createdAt));
  res.json({ registers });
});

router.get("/accountant/overview", requireAuth, requireRole("super_admin", "owner", "admin", "manager", "accountant"), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });

  const [entities, registers, shifts, reports] = await Promise.all([
    db.select({
      id: legalEntitiesTable.id,
      name: legalEntitiesTable.name,
      type: legalEntitiesTable.type,
      edrpou: legalEntitiesTable.edrpou,
    }).from(legalEntitiesTable).where(and(
      eq(legalEntitiesTable.organizationId, organizationId),
      eq(legalEntitiesTable.isActive, true),
    )).orderBy(legalEntitiesTable.name),
    db.select().from(prroRegistersTable).where(and(
      eq(prroRegistersTable.organizationId, organizationId),
      eq(prroRegistersTable.isActive, true),
    )).orderBy(prroRegistersTable.name),
    db.select().from(prroShiftsTable).where(and(
      eq(prroShiftsTable.organizationId, organizationId),
      sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
    )).orderBy(desc(prroShiftsTable.createdAt)),
    db.select({
      id: fiscalDocumentsTable.id,
      registerId: fiscalDocumentsTable.registerId,
      shiftId: fiscalDocumentsTable.shiftId,
      documentType: fiscalDocumentsTable.documentType,
      status: fiscalDocumentsTable.status,
      fiscalNumber: fiscalDocumentsTable.fiscalNumber,
      dpsDocumentId: fiscalDocumentsTable.dpsDocumentId,
      totalAmount: fiscalDocumentsTable.totalAmount,
      createdAt: fiscalDocumentsTable.createdAt,
      fiscalizedAt: fiscalDocumentsTable.fiscalizedAt,
    }).from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.organizationId, organizationId),
      sql`${fiscalDocumentsTable.documentType} in ('x_report', 'z_report')`,
    )).orderBy(desc(fiscalDocumentsTable.createdAt)).limit(500),
  ]);

  const reportByRegister = summarizeRegisterReports(reports);
  const activeShiftByRegister = new Map(shifts.map(shift => [shift.registerId, shift]));

  res.json({
    legalEntities: entities.map(entity => ({
      ...entity,
      registers: registers.filter(register => register.legalEntityId === entity.id).map(register => ({
        ...register,
        activeShift: activeShiftByRegister.get(register.id) ?? null,
        ...(reportByRegister.get(register.id) ?? {
          lastXReport: null,
          lastZReport: null,
          latestXReportAttempt: null,
          latestZReportAttempt: null,
        }),
      })),
    })),
  });
});

router.get("/accountant/journal", requireAuth, requireRole("super_admin", "owner", "admin", "manager", "accountant"), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const decision = typeof req.query.decision === "string" ? req.query.decision : undefined;
  const legalEntityId = positiveInt(req.query.legalEntityId);
  const limit = Math.min(200, positiveInt(req.query.limit) ?? 100);
  if (decision && !inSet(decision, ["fiscalize", "exempt", "manual_review"])) {
    return void res.status(400).json({ error: "Некоректний тип рішення" });
  }
  const conditions = [eq(fiscalDocumentsTable.organizationId, organizationId)];
  if (decision) conditions.push(eq(fiscalDocumentsTable.policyDecision, decision));
  if (legalEntityId) conditions.push(eq(fiscalDocumentsTable.legalEntityId, legalEntityId));
  const rows = await db.select({
    document: fiscalDocumentsTable,
    sellerName: legalEntitiesTable.name,
    registerName: prroRegistersTable.name,
  }).from(fiscalDocumentsTable)
    .innerJoin(legalEntitiesTable, and(
      eq(legalEntitiesTable.id, fiscalDocumentsTable.legalEntityId),
      eq(legalEntitiesTable.organizationId, organizationId),
    ))
    .leftJoin(prroRegistersTable, and(
      eq(prroRegistersTable.id, fiscalDocumentsTable.registerId),
      eq(prroRegistersTable.organizationId, organizationId),
    ))
    .where(and(...conditions)).orderBy(desc(fiscalDocumentsTable.createdAt)).limit(limit);
  res.json({
    documents: rows.map(({ document: { signedPayload, xmlPayload, dpsSignedData, ...document }, sellerName, registerName }) => {
      const evidence = typeof document.policyEvidence === "object" && document.policyEvidence
        ? document.policyEvidence as Record<string, unknown>
        : {};
      return {
        ...document,
        sellerName,
        registerName,
        reviewLegalBasis: evidence.legalBasis ?? null,
        reviewLegalReference: evidence.legalReference ?? null,
        reviewedBy: evidence.confirmedByUserId ?? null,
        reviewedAt: evidence.confirmedAt ?? null,
      };
    }),
  });
});

router.post("/accountant/documents/:documentId/reclassify", requireAuth, requireRole("super_admin", "owner", "admin", "manager", "accountant"), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  const decision = req.body?.decision;
  const legalBasis = clean(req.body?.legalBasis, 2000);
  const legalReference = clean(req.body?.legalReference, 500);
  const reason = clean(req.body?.reason, 1000);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId || !inSet(decision, ["fiscalize", "exempt", "manual_review"]) || !legalBasis || !legalReference || !reason) {
    return void res.status(400).json({ error: "Потрібні рішення, причина та підтверджена правова підстава з посиланням" });
  }

  try {
    const document = await db.transaction(async tx => {
      const [current] = await tx.select().from(fiscalDocumentsTable).where(and(
        eq(fiscalDocumentsTable.id, documentId),
        eq(fiscalDocumentsTable.organizationId, organizationId),
      )).limit(1);
      if (!current) throw new Error("NOT_FOUND");
      const reviewError = reclassificationError(current);
      if (reviewError) throw new Error(reviewError);

      const nextStatus = decision === "fiscalize" ? "draft" : decision === "exempt" ? "exempt" : "review";
      const [updated] = await tx.update(fiscalDocumentsTable).set({
        policyDecision: decision,
        policyCode: "accountant_confirmed",
        policyReason: reason,
        policyEvidence: {
          ...(typeof current.policyEvidence === "object" && current.policyEvidence ? current.policyEvidence : {}),
          legalBasis,
          legalReference,
          confirmedByUserId: userId(req),
          confirmedAt: new Date().toISOString(),
        },
        status: nextStatus,
        updatedAt: new Date(),
      }).where(and(
        eq(fiscalDocumentsTable.id, documentId),
        eq(fiscalDocumentsTable.organizationId, organizationId),
        sql`${fiscalDocumentsTable.status} in ('exempt', 'review')`,
        sql`${fiscalDocumentsTable.fiscalizedAt} is null`,
      )).returning();
      if (!updated) throw new Error("CONCURRENT_CHANGE");
      await tx.insert(fiscalEventsTable).values({
        organizationId,
        fiscalDocumentId: documentId,
        eventType: "accountant_reclassified",
        eventStatus: nextStatus,
        requestId: String(req.id ?? ""),
        payload: {
          previousDecision: current.policyDecision,
          decision,
          reason,
          legalBasis,
          legalReference,
          reviewedBy: userId(req),
        },
      });
      return updated;
    });

    if (decision === "fiscalize") {
      try {
        const fiscalized = await submitDocument(organizationId, documentId, String(req.id ?? ""));
        return void res.json({ document: fiscalized });
      } catch (error) {
        return void res.status(502).json({
          error: error instanceof Error ? error.message : "Помилка ДПС",
          documentId,
        });
      }
    }
    res.json({ document });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "NOT_FOUND") return void res.status(404).json({ error: "Документ не знайдено" });
    if (message === "IMMUTABLE") return void res.status(409).json({ error: "Фіскалізований документ незмінний" });
    if (message === "NOT_REVIEWABLE") return void res.status(409).json({ error: "Перегляд доступний лише для exempt або manual_review" });
    if (message === "CONCURRENT_CHANGE") return void res.status(409).json({ error: "Документ уже змінено іншим користувачем" });
    throw error;
  }
});


const VAT_CODES = ["20", "14", "7", "0", "exempt"] as const;

/** Fiscal settings of a register; returns an error message or the patch. */
function registerSettings(body: any, creating: boolean): { error?: string; patch: Record<string, unknown> } {
  const patch: Record<string, unknown> = {};
  const text = (key: string, max: number, min = 1) => {
    if (body?.[key] === undefined) return;
    const value = clean(body[key], max);
    if (!value || value.length < min) throw new Error(`Некоректне поле ${key}`);
    patch[key] = value;
  };
  try {
    text("name", 255, 2);
    text("deviceId", 100, 3);
    if (body?.fiscalNumber !== undefined) {
      const value = clean(body.fiscalNumber, 32);
      if (!value || !/^[1-9][0-9]{0,31}$/.test(value)) throw new Error("Фіскальний номер ПРРО має складатися з цифр");
      patch.fiscalNumber = value;
    }
    if (body?.cashDeskNumber !== undefined) {
      const value = clean(String(body.cashDeskNumber), 64);
      if (!value || !/^[1-9][0-9]{0,63}$/.test(value)) throw new Error("Локальний номер ПРРО (з форми 1-ПРРО) має складатися з цифр");
      patch.cashDeskNumber = value;
    }
    if (body?.locationName !== undefined) patch.locationName = clean(body.locationName, 255) ?? null;
    if (body?.locationAddress !== undefined) patch.locationAddress = clean(body.locationAddress, 1000) ?? null;
    for (const key of ["testing", "vatPayer", "offlineAllowed"]) {
      if (body?.[key] !== undefined) {
        if (typeof body[key] !== "boolean") throw new Error(`Поле ${key} має бути true/false`);
        patch[key] = body[key];
      }
    }
    if (body?.vatNumber !== undefined) {
      const value = body.vatNumber === null || body.vatNumber === "" ? null : clean(String(body.vatNumber), 12);
      if (value !== null && (!value || !/^[0-9]{6,12}$/.test(value))) throw new Error("ІПН платника ПДВ має містити до 12 цифр");
      patch.vatNumber = value;
    }
    if (body?.accommodationVat !== undefined) {
      if (!inSet(body.accommodationVat, VAT_CODES)) throw new Error("Некоректна ставка ПДВ для проживання");
      patch.accommodationVat = body.accommodationVat;
    }
    if (body?.taxLetters !== undefined) {
      const letters = body.taxLetters;
      if (!letters || typeof letters !== "object" || Array.isArray(letters) ||
          Object.entries(letters).some(([code, letter]) => !inSet(code, VAT_CODES) || typeof letter !== "string" || [...letter].length !== 1)) {
        throw new Error("taxLetters: очікується {\"20\":\"А\",\"7\":\"Б\",...}");
      }
      patch.taxLetters = letters;
    }
  } catch (error) {
    return { error: (error as Error).message, patch };
  }
  if (patch.vatPayer === true && body?.vatNumber === undefined && creating) {
    return { error: "Для платника ПДВ потрібен ІПН (vatNumber)", patch };
  }
  return { patch };
}

router.post("/registers", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const legalEntityId = positiveInt(req.body?.legalEntityId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const { error, patch } = registerSettings(req.body, true);
  if (error) return void res.status(400).json({ error });
  if (!legalEntityId || !patch.name || !patch.deviceId || !patch.fiscalNumber) {
    return void res.status(400).json({ error: "legalEntityId, name, deviceId і fiscalNumber обов'язкові" });
  }
  const [seller] = await db.select({ id: legalEntitiesTable.id }).from(legalEntitiesTable)
    .where(and(
      eq(legalEntitiesTable.id, legalEntityId),
      eq(legalEntitiesTable.organizationId, organizationId),
      eq(legalEntitiesTable.isActive, true),
    ));
  if (!seller) return void res.status(404).json({ error: "Продавця не знайдено" });
  const [register] = await db.insert(prroRegistersTable).values({
    ...(patch as any), organizationId, legalEntityId, status: "registered",
  }).returning();
  res.status(201).json({ register });
});

router.patch("/registers/:registerId", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId) return void res.status(400).json({ error: "Некоректна каса" });
  const { error, patch } = registerSettings(req.body, false);
  if (error) return void res.status(400).json({ error });
  if (!Object.keys(patch).length) return void res.status(400).json({ error: "Немає змін для збереження" });
  const fiscalKeys = ["fiscalNumber", "cashDeskNumber", "testing", "vatPayer", "vatNumber", "taxLetters", "accommodationVat"];
  if (Object.keys(patch).some(key => fiscalKeys.includes(key))) {
    const [active] = await db.select({ id: prroShiftsTable.id }).from(prroShiftsTable).where(and(
      eq(prroShiftsTable.organizationId, organizationId), eq(prroShiftsTable.registerId, registerId),
      sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
    )).limit(1);
    if (active) return void res.status(409).json({ error: "Фіскальні налаштування каси змінюються лише при закритій зміні" });
  }
  patch.updatedAt = new Date();
  const [register] = await db.update(prroRegistersTable).set(patch).where(and(
    eq(prroRegistersTable.id, registerId),
    eq(prroRegistersTable.organizationId, organizationId),
    eq(prroRegistersTable.isActive, true),
  )).returning();
  if (!register) return void res.status(404).json({ error: "Касу не знайдено" });
  res.json({ register });
});

// ── KEP keys uploaded per establishment ──────────────────────────────────────

const KEY_ADMIN_ROLES: readonly string[] = ["super_admin", "owner", "admin"];
const MAX_KEY_BYTES = 256 * 1024;
const MAX_CERT_BYTES = 32 * 1024;

const publicKey = (row: typeof prroSignerKeysTable.$inferSelect) => ({
  id: row.id, legalEntityId: row.legalEntityId, label: row.label, role: row.role, cashierUserId: row.cashierUserId,
  keyFileName: row.keyFileName, subjectName: row.subjectName, drfo: row.drfo, edrpou: row.edrpou,
  certSerial: row.certSerial, issuer: row.issuer, validFrom: row.validFrom, validTo: row.validTo,
  status: row.status, checkResult: row.checkResult, checkedAt: row.checkedAt,
  certificatesCount: Array.isArray(row.certificates) ? row.certificates.length : 0, createdAt: row.createdAt,
});

function base64File(value: unknown, max: number, label: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${label}: файл не передано`);
  const raw = value.includes(",") && value.startsWith("data:") ? value.slice(value.indexOf(",") + 1) : value;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new Error(`${label}: очікується base64`);
  const bytes = Buffer.from(raw, "base64");
  if (!bytes.length) throw new Error(`${label}: порожній файл`);
  if (bytes.length > max) throw new Error(`${label}: файл завеликий`);
  return bytes.toString("base64");
}

function certificateList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 6) throw new Error("certificatesBase64: до 6 файлів сертифікатів");
  return value.map((item, index) => base64File(item, MAX_CERT_BYTES, `Сертифікат ${index + 1}`));
}

async function cashierUser(organizationId: number, value: unknown): Promise<number | null> {
  if (value === undefined || value === null || value === "") return null;
  const id = positiveInt(value);
  if (!id) throw new Error("Некоректний касир");
  const [user] = await db.select({ id: usersTable.id }).from(usersTable)
    .where(and(eq(usersTable.id, id), eq(usersTable.organizationId, organizationId)));
  if (!user) throw new Error("Касира не знайдено серед користувачів закладу");
  return id;
}

async function entityOf(organizationId: number, legalEntityId: number) {
  const [entity] = await db.select({
    id: legalEntitiesTable.id, name: legalEntitiesTable.name, type: legalEntitiesTable.type, edrpou: legalEntitiesTable.edrpou,
  }).from(legalEntitiesTable).where(and(
    eq(legalEntitiesTable.id, legalEntityId), eq(legalEntitiesTable.organizationId, organizationId), eq(legalEntitiesTable.isActive, true),
  ));
  return entity;
}

router.get("/keys", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const legalEntityId = positiveInt(req.query.legalEntityId);
  const rows = await db.select().from(prroSignerKeysTable).where(and(
    eq(prroSignerKeysTable.organizationId, organizationId), eq(prroSignerKeysTable.isActive, true),
    ...(legalEntityId ? [eq(prroSignerKeysTable.legalEntityId, legalEntityId)] : []),
  )).orderBy(prroSignerKeysTable.legalEntityId, prroSignerKeysTable.label);
  res.json({ keys: rows.map(publicKey) });
});

router.post("/keys", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const legalEntityId = positiveInt(req.body?.legalEntityId);
  const label = clean(req.body?.label, 255);
  const role = req.body?.role ?? "cashier";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!legalEntityId || !label || !inSet(role, KEY_ROLES) || !password || password.length > 256) {
    return void res.status(400).json({ error: "Потрібні юрособа, назва, тип ключа (seal|cashier), файл ключа і пароль" });
  }
  let material: KeyMaterial;
  let cashierUserId: number | null;
  try {
    material = {
      keyBase64: base64File(req.body?.keyBase64, MAX_KEY_BYTES, "Ключ"),
      password,
      certificatesBase64: certificateList(req.body?.certificatesBase64) ?? [],
      fileName: clean(req.body?.keyFileName, 255) ?? null,
    };
    cashierUserId = role === "cashier" ? await cashierUser(organizationId, req.body?.cashierUserId) : null;
  } catch (error) {
    return void res.status(400).json({ error: (error as Error).message });
  }
  const entity = await entityOf(organizationId, legalEntityId);
  if (!entity) return void res.status(404).json({ error: "Юрособу не знайдено" });

  let inspection;
  try {
    inspection = await inspectKey(material);
  } catch (error) {
    return void res.status(400).json({ error: `Ключ не відкрито: ${(error as Error).message}` });
  }
  const precheck = certificateChecks({ inspection, role: role as KeyRole, entity });
  if (!precheck.certificate) return void res.status(400).json({ error: precheck.items[0]?.message ?? "Сертифікат не знайдено" });

  const [row] = await db.insert(prroSignerKeysTable).values({
    organizationId, legalEntityId, label, role, cashierUserId,
    keyFileName: material.fileName ?? null,
    keyContainer: encrypt(material.keyBase64)!,
    keyPassword: encrypt(material.password)!,
    certificates: inspection.certificatesBase64,
    ...certificateColumns(precheck.certificate),
    createdBy: userId(req) ?? null,
  }).returning();
  try {
    const checked = await checkSignerKey({ organizationId, keyId: row.id, applySync: true });
    res.status(201).json({ key: publicKey(checked.key), result: checked.result });
  } catch (error) {
    logger.error({ err: error, keyId: row.id }, "PRRO key check failed after upload");
    res.status(201).json({ key: publicKey(row), result: null });
  }
});

router.patch("/keys/:keyId", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const keyId = positiveInt(req.params.keyId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!keyId) return void res.status(400).json({ error: "Некоректний ключ" });
  const [row] = await db.select().from(prroSignerKeysTable).where(and(
    eq(prroSignerKeysTable.id, keyId), eq(prroSignerKeysTable.organizationId, organizationId), eq(prroSignerKeysTable.isActive, true),
  ));
  if (!row) return void res.status(404).json({ error: "Ключ КЕП не знайдено" });
  const patch: Partial<typeof prroSignerKeysTable.$inferInsert> = { updatedAt: new Date() };
  try {
    if (req.body?.label !== undefined) {
      const label = clean(req.body.label, 255);
      if (!label) throw new Error("Назва ключа обов'язкова");
      patch.label = label;
    }
    if (req.body?.cashierUserId !== undefined) patch.cashierUserId = row.role === "cashier" ? await cashierUser(organizationId, req.body.cashierUserId) : null;
    const replacing = req.body?.keyBase64 !== undefined || req.body?.password !== undefined || req.body?.certificatesBase64 !== undefined;
    if (replacing) {
      const current = materialOf(row);
      const material: KeyMaterial = {
        keyBase64: req.body?.keyBase64 !== undefined ? base64File(req.body.keyBase64, MAX_KEY_BYTES, "Ключ") : current.keyBase64,
        password: typeof req.body?.password === "string" && req.body.password ? req.body.password.slice(0, 256) : current.password,
        certificatesBase64: certificateList(req.body?.certificatesBase64) ?? current.certificatesBase64,
        fileName: clean(req.body?.keyFileName, 255) ?? current.fileName,
      };
      const inspection = await inspectKey(material).catch(error => { throw new Error(`Ключ не відкрито: ${(error as Error).message}`); });
      Object.assign(patch, {
        keyFileName: material.fileName ?? null,
        keyContainer: encrypt(material.keyBase64)!, keyPassword: encrypt(material.password)!,
        certificates: inspection.certificatesBase64,
      });
    }
  } catch (error) {
    return void res.status(400).json({ error: (error as Error).message });
  }
  await db.update(prroSignerKeysTable).set(patch).where(eq(prroSignerKeysTable.id, keyId));
  try {
    const checked = await checkSignerKey({ organizationId, keyId, applySync: true });
    res.json({ key: publicKey(checked.key), result: checked.result });
  } catch (error) {
    fail(res, error, "Помилка перевірки ключа");
  }
});

router.delete("/keys/:keyId", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const keyId = positiveInt(req.params.keyId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!keyId) return void res.status(400).json({ error: "Некоректний ключ" });
  const [inUse] = await db.select({ id: prroShiftsTable.id }).from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, organizationId), eq(prroShiftsTable.signerKeyId, storedKeyRef(keyId)),
    sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
  )).limit(1);
  if (inUse) return void res.status(409).json({ error: "Ключ використовується у відкритій зміні. Спершу закрийте зміну" });
  const [row] = await db.update(prroSignerKeysTable).set({
    isActive: false, keyContainer: "", keyPassword: "", updatedAt: new Date(),
  }).where(and(eq(prroSignerKeysTable.id, keyId), eq(prroSignerKeysTable.organizationId, organizationId))).returning({ id: prroSignerKeysTable.id });
  if (!row) return void res.status(404).json({ error: "Ключ КЕП не знайдено" });
  res.json({ ok: true });
});

router.post("/keys/:keyId/check", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const keyId = positiveInt(req.params.keyId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!keyId) return void res.status(400).json({ error: "Некоректний ключ" });
  try {
    const checked = await checkSignerKey({ organizationId, keyId, applySync: req.body?.applySync !== false });
    res.json({ key: publicKey(checked.key), result: checked.result });
  } catch (error) {
    fail(res, error, "Помилка перевірки ключа");
  }
});

router.post("/legal-entities/:legalEntityId/dps-check", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const legalEntityId = positiveInt(req.params.legalEntityId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!legalEntityId) return void res.status(400).json({ error: "Некоректна юрособа" });
  try {
    res.json(await checkLegalEntity({ organizationId, legalEntityId, applySync: req.body?.applySync !== false }));
  } catch (error) {
    fail(res, error, "Помилка синхронізації з ДПС");
  }
});

router.post("/registers/:registerId/shifts/open", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  const storedKeyId = positiveInt(req.body?.keyId);
  const signerKeyId = storedKeyId ? storedKeyRef(storedKeyId) : clean(req.body?.signerKeyId, 255);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId || !signerKeyId) return void res.status(400).json({ error: "Оберіть ключ КЕП касира (keyId)" });
  const stored = parseStoredKeyRef(signerKeyId);
  if (stored) {
    const [key] = await db.select({ cashierUserId: prroSignerKeysTable.cashierUserId }).from(prroSignerKeysTable).where(and(
      eq(prroSignerKeysTable.id, stored), eq(prroSignerKeysTable.organizationId, organizationId), eq(prroSignerKeysTable.isActive, true),
    ));
    if (!key) return void res.status(404).json({ error: "Ключ КЕП не знайдено" });
    if (key.cashierUserId && key.cashierUserId !== userId(req) && !KEY_ADMIN_ROLES.includes((req as any).user?.role)) {
      return void res.status(403).json({ error: "Цей ключ закріплено за іншим касиром" });
    }
  }
  try {
    const result = await openShift({ organizationId, registerId, signerKeyId, userId: userId(req), requestId: String(req.id ?? "") });
    res.status(201).json(result);
  } catch (error) {
    fail(res, error, "Помилка відкриття зміни");
  }
});

router.get("/registers/:registerId/status", requireAuth, async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId) return void res.status(400).json({ error: "Некоректна каса" });
  const [row] = await db.select({ register: prroRegistersTable, shift: prroShiftsTable }).from(prroRegistersTable)
    .leftJoin(prroShiftsTable, and(
      eq(prroShiftsTable.registerId, prroRegistersTable.id),
      sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
    )).where(and(eq(prroRegistersTable.id, registerId), eq(prroRegistersTable.organizationId, organizationId))).limit(1);
  if (!row?.register.fiscalNumber) return void res.status(404).json({ error: "Зареєстровану касу не знайдено" });
  const { leaseToken, offlineSeed, ...register } = row.register;
  const [offline] = await db.select({ count: sql<number>`count(*)::int` }).from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.registerId, registerId),
    eq(fiscalDocumentsTable.offline, true), sql`${fiscalDocumentsTable.deliveredAt} IS NULL`,
    eq(fiscalDocumentsTable.status, "fiscalized"),
  ));
  res.json({ register, shift: row.shift, offlineUndelivered: offline?.count ?? 0 });
});

router.post("/registers/:registerId/offline/sync", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId) return void res.status(400).json({ error: "Некоректна каса" });
  try {
    res.json(await syncOffline(organizationId, registerId, String(req.id ?? "")));
  } catch (error) {
    fail(res, error, "Помилка передачі офлайн документів");
  }
});

router.post("/registers/:registerId/cash", requireAuth, requireRole(...CASHIER_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  const amount = Number(req.body?.amount);
  const kind = req.body?.kind === "deposit" ? "service_deposit" : req.body?.kind === "issue" ? "service_issue" : null;
  const idempotencyKey = clean(req.body?.idempotencyKey, 100);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId || !kind || !Number.isFinite(amount) || amount <= 0 || !idempotencyKey || idempotencyKey.length < 8) {
    return void res.status(400).json({ error: "Потрібні kind (deposit|issue), amount > 0 та idempotencyKey" });
  }
  try {
    const document = await serviceCash({
      organizationId, registerId, kind, amount, idempotencyKey, userId: userId(req), requestId: String(req.id ?? ""),
    });
    res.status(201).json({ document });
  } catch (error) {
    fail(res, error, "Помилка службової операції");
  }
});

router.get("/documents", requireAuth, async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  const documents = await db.select().from(fiscalDocumentsTable)
    .where(eq(fiscalDocumentsTable.organizationId, organizationId))
    .orderBy(desc(fiscalDocumentsTable.createdAt)).limit(100);
  res.json({ documents: documents.map(({ signedPayload, ...document }) => document) });
});

router.get("/documents/:documentId/events", requireAuth, async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId) return void res.status(400).json({ error: "Некоректний документ" });
  const events = await db.select().from(fiscalEventsTable).where(and(
    eq(fiscalEventsTable.organizationId, organizationId), eq(fiscalEventsTable.fiscalDocumentId, documentId),
  )).orderBy(fiscalEventsTable.createdAt);
  res.json({ events });
});


router.post("/documents", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const policyInput = parsePolicy(req.body?.policy);
  const legalEntityId = positiveInt(req.body?.legalEntityId);
  const registerId = positiveInt(req.body?.registerId);
  const totalAmount = Number(req.body?.totalAmount);
  const sourceId = clean(req.body?.sourceId, 100);
  const idempotencyKey = clean(req.body?.idempotencyKey, 160);
  const sourceType = req.body?.sourceType;
  const documentType = req.body?.documentType || "sale";
  const originalDocumentId = positiveInt(req.body?.originalDocumentId);
  const lines = Array.isArray(req.body?.lines) ? req.body.lines.map((line: any) => ({
    name: clean(line?.name, 500), quantity: Number(line?.quantity), unitPrice: Number(line?.unitPrice),
    amount: Math.round(Number(line?.quantity) * Number(line?.unitPrice) * 100) / 100,
    taxCode: clean(line?.taxCode, 30), vatRate: clean(String(line?.vatRate ?? ""), 10),
    productCode: clean(line?.productCode, 64), unitName: clean(line?.unitName, 30), uktzed: clean(line?.uktzed, 15),
    metadata: inSet(line?.category, ["accommodation", "service", "goods"]) ? { category: line.category } : undefined,
  })) : [];
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!legalEntityId || !registerId || !policyInput || !sourceId || !idempotencyKey || idempotencyKey.length < 8 ||
      !inSet(sourceType, ["hotel_folio", "booking", "fb_order", "bar_order", "spa_booking", "minibar", "other"]) ||
      !inSet(documentType, ["sale", "refund"]) || !Number.isFinite(totalAmount) || totalAmount <= 0 ||
      !lines.length || lines.some((line: any) => !line.name || !Number.isFinite(line.quantity) ||
        line.quantity <= 0 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0) ||
      (documentType === "refund" && !originalDocumentId)) {
    return void res.status(400).json({ error: "Некоректний фіскальний документ" });
  }
  const linesCents = lines.reduce((sum: number, line: any) => sum + Math.round(line.amount * 100), 0);
  if (linesCents !== Math.round(totalAmount * 100)) {
    return void res.status(400).json({ error: "Сума позицій не дорівнює сумі документа" });
  }
  const [register] = await db.select().from(prroRegistersTable).where(and(
    eq(prroRegistersTable.id, registerId), eq(prroRegistersTable.organizationId, organizationId),
    eq(prroRegistersTable.legalEntityId, legalEntityId),
    eq(prroRegistersTable.isActive, true),
    sql`${prroRegistersTable.status} in ('registered', 'active')`,
  ));
  if (!register) return void res.status(400).json({ error: "Каса не належить вибраному продавцю" });
  const [shift] = await db.select().from(prroShiftsTable).where(and(
    eq(prroShiftsTable.organizationId, organizationId), eq(prroShiftsTable.registerId, registerId),
    eq(prroShiftsTable.legalEntityId, legalEntityId),
    eq(prroShiftsTable.status, "open"),
    sql`${prroShiftsTable.signerKeyId} is not null`,
  )).orderBy(desc(prroShiftsTable.openedAt)).limit(1);
  if (!shift) return void res.status(409).json({ error: "Спочатку відкрийте зміну" });
  if (documentType === "refund") {
    const [original] = await db.select().from(fiscalDocumentsTable).where(and(
      eq(fiscalDocumentsTable.id, originalDocumentId!), eq(fiscalDocumentsTable.organizationId, organizationId),
      eq(fiscalDocumentsTable.legalEntityId, legalEntityId), eq(fiscalDocumentsTable.documentType, "sale"),
      eq(fiscalDocumentsTable.status, "fiscalized"),
    ));
    if (!original) return void res.status(400).json({ error: "Оригінальний фіскальний чек продажу не знайдено" });
    const [{ refunded }] = await db.select({ refunded: sql<string>`coalesce(sum(${fiscalDocumentsTable.totalAmount}), 0)` })
      .from(fiscalDocumentsTable).where(and(
        eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.originalDocumentId, original.id),
        eq(fiscalDocumentsTable.documentType, "refund"), sql`${fiscalDocumentsTable.status} not in ('cancelled', 'failed')`,
      ));
    if (Math.round((Number(refunded) + totalAmount) * 100) > Math.round(Number(original.totalAmount) * 100)) {
      return void res.status(409).json({ error: "Сума повернення перевищує суму чека продажу" });
    }
  }
  const policy = decideFiscalization(policyInput);
  const snapshot = {
    legalEntityId, registerId, shiftId: shift.id, sourceType, sourceId, documentType,
    totalAmount, currency: "UAH", idempotencyKey, policy: policyInput, lines,
    ...(originalDocumentId ? { originalDocumentId } : {}),
  };
  const contentHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  const [existing] = await db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.organizationId, organizationId), eq(fiscalDocumentsTable.idempotencyKey, idempotencyKey),
  ));
  if (existing) {
    if (existing.contentHash !== contentHash) return void res.status(409).json({ error: "Ключ ідемпотентності вже використано" });
    return void res.json({ document: existing, replayed: true });
  }
  const [created] = await db.insert(fiscalDocumentsTable).values({
    organizationId, legalEntityId, registerId, shiftId: shift.id, sourceType, sourceId, documentType,
    paymentChannel: policyInput.paymentChannel, policyDecision: policy.decision, policyCode: policy.code,
    policyReason: policy.reason, policyVersion: policy.version,
    status: policy.decision === "exempt" ? "exempt" : policy.decision === "manual_review" ? "review" : "draft",
    currency: "UAH", totalAmount: totalAmount.toFixed(2), idempotencyKey, contentHash,
    payloadSnapshot: snapshot, originalDocumentId: originalDocumentId ?? null,
    policyEvidence: { authority: policyInput.exemptionAuthority, reference: policyInput.exemptionReference },
    createdBy: userId(req),
  }).returning();
  await db.insert(fiscalEventsTable).values({
    organizationId, fiscalDocumentId: created.id, eventType: "document_created",
    eventStatus: created.status, requestId: String(req.id ?? ""), payload: { policy },
  });
  if (policy.decision !== "fiscalize") return void res.status(201).json({ document: created, replayed: false });
  try {
    const document = await submitDocument(organizationId, created.id, String(req.id ?? ""));
    res.status(201).json({ document, replayed: false });
  } catch (error) {
    fail(res, error, "Помилка ДПС", { documentId: created.id });
  }
});

router.post("/documents/:documentId/retry", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId) return void res.status(400).json({ error: "Некоректний документ" });
  const [document] = await db.select().from(fiscalDocumentsTable).where(and(
    eq(fiscalDocumentsTable.id, documentId), eq(fiscalDocumentsTable.organizationId, organizationId),
  ));
  if (!document || !["failed_safe_to_retry", "pending_retry", "draft"].includes(document.status)) {
    return void res.status(409).json({ error: "Документ не очікує повторної спроби" });
  }
  try {
    res.json({ document: await submitDocument(organizationId, documentId, String(req.id ?? "")) });
  } catch (error) {
    fail(res, error, "Помилка ДПС", { documentId });
  }
});

router.post("/documents/:documentId/reconcile", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId) return void res.status(400).json({ error: "Некоректний документ" });
  try {
    const document = await reconcile(organizationId, documentId, String(req.id ?? ""));
    res.json({ document, resolution: "accepted_by_dps" });
  } catch (error) {
    await db.insert(fiscalEventsTable).values({
      organizationId, fiscalDocumentId: documentId, eventType: "reconciliation_failed", eventStatus: "outcome_unknown",
      requestId: String(req.id ?? ""), payload: { error: error instanceof Error ? error.message : "Помилка звірки" },
    }).catch(() => undefined);
    fail(res, error, "Помилка звірки ДПС");
  }
});

router.post("/documents/:documentId/storno", requireAuth, requireRole("super_admin", "owner", "admin", "manager"), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId) return void res.status(400).json({ error: "Некоректний документ" });
  try {
    const document = await stornoLastCheck({ organizationId, documentId, userId: userId(req), requestId: String(req.id ?? "") });
    res.status(201).json({ document });
  } catch (error) {
    fail(res, error, "Помилка сторнування");
  }
});

router.get("/documents/:documentId/receipt", requireAuth, async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId) return void res.status(400).json({ error: "Некоректний документ" });
  try {
    res.json({ receipt: await receiptData(organizationId, documentId) });
  } catch (error) {
    fail(res, error, "Чек недоступний");
  }
});

router.post("/documents/:documentId/cancel-rejected", requireAuth, requireRole("super_admin", "owner", "admin"), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const documentId = positiveInt(req.params.documentId);
  const reason = clean(req.body?.reason, 500);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!documentId || !reason) return void res.status(400).json({ error: "Потрібна причина скасування" });
  try {
    const document = await db.transaction(async tx => {
      const [cancelled] = await tx.update(fiscalDocumentsTable).set({
        status: "cancelled", lastError: reason, updatedAt: new Date(),
      }).where(and(
        eq(fiscalDocumentsTable.id, documentId),
        eq(fiscalDocumentsTable.organizationId, organizationId),
        eq(fiscalDocumentsTable.status, "failed"),
      )).returning();
      if (!cancelled) throw new Error("Можна скасувати лише остаточно відхилений документ");
      if (cancelled.shiftId && cancelled.documentType === "open_shift") {
        await tx.update(prroShiftsTable).set({ status: "cancelled", closedAt: new Date() })
          .where(and(eq(prroShiftsTable.id, cancelled.shiftId), eq(prroShiftsTable.organizationId, organizationId)));
      } else if (cancelled.shiftId && cancelled.documentType === "z_report") {
        await tx.update(prroShiftsTable).set({ status: "open", closedAt: null })
          .where(and(eq(prroShiftsTable.id, cancelled.shiftId), eq(prroShiftsTable.organizationId, organizationId)));
      }
      await tx.insert(fiscalEventsTable).values({
        organizationId, fiscalDocumentId: documentId, eventType: "rejected_document_cancelled",
        eventStatus: "cancelled", requestId: String(req.id ?? ""), payload: { reason },
      });
      return cancelled;
    });
    res.json({ document });
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : "Скасування неможливе" });
  }
});


router.post("/registers/:registerId/reports/x", requireAuth, requireRole(...CASHIER_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId) return void res.status(400).json({ error: "Некоректна каса" });
  try {
    // X-report is informational and is not sent to the fiscal server.
    res.status(201).json(await xReport(organizationId, registerId));
  } catch (error) {
    fail(res, error, "Помилка X-звіту");
  }
});

router.post("/registers/:registerId/shifts/:shiftId/close", requireAuth, requireRole(...FISCAL_ROLES), async (req, res): Promise<void> => {
  const organizationId = orgId(req);
  const registerId = positiveInt(req.params.registerId);
  const shiftId = positiveInt(req.params.shiftId);
  if (!organizationId) return void res.status(403).json({ error: "No organization" });
  if (!registerId || !shiftId) return void res.status(400).json({ error: "Некоректна зміна" });
  try {
    const result = await closeShift({ organizationId, registerId, shiftId, userId: userId(req), requestId: String(req.id ?? "") });
    res.status(201).json({ document: result.zReport, ...result });
  } catch (error) {
    fail(res, error, "Помилка закриття зміни");
  }
});

async function runWorkers() {
  const due = await db.select({
    id: fiscalDocumentsTable.id,
    organizationId: fiscalDocumentsTable.organizationId,
  }).from(fiscalDocumentsTable)
    .where(and(
      eq(fiscalDocumentsTable.status, "pending_retry"),
      sql`${fiscalDocumentsTable.nextRetryAt} <= now()`,
    ))
    .orderBy(fiscalDocumentsTable.nextRetryAt)
    .limit(10);
  for (const document of due) {
    try {
      await submitDocument(document.organizationId, document.id, `retry-worker:${document.id}`);
    } catch (error) {
      logger.warn({ documentId: document.id, err: error }, "PRRO scheduled retry failed");
    }
  }
  const offline = await db.select({ id: prroRegistersTable.id, organizationId: prroRegistersTable.organizationId })
    .from(prroRegistersTable).where(eq(prroRegistersTable.mode, "offline")).limit(20);
  for (const register of offline) {
    try {
      await syncOffline(register.organizationId, register.id, `offline-worker:${register.id}`);
    } catch (error) {
      logger.warn({ registerId: register.id, err: error }, "PRRO offline delivery failed");
    }
  }
}

if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
  const timer = setInterval(() => {
    runWorkers().catch(error => logger.error({ err: error }, "PRRO worker failed"));
  }, 15_000);
  timer.unref();
}

export default router;
