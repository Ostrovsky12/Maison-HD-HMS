import crypto from "node:crypto";
import { pool } from "@workspace/db";

const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_SECONDS = 60;
const PER_PHONE_HOUR = 5;
const PER_PHONE_DAY = 10;
const PER_ORG_DAY = 200; // caps SMS spend if someone cycles through numbers

export function cabinetSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("cabinet_secret_not_configured");
  return secret;
}

function hashCode(challengeId: string, code: string): string {
  return crypto.createHmac("sha256", cabinetSecret()).update(`otp:${challengeId}:${code}`).digest("hex");
}

let tableEnsured = false;
async function ensureOtpTable(): Promise<void> {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS servio_cabinet_otp (
      id VARCHAR(64) PRIMARY KEY,
      org_slug VARCHAR(120) NOT NULL,
      phone_digits VARCHAR(32) NOT NULL,
      code_hash VARCHAR(64) NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  tableEnsured = true;
}

/** Returns null when a send limit is reached. */
export async function createOtpChallenge(
  orgSlug: string,
  phoneDigits: string,
): Promise<{ challengeId: string; code: string } | null> {
  await ensureOtpTable();
  const challengeId = crypto.randomUUID();
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize per organization so parallel requests cannot slip past the limits.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`cabinet-otp:${orgSlug}`]);
    await client.query("DELETE FROM servio_cabinet_otp WHERE created_at < NOW() - INTERVAL '2 days'");
    const { rows } = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE phone_digits = $2 AND created_at > NOW() - make_interval(secs => $3))::int AS recent,
         COUNT(*) FILTER (WHERE phone_digits = $2 AND created_at > NOW() - INTERVAL '1 hour')::int AS hour,
         COUNT(*) FILTER (WHERE phone_digits = $2 AND created_at > NOW() - INTERVAL '1 day')::int AS day,
         COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 day')::int AS org_day
       FROM servio_cabinet_otp WHERE org_slug = $1`,
      [orgSlug, phoneDigits, RESEND_SECONDS],
    );
    const c = rows[0];
    if (c.recent > 0 || c.hour >= PER_PHONE_HOUR || c.day >= PER_PHONE_DAY || c.org_day >= PER_ORG_DAY) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO servio_cabinet_otp (id, org_slug, phone_digits, code_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + make_interval(mins => $5))`,
      [challengeId, orgSlug, phoneDigits, hashCode(challengeId, code), CODE_TTL_MINUTES],
    );
    await client.query("COMMIT");
    return { challengeId, code };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Returns the verified phone once; null for wrong, expired, reused or exhausted codes. */
export async function consumeOtpChallenge(
  orgSlug: string,
  challengeId: string,
  code: string,
): Promise<string | null> {
  await ensureOtpTable();
  const { rows } = await pool.query(
    `UPDATE servio_cabinet_otp SET attempts = attempts + 1
     WHERE id = $1 AND org_slug = $2 AND consumed_at IS NULL AND expires_at > NOW() AND attempts < $3
     RETURNING code_hash, phone_digits`,
    [challengeId, orgSlug, MAX_ATTEMPTS],
  );
  const row = rows[0];
  if (!row) return null;
  const actual = Buffer.from(hashCode(challengeId, code), "hex");
  const expected = Buffer.from(String(row.code_hash), "hex");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  const consumed = await pool.query(
    "UPDATE servio_cabinet_otp SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL RETURNING id",
    [challengeId],
  );
  return consumed.rows.length ? String(row.phone_digits) : null;
}
