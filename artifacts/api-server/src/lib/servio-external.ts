import https from "node:https";

export interface ServioExternalConfig {
  proxyUrl: string;
  proxyToken: string;
  username: string;
  password: string;
  hotelId: number;
}

export interface ServioClientSummary {
  clientId: number;
  lastName: string;
  firstName: string;
  middleName: string;
  phone: string;
  email: string;
  birthDay: string;
  documentType: string;
  documentSeries: string;
  documentNumber: string;
  carNumber: string;
}

export interface ServioCabinetBooking {
  guestId: number;
  status: number;
  statusLabel: string;
  guestName: string;
  arrivalDateTime: string;
  departureDateTime: string;
  nightsCount: number;
  adults: number;
  children: number;
  categoryName: string;
  rateName: string;
  client: ServioClientSummary | null;
  clients: ServioClientSummary[];
}

export interface AdditionalGuestInput {
  clientId?: number | null;
  lastName: string;
  firstName: string;
  middleName?: string;
  birthDay?: string;
  documentType?: string;
  documentSeries?: string;
  documentNumber?: string;
  phone?: string;
  isChild?: boolean;
}

export interface ServioRegistrationInput {
  guestId: number;
  verifiedPhoneDigits: string;
  lastName: string;
  firstName: string;
  middleName?: string;
  phone: string;
  email?: string;
  birthDay?: string;
  documentType?: string;
  documentSeries?: string;
  documentNumber?: string;
  carNumber?: string;
  notes?: string;
  arrivalEta?: string;
  additionalGuests?: AdditionalGuestInput[];
}

export function normalizePhoneDigits(raw: string): string {
  return String(raw || "").replace(/\D/g, "");
}

/**
 * Full international digits. Ukrainian local forms are expanded to 380XXXXXXXXX;
 * other numbers keep their country code, so numbers that only share a suffix differ.
 */
export function canonicalPhone(raw: string): string {
  const digits = normalizePhoneDigits(raw).replace(/^00/, "");
  if (digits.length === 9) return `380${digits}`;
  if (digits.length === 10 && digits.startsWith("0")) return `38${digits}`;
  if (digits.length === 11 && digits.startsWith("80")) return `3${digits}`;
  return digits;
}

export function phonesMatch(a: string, b: string): boolean {
  const da = canonicalPhone(a);
  return da.length >= 10 && da === canonicalPhone(b);
}

export function getServioExternalConfig(): ServioExternalConfig {
  const proxyUrl = (process.env.SERVIO_PROXY_URL || "https://servio-proxy.maison-hd.com")
    .trim()
    .replace(/\/$/, "");
  const proxyToken = (process.env.SERVIO_PROXY_TOKEN || "")
    .trim()
    .replace(/^SERVIO_PROXY_TOKEN=/, "");
  const username = (process.env.SERVIO_EXTERNAL_USERNAME || "ExternalService").trim();
  const password = (process.env.SERVIO_EXTERNAL_PASSWORD || "").trim();
  const hotelId = Number(process.env.SERVIO_EXTERNAL_HOTEL_ID || "1") || 1;

  if (!proxyUrl || !proxyToken) {
    throw new Error("servio_proxy_not_configured");
  }
  if (!password) {
    throw new Error("servio_password_not_configured");
  }

  return { proxyUrl, proxyToken, username, password, hotelId };
}

export function callServioExternal(
  config: ServioExternalConfig,
  method: string,
  payload: Record<string, unknown>,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      Credentials: {
        UserName: config.username,
        Password: config.password,
      },
      ...payload,
    });

    const targetUrl = `${config.proxyUrl}/ServioExternalService/${method}`;
    const req = https.request(
      targetUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(body),
          "X-Servio-Proxy-Token": config.proxyToken,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 3_000_000) {
            req.destroy(new Error("servio_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => reject(new Error("servio_connection_failed")));
        res.on("aborted", () => reject(new Error("servio_connection_failed")));
        res.on("end", () => {
          clearTimeout(timer);
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(new Error("servio_access_denied"));
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`servio_http_${res.statusCode}`));
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(parsed);
          } catch {
            reject(new Error("servio_invalid_json"));
          }
        });
      },
    );

    const timer = setTimeout(() => req.destroy(new Error("servio_timeout")), 15_000);
    req.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

function mapStatusLabel(status: number): string {
  if (status === 2) return "Проживає";
  if (status === 0) return "Підтверджено";
  if (status === 3) return "Виїхав";
  return "Активне";
}

function extractClientSummary(rawClient: any): ServioClientSummary | null {
  if (!rawClient || typeof rawClient !== "object") return null;
  const clientId = Number(rawClient.ClientID);
  if (!Number.isInteger(clientId) || clientId <= 0) return null;

  const docs = Array.isArray(rawClient.Documents) ? rawClient.Documents : [];
  const doc = docs.find((d: any) => d?.DocumentNumber || d?.DocumentSeries) || docs[0] || {};
  const prefs = Array.isArray(rawClient.Preferences) ? rawClient.Preferences : [];
  const carPref = prefs.find((p: any) => String(p?.Code || "").toLowerCase() === "carnumber");

  return {
    clientId,
    lastName: String(rawClient.LastName || "").trim(),
    firstName: String(rawClient.FirstName || "").trim(),
    middleName: String(rawClient.MiddleName || "").trim(),
    phone: String(rawClient.Phone || "").trim(),
    email: String(rawClient.Email || "").trim(),
    birthDay: String(rawClient.BirthDay || "").trim().slice(0, 10),
    documentType: String(doc.DocumentType || "Passport").trim() || "Passport",
    documentSeries: String(doc.DocumentSeries || "").trim(),
    documentNumber: String(doc.DocumentNumber || "").trim(),
    carNumber: String(carPref?.Value || "").trim(),
  };
}

function mapGuestEntryToCabinetBooking(entry: any): ServioCabinetBooking | null {
  const g = entry?.Guest;
  if (!g || typeof g !== "object") return null;
  const guestId = Number(g.GuestID);
  const status = Number(g.GuestStatus);
  if (!Number.isInteger(guestId) || guestId <= 0) return null;
  if (status !== 0 && status !== 2) return null;

  const rawClients = Array.isArray(g.Clients) ? g.Clients : [];
  const clients = rawClients
    .map(extractClientSummary)
    .filter((c: ServioClientSummary | null): c is ServioClientSummary => c !== null);
  const client = clients[0] || null;

  const categoryName =
    String(entry?.Room?.RoomType?.RoomTypeName || "").trim() || "Котедж / Номер";

  return {
    guestId,
    status,
    statusLabel: mapStatusLabel(status),
    guestName: String(g.GuestName || g.ContactName || "").trim() || "Гість",
    arrivalDateTime: String(g.ArrivalDateTime || "").trim(),
    departureDateTime: String(g.DepartureDateTime || "").trim(),
    nightsCount: Number(g.NightsCount || 0),
    adults: Number(g.Adults || 1),
    children: Number(g.Childs || 0),
    categoryName,
    rateName: String(g.PriceListName || "").trim(),
    client,
    clients,
  };
}

function entryMatchesPhone(entry: any, phoneDigits: string): boolean {
  const g = entry?.Guest;
  if (!g) return false;
  if (g.Phone && phonesMatch(String(g.Phone), phoneDigits)) return true;
  const clients = Array.isArray(g.Clients) ? g.Clients : [];
  return clients.some((c: any) => c?.Phone && phonesMatch(String(c.Phone), phoneDigits));
}

export async function searchServioBookingsByPhone(rawPhone: string): Promise<ServioCabinetBooking[]> {
  const digits = normalizePhoneDigits(rawPhone);
  if (digits.length < 9) {
    throw new Error("invalid_phone");
  }
  const searchPhone = digits.slice(-9);
  const config = getServioExternalConfig();

  const res = await callServioExternal(config, "GetGuestsModified", {
    Hotels: [config.hotelId],
    GuestStatus: [0, 2],
    PhoneNumber: searchPhone,
    isNeedClientInfo: "1",
    isNeedDocumentsInfo: "1",
  });

  if (Number(res?.ErrorCode) !== 0) {
    throw new Error(`servio_error_${res?.ErrorCode ?? "unknown"}`);
  }

  let entries: any[] = res?.Hotels?.[0]?.Guests || [];

  // Fallback: phone might only exist on the Client profile, not on the booking header
  if (entries.length === 0) {
    const clientRes = await callServioExternal(config, "SearchClients", {
      Phones: [searchPhone],
      MaxRecordsCount: 10,
    });
    if (Number(clientRes?.ErrorCode) === 0 && Array.isArray(clientRes?.Clients)) {
      const guestIds = Array.from(
        new Set(
          clientRes.Clients.flatMap((c: any) =>
            Array.isArray(c?.GuestsID) ? c.GuestsID.map((id: any) => String(id)) : [],
          ),
        ),
      ).slice(0, 20);
      if (guestIds.length > 0) {
        const byIds = await callServioExternal(config, "GetGuestsModified", {
          Hotels: [config.hotelId],
          GuestsID: guestIds,
          GuestStatus: [0, 2],
          isNeedClientInfo: "1",
          isNeedDocumentsInfo: "1",
        });
        if (Number(byIds?.ErrorCode) === 0) {
          entries = byIds?.Hotels?.[0]?.Guests || [];
        }
      }
    }
  }

  const mapped = entries
    .filter((entry) => entryMatchesPhone(entry, digits))
    .map(mapGuestEntryToCabinetBooking)
    .filter((b): b is ServioCabinetBooking => b !== null);

  // Sort: checked-in first, then nearest arrival date
  mapped.sort((a, b) => {
    if (a.status !== b.status) return a.status === 2 ? -1 : 1;
    return a.arrivalDateTime.localeCompare(b.arrivalDateTime);
  });

  return mapped;
}

export async function syncGuestRegistrationToServio(
  input: ServioRegistrationInput,
): Promise<{
  synced: boolean;
  clientId: number | null;
  categoryName: string;
  arrivalDate: string;
  departureDate: string;
  note: string;
}> {
  const config = getServioExternalConfig();

  // Re-verify the booking in Servio and confirm phone ownership (prevents IDOR)
  const checkRes = await callServioExternal(config, "GetGuestsModified", {
    Hotels: [config.hotelId],
    GuestsID: [String(input.guestId)],
    GuestStatus: [0, 2],
    isNeedClientInfo: "1",
    isNeedDocumentsInfo: "1",
  });
  if (Number(checkRes?.ErrorCode) !== 0) {
    throw new Error("servio_booking_verify_failed");
  }
  const entry = (checkRes?.Hotels?.[0]?.Guests || []).find(
    (e: any) => Number(e?.Guest?.GuestID) === input.guestId,
  );
  if (!entry || !entryMatchesPhone(entry, input.verifiedPhoneDigits)) {
    throw new Error("booking_phone_mismatch");
  }

  const mapped = mapGuestEntryToCabinetBooking(entry);
  const existingClients = mapped?.clients || [];
  const existingClientId = mapped?.client?.clientId ?? null;
  const existingClientIdSet = new Set(existingClients.map((c) => c.clientId));
  const categoryName = mapped?.categoryName || "Котедж / Номер";
  const arrivalDate = mapped?.arrivalDateTime || "";
  const departureDate = mapped?.departureDateTime || "";

  const preferences = input.carNumber?.trim()
    ? [{ Code: "carnumber", Value: input.carNumber.trim() }]
    : undefined;

  const formattedPhone = input.phone.trim();
  const additionalGuests = Array.isArray(input.additionalGuests)
    ? input.additionalGuests.filter((g) => g && (g.lastName?.trim() || g.firstName?.trim()))
    : [];

  const clientsToAdd: number[] = [];
  let primaryClientId: number | null = existingClientId;
  let primarySynced = false;
  let primaryNote = "";

  try {
    if (existingClientId) {
      const updateFields: Record<string, unknown> = {
        LastName: input.lastName.trim(),
        FirstName: input.firstName.trim(),
        MiddleName: (input.middleName || "").trim(),
        Phone: formattedPhone,
        Email: (input.email || "").trim(),
      };
      if (input.birthDay?.trim()) {
        updateFields.BirthDay = input.birthDay.trim();
      }
      if (preferences) {
        updateFields.Preferences = preferences;
      }

      const updRes = await callServioExternal(config, "UpdateClient", {
        ClientID: existingClientId,
        UpdateFields: updateFields,
      });

      if (Number(updRes?.ErrorCode) === 0) {
        primarySynced = true;
        primaryNote = "Оновлено дані основного гостя в Servio";
      } else {
        primaryNote = `UpdateClient error ${updRes?.ErrorCode}: ${updRes?.ErrorText || ""}`.trim();
      }
    } else {
      // No client attached yet — create new client in Servio and attach to booking
      const addPayload: Record<string, unknown> = {
        LastName: input.lastName.trim(),
        Iso3Country: "UKR",
        FirstName: input.firstName.trim(),
        MiddleName: (input.middleName || "").trim(),
        Phone: formattedPhone,
        Email: (input.email || "").trim(),
      };
      if (input.birthDay?.trim()) {
        addPayload.BirthDay = input.birthDay.trim();
      }
      if (preferences) {
        addPayload.Preferences = preferences;
      }
      if (input.documentNumber?.trim()) {
        addPayload.Documents = [
          {
            DocumentType: input.documentType?.trim() || "Passport",
            DocumentSeries: (input.documentSeries || "").trim(),
            DocumentNumber: input.documentNumber.trim(),
          },
        ];
      }

      const addRes = await callServioExternal(config, "AddClient", addPayload);
      if (Number(addRes?.ErrorCode) === 0) {
        primarySynced = true;
        const searchRes = await callServioExternal(config, "SearchClients", {
          Phones: [normalizePhoneDigits(formattedPhone).slice(-9)],
          LastName: input.lastName.trim(),
          MaxRecordsCount: 5,
        }).catch(() => null);
        const createdClient = Array.isArray(searchRes?.Clients)
          ? searchRes.Clients.sort((a: any, b: any) => Number(b.ClientID || 0) - Number(a.ClientID || 0))[0]
          : null;
        primaryClientId = createdClient ? Number(createdClient.ClientID) : null;
        if (primaryClientId && Number.isInteger(primaryClientId)) {
          clientsToAdd.push(primaryClientId);
        }
        primaryNote = "Створено основного гостя в Servio";
      } else {
        primaryNote = `AddClient error ${addRes?.ErrorCode}: ${addRes?.ErrorText || ""}`.trim();
      }
    }

    // Sync additional guests (2..N) to Servio as clients attached to the same GuestID
    let extraSyncedCount = 0;
    for (const extra of additionalGuests.slice(0, 12)) {
      try {
        const extraLast = (extra.lastName || "").trim();
        const extraFirst = (extra.firstName || "").trim();
        if (!extraLast || !extraFirst) continue;

        if (extra.clientId && existingClientIdSet.has(Number(extra.clientId))) {
          const updExtraFields: Record<string, unknown> = {
            LastName: extraLast,
            FirstName: extraFirst,
            MiddleName: (extra.middleName || "").trim(),
          };
          if (extra.phone?.trim()) updExtraFields.Phone = extra.phone.trim();
          if (extra.birthDay?.trim()) updExtraFields.BirthDay = extra.birthDay.trim();
          const updExtra = await callServioExternal(config, "UpdateClient", {
            ClientID: Number(extra.clientId),
            UpdateFields: updExtraFields,
          });
          if (Number(updExtra?.ErrorCode) === 0) extraSyncedCount++;
        } else {
          const extraPayload: Record<string, unknown> = {
            LastName: extraLast,
            Iso3Country: "UKR",
            FirstName: extraFirst,
            MiddleName: (extra.middleName || "").trim(),
            Phone: extra.phone?.trim() || formattedPhone,
          };
          if (extra.birthDay?.trim()) extraPayload.BirthDay = extra.birthDay.trim();
          if (extra.documentNumber?.trim()) {
            extraPayload.Documents = [
              {
                DocumentType: extra.documentType?.trim() || "Passport",
                DocumentSeries: (extra.documentSeries || "").trim(),
                DocumentNumber: extra.documentNumber.trim(),
              },
            ];
          }
          const addExtra = await callServioExternal(config, "AddClient", extraPayload);
          if (Number(addExtra?.ErrorCode) === 0) {
            extraSyncedCount++;
            const searchExtra = await callServioExternal(config, "SearchClients", {
              LastName: extraLast,
              FirstName: extraFirst,
              MaxRecordsCount: 5,
            }).catch(() => null);
            const foundExtra = Array.isArray(searchExtra?.Clients)
              ? searchExtra.Clients.sort((a: any, b: any) => Number(b.ClientID || 0) - Number(a.ClientID || 0))[0]
              : null;
            const extraClientId = foundExtra ? Number(foundExtra.ClientID) : null;
            if (extraClientId && Number.isInteger(extraClientId) && !existingClientIdSet.has(extraClientId)) {
              clientsToAdd.push(extraClientId);
              existingClientIdSet.add(extraClientId);
            }
          }
        }
      } catch {
        // Keep going for remaining guests
      }
    }

    // Build structured booking comment for reception in Servio
    const commentParts: string[] = [
      `Онлайн Check-in підтверджено (гостей: ${1 + additionalGuests.length})`,
    ];
    if (input.arrivalEta?.trim()) {
      commentParts.push(`Приїзд: ${input.arrivalEta.trim()}`);
    }
    if (input.carNumber?.trim()) {
      commentParts.push(`Авто: ${input.carNumber.trim()}`);
    }
    if (additionalGuests.length > 0) {
      const names = additionalGuests
        .map((g) => {
          const full = [g.lastName, g.firstName].filter(Boolean).join(" ").trim();
          return g.isChild ? `${full} (дит.)` : full;
        })
        .filter(Boolean)
        .join(", ");
      if (names) commentParts.push(`Супровід: ${names}`);
    }
    if (input.notes?.trim()) {
      commentParts.push(`Побажання: ${input.notes.trim()}`);
    }

    await callServioExternal(config, "UpdateGuest", {
      GuestID: input.guestId,
      Comment: commentParts.join(" | ").slice(0, 500),
      UpdateFields: clientsToAdd.length > 0 ? { ClientsToAdd: clientsToAdd } : {},
    }).catch(() => {});

    return {
      synced: primarySynced,
      clientId: primaryClientId,
      categoryName,
      arrivalDate,
      departureDate,
      note:
        additionalGuests.length > 0
          ? `${primaryNote}; додаткових гостей: ${extraSyncedCount}/${additionalGuests.length}`
          : primaryNote,
    };
  } catch (err: any) {
    return {
      synced: false,
      clientId: existingClientId,
      categoryName,
      arrivalDate,
      departureDate,
      note: err?.message || "sync_failed",
    };
  }
}

export async function syncOnlineCheckOutToServio(input: {
  guestId: number;
  verifiedPhoneDigits: string;
  checkoutTime: string;
  checkoutNotes?: string;
}): Promise<{
  synced: boolean;
  categoryName: string;
  arrivalDate: string;
  departureDate: string;
  guestName: string;
  note: string;
}> {
  const config = getServioExternalConfig();

  const checkRes = await callServioExternal(config, "GetGuestsModified", {
    Hotels: [config.hotelId],
    GuestsID: [String(input.guestId)],
    GuestStatus: [0, 2],
    isNeedClientInfo: "1",
    isNeedDocumentsInfo: "1",
  });
  if (Number(checkRes?.ErrorCode) !== 0) {
    throw new Error("servio_booking_verify_failed");
  }
  const entry = (checkRes?.Hotels?.[0]?.Guests || []).find(
    (e: any) => Number(e?.Guest?.GuestID) === input.guestId,
  );
  if (!entry || !entryMatchesPhone(entry, input.verifiedPhoneDigits)) {
    throw new Error("booking_phone_mismatch");
  }

  const mapped = mapGuestEntryToCabinetBooking(entry);
  const categoryName = mapped?.categoryName || "Котедж / Номер";
  const arrivalDate = mapped?.arrivalDateTime || "";
  const departureDate = mapped?.departureDateTime || "";
  const guestName = mapped?.guestName || "Гість";

  const commentParts = [`Онлайн Check-out підтверджено. Плановий виїзд: ${input.checkoutTime.trim()}`];
  if (input.checkoutNotes?.trim()) {
    commentParts.push(`Коментар: ${input.checkoutNotes.trim()}`);
  }

  try {
    const upd = await callServioExternal(config, "UpdateGuest", {
      GuestID: input.guestId,
      Comment: commentParts.join(" | ").slice(0, 500),
      UpdateFields: {},
    });
    const ok = Number(upd?.ErrorCode) === 0;
    return {
      synced: ok,
      categoryName,
      arrivalDate,
      departureDate,
      guestName,
      note: ok ? "Передано позначку Check-out у Servio" : `UpdateGuest error ${upd?.ErrorCode}`,
    };
  } catch (err: any) {
    return {
      synced: false,
      categoryName,
      arrivalDate,
      departureDate,
      guestName,
      note: err?.message || "checkout_sync_failed",
    };
  }
}
