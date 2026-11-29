import { and, eq } from "drizzle-orm";
import { db, prroSignerKeysTable } from "@workspace/db";
import { decrypt } from "../lib/encrypt.js";

/**
 * KEP keys uploaded in the establishment's settings are referenced from
 * shifts as "db:<id>". Legacy references (anything else) are key IDs held by
 * the external signer itself.
 */
export const STORED_KEY_PREFIX = "db:";

export interface KeyMaterial {
  keyBase64: string;
  password: string;
  certificatesBase64: string[];
  fileName?: string | null;
}

export class StoredKeyError extends Error {}

export const storedKeyRef = (id: number) => `${STORED_KEY_PREFIX}${id}`;

export function parseStoredKeyRef(ref: string): number | null {
  if (!ref.startsWith(STORED_KEY_PREFIX)) return null;
  const id = Number(ref.slice(STORED_KEY_PREFIX.length));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function materialOf(row: { keyContainer: string; keyPassword: string; certificates: unknown; keyFileName?: string | null }): KeyMaterial {
  return {
    keyBase64: decrypt(row.keyContainer) ?? "",
    password: decrypt(row.keyPassword) ?? "",
    certificatesBase64: Array.isArray(row.certificates) ? row.certificates.filter((item): item is string => typeof item === "string") : [],
    fileName: row.keyFileName ?? null,
  };
}

export async function loadStoredKey(ref: string, scope?: { organizationId?: number; legalEntityId?: number }) {
  const id = parseStoredKeyRef(ref);
  if (!id) throw new StoredKeyError("Некоректне посилання на ключ КЕП");
  const [row] = await db.select().from(prroSignerKeysTable).where(and(
    eq(prroSignerKeysTable.id, id), eq(prroSignerKeysTable.isActive, true),
  ));
  if (!row) throw new StoredKeyError("Ключ КЕП не знайдено або вимкнено");
  if (scope?.organizationId !== undefined && row.organizationId !== scope.organizationId) {
    throw new StoredKeyError("Ключ КЕП не належить цьому закладу");
  }
  if (scope?.legalEntityId !== undefined && row.legalEntityId !== scope.legalEntityId) {
    throw new StoredKeyError("Ключ КЕП належить іншій юридичній особі");
  }
  return row;
}
