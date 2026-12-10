import { Router, type IRouter } from "express";
import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { db, pool, organizationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  normalizePhoneDigits,
  searchServioBookingsByPhone,
  syncGuestRegistrationToServio,
} from "../lib/servio-external.js";

const router: IRouter = Router();

const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Забагато запитів. Спробуйте через кілька хвилин." },
});

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Забагато спроб збереження анкети. Спробуйте пізніше." },
});

function getSigningSecret(): string {
  return process.env.SESSION_SECRET || "maison-hd-servio-cabinet-fallback";
}

interface CabinetSessionPayload {
  orgSlug: string;
  phoneDigits: string;
  guestIds: number[];
  exp: number;
}

function signCabinetSession(payload: CabinetSessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyCabinetSession(token: string, expectedOrgSlug: string): CabinetSessionPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CabinetSessionPayload;
    if (!parsed || parsed.orgSlug !== expectedOrgSlug) return null;
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    if (!Array.isArray(parsed.guestIds) || typeof parsed.phoneDigits !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

let tableEnsured = false;
async function ensureRegistrationTable(): Promise<void> {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS servio_guest_registrations (
      id SERIAL PRIMARY KEY,
      org_slug VARCHAR(120) NOT NULL,
      servio_guest_id INTEGER NOT NULL,
      servio_client_id INTEGER,
      phone_digits VARCHAR(32) NOT NULL,
      last_name VARCHAR(160) NOT NULL,
      first_name VARCHAR(160) NOT NULL,
      middle_name VARCHAR(160),
      email VARCHAR(255),
      birth_day VARCHAR(32),
      document_type VARCHAR(64),
      document_series VARCHAR(32),
      document_number VARCHAR(64),
      car_number VARCHAR(64),
      notes TEXT,
      category_name VARCHAR(255),
      arrival_date VARCHAR(64),
      departure_date VARCHAR(64),
      agreed_rules BOOLEAN NOT NULL DEFAULT false,
      agreed_terms BOOLEAN NOT NULL DEFAULT false,
      agreed_safety BOOLEAN NOT NULL DEFAULT false,
      signature_data TEXT NOT NULL,
      synced_to_servio BOOLEAN NOT NULL DEFAULT false,
      servio_sync_note TEXT,
      signer_ip VARCHAR(64),
      signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (org_slug, servio_guest_id)
    )
  `);
  tableEnsured = true;
}

// POST /api/public/servio-cabinet/:orgSlug/lookup
router.post("/:orgSlug/lookup", lookupLimiter, async (req, res) => {
  try {
    const orgSlug = String(req.params.orgSlug || "").trim().toLowerCase();
    const rawPhone = String(req.body?.phone || "").trim();
    const phoneDigits = normalizePhoneDigits(rawPhone);

    if (phoneDigits.length < 9 || phoneDigits.length > 15) {
      return res.status(400).json({ error: "Введіть коректний номер телефону (мінімум 9 цифр)." });
    }

    const orgs = await db
      .select({ id: organizationsTable.id, name: organizationsTable.name, slug: organizationsTable.slug })
      .from(organizationsTable)
      .where(eq(organizationsTable.slug, orgSlug));

    if (!orgs.length) {
      return res.status(404).json({ error: "Готель не знайдено." });
    }

    const bookings = await searchServioBookingsByPhone(rawPhone);

    await ensureRegistrationTable();
    const guestIds = bookings.map((b) => b.guestId);
    const registrationsByGuestId: Record<
      number,
      {
        signedAt: string;
        syncedToServio: boolean;
        lastName: string;
        firstName: string;
        middleName: string;
        email: string;
        birthDay: string;
        documentType: string;
        documentSeries: string;
        documentNumber: string;
        carNumber: string;
        notes: string;
      }
    > = {};

    if (guestIds.length > 0) {
      const { rows } = await pool.query(
        `SELECT servio_guest_id, signed_at, synced_to_servio,
                last_name, first_name, middle_name, email, birth_day,
                document_type, document_series, document_number, car_number, notes
         FROM servio_guest_registrations
         WHERE org_slug = $1 AND servio_guest_id = ANY($2::int[])`,
        [orgSlug, guestIds],
      );
      for (const r of rows) {
        registrationsByGuestId[Number(r.servio_guest_id)] = {
          signedAt: r.signed_at,
          syncedToServio: Boolean(r.synced_to_servio),
          lastName: r.last_name || "",
          firstName: r.first_name || "",
          middleName: r.middle_name || "",
          email: r.email || "",
          birthDay: r.birth_day || "",
          documentType: r.document_type || "Passport",
          documentSeries: r.document_series || "",
          documentNumber: r.document_number || "",
          carNumber: r.car_number || "",
          notes: r.notes || "",
        };
      }
    }

    const sessionToken =
      guestIds.length > 0
        ? signCabinetSession({
            orgSlug,
            phoneDigits,
            guestIds,
            exp: Date.now() + 2 * 60 * 60 * 1000, // 2 hours
          })
        : null;

    return res.json({
      org: orgs[0],
      sessionToken,
      bookings: bookings.map((b) => ({
        ...b,
        registration: registrationsByGuestId[b.guestId] || null,
      })),
    });
  } catch (err: any) {
    const code = String(err?.message || "");
    if (code === "invalid_phone") {
      return res.status(400).json({ error: "Введіть коректний номер телефону." });
    }
    if (code === "servio_proxy_not_configured" || code === "servio_password_not_configured") {
      return res.status(503).json({ error: "Підключення до системи бронювань тимчасово недоступне." });
    }
    console.error("[servio-cabinet lookup]", code);
    return res.status(502).json({ error: "Не вдалося перевірити бронювання. Спробуйте ще раз або зверніться до адміністратора." });
  }
});

// POST /api/public/servio-cabinet/:orgSlug/registration
router.post("/:orgSlug/registration", submitLimiter, async (req, res) => {
  try {
    const orgSlug = String(req.params.orgSlug || "").trim().toLowerCase();
    const {
      sessionToken,
      guestId,
      lastName,
      firstName,
      middleName,
      phone,
      email,
      birthDay,
      documentType,
      documentSeries,
      documentNumber,
      carNumber,
      notes,
      agreedRules,
      agreedTerms,
      agreedSafety,
      signatureDataUrl,
    } = req.body || {};

    const session = verifyCabinetSession(String(sessionToken || ""), orgSlug);
    const numericGuestId = Number(guestId);
    if (!session || !Number.isInteger(numericGuestId) || !session.guestIds.includes(numericGuestId)) {
      return res.status(401).json({ error: "Сесія завершена. Введіть номер телефону ще раз." });
    }

    if (!String(lastName || "").trim() || !String(firstName || "").trim()) {
      return res.status(400).json({ error: "Вкажіть прізвище та ім’я гостя." });
    }
    if (!String(documentNumber || "").trim()) {
      return res.status(400).json({ error: "Вкажіть номер паспорта або документа." });
    }
    if (!agreedRules || !agreedTerms || !agreedSafety) {
      return res.status(400).json({ error: "Потрібно підтвердити ознайомлення з усіма правилами проживання." });
    }
    const sigStr = String(signatureDataUrl || "");
    if (!sigStr.startsWith("data:image/png;base64,") || sigStr.length < 200 || sigStr.length > 350_000) {
      return res.status(400).json({ error: "Додайте підпис гостя перед відправкою." });
    }

    const syncResult = await syncGuestRegistrationToServio({
      guestId: numericGuestId,
      verifiedPhoneDigits: session.phoneDigits,
      lastName: String(lastName).trim(),
      firstName: String(firstName).trim(),
      middleName: String(middleName || "").trim(),
      phone: String(phone || "").trim() || session.phoneDigits,
      email: String(email || "").trim(),
      birthDay: String(birthDay || "").trim(),
      documentType: String(documentType || "Passport").trim(),
      documentSeries: String(documentSeries || "").trim(),
      documentNumber: String(documentNumber || "").trim(),
      carNumber: String(carNumber || "").trim(),
      notes: String(notes || "").trim(),
    });

    await ensureRegistrationTable();
    const signerIp = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim().slice(0, 64);

    const { rows } = await pool.query(
      `INSERT INTO servio_guest_registrations (
         org_slug, servio_guest_id, servio_client_id, phone_digits,
         last_name, first_name, middle_name, email, birth_day,
         document_type, document_series, document_number, car_number, notes,
         category_name, arrival_date, departure_date,
         agreed_rules, agreed_terms, agreed_safety,
         signature_data, synced_to_servio, servio_sync_note, signer_ip, signed_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,NOW(),NOW()
       )
       ON CONFLICT (org_slug, servio_guest_id) DO UPDATE SET
         servio_client_id = EXCLUDED.servio_client_id,
         last_name        = EXCLUDED.last_name,
         first_name       = EXCLUDED.first_name,
         middle_name      = EXCLUDED.middle_name,
         email            = EXCLUDED.email,
         birth_day        = EXCLUDED.birth_day,
         document_type    = EXCLUDED.document_type,
         document_series  = EXCLUDED.document_series,
         document_number  = EXCLUDED.document_number,
         car_number       = EXCLUDED.car_number,
         notes            = EXCLUDED.notes,
         category_name    = EXCLUDED.category_name,
         arrival_date     = EXCLUDED.arrival_date,
         departure_date   = EXCLUDED.departure_date,
         agreed_rules     = EXCLUDED.agreed_rules,
         agreed_terms     = EXCLUDED.agreed_terms,
         agreed_safety    = EXCLUDED.agreed_safety,
         signature_data   = EXCLUDED.signature_data,
         synced_to_servio = EXCLUDED.synced_to_servio,
         servio_sync_note = EXCLUDED.servio_sync_note,
         signer_ip        = EXCLUDED.signer_ip,
         signed_at        = NOW(),
         updated_at       = NOW()
       RETURNING signed_at, synced_to_servio`,
      [
        orgSlug,
        numericGuestId,
        syncResult.clientId,
        session.phoneDigits,
        String(lastName).trim(),
        String(firstName).trim(),
        String(middleName || "").trim() || null,
        String(email || "").trim() || null,
        String(birthDay || "").trim() || null,
        String(documentType || "Passport").trim(),
        String(documentSeries || "").trim() || null,
        String(documentNumber || "").trim(),
        String(carNumber || "").trim() || null,
        String(notes || "").trim() || null,
        syncResult.categoryName,
        syncResult.arrivalDate,
        syncResult.departureDate,
        true,
        true,
        true,
        sigStr,
        syncResult.synced,
        syncResult.note,
        signerIp || null,
      ],
    );

    return res.json({
      ok: true,
      signedAt: rows[0]?.signed_at || new Date().toISOString(),
      syncedToServio: Boolean(rows[0]?.synced_to_servio),
    });
  } catch (err: any) {
    const code = String(err?.message || "");
    if (code === "booking_phone_mismatch") {
      return res.status(403).json({ error: "Бронювання не відповідає підтвердженому номеру телефону." });
    }
    console.error("[servio-cabinet registration]", code);
    return res.status(500).json({ error: "Не вдалося зберегти анкету. Спробуйте ще раз." });
  }
});

export default router;
