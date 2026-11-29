import { and, eq, sql } from "drizzle-orm";
import {
  db, legalEntitiesTable, prroRegistersTable, prroShiftsTable, prroSignerKeysTable,
  type PrroSignerKey,
} from "@workspace/db";
import { commandUid, FiscalServerError } from "./dps-fiscal-server.js";
import { mockFiscalServer } from "./dps-fiscal-server-mock.js";
import { signingCertificate, type CertificateInfo } from "./prro-cert.js";
import { fiscalTransport } from "./prro-engine.js";
import { materialOf, storedKeyRef, type KeyMaterial } from "./prro-key-store.js";
import { prroMode, prroSigner, PrroSigningError, type KeyInspection } from "./prro-signer.js";

/**
 * Checks a KEP key uploaded in the establishment settings, in the order a
 * person would fix problems: the key opens with the password, the certificate
 * is valid and belongs to the legal entity (or its cashier), and DPS knows the
 * key: which PRRO it may use, with which local numbers.
 */

export type CheckLevel = "ok" | "info" | "warning" | "error";

export interface CheckItem {
  code: string;
  level: CheckLevel;
  message: string;
  registerId?: number;
}

export interface DpsRegistrar {
  fiscalNumber: string;
  localNumber: number | null;
  name: string;
  tin: string;
  orgName: string;
  objectName: string;
  address: string;
  registerId: number | null;
  accessible?: boolean;
}

export interface KeyCheckResult {
  status: "ok" | "warning" | "error";
  checkedAt: string;
  items: CheckItem[];
  certificate?: CertificateInfo;
  dps: { checked: boolean; reachable: boolean; registrars: DpsRegistrar[] };
}

type Entity = { id: number; name: string; type: string; edrpou: string | null };

const EXPIRY_WARNING_DAYS = 30;
const DAY = 86_400_000;

export const KEY_ROLES = ["seal", "cashier"] as const;
export type KeyRole = typeof KEY_ROLES[number];

const ddmmyyyy = (iso: string) => new Date(iso).toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv" });

function statusOf(items: CheckItem[]): KeyCheckResult["status"] {
  if (items.some(item => item.level === "error")) return "error";
  if (items.some(item => item.level === "warning")) return "warning";
  return "ok";
}

/** Certificate checks that need no DPS: validity, purpose, taxpayer codes. */
export function certificateChecks(input: {
  inspection: KeyInspection; role: KeyRole; entity: Entity; now?: Date;
}): { items: CheckItem[]; certificate?: CertificateInfo } {
  const items: CheckItem[] = [];
  const now = input.now ?? new Date();
  const certificate = signingCertificate(input.inspection.certificates);
  if (!certificate) {
    return { items: [{ code: "certificate_missing", level: "error", message: "У ключі немає сертифіката для підпису" }] };
  }
  items.push({
    code: "key_opened", level: input.inspection.passwordUnverified ? "warning" : "ok",
    message: input.inspection.passwordUnverified
      ? "Тестовий режим: пароль до ключа не перевірявся, сертифікат прочитано з файлу"
      : `Ключ відкрито, підписувач: ${certificate.subjectName}`,
  });

  const notBefore = new Date(certificate.notBefore).getTime();
  const notAfter = new Date(certificate.notAfter).getTime();
  if (now.getTime() < notBefore) {
    items.push({ code: "certificate_not_yet_valid", level: "error", message: `Сертифікат діє лише з ${ddmmyyyy(certificate.notBefore)}` });
  } else if (now.getTime() > notAfter) {
    items.push({ code: "certificate_expired", level: "error", message: `Строк дії сертифіката минув ${ddmmyyyy(certificate.notAfter)}. Отримайте новий КЕП` });
  } else if (notAfter - now.getTime() < EXPIRY_WARNING_DAYS * DAY) {
    const days = Math.ceil((notAfter - now.getTime()) / DAY);
    items.push({ code: "certificate_expires_soon", level: "warning", message: `Сертифікат спливає через ${days} дн. (${ddmmyyyy(certificate.notAfter)}). Подбайте про новий КЕП` });
  } else {
    items.push({ code: "certificate_valid", level: "ok", message: `Сертифікат чинний до ${ddmmyyyy(certificate.notAfter)}` });
  }
  if (certificate.keyUsage.length && !certificate.keyUsage.includes("digitalSignature") && !certificate.keyUsage.includes("nonRepudiation")) {
    items.push({ code: "certificate_not_for_signing", level: "error", message: "Це сертифікат шифрування, а не підпису. Завантажте ключ із сертифікатом підпису" });
  }

  const code = input.entity.edrpou?.trim() || null;
  const fop = input.entity.type === "fop";
  if (!code) {
    items.push({ code: "entity_code_missing", level: "warning", message: `У юрособи «${input.entity.name}» не вказано ${fop ? "РНОКПП" : "ЄДРПОУ"}, тож власника ключа не звірено` });
  } else if (fop ? !/^\d{10}$/.test(code) : !/^\d{8}$/.test(code)) {
    items.push({ code: "entity_code_invalid", level: "warning", message: `${fop ? "РНОКПП ФОП має 10 цифр" : "ЄДРПОУ має 8 цифр"}, а в картці юрособи вказано «${code}»` });
  }

  if (input.role === "seal") {
    const owner = fop ? certificate.drfo : certificate.edrpou;
    if (!owner) {
      items.push({ code: "seal_code_missing", level: "error", message: `У сертифікаті немає ${fop ? "РНОКПП" : "ЄДРПОУ"} власника. Для печатки потрібен ключ юрособи` });
    } else if (code && owner !== code) {
      items.push({ code: "seal_owner_mismatch", level: "error", message: `Ключ видано на ${fop ? "РНОКПП" : "ЄДРПОУ"} ${owner}, а юрособа має ${code}` });
    } else if (code) {
      items.push({ code: "seal_owner_match", level: "ok", message: `${fop ? "РНОКПП" : "ЄДРПОУ"} у сертифікаті збігається з юрособою (${owner})` });
    }
  } else {
    if (!certificate.drfo) {
      items.push({ code: "cashier_drfo_missing", level: "warning", message: "У сертифікаті немає РНОКПП касира. ДПС може не прийняти такий ключ" });
    } else {
      items.push({ code: "cashier_drfo", level: "ok", message: `РНОКПП касира: ${certificate.drfo}` });
    }
    if (!fop && code && certificate.edrpou && certificate.edrpou !== code) {
      items.push({ code: "cashier_other_company", level: "warning", message: `Сертифікат касира видано як працівнику ЄДРПОУ ${certificate.edrpou}, а не ${code}` });
    }
  }
  return { items, certificate };
}

function pick(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const found = Object.keys(record).find(item => item.toLowerCase() === key.toLowerCase());
    if (found !== undefined && record[found] != null) return record[found];
  }
  return undefined;
}

/** Tolerant reader of the "Objects" answer: TaxObjects[].TransactionsRegistrars[]. */
export function parseObjects(answer: unknown): DpsRegistrar[] {
  const objects = answer && typeof answer === "object" ? pick(answer as Record<string, unknown>, "TaxObjects") : undefined;
  if (!Array.isArray(objects)) return [];
  const result: DpsRegistrar[] = [];
  for (const object of objects) {
    if (!object || typeof object !== "object") continue;
    const record = object as Record<string, unknown>;
    const registrars = pick(record, "TransactionsRegistrars");
    for (const registrar of Array.isArray(registrars) ? registrars : []) {
      if (!registrar || typeof registrar !== "object") continue;
      const item = registrar as Record<string, unknown>;
      const fiscal = pick(item, "NumFiscal");
      if (fiscal == null) continue;
      const local = Number(pick(item, "NumLocal"));
      result.push({
        fiscalNumber: String(fiscal),
        localNumber: Number.isInteger(local) && local > 0 ? local : null,
        name: String(pick(item, "Name") ?? ""),
        tin: String(pick(record, "Tin") ?? ""),
        orgName: String(pick(record, "OrgName") ?? ""),
        objectName: String(pick(record, "Name") ?? ""),
        address: String(pick(record, "Address") ?? ""),
        registerId: null,
      });
    }
  }
  return result;
}

async function signedCommand<T>(ref: string, scope: { organizationId: number; legalEntityId: number }, body: Record<string, unknown>) {
  const request = { ...body, UID: commandUid() };
  const signed = await prroSigner.sign(ref, Buffer.from(JSON.stringify(request), "utf8"), { ...scope, registerId: 0 });
  return fiscalTransport().command<T>(request, signed);
}

function dpsFailure(error: unknown, prefix: string): CheckItem {
  if (error instanceof FiscalServerError && error.outcome !== "rejected") {
    return { code: "dps_unreachable", level: "warning", message: "Фіскальний сервер ДПС недоступний, перевірку в ДПС не виконано. Спробуйте пізніше" };
  }
  if (error instanceof PrroSigningError) {
    return { code: "signer_error", level: "error", message: `Не вдалося підписати запит до ДПС: ${error.message}` };
  }
  const message = error instanceof Error ? error.message.replace(/^Код помилки:\s*\d+\s*/, "").trim() : String(error);
  return { code: "dps_rejected", level: "error", message: `${prefix}: ${message.slice(0, 300)}` };
}

export async function inspectKey(material: KeyMaterial): Promise<KeyInspection> {
  return prroSigner.inspect(material);
}

async function loadEntity(organizationId: number, legalEntityId: number): Promise<Entity> {
  const [entity] = await db.select({
    id: legalEntitiesTable.id, name: legalEntitiesTable.name, type: legalEntitiesTable.type, edrpou: legalEntitiesTable.edrpou,
  }).from(legalEntitiesTable).where(and(
    eq(legalEntitiesTable.id, legalEntityId), eq(legalEntitiesTable.organizationId, organizationId),
  ));
  if (!entity) throw new Error("Юрособу не знайдено");
  return entity;
}

/**
 * Full check of one stored key. With `applySync`, a register whose local PRRO
 * number is empty or differs from DPS is corrected, unless it has an active
 * shift (then it is only reported).
 */
export async function checkSignerKey(input: {
  organizationId: number; keyId: number; applySync?: boolean; now?: Date;
}): Promise<{ key: PrroSignerKey; result: KeyCheckResult }> {
  const [key] = await db.select().from(prroSignerKeysTable).where(and(
    eq(prroSignerKeysTable.id, input.keyId), eq(prroSignerKeysTable.organizationId, input.organizationId),
    eq(prroSignerKeysTable.isActive, true),
  ));
  if (!key) throw new Error("Ключ КЕП не знайдено");
  const entity = await loadEntity(input.organizationId, key.legalEntityId);
  const items: CheckItem[] = [];
  const dps: KeyCheckResult["dps"] = { checked: false, reachable: false, registrars: [] };
  let certificate: CertificateInfo | undefined;
  let certificatesBase64: string[] | undefined;

  try {
    const inspection = await inspectKey(materialOf(key));
    certificatesBase64 = inspection.certificatesBase64;
    const checked = certificateChecks({ inspection, role: key.role as KeyRole, entity, now: input.now });
    items.push(...checked.items);
    certificate = checked.certificate;
  } catch (error) {
    items.push({ code: "key_open_failed", level: "error", message: error instanceof Error ? error.message : "Ключ не відкрито" });
  }

  const registers = await db.select().from(prroRegistersTable).where(and(
    eq(prroRegistersTable.organizationId, input.organizationId), eq(prroRegistersTable.legalEntityId, key.legalEntityId),
    eq(prroRegistersTable.isActive, true),
  ));

  if (certificate && !items.some(item => item.code === "key_open_failed")) {
    if (prroMode() === "mock" && entity.edrpou && !mockFiscalServer.isProvisioned(entity.edrpou)) {
      // Demo: the mock DPS "knows" the PRRO entered in settings.
      mockFiscalServer.provision({
        tin: entity.edrpou, name: entity.name,
        registers: registers.filter(item => item.fiscalNumber).map(item => ({
          fiscalNumber: item.fiscalNumber!, localNumber: Number(item.cashDeskNumber) || 1, name: item.name,
        })),
      }, { auto: true });
    }
    const ref = storedKeyRef(key.id);
    const scope = { organizationId: input.organizationId, legalEntityId: key.legalEntityId };
    try {
      dps.registrars = parseObjects(await signedCommand(ref, scope, { Command: "Objects" }));
      dps.checked = true;
      dps.reachable = true;
      items.push({
        code: "dps_key_known", level: "ok",
        message: dps.registrars.length
          ? `ДПС прийняла ключ. Доступні ПРРО: ${dps.registrars.length}`
          : "ДПС прийняла ключ, але не повернула жодного ПРРО для нього",
      });
    } catch (error) {
      items.push(dpsFailure(error, "ДПС не прийняла ключ (перевірте реєстрацію КЕП через 5-ПРРО)"));
    }

    if (dps.checked) {
      const code = entity.edrpou?.trim();
      const activeShifts = await db.select({ registerId: prroShiftsTable.registerId }).from(prroShiftsTable).where(and(
        eq(prroShiftsTable.organizationId, input.organizationId),
        sql`${prroShiftsTable.status} in ('opening', 'open', 'closing')`,
      ));
      const busy = new Set(activeShifts.map(item => item.registerId));
      for (const register of registers) {
        if (!register.fiscalNumber) {
          items.push({ code: "register_no_fiscal", level: "warning", registerId: register.id, message: `Каса «${register.name}»: не вказано фіскальний номер ПРРО` });
          continue;
        }
        const match = dps.registrars.find(item => item.fiscalNumber === register.fiscalNumber);
        if (!match) {
          items.push({
            code: "register_not_in_dps", level: key.role === "cashier" ? "error" : "warning", registerId: register.id,
            message: `Каса «${register.name}» (ФН ${register.fiscalNumber}) не знайдена серед ПРРО, доступних цьому ключу. Перевірте фіскальний номер${key.role === "cashier" ? " або реєстрацію касира (5-ПРРО)" : ""}`,
          });
          continue;
        }
        match.registerId = register.id;
        if (code && match.tin && match.tin !== code) {
          items.push({ code: "register_other_taxpayer", level: "error", registerId: register.id, message: `ПРРО ФН ${register.fiscalNumber} зареєстрований у ДПС на ${match.tin}, а юрособа має ${code}` });
        }
        const ours = register.cashDeskNumber ? Number(register.cashDeskNumber) : null;
        if (match.localNumber && ours !== match.localNumber) {
          if (input.applySync && !busy.has(register.id)) {
            await db.update(prroRegistersTable).set({ cashDeskNumber: String(match.localNumber), updatedAt: new Date() })
              .where(eq(prroRegistersTable.id, register.id));
            items.push({
              code: "register_local_synced", level: ours ? "warning" : "ok", registerId: register.id,
              message: ours
                ? `Каса «${register.name}»: локальний номер виправлено з ${ours} на ${match.localNumber} за даними ДПС`
                : `Каса «${register.name}»: локальний номер ${match.localNumber} заповнено з ДПС`,
            });
          } else {
            items.push({ code: "register_local_mismatch", level: "error", registerId: register.id, message: `Каса «${register.name}»: локальний номер у системі ${ours ?? "не вказано"}, у ДПС ${match.localNumber}. Закрийте зміну і повторіть синхронізацію` });
          }
        }
        try {
          const state = await signedCommand<Record<string, unknown>>(ref, scope, { Command: "TransactionsRegistrarState", NumFiscal: register.fiscalNumber });
          match.accessible = true;
          const open = Number(state?.ShiftState) === 1;
          items.push({ code: "register_access", level: "ok", registerId: register.id, message: `Каса «${register.name}»: ключ має доступ, зміна в ДПС ${open ? "відкрита" : "закрита"}` });
          if (open && !busy.has(register.id)) {
            items.push({ code: "register_shift_foreign", level: "warning", registerId: register.id, message: `Каса «${register.name}»: у ДПС відкрита зміна, якої немає в системі (можливо, з іншої програми). Закрийте її Z-звітом` });
          }
        } catch (error) {
          match.accessible = false;
          const failure = dpsFailure(error, `Каса «${register.name}»: ключ не має доступу (касир не зареєстрований для цього ПРРО)`);
          items.push({ ...failure, registerId: register.id });
          if (failure.code === "dps_unreachable") break;
        }
      }
      for (const registrar of dps.registrars.filter(item => item.registerId === null)) {
        items.push({ code: "dps_register_missing", level: "info", message: `У ДПС є ПРРО ФН ${registrar.fiscalNumber}${registrar.name ? ` «${registrar.name}»` : ""}, якого немає в системі` });
      }
    }
  }

  const result: KeyCheckResult = { status: statusOf(items), checkedAt: new Date().toISOString(), items, certificate, dps };
  const [updated] = await db.update(prroSignerKeysTable).set({
    status: result.status,
    checkResult: result as unknown as Record<string, unknown>,
    checkedAt: new Date(result.checkedAt),
    updatedAt: new Date(),
    ...(certificate ? certificateColumns(certificate) : {}),
    ...(certificatesBase64?.length ? { certificates: certificatesBase64 } : {}),
  }).where(eq(prroSignerKeysTable.id, key.id)).returning();
  return { key: updated, result };
}

export function certificateColumns(certificate: CertificateInfo) {
  return {
    subjectName: certificate.subjectName.slice(0, 500) || null,
    drfo: certificate.drfo ?? null,
    edrpou: certificate.edrpou ?? null,
    certSerial: certificate.serial.slice(0, 128),
    issuer: certificate.issuerName.slice(0, 500) || null,
    validFrom: new Date(certificate.notBefore),
    validTo: new Date(certificate.notAfter),
  };
}

/** Checks every key of a legal entity and which registers no key can use. */
export async function checkLegalEntity(input: { organizationId: number; legalEntityId: number; applySync?: boolean }) {
  await loadEntity(input.organizationId, input.legalEntityId);
  const keys = await db.select({ id: prroSignerKeysTable.id, role: prroSignerKeysTable.role }).from(prroSignerKeysTable).where(and(
    eq(prroSignerKeysTable.organizationId, input.organizationId), eq(prroSignerKeysTable.legalEntityId, input.legalEntityId),
    eq(prroSignerKeysTable.isActive, true),
  ));
  const results = [];
  for (const key of keys) {
    results.push(await checkSignerKey({ organizationId: input.organizationId, keyId: key.id, applySync: input.applySync }));
  }
  const registers = await db.select({ id: prroRegistersTable.id, name: prroRegistersTable.name, fiscalNumber: prroRegistersTable.fiscalNumber })
    .from(prroRegistersTable).where(and(
      eq(prroRegistersTable.organizationId, input.organizationId), eq(prroRegistersTable.legalEntityId, input.legalEntityId),
      eq(prroRegistersTable.isActive, true),
    ));
  const items: CheckItem[] = [];
  if (!keys.length) items.push({ code: "no_keys", level: "error", message: "Не завантажено жодного ключа КЕП. Додайте ключ касира" });
  else if (!keys.some(key => key.role === "cashier")) items.push({ code: "no_cashier_keys", level: "warning", message: "Немає ключів касирів, зміну відкрити не вийде" });
  const anyDps = results.some(item => item.result.dps.checked);
  for (const register of registers) {
    const reachable = results.some(item => item.result.dps.registrars.some(registrar => registrar.registerId === register.id && registrar.accessible));
    if (anyDps && !reachable) {
      items.push({ code: "register_without_key", level: "error", registerId: register.id, message: `Для каси «${register.name}» немає ключа з доступом у ДПС` });
    } else if (reachable) {
      items.push({ code: "register_ready", level: "ok", registerId: register.id, message: `Каса «${register.name}» готова до роботи` });
    }
  }
  const all = [...items, ...results.flatMap(item => item.result.items)];
  return {
    status: statusOf(all),
    items,
    keys: results.map(item => ({ id: item.key.id, label: item.key.label, role: item.key.role, status: item.result.status, result: item.result })),
  };
}
