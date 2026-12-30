import { Router, type IRouter, type Response } from "express";
import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { db, pool, organizationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  canonicalPhone,
  searchServioBookingsByPhone,
  syncGuestRegistrationToServio,
  syncOnlineCheckOutToServio,
  type AdditionalGuestInput,
} from "../lib/servio-external.js";
import { cabinetSecret, consumeOtpChallenge, createOtpChallenge } from "../lib/servio-cabinet-otp.js";
import { getSmsConfig, sendSms } from "../lib/notify.js";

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

interface CabinetSessionPayload {
  /** 2 = issued only after SMS verification; older phone-only tokens are rejected. */
  v: 2;
  orgSlug: string;
  phoneDigits: string;
  guestIds: number[];
  exp: number;
}

function signCabinetSession(payload: CabinetSessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", cabinetSecret())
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
    .createHmac("sha256", cabinetSecret())
    .update(encoded)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CabinetSessionPayload;
    if (!parsed || parsed.v !== 2 || parsed.orgSlug !== expectedOrgSlug) return null;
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
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS additional_guests JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS arrival_eta VARCHAR(64)`);
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS checked_in_online_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS checkout_time VARCHAR(64)`);
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS checkout_notes TEXT`);
  await pool.query(`ALTER TABLE servio_guest_registrations ADD COLUMN IF NOT EXISTS checked_out_online_at TIMESTAMPTZ`);
  tableEnsured = true;
}

// The Servio connection belongs to one property; never expose it under another tenant's address.
const CABINET_ORG_SLUG = (process.env.SERVIO_CABINET_ORG_SLUG || "dogoda").trim().toLowerCase();

async function findCabinetOrg(orgSlug: string) {
  if (orgSlug !== CABINET_ORG_SLUG) return null;
  const orgs = await db
    .select({ id: organizationsTable.id, name: organizationsTable.name, slug: organizationsTable.slug })
    .from(organizationsTable)
    .where(eq(organizationsTable.slug, orgSlug));
  return orgs[0] ?? null;
}

function sendLookupError(res: Response, err: any) {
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

// POST /api/public/servio-cabinet/:orgSlug/lookup — sends an SMS code, returns no booking data
router.post("/:orgSlug/lookup", lookupLimiter, async (req, res) => {
  try {
    const orgSlug = String(req.params.orgSlug || "").trim().toLowerCase();
    const phoneDigits = canonicalPhone(String(req.body?.phone || ""));
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      return res.status(400).json({ error: "Введіть коректний номер телефону з кодом країни." });
    }
    const org = await findCabinetOrg(orgSlug);
    if (!org) return res.status(404).json({ error: "Готель не знайдено." });

    const sms = await getSmsConfig(org.id);
    if (!sms?.enabled || !sms.apiKey || !sms.apiUrl) {
      return res.status(503).json({ error: "Вхід за SMS тимчасово недоступний. Зверніться на рецепцію." });
    }

    const bookings = await searchServioBookingsByPhone(phoneDigits);
    const challenge = await createOtpChallenge(orgSlug, phoneDigits);
    if (!challenge) {
      return res.status(429).json({ error: "Код уже надсилали. Зачекайте хвилину або зверніться на рецепцію." });
    }
    // Same answer with or without a booking; SMS goes out only when there is one.
    if (bookings.length > 0) {
      void sendSms(org.id, phoneDigits, `DOGODA: код входу ${challenge.code}. Діє 10 хвилин. Нікому його не повідомляйте.`)
        .then((r) => {
          if (!r.ok) console.error("[servio-cabinet sms] delivery failed");
        });
    }
    return res.json({ challengeId: challenge.challengeId });
  } catch (err: any) {
    return sendLookupError(res, err);
  }
});

// POST /api/public/servio-cabinet/:orgSlug/verify — returns bookings after the SMS code
router.post("/:orgSlug/verify", submitLimiter, async (req, res) => {
  try {
    const orgSlug = String(req.params.orgSlug || "").trim().toLowerCase();
    const challengeId = String(req.body?.challengeId || "").slice(0, 64);
    const code = String(req.body?.code || "").trim();
    const org = await findCabinetOrg(orgSlug);
    if (!org) return res.status(404).json({ error: "Готель не знайдено." });

    const phoneDigits =
      challengeId && /^\d{6}$/.test(code) ? await consumeOtpChallenge(orgSlug, challengeId, code) : null;
    if (!phoneDigits) {
      return res.status(401).json({ error: "Невірний або прострочений код. Запросіть новий." });
    }

    const bookings = await searchServioBookingsByPhone(phoneDigits);

    await ensureRegistrationTable();
    const guestIds = bookings.map((b) => b.guestId);
    const registrationsByGuestId: Record<
      number,
      {
        signedAt: string | null;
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
        arrivalEta: string;
        additionalGuests: AdditionalGuestInput[];
        checkedInOnlineAt: string | null;
        checkoutTime: string;
        checkoutNotes: string;
        checkedOutOnlineAt: string | null;
      }
    > = {};

    if (guestIds.length > 0) {
      const { rows } = await pool.query(
        `SELECT servio_guest_id, signed_at, agreed_rules, synced_to_servio,
                last_name, first_name, middle_name, email, birth_day,
                document_type, document_series, document_number, car_number, notes,
                arrival_eta, additional_guests, checked_in_online_at,
                checkout_time, checkout_notes, checked_out_online_at
         FROM servio_guest_registrations
         WHERE org_slug = $1 AND servio_guest_id = ANY($2::int[])`,
        [orgSlug, guestIds],
      );
      for (const r of rows) {
        const isSigned = Boolean(r.agreed_rules);
        registrationsByGuestId[Number(r.servio_guest_id)] = {
          signedAt: isSigned ? r.signed_at || null : null,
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
          arrivalEta: r.arrival_eta || "",
          additionalGuests: Array.isArray(r.additional_guests) ? r.additional_guests : [],
          checkedInOnlineAt: r.checked_in_online_at || (isSigned ? r.signed_at : null) || null,
          checkoutTime: r.checkout_time || "",
          checkoutNotes: r.checkout_notes || "",
          checkedOutOnlineAt: r.checked_out_online_at || null,
        };
      }
    }

    const sessionToken =
      guestIds.length > 0
        ? signCabinetSession({
            v: 2,
            orgSlug,
            phoneDigits,
            guestIds,
            exp: Date.now() + 2 * 60 * 60 * 1000, // 2 hours
          })
        : null;

    return res.json({
      org,
      sessionToken,
      bookings: bookings.map((b) => ({
        ...b,
        registration: registrationsByGuestId[b.guestId] || null,
      })),
    });
  } catch (err: any) {
    return sendLookupError(res, err);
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
      arrivalEta,
      additionalGuests,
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
      return res.status(400).json({ error: "Вкажіть прізвище та ім’я основного гостя." });
    }
    if (!String(documentNumber || "").trim()) {
      return res.status(400).json({ error: "Вкажіть номер паспорта або документа основного гостя." });
    }
    if (!agreedRules || !agreedTerms || !agreedSafety) {
      return res.status(400).json({ error: "Потрібно підтвердити ознайомлення з усіма правилами проживання." });
    }
    const sigStr = String(signatureDataUrl || "");
    if (!sigStr.startsWith("data:image/png;base64,") || sigStr.length < 200 || sigStr.length > 350_000) {
      return res.status(400).json({ error: "Додайте підпис гостя перед відправкою." });
    }

    const sanitizedAdditionalGuests: AdditionalGuestInput[] = [];
    if (Array.isArray(additionalGuests)) {
      for (let i = 0; i < Math.min(additionalGuests.length, 12); i++) {
        const g = additionalGuests[i] || {};
        const gLast = String(g.lastName || "").trim();
        const gFirst = String(g.firstName || "").trim();
        const gDoc = String(g.documentNumber || "").trim();
        const isChild = Boolean(g.isChild);
        // Skip completely blank cards
        if (!gLast && !gFirst && !gDoc) continue;
        if (!gLast || !gFirst) {
          return res.status(400).json({
            error: `Вкажіть прізвище та ім’я для гостя №${i + 2}.`,
          });
        }
        if (!isChild && !gDoc) {
          return res.status(400).json({
            error: `Вкажіть номер документа для дорослого гостя №${i + 2} (${gLast} ${gFirst}).`,
          });
        }
        sanitizedAdditionalGuests.push({
          clientId: g.clientId && Number.isInteger(Number(g.clientId)) ? Number(g.clientId) : null,
          lastName: gLast.slice(0, 120),
          firstName: gFirst.slice(0, 120),
          middleName: String(g.middleName || "").trim().slice(0, 120),
          birthDay: String(g.birthDay || "").trim().slice(0, 32),
          documentType: String(g.documentType || (isChild ? "BirthCertificate" : "Passport")).trim().slice(0, 64),
          documentSeries: String(g.documentSeries || "").trim().slice(0, 32),
          documentNumber: gDoc.slice(0, 64),
          phone: String(g.phone || "").trim().slice(0, 32),
          isChild,
        });
      }
    }

    const cleanArrivalEta = String(arrivalEta || "").trim().slice(0, 64);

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
      arrivalEta: cleanArrivalEta,
      additionalGuests: sanitizedAdditionalGuests,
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
         signature_data, synced_to_servio, servio_sync_note, signer_ip,
         additional_guests, arrival_eta, checked_in_online_at,
         signed_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25::jsonb,$26,NOW(),NOW(),NOW()
       )
       ON CONFLICT (org_slug, servio_guest_id) DO UPDATE SET
         servio_client_id     = EXCLUDED.servio_client_id,
         last_name            = EXCLUDED.last_name,
         first_name           = EXCLUDED.first_name,
         middle_name          = EXCLUDED.middle_name,
         email                = EXCLUDED.email,
         birth_day            = EXCLUDED.birth_day,
         document_type        = EXCLUDED.document_type,
         document_series      = EXCLUDED.document_series,
         document_number      = EXCLUDED.document_number,
         car_number           = EXCLUDED.car_number,
         notes                = EXCLUDED.notes,
         category_name        = EXCLUDED.category_name,
         arrival_date         = EXCLUDED.arrival_date,
         departure_date       = EXCLUDED.departure_date,
         agreed_rules         = EXCLUDED.agreed_rules,
         agreed_terms         = EXCLUDED.agreed_terms,
         agreed_safety        = EXCLUDED.agreed_safety,
         signature_data       = EXCLUDED.signature_data,
         synced_to_servio     = EXCLUDED.synced_to_servio,
         servio_sync_note     = EXCLUDED.servio_sync_note,
         signer_ip            = EXCLUDED.signer_ip,
         additional_guests    = EXCLUDED.additional_guests,
         arrival_eta          = EXCLUDED.arrival_eta,
         checked_in_online_at = COALESCE(servio_guest_registrations.checked_in_online_at, NOW()),
         signed_at            = NOW(),
         updated_at           = NOW()
       RETURNING signed_at, checked_in_online_at, synced_to_servio`,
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
        JSON.stringify(sanitizedAdditionalGuests),
        cleanArrivalEta || null,
      ],
    );

    return res.json({
      ok: true,
      signedAt: rows[0]?.signed_at || new Date().toISOString(),
      checkedInOnlineAt: rows[0]?.checked_in_online_at || new Date().toISOString(),
      syncedToServio: Boolean(rows[0]?.synced_to_servio),
      guestsCount: 1 + sanitizedAdditionalGuests.length,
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

// POST /api/public/servio-cabinet/:orgSlug/check-out
router.post("/:orgSlug/check-out", submitLimiter, async (req, res) => {
  try {
    const orgSlug = String(req.params.orgSlug || "").trim().toLowerCase();
    const { sessionToken, guestId, checkoutTime, checkoutNotes } = req.body || {};

    const session = verifyCabinetSession(String(sessionToken || ""), orgSlug);
    const numericGuestId = Number(guestId);
    if (!session || !Number.isInteger(numericGuestId) || !session.guestIds.includes(numericGuestId)) {
      return res.status(401).json({ error: "Сесія завершена. Введіть номер телефону ще раз." });
    }

    const cleanTime = String(checkoutTime || "До 11:00").trim().slice(0, 64);
    const cleanNotes = String(checkoutNotes || "").trim().slice(0, 500);

    const syncResult = await syncOnlineCheckOutToServio({
      guestId: numericGuestId,
      verifiedPhoneDigits: session.phoneDigits,
      checkoutTime: cleanTime,
      checkoutNotes: cleanNotes,
    });

    await ensureRegistrationTable();
    const signerIp = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim().slice(0, 64);

    const { rows } = await pool.query(
      `INSERT INTO servio_guest_registrations (
         org_slug, servio_guest_id, phone_digits,
         last_name, first_name, category_name, arrival_date, departure_date,
         agreed_rules, agreed_terms, agreed_safety, signature_data,
         synced_to_servio, servio_sync_note, signer_ip,
         checkout_time, checkout_notes, checked_out_online_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,false,false,false,'',
         $9,$10,$11,$12,$13,NOW(),NOW()
       )
       ON CONFLICT (org_slug, servio_guest_id) DO UPDATE SET
         checkout_time         = EXCLUDED.checkout_time,
         checkout_notes        = EXCLUDED.checkout_notes,
         checked_out_online_at = NOW(),
         servio_sync_note      = EXCLUDED.servio_sync_note,
         updated_at            = NOW()
       RETURNING checked_out_online_at`,
      [
        orgSlug,
        numericGuestId,
        session.phoneDigits,
        syncResult.guestName.split(/\s+/)[0] || "Гість",
        syncResult.guestName.split(/\s+/)[1] || "—",
        syncResult.categoryName,
        syncResult.arrivalDate,
        syncResult.departureDate,
        syncResult.synced,
        syncResult.note,
        signerIp || null,
        cleanTime,
        cleanNotes || null,
      ],
    );

    return res.json({
      ok: true,
      checkedOutOnlineAt: rows[0]?.checked_out_online_at || new Date().toISOString(),
      syncedToServio: syncResult.synced,
    });
  } catch (err: any) {
    const code = String(err?.message || "");
    if (code === "booking_phone_mismatch") {
      return res.status(403).json({ error: "Бронювання не відповідає підтвердженому номеру телефону." });
    }
    console.error("[servio-cabinet check-out]", code);
    return res.status(500).json({ error: "Не вдалося підтвердити Check-out. Спробуйте ще раз." });
  }
});

export default router;
