import React, { useState, useRef, useEffect } from "react";
import { useParams } from "wouter";
import {
  Phone, Calendar, Users, Home, CheckCircle2, FileText,
  MapPin, ArrowLeft, Loader2, Eraser, ShieldCheck, Compass, UtensilsCrossed,
  ChevronDown, ChevronUp, LogOut, AlertCircle, UserPlus, Trash2, Clock, DoorOpen,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "") || "";
const API_BASE = BASE.replace("/maison-hd", "") + "/api/public/servio-cabinet";

interface ServioClientPrefill {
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

interface AdditionalGuestItem {
  clientId?: number | null;
  lastName: string;
  firstName: string;
  middleName: string;
  birthDay: string;
  documentType: string;
  documentSeries: string;
  documentNumber: string;
  phone: string;
  isChild: boolean;
}

interface SavedRegistration {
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
  arrivalEta?: string;
  additionalGuests?: AdditionalGuestItem[];
  checkedInOnlineAt?: string | null;
  checkoutTime?: string;
  checkoutNotes?: string;
  checkedOutOnlineAt?: string | null;
}

interface CabinetBooking {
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
  client: ServioClientPrefill | null;
  clients?: ServioClientPrefill[];
  registration: SavedRegistration | null;
}

const DOC_TYPES = [
  { value: "Passport", label: "Паспорт громадянина України / ID-картка" },
  { value: "InternationalPassport", label: "Закордонний паспорт" },
  { value: "DrivingLicence", label: "Посвідчення водія" },
  { value: "ForeignCitizenPassport", label: "Паспорт іноземного громадянина" },
  { value: "BirthCertificate", label: "Свідоцтво про народження (для дитини)" },
];

const ARRIVAL_ETA_OPTIONS = [
  "15:00 – 16:00",
  "16:00 – 18:00",
  "18:00 – 20:00",
  "Після 20:00",
  "Раніше 15:00 (запит на ранній заїзд)",
];

const CHECKOUT_TIME_OPTIONS = [
  "До 10:00",
  "10:00 – 11:00",
  "Після 11:00 (запит на пізній виїзд)",
];

function createEmptyAdditionalGuest(isChild = false): AdditionalGuestItem {
  return {
    clientId: null,
    lastName: "",
    firstName: "",
    middleName: "",
    birthDay: "",
    documentType: isChild ? "BirthCertificate" : "Passport",
    documentSeries: "",
    documentNumber: "",
    phone: "",
    isChild,
  };
}

function formatUaDate(raw: string): string {
  if (!raw) return "—";
  const iso = raw.replace(" ", "T");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" });
}

function splitGuestName(full: string): { lastName: string; firstName: string; middleName: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 3) return { lastName: parts[0], firstName: parts[1], middleName: parts.slice(2).join(" ") };
  if (parts.length === 2) return { lastName: parts[0], firstName: parts[1], middleName: "" };
  return { lastName: parts[0] || "", firstName: "", middleName: "" };
}

function SignaturePad({
  onChange,
}: {
  onChange: (dataUrl: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const [hasStroke, setHasStroke] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(300, Math.round(rect.width * ratio));
    canvas.height = Math.round(160 * ratio);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.scale(ratio, ratio);
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#1F2922";
    }
  }, []);

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    canvas.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const { x, y } = getPoint(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { x, y } = getPoint(e);
    ctx.lineTo(x, y);
    ctx.stroke();
    if (!hasStroke) setHasStroke(true);
  };

  const handlePointerUp = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasStroke) {
      onChange(canvas.toDataURL("image/png"));
    }
  };

  const clear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStroke(false);
    onChange("");
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-[#242925]">Підпис гостя *</span>
        <button
          type="button"
          onClick={clear}
          className="inline-flex items-center gap-1 text-xs text-[#5E6860] hover:text-[#242925]"
        >
          <Eraser className="w-3.5 h-3.5" /> Очистити
        </button>
      </div>
      <div className="relative rounded-2xl border border-[#D8D5CE] bg-white overflow-hidden touch-none">
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="w-full h-[160px] block cursor-crosshair"
          data-testid="canvas-signature"
        />
        {!hasStroke && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-[#9AA09B]">
            Поставте підпис пальцем або курсором
          </div>
        )}
      </div>
    </div>
  );
}

export default function ServioGuestCabinetPage() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = (params.orgSlug || "dogoda").toLowerCase();

  const [phoneInput, setPhoneInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [challengeId, setChallengeId] = useState("");
  const [smsCode, setSmsCode] = useState("");

  const [orgName, setOrgName] = useState("Dogoda Resorts");
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [bookings, setBookings] = useState<CabinetBooking[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [view, setView] = useState<"lookup" | "cabinet" | "form" | "checkout">("lookup");

  // Online Check-in & Registration form fields
  const [lastName, setLastName] = useState("");
  const [firstName, setFirstName] = useState("");
  const [middleName, setMiddleName] = useState("");
  const [regPhone, setRegPhone] = useState("");
  const [email, setEmail] = useState("");
  const [birthDay, setBirthDay] = useState("");
  const [documentType, setDocumentType] = useState("Passport");
  const [documentSeries, setDocumentSeries] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  const [carNumber, setCarNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [arrivalEta, setArrivalEta] = useState(ARRIVAL_ETA_OPTIONS[0]);
  const [additionalGuests, setAdditionalGuests] = useState<AdditionalGuestItem[]>([]);
  const [agreedRules, setAgreedRules] = useState(false);
  const [agreedTerms, setAgreedTerms] = useState(false);
  const [agreedSafety, setAgreedSafety] = useState(false);
  const [signatureDataUrl, setSignatureDataUrl] = useState("");
  const [showFullRules, setShowFullRules] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [justSignedMsg, setJustSignedMsg] = useState("");

  // Online Check-out form fields
  const [checkoutTime, setCheckoutTime] = useState(CHECKOUT_TIME_OPTIONS[1]);
  const [checkoutNotes, setCheckoutNotes] = useState("");
  const [checkoutBelongingsOk, setCheckoutBelongingsOk] = useState(false);
  const [checkoutKeysOk, setCheckoutKeysOk] = useState(false);
  const [checkoutSubmitting, setCheckoutSubmitting] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");

  const activeBooking = bookings[activeIndex] || null;

  const populateFormFromBooking = (b: CabinetBooking) => {
    const reg = b.registration;
    const cl = b.client;
    const fallbackName = splitGuestName(b.guestName);

    setLastName(reg?.lastName || cl?.lastName || fallbackName.lastName);
    setFirstName(reg?.firstName || cl?.firstName || fallbackName.firstName);
    setMiddleName(reg?.middleName || cl?.middleName || fallbackName.middleName);
    setRegPhone(cl?.phone || phoneInput.trim());
    setEmail(reg?.email || cl?.email || "");
    setBirthDay(reg?.birthDay || cl?.birthDay || "");
    setDocumentType(reg?.documentType || cl?.documentType || "Passport");
    setDocumentSeries(reg?.documentSeries || cl?.documentSeries || "");
    setDocumentNumber(reg?.documentNumber || cl?.documentNumber || "");
    setCarNumber(reg?.carNumber || cl?.carNumber || "");
    setNotes(reg?.notes || "");
    setArrivalEta(reg?.arrivalEta || ARRIVAL_ETA_OPTIONS[0]);

    // Populate accompanying guests (2..N) from saved registration, Servio clients, or booking guest count
    if (reg?.additionalGuests && reg.additionalGuests.length > 0) {
      setAdditionalGuests(
        reg.additionalGuests.map((g) => ({
          clientId: g.clientId ?? null,
          lastName: g.lastName || "",
          firstName: g.firstName || "",
          middleName: g.middleName || "",
          birthDay: g.birthDay || "",
          documentType: g.documentType || (g.isChild ? "BirthCertificate" : "Passport"),
          documentSeries: g.documentSeries || "",
          documentNumber: g.documentNumber || "",
          phone: g.phone || "",
          isChild: Boolean(g.isChild),
        })),
      );
    } else if (b.clients && b.clients.length > 1) {
      setAdditionalGuests(
        b.clients.slice(1).map((c) => ({
          clientId: c.clientId,
          lastName: c.lastName || "",
          firstName: c.firstName || "",
          middleName: c.middleName || "",
          birthDay: c.birthDay || "",
          documentType: c.documentType || "Passport",
          documentSeries: c.documentSeries || "",
          documentNumber: c.documentNumber || "",
          phone: c.phone || "",
          isChild: false,
        })),
      );
    } else {
      const extraAdults = Math.max(0, (b.adults || 1) - 1);
      const extraChildren = Math.max(0, b.children || 0);
      const slots: AdditionalGuestItem[] = [];
      for (let i = 0; i < Math.min(extraAdults, 10); i++) {
        slots.push(createEmptyAdditionalGuest(false));
      }
      for (let i = 0; i < Math.min(extraChildren, 10 - slots.length); i++) {
        slots.push(createEmptyAdditionalGuest(true));
      }
      setAdditionalGuests(slots);
    }

    setAgreedRules(false);
    setAgreedTerms(false);
    setAgreedSafety(false);
    setSignatureDataUrl("");
    setFormError("");
  };

  const openCheckoutForm = () => {
    if (!activeBooking) return;
    setCheckoutTime(activeBooking.registration?.checkoutTime || CHECKOUT_TIME_OPTIONS[1]);
    setCheckoutNotes(activeBooking.registration?.checkoutNotes || "");
    setCheckoutBelongingsOk(false);
    setCheckoutKeysOk(false);
    setCheckoutError("");
    setView("checkout");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const addAdditionalGuest = (isChild = false) => {
    if (additionalGuests.length >= 11) return;
    setAdditionalGuests((prev) => [...prev, createEmptyAdditionalGuest(isChild)]);
  };

  const updateAdditionalGuest = (
    idx: number,
    patch: Partial<AdditionalGuestItem>,
  ) => {
    setAdditionalGuests((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    );
  };

  const removeAdditionalGuest = (idx: number) => {
    setAdditionalGuests((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setNotFound(false);
    setJustSignedMsg("");

    const digits = phoneInput.replace(/\D/g, "");
    if (digits.length < 9) {
      setError("Введіть коректний номер телефону (наприклад, +380 97 123 45 67).");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/lookup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phoneInput.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error || "Не вдалося перевірити бронювання.");
        return;
      }
      setChallengeId(data.challengeId);
      setSmsCode("");
    } catch {
      setError("Помилка з’єднання із сервером. Спробуйте ще раз.");
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setNotFound(false);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId, code: smsCode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error || "Не вдалося перевірити код.");
        return;
      }

      if (data?.org?.name) setOrgName(data.org.name);
      const list: CabinetBooking[] = Array.isArray(data?.bookings) ? data.bookings : [];
      setChallengeId("");
      setSmsCode("");
      if (list.length === 0) {
        setNotFound(true);
        return;
      }

      setSessionToken(data.sessionToken || null);
      setBookings(list);
      setActiveIndex(0);
      setView("cabinet");
    } catch {
      setError("Помилка з’єднання із сервером. Спробуйте ще раз.");
    } finally {
      setLoading(false);
    }
  };

  const openRegistrationForm = () => {
    if (!activeBooking) return;
    populateFormFromBooking(activeBooking);
    setView("form");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleSubmitRegistration = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBooking || !sessionToken) return;
    setFormError("");

    if (!lastName.trim() || !firstName.trim()) {
      setFormError("Заповніть прізвище та ім’я основного гостя.");
      return;
    }
    if (!documentNumber.trim()) {
      setFormError("Вкажіть номер паспорта або документа основного гостя.");
      return;
    }
    for (let i = 0; i < additionalGuests.length; i++) {
      const g = additionalGuests[i];
      const hasAny = g.lastName.trim() || g.firstName.trim() || g.documentNumber.trim();
      if (!hasAny) continue;
      if (!g.lastName.trim() || !g.firstName.trim()) {
        setFormError(`Заповніть прізвище та ім’я для гостя №${i + 2}.`);
        return;
      }
      if (!g.isChild && !g.documentNumber.trim()) {
        setFormError(`Вкажіть номер документа для дорослого гостя №${i + 2}.`);
        return;
      }
    }
    if (!agreedRules || !agreedTerms || !agreedSafety) {
      setFormError("Потрібно підтвердити ознайомлення з усіма трьома пунктами правил.");
      return;
    }
    if (!signatureDataUrl) {
      setFormError("Додайте ваш підпис перед відправкою.");
      return;
    }

    const cleanedExtraGuests = additionalGuests.filter(
      (g) => g.lastName.trim() || g.firstName.trim() || g.documentNumber.trim(),
    );

    setSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/registration`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionToken,
          guestId: activeBooking.guestId,
          lastName: lastName.trim(),
          firstName: firstName.trim(),
          middleName: middleName.trim(),
          phone: regPhone.trim() || phoneInput.trim(),
          email: email.trim(),
          birthDay: birthDay.trim(),
          documentType,
          documentSeries: documentSeries.trim(),
          documentNumber: documentNumber.trim(),
          carNumber: carNumber.trim(),
          notes: notes.trim(),
          arrivalEta,
          additionalGuests: cleanedExtraGuests,
          agreedRules,
          agreedTerms,
          agreedSafety,
          signatureDataUrl,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFormError(data?.error || "Не вдалося завершити онлайн Check-in.");
        setSubmitting(false);
        return;
      }

      const updatedReg: SavedRegistration = {
        ...(activeBooking.registration || {}),
        signedAt: data.signedAt || new Date().toISOString(),
        checkedInOnlineAt: data.checkedInOnlineAt || new Date().toISOString(),
        syncedToServio: Boolean(data.syncedToServio),
        lastName: lastName.trim(),
        firstName: firstName.trim(),
        middleName: middleName.trim(),
        email: email.trim(),
        birthDay: birthDay.trim(),
        documentType,
        documentSeries: documentSeries.trim(),
        documentNumber: documentNumber.trim(),
        carNumber: carNumber.trim(),
        notes: notes.trim(),
        arrivalEta,
        additionalGuests: cleanedExtraGuests,
      };

      setBookings((prev) =>
        prev.map((b, i) => (i === activeIndex ? { ...b, registration: updatedReg } : b)),
      );
      setJustSignedMsg(
        `Онлайн Check-in підтверджено (гостей: ${1 + cleanedExtraGuests.length}). Дані передано адміністратору.`,
      );
      setView("cabinet");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setFormError("Помилка з’єднання. Спробуйте ще раз.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBooking || !sessionToken) return;
    setCheckoutError("");

    if (!checkoutBelongingsOk || !checkoutKeysOk) {
      setCheckoutError("Підтвердіть перевірку речей та порядок здачі ключів.");
      return;
    }

    setCheckoutSubmitting(true);
    try {
      const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/check-out`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionToken,
          guestId: activeBooking.guestId,
          checkoutTime,
          checkoutNotes: checkoutNotes.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setCheckoutError(data?.error || "Не вдалося підтвердити Check-out.");
        setCheckoutSubmitting(false);
        return;
      }

      const prevReg = activeBooking.registration;
      const updatedReg: SavedRegistration = {
        signedAt: prevReg?.signedAt || null,
        syncedToServio: Boolean(data.syncedToServio),
        lastName: prevReg?.lastName || "",
        firstName: prevReg?.firstName || "",
        middleName: prevReg?.middleName || "",
        email: prevReg?.email || "",
        birthDay: prevReg?.birthDay || "",
        documentType: prevReg?.documentType || "Passport",
        documentSeries: prevReg?.documentSeries || "",
        documentNumber: prevReg?.documentNumber || "",
        carNumber: prevReg?.carNumber || "",
        notes: prevReg?.notes || "",
        arrivalEta: prevReg?.arrivalEta || "",
        additionalGuests: prevReg?.additionalGuests || [],
        checkedInOnlineAt: prevReg?.checkedInOnlineAt || null,
        checkoutTime,
        checkoutNotes: checkoutNotes.trim(),
        checkedOutOnlineAt: data.checkedOutOnlineAt || new Date().toISOString(),
      };

      setBookings((prev) =>
        prev.map((b, i) => (i === activeIndex ? { ...b, registration: updatedReg } : b)),
      );
      setJustSignedMsg("Онлайн Check-out підтверджено. Дякуємо за відпочинок у DOGODA Resorts!");
      setView("cabinet");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setCheckoutError("Помилка з’єднання. Спробуйте ще раз.");
    } finally {
      setCheckoutSubmitting(false);
    }
  };

  const resetSession = () => {
    setSessionToken(null);
    setBookings([]);
    setActiveIndex(0);
    setJustSignedMsg("");
    setError("");
    setNotFound(false);
    setChallengeId("");
    setSmsCode("");
    setView("lookup");
  };

  return (
    <div className="min-h-[100dvh] bg-[#F8F7F4] text-[#242925] flex flex-col">
      {/* Header */}
      <header className="sticky top-0 z-30 bg-[#F8F7F4]/95 backdrop-blur-md border-b border-[#E7E4DC]">
        <div className="max-w-lg mx-auto px-5 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {(view === "form" || view === "checkout") && (
              <button
                type="button"
                onClick={() => setView("cabinet")}
                className="w-9 h-9 rounded-full bg-white border border-[#E2DFD7] flex items-center justify-center text-[#242925] shrink-0"
                aria-label="Назад до кабінету"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-[#3D6B4F] font-semibold">
                {orgSlug === "dogoda" ? "DOGODA RESORTS" : orgName}
              </p>
              <h1 className="text-lg font-serif leading-tight truncate">
                {view === "form"
                  ? "Онлайн Check-in"
                  : view === "checkout"
                    ? "Онлайн Check-out"
                    : "Особистий кабінет гостя"}
              </h1>
            </div>
          </div>

          {view !== "lookup" && (
            <button
              type="button"
              onClick={resetSession}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5E6860] hover:text-[#242925] px-3 py-1.5 rounded-full bg-white border border-[#E2DFD7]"
            >
              <LogOut className="w-3.5 h-3.5" /> Вийти
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 w-full max-w-lg mx-auto px-5 py-6 pb-16">
        {/* ─── STEP 1: PHONE LOOKUP ─────────────────────────────────── */}
        {view === "lookup" && (
          <div className="space-y-6">
            <div className="bg-white rounded-3xl p-6 shadow-sm border border-[#E7E4DC] space-y-5">
              <div className="w-12 h-12 rounded-2xl bg-[#3D6B4F]/10 text-[#3D6B4F] flex items-center justify-center">
                <Phone className="w-6 h-6" />
              </div>

              <div className="space-y-1.5">
                <h2 className="text-2xl font-serif text-[#242925]">Знайти ваше бронювання</h2>
                <p className="text-sm text-[#5E6860] leading-relaxed">
                  Введіть номер телефону, на який оформлено бронювання, щоб пройти онлайн Check-in для всіх гостей, переглянути деталі заїзду або оформити Check-out.
                </p>
              </div>

              <form onSubmit={challengeId ? handleVerify : handleLookup} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-[#5E6860] mb-2">
                    Номер телефону
                  </label>
                  <input
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    value={phoneInput}
                    onChange={(e) => {
                      setPhoneInput(e.target.value);
                      setChallengeId("");
                      setNotFound(false);
                    }}
                    placeholder="+380 97 000 00 00"
                    className="w-full h-13 px-4 py-3.5 rounded-2xl bg-[#F8F7F4] border border-[#DCD8CF] text-base text-[#242925] placeholder:text-[#9AA09B] focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30 focus:border-[#3D6B4F]"
                    data-testid="input-cabinet-phone"
                  />
                </div>

                {challengeId && (
                  <div>
                    <label className="block text-xs font-semibold uppercase tracking-wider text-[#5E6860] mb-2">
                      Код із SMS
                    </label>
                    <input
                      autoFocus
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={smsCode}
                      onChange={(e) => setSmsCode(e.target.value.replace(/\D/g, ""))}
                      placeholder="6 цифр"
                      className="w-full px-4 py-3.5 rounded-2xl bg-[#F8F7F4] border border-[#DCD8CF] text-center text-xl tracking-[0.4em] focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30 focus:border-[#3D6B4F]"
                      data-testid="input-cabinet-code"
                    />
                    <p className="text-xs text-[#5E6860] mt-2 leading-relaxed">
                      Якщо на цей номер є бронювання, ми надіслали код. Він діє 10 хвилин. Немає SMS? Зверніться на рецепцію.
                    </p>
                    <button
                      type="button"
                      onClick={() => { setChallengeId(""); setSmsCode(""); setError(""); }}
                      className="text-xs font-medium text-[#3D6B4F] underline mt-2"
                    >
                      Надіслати код ще раз
                    </button>
                  </div>
                )}

                {error && (
                  <div className="flex items-start gap-2.5 p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-sm">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{error}</span>
                  </div>
                )}

                {notFound && (
                  <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-sm space-y-1.5">
                    <p className="font-semibold">Активних бронювань за цим номером не знайдено</p>
                    <p className="text-amber-800/90 leading-relaxed">
                      Перевірте, чи правильно введено номер, або зв’яжіться з рецепцією за телефоном{" "}
                      <a href="tel:+380971204050" className="underline font-medium">
                        +38 097 120 40 50
                      </a>.
                    </p>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || (!!challengeId && smsCode.length !== 6)}
                  className="w-full h-13 py-3.5 rounded-full bg-[#3D6B4F] hover:bg-[#325941] text-white font-medium text-base flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                  data-testid="button-cabinet-lookup"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Зачекайте...
                    </>
                  ) : (
                    challengeId ? "Відкрити кабінет" : "Отримати код"
                  )}
                </button>
              </form>
            </div>

            <div className="bg-white/75 rounded-2xl p-4 border border-[#E7E4DC] text-xs text-[#5E6860] space-y-1.5">
              <div className="flex items-center gap-2 text-[#242925] font-medium">
                <MapPin className="w-3.5 h-3.5 text-[#3D6B4F]" />
                с. Дзвінкове, вул. Березова, 4 · Київська обл.
              </div>
              <p>Заселення з 15:00 · Виїзд до 11:00 · Рецепція: +38 097 120 40 50</p>
            </div>
          </div>
        )}

        {/* ─── STEP 2: BOOKING CABINET ──────────────────────────────── */}
        {view === "cabinet" && activeBooking && (
          <div className="space-y-5">
            {justSignedMsg && (
              <div className="flex items-start gap-3 p-4 rounded-2xl bg-[#3D6B4F]/10 border border-[#3D6B4F]/25 text-[#254933] text-sm">
                <CheckCircle2 className="w-5 h-5 text-[#3D6B4F] shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">{justSignedMsg}</p>
                  <p className="text-xs text-[#3D6B4F] mt-0.5">Чекаємо на вас у DOGODA Resorts.</p>
                </div>
              </div>
            )}

            {bookings.length > 1 && (
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#5E6860]">
                  Знайдено бронювань: {bookings.length}
                </p>
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {bookings.map((b, idx) => (
                    <button
                      key={b.guestId}
                      type="button"
                      onClick={() => setActiveIndex(idx)}
                      className={`shrink-0 px-4 py-2 rounded-full text-xs font-medium border transition-colors ${
                        idx === activeIndex
                          ? "bg-[#3D6B4F] text-white border-[#3D6B4F]"
                          : "bg-white text-[#242925] border-[#E2DFD7]"
                      }`}
                    >
                      {formatUaDate(b.arrivalDateTime)} · {b.categoryName}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Booking summary card */}
            <div className="bg-white rounded-3xl p-6 shadow-sm border border-[#E7E4DC] space-y-5" data-testid="card-booking-summary">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-[#3D6B4F]/12 text-[#3D6B4F]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#3D6B4F]" />
                    {activeBooking.statusLabel}
                  </span>
                  <h2 className="text-2xl font-serif text-[#242925] mt-2.5 leading-snug">
                    {activeBooking.categoryName}
                  </h2>
                  <p className="text-sm text-[#5E6860] mt-0.5">{activeBooking.guestName}</p>
                </div>
                <div className="w-11 h-11 rounded-2xl bg-[#F3F1EB] text-[#3D6B4F] flex items-center justify-center shrink-0">
                  <Home className="w-5 h-5" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="p-3.5 rounded-2xl bg-[#F8F7F4] border border-[#ECE9E1]">
                  <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-[#5E6860] font-semibold">
                    <Calendar className="w-3.5 h-3.5 text-[#3D6B4F]" /> Заїзд
                  </div>
                  <p className="text-sm font-semibold text-[#242925] mt-1">
                    {formatUaDate(activeBooking.arrivalDateTime)}
                  </p>
                  <p className="text-xs text-[#5E6860]">з 15:00</p>
                </div>
                <div className="p-3.5 rounded-2xl bg-[#F8F7F4] border border-[#ECE9E1]">
                  <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-[#5E6860] font-semibold">
                    <Calendar className="w-3.5 h-3.5 text-[#3D6B4F]" /> Виїзд
                  </div>
                  <p className="text-sm font-semibold text-[#242925] mt-1">
                    {formatUaDate(activeBooking.departureDateTime)}
                  </p>
                  <p className="text-xs text-[#5E6860]">до 11:00</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-[#5E6860] pt-1 border-t border-[#EFECE5]">
                <span className="inline-flex items-center gap-1.5">
                  <Users className="w-4 h-4 text-[#3D6B4F]" />
                  Дорослих: <strong className="text-[#242925]">{activeBooking.adults}</strong>
                  {activeBooking.children > 0 && (
                    <> · Дітей: <strong className="text-[#242925]">{activeBooking.children}</strong></>
                  )}
                </span>
                {activeBooking.nightsCount > 0 && (
                  <span>
                    Ночей: <strong className="text-[#242925]">{activeBooking.nightsCount}</strong>
                  </span>
                )}
              </div>
            </div>

            {/* Online Check-in CTA / Status */}
            <div className="bg-white rounded-3xl p-6 shadow-sm border border-[#E7E4DC] space-y-4">
              <div className="flex items-start gap-3.5">
                <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
                  activeBooking.registration?.checkedInOnlineAt
                    ? "bg-[#3D6B4F]/12 text-[#3D6B4F]"
                    : "bg-[#A37346]/12 text-[#A37346]"
                }`}>
                  {activeBooking.registration?.checkedInOnlineAt ? (
                    <ShieldCheck className="w-5 h-5" />
                  ) : (
                    <FileText className="w-5 h-5" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-base font-serif text-[#242925]">
                    Онлайн Check-in
                  </h3>
                  {activeBooking.registration?.checkedInOnlineAt ? (
                    <div className="text-xs text-[#3D6B4F] mt-1 space-y-0.5 font-medium">
                      <p>
                        Підтверджено{" "}
                        {new Date(activeBooking.registration.checkedInOnlineAt).toLocaleString("uk-UA", {
                          day: "numeric",
                          month: "long",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </p>
                      <p className="text-[#5E6860] font-normal">
                        Зареєстровано гостей: {1 + (activeBooking.registration.additionalGuests?.length || 0)}
                        {activeBooking.registration.arrivalEta
                          ? ` · Приїзд: ${activeBooking.registration.arrivalEta}`
                          : ""}
                      </p>
                    </div>
                  ) : (
                    <p className="text-sm text-[#5E6860] mt-1 leading-relaxed">
                      Внесіть дані всіх гостей ({activeBooking.adults + activeBooking.children}), вкажіть час приїзду та підпишіть реєстраційну картку перед заїздом.
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={openRegistrationForm}
                className={`w-full py-3.5 rounded-full font-medium text-sm transition-colors ${
                  activeBooking.registration?.checkedInOnlineAt
                    ? "bg-[#F3F1EB] text-[#242925] hover:bg-[#E9E6DC]"
                    : "bg-[#3D6B4F] text-white hover:bg-[#325941]"
                }`}
                data-testid="button-open-registration"
              >
                {activeBooking.registration?.checkedInOnlineAt
                  ? "Переглянути або додати гостей"
                  : "Пройти онлайн Check-in"}
              </button>
            </div>

            {/* Online Check-out CTA / Status */}
            <div className="bg-white rounded-3xl p-6 shadow-sm border border-[#E7E4DC] space-y-4">
              <div className="flex items-start gap-3.5">
                <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
                  activeBooking.registration?.checkedOutOnlineAt
                    ? "bg-[#3D6B4F]/12 text-[#3D6B4F]"
                    : "bg-[#F3F1EB] text-[#5E6860]"
                }`}>
                  <DoorOpen className="w-5 h-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-base font-serif text-[#242925]">
                    Онлайн Check-out
                  </h3>
                  {activeBooking.registration?.checkedOutOnlineAt ? (
                    <div className="text-xs text-[#3D6B4F] mt-1 space-y-0.5 font-medium">
                      <p>
                        Підтверджено{" "}
                        {new Date(activeBooking.registration.checkedOutOnlineAt).toLocaleString("uk-UA", {
                          day: "numeric",
                          month: "long",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </p>
                      {activeBooking.registration.checkoutTime && (
                        <p className="text-[#5E6860] font-normal">
                          Плановий виїзд: {activeBooking.registration.checkoutTime}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-[#5E6860] mt-1 leading-relaxed">
                      Повідомте рецепцію про час виїзду до 11:00 та здачу котеджу без очікування.
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={openCheckoutForm}
                className={`w-full py-3.5 rounded-full font-medium text-sm transition-colors ${
                  activeBooking.status === 2 && !activeBooking.registration?.checkedOutOnlineAt
                    ? "bg-[#3D6B4F] text-white hover:bg-[#325941]"
                    : "bg-[#F3F1EB] text-[#242925] hover:bg-[#E9E6DC]"
                }`}
                data-testid="button-open-checkout"
              >
                {activeBooking.registration?.checkedOutOnlineAt
                  ? "Оновити час Check-out"
                  : "Оформити онлайн Check-out"}
              </button>
            </div>

            {/* Useful links for DOGODA */}
            <div className="grid grid-cols-2 gap-3">
              <a
                href="/dogoda-guide/"
                className="bg-white rounded-2xl p-4 border border-[#E7E4DC] flex flex-col gap-2 hover:border-[#3D6B4F]/40 transition-colors"
              >
                <Compass className="w-5 h-5 text-[#3D6B4F]" />
                <span className="font-serif text-sm text-[#242925]">Гостьовий гід</span>
                <span className="text-xs text-[#5E6860]">Мапа території та маршрути</span>
              </a>
              <a
                href={`/qr-menu/${orgSlug}`}
                className="bg-white rounded-2xl p-4 border border-[#E7E4DC] flex flex-col gap-2 hover:border-[#3D6B4F]/40 transition-colors"
              >
                <UtensilsCrossed className="w-5 h-5 text-[#A37346]" />
                <span className="font-serif text-sm text-[#242925]">Меню ресторану</span>
                <span className="text-xs text-[#5E6860]">Страви та напої комплексу</span>
              </a>
            </div>
          </div>
        )}

        {/* ─── STEP 3: ONLINE CHECK-IN & MULTI-GUEST FORM ───────────── */}
        {view === "form" && activeBooking && (
          <form onSubmit={handleSubmitRegistration} className="space-y-5">
            {/* Arrival ETA card */}
            <div className="bg-white rounded-3xl p-5 shadow-sm border border-[#E7E4DC] space-y-3.5">
              <div className="pb-3 border-b border-[#EFECE5] text-xs text-[#5E6860] space-y-0.5">
                <p className="font-semibold text-[#242925] text-sm">{activeBooking.categoryName}</p>
                <p>
                  {formatUaDate(activeBooking.arrivalDateTime)} (з 15:00) —{" "}
                  {formatUaDate(activeBooking.departureDateTime)} (до 11:00)
                </p>
              </div>

              <div>
                <label className="flex items-center gap-1.5 text-xs font-medium text-[#5E6860] mb-1.5">
                  <Clock className="w-3.5 h-3.5 text-[#3D6B4F]" /> Орієнтовний час приїзду
                </label>
                <select
                  value={arrivalEta}
                  onChange={(e) => setArrivalEta(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                  data-testid="select-arrival-eta"
                >
                  {ARRIVAL_ETA_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Guest #1 (Primary) */}
            <div className="bg-white rounded-3xl p-5 shadow-sm border border-[#E7E4DC] space-y-4">
              <div className="flex items-center justify-between pb-2.5 border-b border-[#EFECE5]">
                <h3 className="font-serif text-base text-[#242925]">Гість №1 (основний)</h3>
                <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-[#3D6B4F]/10 text-[#3D6B4F]">
                  Власник бронювання
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-[#5E6860] mb-1">Прізвище *</label>
                  <input
                    required
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    placeholder="Кравченко"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Ім’я *</label>
                    <input
                      required
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      placeholder="Марина"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">По батькові</label>
                    <input
                      value={middleName}
                      onChange={(e) => setMiddleName(e.target.value)}
                      placeholder="За бажанням"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#5E6860] mb-1">Тип документа</label>
                  <select
                    value={documentType}
                    onChange={(e) => setDocumentType(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                  >
                    {DOC_TYPES.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Серія</label>
                    <input
                      value={documentSeries}
                      onChange={(e) => setDocumentSeries(e.target.value)}
                      placeholder="АА"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Номер паспорта / ID *</label>
                    <input
                      required
                      value={documentNumber}
                      onChange={(e) => setDocumentNumber(e.target.value)}
                      placeholder="001234567"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Телефон *</label>
                    <input
                      type="tel"
                      required
                      value={regPhone}
                      onChange={(e) => setRegPhone(e.target.value)}
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Дата народження</label>
                    <input
                      type="date"
                      value={birthDay}
                      onChange={(e) => setBirthDay(e.target.value)}
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Ел. пошта</label>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@email.com"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#5E6860] mb-1">Номер авто</label>
                    <input
                      value={carNumber}
                      onChange={(e) => setCarNumber(e.target.value)}
                      placeholder="АА 0000 АА"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#5E6860] mb-1">Побажання до заїзду</label>
                  <textarea
                    rows={2}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Дитяче ліжечко, домашній улюбленець, особливі побажання..."
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm resize-none focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                  />
                </div>
              </div>
            </div>

            {/* Accompanying Guests (2..N) */}
            <div className="space-y-3.5">
              <div className="flex items-center justify-between px-1">
                <div>
                  <h3 className="font-serif text-base text-[#242925]">
                    Супроводжуючі гості ({additionalGuests.length})
                  </h3>
                  <p className="text-xs text-[#5E6860]">
                    Додайте усіх гостей, які проживатимуть у котеджі
                  </p>
                </div>
              </div>

              {additionalGuests.map((guest, idx) => (
                <div
                  key={idx}
                  className="bg-white rounded-3xl p-5 shadow-sm border border-[#E7E4DC] space-y-3.5"
                  data-testid={`card-additional-guest-${idx + 2}`}
                >
                  <div className="flex items-center justify-between pb-2.5 border-b border-[#EFECE5] gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-serif text-base text-[#242925]">Гість №{idx + 2}</span>
                      <label className="inline-flex items-center gap-1.5 text-xs text-[#5E6860] cursor-pointer px-2.5 py-1 rounded-full bg-[#F3F1EB]">
                        <input
                          type="checkbox"
                          checked={guest.isChild}
                          onChange={(e) =>
                            updateAdditionalGuest(idx, {
                              isChild: e.target.checked,
                              documentType: e.target.checked ? "BirthCertificate" : "Passport",
                            })
                          }
                          className="w-3.5 h-3.5 accent-[#3D6B4F]"
                        />
                        Дитина
                      </label>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeAdditionalGuest(idx)}
                      className="inline-flex items-center gap-1 text-xs text-red-600/80 hover:text-red-700 px-2 py-1 rounded-lg hover:bg-red-50"
                      aria-label={`Видалити гостя №${idx + 2}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Видалити
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#5E6860] mb-1">Прізвище *</label>
                      <input
                        value={guest.lastName}
                        onChange={(e) => updateAdditionalGuest(idx, { lastName: e.target.value })}
                        placeholder="Кравченко"
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">Ім’я *</label>
                        <input
                          value={guest.firstName}
                          onChange={(e) => updateAdditionalGuest(idx, { firstName: e.target.value })}
                          placeholder="Олександр"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">По батькові</label>
                        <input
                          value={guest.middleName}
                          onChange={(e) => updateAdditionalGuest(idx, { middleName: e.target.value })}
                          placeholder="За бажанням"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">Дата народження</label>
                        <input
                          type="date"
                          value={guest.birthDay}
                          onChange={(e) => updateAdditionalGuest(idx, { birthDay: e.target.value })}
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">Телефон</label>
                        <input
                          type="tel"
                          value={guest.phone}
                          onChange={(e) => updateAdditionalGuest(idx, { phone: e.target.value })}
                          placeholder="За бажанням"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#5E6860] mb-1">Тип документа</label>
                      <select
                        value={guest.documentType}
                        onChange={(e) => updateAdditionalGuest(idx, { documentType: e.target.value })}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                      >
                        {DOC_TYPES.map((d) => (
                          <option key={d.value} value={d.value}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">Серія</label>
                        <input
                          value={guest.documentSeries}
                          onChange={(e) => updateAdditionalGuest(idx, { documentSeries: e.target.value })}
                          placeholder="АА"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                      <div className="col-span-2">
                        <label className="block text-xs font-medium text-[#5E6860] mb-1">
                          {guest.isChild ? "Номер документа (за наявності)" : "Номер паспорта / ID *"}
                        </label>
                        <input
                          value={guest.documentNumber}
                          onChange={(e) => updateAdditionalGuest(idx, { documentNumber: e.target.value })}
                          placeholder="001234567"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))}

              {additionalGuests.length < 11 && (
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => addAdditionalGuest(false)}
                    className="py-3 px-4 rounded-2xl bg-white border border-dashed border-[#3D6B4F]/50 text-[#3D6B4F] text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-[#3D6B4F]/5 transition-colors"
                    data-testid="button-add-adult-guest"
                  >
                    <UserPlus className="w-4 h-4" /> Додати дорослого
                  </button>
                  <button
                    type="button"
                    onClick={() => addAdditionalGuest(true)}
                    className="py-3 px-4 rounded-2xl bg-white border border-dashed border-[#A37346]/50 text-[#A37346] text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-[#A37346]/5 transition-colors"
                    data-testid="button-add-child-guest"
                  >
                    <UserPlus className="w-4 h-4" /> Додати дитину
                  </button>
                </div>
              )}
            </div>

            {/* DOGODA Rules & Agreements */}
            <div className="bg-white rounded-3xl p-5 shadow-sm border border-[#E7E4DC] space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="font-serif text-base text-[#242925]">Правила проживання DOGODA</h3>
                <button
                  type="button"
                  onClick={() => setShowFullRules((s) => !s)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#3D6B4F]"
                >
                  {showFullRules ? "Згорнути текст" : "Читати повністю"}
                  {showFullRules ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
              </div>

              {showFullRules && (
                <div className="p-3.5 rounded-2xl bg-[#F8F7F4] border border-[#ECE9E1] text-xs text-[#4C544E] space-y-2.5 leading-relaxed max-h-64 overflow-y-auto">
                  <p className="font-semibold text-[#242925]">Зобов’язуюсь:</p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li>дотримуватись «культури тиші»: заборонено вмикати голосно музику та галасувати в котеджах, на терасах і на території у будь-який час доби;</li>
                    <li>своєчасно (до 11:00 у останній день бронювання) звільнити котедж;</li>
                    <li>не курити сигарети, електронні сигарети чи кальян у котеджі (штраф — 100% вартості однієї доби);</li>
                    <li>використовувати повідець та за потреби намордник для великих/агресивних собак на території;</li>
                    <li>спалювати в каміні лише підготовлені дрова, не торкатися гарячих поверхонь (до 300 °C), не залишати дітей і тварин без нагляду та не розміщувати предмети в радіусі 50 см;</li>
                    <li>дбайливо ставитися до майна Комплексу, повідомляти про пошкодження та відшкодувати 100% вартості ремонту чи майна;</li>
                    <li>дотримуватись інших Правил проживання на Dogoda.me.</li>
                  </ul>
                  <p className="font-semibold text-[#242925] pt-1">Погоджуюсь:</p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li>Комплекс не несе відповідальності за речі, залишені без нагляду у котеджах, на території чи в авто;</li>
                    <li>у разі дострокового виселення з причин, що не залежать від Комплексу, оплата за невикористані дні не повертається;</li>
                    <li>приймаю послуги Комплексу згідно з Договором публічної оферти.</li>
                  </ul>
                </div>
              )}

              <div className="space-y-3 text-sm text-[#242925]">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={agreedRules}
                    onChange={(e) => setAgreedRules(e.target.checked)}
                    className="mt-1 w-4 h-4 rounded accent-[#3D6B4F] shrink-0"
                  />
                  <span className="leading-snug">
                    <strong>Зобов’язуюсь</strong> дотримуватись культури тиші, часу виїзду до 11:00, заборони куріння в котеджі (штраф 100% доби), правил безпеки каміну, вигулу тварин і дбайливого ставлення до майна Комплексу.
                  </span>
                </label>

                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={agreedTerms}
                    onChange={(e) => setAgreedTerms(e.target.checked)}
                    className="mt-1 w-4 h-4 rounded accent-[#3D6B4F] shrink-0"
                  />
                  <span className="leading-snug">
                    <strong>Погоджуюсь</strong> з умовами збереження особистих речей, неповернення коштів при достроковому виїзді та умовами Договору публічної оферти Dogoda.me.
                  </span>
                </label>

                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={agreedSafety}
                    onChange={(e) => setAgreedSafety(e.target.checked)}
                    className="mt-1 w-4 h-4 rounded accent-[#3D6B4F] shrink-0"
                  />
                  <span className="leading-snug">
                    <strong>Підтверджую</strong>, що ознайомився/ознайомилась із правилами пожежної безпеки, місцем первинних засобів пожежогасіння та діями під час сигналу «повітряна тривога».
                  </span>
                </label>
              </div>

              <div className="pt-2 border-t border-[#EFECE5]">
                <SignaturePad onChange={setSignatureDataUrl} />
              </div>
            </div>

            {formError && (
              <div className="flex items-start gap-2.5 p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-sm">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{formError}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-4 rounded-full bg-[#3D6B4F] hover:bg-[#325941] text-white font-medium text-base flex items-center justify-center gap-2 transition-colors disabled:opacity-50 shadow-sm"
              data-testid="button-submit-registration"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" /> Підтверджуємо Check-in...
                </>
              ) : (
                "Підписати та підтвердити Check-in"
              )}
            </button>
          </form>
        )}

        {/* ─── STEP 4: ONLINE CHECK-OUT ─────────────────────────────── */}
        {view === "checkout" && activeBooking && (
          <form onSubmit={handleSubmitCheckout} className="space-y-5">
            <div className="bg-white rounded-3xl p-5 shadow-sm border border-[#E7E4DC] space-y-4">
              <div className="pb-3 border-b border-[#EFECE5] text-xs text-[#5E6860] space-y-0.5">
                <p className="font-semibold text-[#242925] text-sm">{activeBooking.categoryName}</p>
                <p>
                  Дата виїзду: <strong className="text-[#242925]">{formatUaDate(activeBooking.departureDateTime)}</strong> (стандартно до 11:00)
                </p>
              </div>

              <div className="space-y-2">
                <label className="flex items-center gap-1.5 text-xs font-medium text-[#5E6860]">
                  <Clock className="w-3.5 h-3.5 text-[#3D6B4F]" /> Плановий час виїзду
                </label>
                <div className="space-y-2">
                  {CHECKOUT_TIME_OPTIONS.map((opt) => (
                    <label
                      key={opt}
                      className={`flex items-center gap-3 p-3.5 rounded-2xl border cursor-pointer transition-colors ${
                        checkoutTime === opt
                          ? "bg-[#3D6B4F]/8 border-[#3D6B4F] text-[#242925]"
                          : "bg-[#F8F7F4] border-[#E2DFD7] text-[#4C544E]"
                      }`}
                    >
                      <input
                        type="radio"
                        name="checkoutTime"
                        value={opt}
                        checked={checkoutTime === opt}
                        onChange={() => setCheckoutTime(opt)}
                        className="w-4 h-4 accent-[#3D6B4F]"
                      />
                      <span className="text-sm font-medium">{opt}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-3 pt-2 border-t border-[#EFECE5] text-sm text-[#242925]">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checkoutBelongingsOk}
                    onChange={(e) => setCheckoutBelongingsOk(e.target.checked)}
                    className="mt-1 w-4 h-4 rounded accent-[#3D6B4F] shrink-0"
                  />
                  <span className="leading-snug">
                    Усі особисті речі перевірено та зібрано, прилади вимкнено.
                  </span>
                </label>

                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checkoutKeysOk}
                    onChange={(e) => setCheckoutKeysOk(e.target.checked)}
                    className="mt-1 w-4 h-4 rounded accent-[#3D6B4F] shrink-0"
                  />
                  <span className="leading-snug">
                    Ключі передаємо адміністратору на рецепції або залишаємо за домовленістю.
                  </span>
                </label>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#5E6860] mb-1">
                  Коментар або враження від відпочинку (за бажанням)
                </label>
                <textarea
                  rows={3}
                  value={checkoutNotes}
                  onChange={(e) => setCheckoutNotes(e.target.value)}
                  placeholder="Поділіться враженнями або повідомте рецепції додаткові деталі виїзду..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#F8F7F4] border border-[#DCD8CF] text-sm resize-none focus:outline-none focus:ring-2 focus:ring-[#3D6B4F]/30"
                />
              </div>
            </div>

            {checkoutError && (
              <div className="flex items-start gap-2.5 p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-sm">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{checkoutError}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={checkoutSubmitting}
              className="w-full py-4 rounded-full bg-[#3D6B4F] hover:bg-[#325941] text-white font-medium text-base flex items-center justify-center gap-2 transition-colors disabled:opacity-50 shadow-sm"
              data-testid="button-submit-checkout"
            >
              {checkoutSubmitting ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" /> Надсилаємо Check-out...
                </>
              ) : (
                "Підтвердити онлайн Check-out"
              )}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
