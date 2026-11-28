import { createHash } from "node:crypto";

/**
 * Offline mode of the software PRRO, per the DPS fiscal-server API
 * ("Офлайн сесія", "Розрахунок контрольного числа", "Розрахунок гешу").
 */

/** Legal limits: 36 hours per offline session, 168 hours per calendar month. */
export const OFFLINE_SESSION_LIMIT_MINUTES = 36 * 60;
export const OFFLINE_MONTH_LIMIT_MINUTES = 168 * 60;
/** At most 100 documents per offline package. */
export const OFFLINE_PACKAGE_MAX_DOCUMENTS = 100;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Standard CRC-32 (IEEE 802.3), as in DamienG Crc32 referenced by DPS. */
export function crc32(data: Buffer | string): number {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export const byteSwap32 = (value: number) =>
  (((value & 0xFF) << 24) | ((value & 0xFF00) << 8) | ((value >>> 8) & 0xFF00) | (value >>> 24)) >>> 0;

export interface ControlNumberInput {
  seed: string;
  /** ddMMyyyy */
  date: string;
  /** HHmmss */
  time: string;
  localNumber: number;
  fiscalNumber: string;
  cashDeskNumber: string;
  /** CHECKTOTAL/SUM of a check, formatted "0.00", when present. */
  total?: string | null;
  /** PREVDOCHASH, when present in the document. */
  prevDocHash?: string | null;
}

/**
 * Control number: CRC32 of "seed,date,time,local,fiscalRegister,localRegister[,sum][,prevHash]"
 * as an unsigned decimal, its 4 lowest digits without leading zeros, never 0.
 */
export function offlineControlNumber(input: ControlNumberInput): number {
  const parts = [input.seed, input.date, input.time, String(input.localNumber), input.fiscalNumber, input.cashDeskNumber];
  if (input.total) parts.push(input.total);
  if (input.prevDocHash) parts.push(input.prevDocHash);
  // DPS reference implementation reads the big-endian CRC bytes of DamienG
  // Crc32.ComputeHash() with BitConverter (little-endian): the value is the
  // byte-swapped CRC. Verified against the example in the API description
  // (CRC 0xa6bddbbd -> 3185294758 -> control number 4758).
  const control = byteSwap32(crc32(parts.join(","))) % 10_000;
  return control === 0 ? 1 : control;
}

/** "<offline session id>.<number in session>.<control number>" */
export function offlineFiscalNumber(sessionId: string, numberInSession: number, control: number): string {
  if (!/^[1-9][0-9]*$/.test(sessionId)) throw new Error("Некоректний ідентифікатор офлайн сесії");
  if (!Number.isInteger(numberInSession) || numberInSession <= 0) throw new Error("Некоректний номер документа в офлайн сесії");
  return `${sessionId}.${numberInSession}.${control}`;
}

/** SHA-256 (hex) of the block prepared for sending: signed XML when available. */
export function documentHash(block: Buffer): string {
  return createHash("sha256").update(block).digest("hex");
}

/**
 * Offline package for /pck: <size, 4 bytes little-endian><document>... for up
 * to 100 signed documents. The whole package is signed again by the sender.
 */
export function buildOfflinePackage(documents: Buffer[]): Buffer {
  if (!documents.length || documents.length > OFFLINE_PACKAGE_MAX_DOCUMENTS) {
    throw new Error(`Пакет офлайн документів має містити від 1 до ${OFFLINE_PACKAGE_MAX_DOCUMENTS} документів`);
  }
  return Buffer.concat(documents.flatMap(document => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(document.length);
    return [size, document];
  }));
}

export function parseOfflinePackage(data: Buffer): Buffer[] {
  const documents: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (offset + 4 > data.length) throw new Error("Пошкоджений пакет офлайн документів");
    const size = data.readUInt32LE(offset);
    offset += 4;
    if (offset + size > data.length) throw new Error("Пошкоджений пакет офлайн документів");
    documents.push(data.subarray(offset, offset + size));
    offset += size;
  }
  return documents;
}

const monthKey = (value: Date) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit",
}).format(value);

export interface OfflineBudget {
  sessionMinutes: number;
  monthMinutes: number;
  allowed: boolean;
  reason?: string;
}

/**
 * Remaining offline time. `usedMonthMinutes` are the minutes of already closed
 * sessions of the current month (stored per register / reported by DPS).
 */
export function offlineBudget(input: {
  startedAt: Date | null;
  now: Date;
  usedMonthMinutes: number;
  usedMonth: string | null;
}): OfflineBudget {
  const sessionMinutes = input.startedAt ? Math.max(0, Math.ceil((input.now.getTime() - input.startedAt.getTime()) / 60_000)) : 0;
  const sameMonth = input.usedMonth === monthKey(input.now);
  const monthMinutes = (sameMonth ? input.usedMonthMinutes : 0) + sessionMinutes;
  if (sessionMinutes >= OFFLINE_SESSION_LIMIT_MINUTES) {
    return { sessionMinutes, monthMinutes, allowed: false, reason: "Перевищено 36 годин офлайн сесії" };
  }
  if (monthMinutes >= OFFLINE_MONTH_LIMIT_MINUTES) {
    return { sessionMinutes, monthMinutes, allowed: false, reason: "Перевищено 168 годин роботи офлайн за місяць" };
  }
  return { sessionMinutes, monthMinutes, allowed: true };
}

export const offlineMonth = monthKey;
