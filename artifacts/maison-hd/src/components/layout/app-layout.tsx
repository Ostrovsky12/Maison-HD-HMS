import { useLocation } from "wouter";
import { isPathAllowedForRole } from "@/lib/field-roles";
import { createPortal } from "react-dom";
import { MaisonLogo } from "@/components/MaisonLogo";
import {
  LayoutDashboard, CalendarDays, KeyRound, Users, BarChart3, Settings,
  LogOut, Grid3X3, Bell, CheckCheck, X, FileText, TrendingUp,
  Plug, Crown, CreditCard, ArrowRightLeft, MessageSquare, Waves,
  PartyPopper, UtensilsCrossed, Zap, Bot, Building2, Globe,
  Monitor, Brain, Heart, Wallet, Wrench, Gauge, ChefHat, Bike, BedDouble, Truck,
  Activity, Layers, ClipboardList, Target, Landmark, Tag, Star,
  ChevronRight, Menu, Sparkles, Search, Wine, Moon, Package, QrCode, Coins, BellOff,
  Smartphone, Leaf, Phone, Hammer, Warehouse, Printer, CalendarRange,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  useLogout, useGetMe, useGetMyOrganization, useListNotifications,
  useMarkAllNotificationsRead, useMarkNotificationRead,
} from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { ReactNode, useState, useRef, useEffect, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { uk } from "date-fns/locale";
import { CommandPalette, useCommandPalette } from "@/components/command-palette";
import { useTelephony } from "@/contexts/telephony-context";
import type { GuestPortalMessageEvent } from "@/contexts/telephony-context";
import {
  isNotificationSoundEnabled,
  NOTIFICATION_SOUND_CHANGE_EVENT,
  playNotificationChime,
  setNotificationSoundEnabled,
  unlockNotificationSound,
} from "@/lib/notification-sound";

// ── NAV STRUCTURE ─────────────────────────────────────────────────────────────
type NavItem = { name: string; path: string; icon: any; roles?: string[] | null; badge?: string; moduleKey?: string };
type NavSection = { label: string; items: NavItem[] };

const NAV: NavSection[] = [
  {
    label: "Cockpit",
    items: [
      { name: "Головна",        path: "/dashboard",  icon: LayoutDashboard, roles: null },
      { name: "Staff Console",  path: "/console",    icon: Activity,        roles: null },
      { name: "Command Center", path: "/hq",         icon: Zap,             roles: ["super_admin", "owner", "manager"], moduleKey: "hq" },
    ],
  },
  {
    label: "Резервації",
    items: [
      { name: "Бронювання",  path: "/bookings",    icon: CalendarDays, roles: null, moduleKey: "pms" },
      { name: "Шахматка",    path: "/chess",        icon: Grid3X3,      roles: null, moduleKey: "pms" },
      { name: "Тарифи",           path: "/rates",            icon: Tag,           roles: ["super_admin","owner","manager","reception"], moduleKey: "pms" },
      { name: "Ціновий календар", path: "/pricing-calendar", icon: CalendarRange, roles: ["super_admin","owner","manager"], moduleKey: "pms" },
      { name: "Номери",      path: "/units",        icon: KeyRound,     roles: null, moduleKey: "pms" },
      { name: "Гості",       path: "/guests",       icon: Users,        roles: null },
      { name: "Онлайн-бронювання", path: "/booking-studio", icon: Globe,        roles: ["super_admin","owner","manager"], moduleKey: "booking_engine" },
    ],
  },
  {
    label: "Операції",
    items: [
      { name: "Прибирання",     path: "/housekeeping", icon: Sparkles, roles: null, moduleKey: "pms" },
      { name: "Тех. служба",    path: "/maintenance",  icon: Wrench,   roles: null, moduleKey: "maintenance" },
      { name: "Вигляд техніка", path: "/tech",         icon: Hammer,   roles: null, moduleKey: "maintenance" },
      { name: "Лічильники",     path: "/meters",       icon: Gauge,    roles: null },
      { name: "Мої завдання",   path: "/my-tasks",     icon: Sparkles, roles: ["housekeeping", "manager", "owner", "super_admin"], moduleKey: "pms" },
      { name: "Активності",     path: "/activities",   icon: Bike,     roles: null },
      { name: "Проживання",     path: "/accommodation",icon: BedDouble,roles: null, moduleKey: "pms" },
      { name: "Внутрішні операції", path: "/operations",   icon: Layers,       roles: null },
      { name: "Розклад персоналу", path: "/staff-schedule", icon: CalendarDays, roles: ["super_admin","owner","manager"] },
    ],
  },
  {
    label: "Дохід",
    items: [
      { name: "Revenue Mgmt",      path: "/revenue",           icon: TrendingUp, roles: ["super_admin", "owner", "manager"], moduleKey: "revenue" },
      { name: "Rate Intelligence", path: "/rate-intelligence",  icon: Activity,   roles: ["super_admin", "owner", "manager"], moduleKey: "revenue" },
      { name: "OTA Канали",    path: "/ota",     icon: Globe,      roles: ["super_admin", "owner", "manager"], moduleKey: "ota" },
      { name: "Оренда",        path: "/rentals", icon: Building2,  roles: ["super_admin", "owner", "manager"], moduleKey: "rentals" },
    ],
  },
  {
    label: "Гостьовий досвід",
    items: [
      { name: "Inbox",           path: "/inbox",            icon: MessageSquare, roles: null, moduleKey: "inbox" },
      { name: "Guest Experience",path: "/guest-experience", icon: Heart,         roles: ["super_admin", "owner", "manager", "reception"], moduleKey: "guest_portal" },
      { name: "Digital Key",     path: "/digital-keys",     icon: Smartphone,    roles: null },
      { name: "Telephony AI",    path: "/telephony",        icon: Phone,         roles: null },
      { name: "Hotel TV",        path: "/hotel-tv",         icon: Monitor,       roles: ["super_admin", "owner", "manager"], moduleKey: "hotel_tv" },
    ],
  },
  {
    label: "Гостинність",
    items: [
      { name: "SPA & Wellness",  path: "/spa",    icon: Waves,    roles: null, moduleKey: "spa" },
      { name: "Events & Банкети",path: "/events", icon: PartyPopper, roles: null, moduleKey: "events" },
    ],
  },
  {
    label: "F&B — Операції",
    items: [
      { name: "Операційний центр F&B", path: "/fb",        icon: UtensilsCrossed, roles: null,                                   moduleKey: "fb" },
      { name: "Каса / Замовлення",path: "/fb/cashier",   icon: Coins,           roles: null,                                   moduleKey: "fb" },
      { name: "Станція офіціанта",path: "/waiter",       icon: ClipboardList,   roles: null,                                   moduleKey: "fb_waiter" },
      { name: "F&B Каса (POS)",   path: "/fb-pos",       icon: Coins,           roles: null,                                   moduleKey: "fb_pos" },
      { name: "Доставка",         path: "/delivery",     icon: Truck,           roles: null,                                   moduleKey: "fb_pos" },
      { name: "QR-замовлення",    path: "/qr-ordering",  icon: QrCode,          roles: null,                                   moduleKey: "fb_qr" },
      { name: "Мінібар",          path: "/minibar",      icon: Wine,            roles: null,                                   moduleKey: "fb,pms" },
    ],
  },
  {
    label: "F&B — Управління",
    items: [
      { name: "Меню",             path: "/fb/menu",       icon: ChefHat,         roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Торгові точки",    path: "/fb/outlets",    icon: Building2,       roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Склади",           path: "/fb/warehouses", icon: Warehouse,       roles: ["super_admin","owner","manager"],      moduleKey: "fb_warehouse" },
      { name: "Списання",         path: "/fb/writeoffs",  icon: FileText,        roles: ["super_admin","owner","manager"],      moduleKey: "fb_warehouse" },
      { name: "Переміщення",      path: "/fb/transfers",  icon: ArrowRightLeft,  roles: ["super_admin","owner","manager"],      moduleKey: "fb_warehouse" },
      { name: "Персонал F&B",     path: "/fb/staff",      icon: Users,           roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Зміни",            path: "/fb/shifts",     icon: CalendarDays,    roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Каси (реєстри)",   path: "/fb/registers",  icon: Printer,         roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Пакування",        path: "/fb/packaging",  icon: Package,         roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
      { name: "Стоп-лист",        path: "/fb/stop-list",  icon: Tag,             roles: ["super_admin","owner","manager"],      moduleKey: "fb" },
    ],
  },
  {
    label: "F&B — Аналітика",
    items: [
      { name: "Звіти F&B",        path: "/fb/reports",          icon: BarChart3,  roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "Продажі",          path: "/fb/report/sales",     icon: TrendingUp, roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "Звіт: Замовлення", path: "/fb/report/orders",    icon: FileText,   roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "Продукти",         path: "/fb/report/products",  icon: Target,     roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "ABC-аналіз",       path: "/fb/report/abc",       icon: Activity,   roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "AI Аналітика F&B", path: "/fb/report/ai",        icon: Brain,      roles: ["super_admin","owner","manager"],    moduleKey: "fb" },
      { name: "Костинг",          path: "/fb-costing",          icon: ChefHat,    roles: null,                                 moduleKey: "fb_analytics" },
    ],
  },
  {
    label: "F&B — Маркетинг",
    items: [
      { name: "Клієнти",          path: "/fb/clients",       icon: Users,     roles: ["super_admin","owner","manager"],        moduleKey: "fb" },
      { name: "Групи клієнтів",   path: "/fb/client-groups", icon: Users,     roles: ["super_admin","owner","manager"],        moduleKey: "fb" },
      { name: "Лояльність F&B",   path: "/fb/loyalty",       icon: Star,      roles: ["super_admin","owner","manager"],        moduleKey: "fb" },
      { name: "Акції",            path: "/fb/promotions",    icon: Sparkles,  roles: ["super_admin","owner","manager"],        moduleKey: "fb" },
      { name: "Виключення",       path: "/fb/exceptions",    icon: Tag,       roles: ["super_admin","owner","manager"],        moduleKey: "fb" },
      { name: "F&B CRM",          path: "/fb-customers",     icon: Users,     roles: null,                                     moduleKey: "fb_pos" },
    ],
  },
  {
    label: "F&B — Налаштування",
    items: [
      { name: "Конфігурація",     path: "/fb/config",             icon: Settings,      roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Загальні",         path: "/fb/config/general",     icon: Settings,      roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Налаштування замовлень", path: "/fb/config/orders", icon: FileText,   roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Доставка",         path: "/fb/config/delivery",    icon: Truck,         roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Столики",          path: "/fb/config/tables",      icon: Grid3X3,       roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Безпека",          path: "/fb/config/security",    icon: KeyRound,      roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Чеки",             path: "/fb/config/receipt",     icon: Printer,       roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Податки",          path: "/fb/config/taxes",       icon: Landmark,      roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "ПРРО",             path: "/fb/prro",               icon: Printer,       roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "QR-коди",          path: "/fb/qr",                 icon: QrCode,        roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Юр. особи F&B",   path: "/fb/legal-entities",     icon: Building2,     roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "POS Налаштування", path: "/pos-settings",          icon: Printer,       roles: ["super_admin","owner","manager"] },
      { name: "Додатки F&B",      path: "/fb/apps",               icon: Plug,          roles: ["super_admin","owner","manager"], moduleKey: "fb" },
      { name: "Інтеграції F&B",   path: "/fb/integrations",       icon: Plug,          roles: ["super_admin","owner","manager"], moduleKey: "fb" },
    ],
  },
  {
    label: "AI & Автоматизація",
    items: [
      { name: "AI Hub",       path: "/ai-hub",     icon: Brain,   roles: ["super_admin", "owner", "manager"], moduleKey: "ai_hub" },
      { name: "Автоматизація",path: "/automation", icon: Bot,     roles: ["super_admin", "owner", "manager"], moduleKey: "automation" },
      { name: "Пакети",       path: "/packages",   icon: Package, roles: ["super_admin", "owner", "manager"] },
      { name: "Лояльність гостей", path: "/loyalty", icon: Coins,   roles: ["super_admin", "owner", "manager"] },
      { name: "Upsell Engine",path: "/upsell",     icon: Zap,     roles: ["super_admin", "owner", "manager"], moduleKey: "upsell" },
    ],
  },
  {
    label: "Фінанси",
    items: [
      { name: "Фінанси",           path: "/finance",           icon: Wallet,          roles: ["super_admin", "owner", "manager", "reception"] },
      { name: "Рахунки",           path: "/invoices",          icon: FileText,        roles: null },
      { name: "Бухгалтерія",       path: "/accounting",        icon: Landmark,        roles: ["super_admin", "owner", "manager"], moduleKey: "accounting" },
      { name: "Облік ПРРО",        path: "/accounting/prro",   icon: Printer,         roles: ["super_admin", "owner", "admin", "manager", "accountant"], moduleKey: "accounting" },
      { name: "Нічний аудит",      path: "/night-audit",       icon: Moon,            roles: ["super_admin", "owner", "manager"], moduleKey: "night_audit" },
      { name: "Продажі & CRM",     path: "/sales",             icon: Target,          roles: ["super_admin", "owner", "manager", "reception"], moduleKey: "sales" },
      { name: "Migration Center",  path: "/migration-center",  icon: ArrowRightLeft,  roles: ["super_admin", "owner", "manager"], badge: "NEW" },
    ],
  },
  {
    label: "Аналітика",
    items: [
      { name: "Аналітика", path: "/analytics", icon: BarChart3, roles: ["super_admin", "owner", "manager"], moduleKey: "analytics" },
      { name: "Звіти",     path: "/reports",   icon: FileText,  roles: null },
    ],
  },
  {
    label: "Sustainability",
    items: [
      { name: "ESG & Екологія", path: "/sustainability", icon: Leaf, roles: ["super_admin", "owner", "manager"] },
    ],
  },
  {
    label: "Платформа",
    items: [
      { name: "Інтеграції",    path: "/integrations",  icon: Plug,          roles: ["super_admin", "owner", "manager"] },
      { name: "Підписка",      path: "/subscription",  icon: CreditCard,    roles: ["owner", "super_admin"] },
      { name: "Міграція (Servio)", path: "/migration", icon: ArrowRightLeft,roles: ["super_admin", "owner", "manager"] },
      { name: "Презентація",   path: "/pitch",         icon: Sparkles,      roles: ["super_admin", "owner", "manager"] },
    ],
  },
  {
    label: "⚙ Адміністрація",
    items: [
      { name: "Панель адміна", path: "/admin",         icon: Crown,         roles: ["super_admin"] },
      { name: "Demo Заявки",   path: "/demo-requests", icon: ClipboardList, roles: ["super_admin"] },
      { name: "Тарифи SaaS",   path: "/pricing",       icon: Tag,           roles: ["super_admin"] },
    ],
  },
];

// ── NOTIFICATION BELL ─────────────────────────────────────────────────────────
const NOTIF_COLORS: Record<string, string> = {
  booking_created: "bg-blue-100 text-blue-700",
  checkin:  "bg-emerald-100 text-emerald-700",
  checkout: "bg-amber-100 text-amber-700",
  cancellation: "bg-red-100 text-red-700",
  alert: "bg-orange-100 text-orange-700",
  housekeeping: "bg-violet-100 text-violet-700",
  maintenance: "bg-sky-100 text-sky-700",
  report: "bg-gray-100 text-gray-700",
};
const NOTIF_LABELS: Record<string, string> = {
  booking_created: "Бронювання", checkin: "Заїзд", checkout: "Виїзд",
  cancellation: "Скасування", alert: "Увага", housekeeping: "Прибирання", report: "Звіт",
  maintenance: "Техслужба",
};

const NOTIF_NAV: Record<string, string> = {
  booking_created: "/bookings", checkin: "/bookings", checkout: "/bookings",
  cancellation: "/bookings", alert: "/bookings", housekeeping: "/housekeeping", report: "/analytics",
  maintenance: "/maintenance",
  guest_message: "/bookings",
};

// ── Auth helper for raw fetch calls inside layout ──────────────────────────
const layoutApiBase = (() => {
  const base = (import.meta as any).env?.BASE_URL?.replace(/\/$/, "") ?? "";
  return base.replace("/maison-hd", "") + "/api";
})();
const layoutTok   = () => localStorage.getItem("hms_token");
const layoutFetch = (path: string) =>
  fetch(layoutApiBase + path, { headers: { Authorization: `Bearer ${layoutTok()}` } });

// Decode orgId / role from the stored JWT without an extra HTTP round-trip.
// The payload is not sensitive here — we only use it for client-side filtering.
const layoutOrgId = (): number | null => {
  try { return JSON.parse(atob(layoutTok()!.split(".")[1]))?.organizationId ?? null; }
  catch { return null; }
};
const layoutRole = (): string | null => {
  try { return JSON.parse(atob(layoutTok()!.split(".")[1]))?.role ?? null; }
  catch { return null; }
};

function NotificationBell() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [, navigate] = useLocation();
  const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
  const { data, refetch } = useListNotifications({ limit: 30 });
  const markAll = useMarkAllNotificationsRead();
  const markOne = useMarkNotificationRead();
  const { onGuestPortalMessage } = useTelephony();
  const notifications = data?.notifications || [];
  const unread = data?.unreadCount || 0;
  const [soundEnabled, setSoundEnabled] = useState(isNotificationSoundEnabled);

  // Keep the global toggle usable from every page and unlock the shared audio
  // context during a normal user gesture before a websocket event needs it.
  useEffect(() => {
    const syncSoundPreference = () => setSoundEnabled(isNotificationSoundEnabled());
    const unlock = () => unlockNotificationSound();
    window.addEventListener(NOTIFICATION_SOUND_CHANGE_EVENT, syncSoundPreference);
    window.addEventListener("storage", syncSoundPreference);
    document.addEventListener("click", unlock);
    document.addEventListener("touchstart", unlock);
    document.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener(NOTIFICATION_SOUND_CHANGE_EVENT, syncSoundPreference);
      window.removeEventListener("storage", syncSoundPreference);
      document.removeEventListener("click", unlock);
      document.removeEventListener("touchstart", unlock);
      document.removeEventListener("keydown", unlock);
    };
  }, []);

  // ── Toast state ────────────────────────────────────────────────────────────
  // kind: "notif" (standard bell) | "guest" (guest portal message)
  type Toast = {
    id: string | number;
    title: string;
    message: string;
    type: string;
    kind: "notif" | "guest";
    bookingId?: number | null;
  };
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismissToast = (id: string | number) => setToasts(prev => prev.filter(t => t.id !== id));
  const addToast = (t: Toast, ttl = 7000) => {
    setToasts(prev => {
      if (prev.some(x => x.id === t.id)) return prev;   // deduplicate
      return [...prev, t];
    });
    setTimeout(() => dismissToast(t.id), ttl);
  };

  // ── Standard notifications (bell icon) ─────────────────────────────────
  const getSeenIds = (): Set<number> =>
    new Set(JSON.parse(sessionStorage.getItem("mhd_notif_seen") || "[]") as number[]);
  const markSeen = (ids: number[]) => {
    const prev = getSeenIds();
    ids.forEach(id => prev.add(id));
    sessionStorage.setItem("mhd_notif_seen", JSON.stringify([...prev]));
  };

  // Auto-poll every 15 seconds
  useEffect(() => {
    const interval = setInterval(() => refetch(), 15000);
    return () => clearInterval(interval);
  }, [refetch]);

  // Show toasts for unseen notifications
  useEffect(() => {
    if (!notifications.length) return;
    const seen = getSeenIds();
    const fresh = notifications.filter((n: any) => !seen.has(n.id));
    if (!fresh.length) return;
    markSeen(fresh.map((n: any) => n.id));
    fresh.slice(0, 3).forEach((n: any) => {
      addToast({ id: n.id, title: n.title, message: n.message, type: n.type, kind: "notif", bookingId: n.bookingId });
    });
  }, [notifications]);

  // ── Guest portal message polling ────────────────────────────────────────
  const getSeenMsgIds = (): Set<number> =>
    new Set(JSON.parse(sessionStorage.getItem("mhd_portal_seen") || "[]") as number[]);
  const markMsgSeen = (ids: number[]) => {
    const prev = getSeenMsgIds();
    ids.forEach(id => prev.add(id));
    sessionStorage.setItem("mhd_portal_seen", JSON.stringify([...prev]));
  };

  useEffect(() => {
    if (!layoutTok()) return;   // not logged in

    const poll = async () => {
      try {
        const r = await layoutFetch("/guest/portal-unread");
        if (!r.ok) return;
        const msgs: any[] = await r.json();
        if (!Array.isArray(msgs) || !msgs.length) return;

        const seen = getSeenMsgIds();
        const fresh = msgs.filter(m => !seen.has(Number(m.message_id)));
        if (!fresh.length) return;
        markMsgSeen(fresh.map(m => Number(m.message_id)));

        fresh.slice(0, 3).forEach(m => {
          const preview = (m.message || "").slice(0, 120);
          const guestName = m.guest_name || "Гість";
          const unit = m.unit_name ? ` · ${m.unit_name}` : "";
          addToast({
            id: `gm_${m.message_id}`,
            title: `${guestName}${unit}`,
            message: preview,
            type: "guest_message",
            kind: "guest",
            bookingId: Number(m.booking_id) || null,
          }, 10000);
        });
      } catch { /* ignore network errors */ }
    };

    poll(); // immediate on mount
    const iv = setInterval(poll, 15000);
    return () => clearInterval(iv);
  }, []);

  // ── Instant WebSocket push from server when a guest sends a message ─────────
  // This fires immediately (no polling delay) and falls back to the 15 s poll above.
  useEffect(() => {
    return onGuestPortalMessage((evt: GuestPortalMessageEvent) => {
      // Multi-tenant guard: only show for our org (super-admin sees all)
      const myOrgId = layoutOrgId();
      const isSuperAdmin = layoutRole() === "super_admin";
      if (!isSuperAdmin && myOrgId !== evt.orgId) return;

       if (soundEnabled) playNotificationChime("message");

      const unit = evt.unitName ? ` · ${evt.unitName}` : "";
      addToast({
        id: `gm_ws_${evt.messageId ?? `${evt.bookingId}_${Date.now()}`}`,
        title: `${evt.guestName}${unit}`,
        message: evt.message.slice(0, 120),
        type: "guest_message",
        kind: "guest",
        bookingId: evt.bookingId,
      }, 12000);

      // Pre-seed sessionStorage so the backup poll skips this message
      if (evt.messageId) markMsgSeen([Number(evt.messageId)]);
    });
  }, [onGuestPortalMessage, soundEnabled]);

  const goToNotif = (type: string, bookingId?: number | null) => {
    const base = NOTIF_NAV[type] || "/dashboard";
    const path = (type === "guest_message" && bookingId)
      ? `${base}?openBooking=${bookingId}`
      : base;
    navigate(`~${BASE}${path}`);
    setOpen(false);
  };

  // Close dropdown on outside click
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    if (open) document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <>
      <button
        type="button"
        onClick={() => {
          const next = !soundEnabled;
          setNotificationSoundEnabled(next);
          setSoundEnabled(next);
          if (next) playNotificationChime("message");
        }}
        className="relative w-9 h-9 rounded-xl flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        title={soundEnabled ? "Звук увімкнено (натисніть, щоб вимкнути)" : "Звук вимкнено (натисніть, щоб увімкнути)"}
        aria-label={soundEnabled ? "Вимкнути звук сповіщень" : "Увімкнути звук сповіщень"}
        aria-pressed={soundEnabled}
      >
        {soundEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
      </button>
      {/* Bell dropdown */}
      <div ref={ref} className="relative">
        <button
          onClick={() => setOpen(!open)}
          className="relative w-9 h-9 rounded-xl flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        >
          <Bell className="w-4 h-4" />
          {unread > 0 && (
            <span className="absolute -top-0.5 -right-0.5 h-4 w-4 rounded-full bg-red-500 text-white text-[10px] flex items-center justify-center font-bold">
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>

        {open && (
          <div className="absolute right-0 top-11 w-80 bg-white border border-gray-200 rounded-2xl shadow-xl z-50 overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
              <div>
                <span className="font-semibold text-sm text-gray-800">Сповіщення</span>
                <p className="text-[10px] text-gray-400 mt-0.5">Поточна зміна</p>
              </div>
              <div className="flex gap-1">
                {unread > 0 && (
                  <button onClick={() => markAll.mutate(undefined, { onSuccess: () => refetch() })}
                    className="text-xs text-indigo-600 hover:text-indigo-800 font-medium px-2 py-1 rounded-lg hover:bg-indigo-50 flex items-center gap-1">
                    <CheckCheck className="w-3 h-3" /> Всі
                  </button>
                )}
                <button onClick={() => setOpen(false)} className="w-7 h-7 rounded-lg flex items-center justify-center text-gray-400 hover:bg-gray-100">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="max-h-96 overflow-y-auto divide-y divide-gray-50">
              {notifications.length === 0 ? (
                <div className="py-10 text-center">
                  <Bell className="w-8 h-8 text-gray-200 mx-auto mb-2" />
                  <p className="text-sm text-gray-400">Немає сповіщень за зміну</p>
                </div>
              ) : (notifications as any[]).map((n) => (
                <div key={n.id}
                  className={`px-4 py-3 cursor-pointer hover:bg-gray-50/80 transition-colors ${!n.isRead ? "bg-indigo-50/40" : ""}`}
                  onClick={() => {
                    if (!n.isRead) markOne.mutate({ notificationId: n.id }, { onSuccess: () => refetch() });
                    goToNotif(n.type);
                  }}
                >
                  <div className="flex items-start gap-2.5">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${NOTIF_COLORS[n.type] || "bg-gray-100 text-gray-700"}`}>
                          {NOTIF_LABELS[n.type] || n.type}
                        </span>
                        {!n.isRead && <span className="h-1.5 w-1.5 rounded-full bg-indigo-500 shrink-0" />}
                      </div>
                      <p className="text-sm font-medium leading-tight text-gray-800">{n.title}</p>
                      <p className="text-xs text-gray-500 mt-0.5 leading-snug">{n.message}</p>
                      <p className="text-[10px] text-gray-400 mt-1">
                        {formatDistanceToNow(new Date(n.createdAt), { addSuffix: true, locale: uk })}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Toast overlay — macOS style, bottom-right corner */}
      {createPortal(
        <div className="fixed bottom-5 right-5 z-[9999] flex flex-col items-end gap-2.5 pointer-events-none">
          {toasts.map(t => {
            const isGuest = t.kind === "guest";
            return (
              <div key={t.id}
                className={`pointer-events-auto w-80 bg-white/97 backdrop-blur-xl rounded-2xl shadow-2xl overflow-hidden notif-toast-in ${isGuest ? "border border-emerald-200/80" : "border border-gray-200/60"}`}
              >
                <div
                  className="flex items-start gap-3 p-4 cursor-pointer hover:bg-gray-50/60 transition-colors"
                  onClick={() => { goToNotif(t.type, t.bookingId); dismissToast(t.id); }}
                >
                  {/* Icon */}
                  <div className={`shrink-0 w-9 h-9 rounded-xl flex items-center justify-center mt-0.5 ${isGuest ? "bg-emerald-50" : "bg-indigo-100"}`}>
                    {isGuest
                      ? <MessageSquare className="w-4 h-4 text-emerald-600" />
                      : <Bell className="w-4 h-4 text-indigo-600" />}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between mb-1">
                      {isGuest ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-emerald-50 text-emerald-700">
                          💬 Гість написав
                        </span>
                      ) : (
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${NOTIF_COLORS[t.type] || "bg-gray-100 text-gray-700"}`}>
                          {NOTIF_LABELS[t.type] || t.type}
                        </span>
                      )}
                      <button
                        onClick={e => { e.stopPropagation(); dismissToast(t.id); }}
                        className="text-gray-300 hover:text-gray-500 transition-colors ml-1"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className={`text-sm font-semibold leading-tight ${isGuest ? "text-emerald-900" : "text-gray-900"}`}>
                      {t.title}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5 leading-snug line-clamp-2">{t.message}</p>
                    {isGuest && (
                      <p className="text-[10px] text-emerald-600 mt-1.5 font-medium">
                        Натисніть, щоб відкрити бронювання →
                      </p>
                    )}
                  </div>
                </div>
                <div className={`h-0.5 bg-gradient-to-r ${isGuest ? "from-emerald-400 to-teal-400" : "from-indigo-500 to-violet-500"} notif-progress`} />
              </div>
            );
          })}
        </div>,
        document.body
      )}
    </>
  );
}

// ── MAIN LAYOUT ───────────────────────────────────────────────────────────────
export function AppLayout({ children }: { children: ReactNode }) {
  const [location, navigate] = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const { data: user } = useGetMe();
  const logout = useLogout();
  const { toast } = useToast();
  const qc = useQueryClient();
  const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
  const { open: cmdOpen, setOpen: setCmdOpen } = useCommandPalette();

  const handleLogout = useCallback(() => {
    logout.mutate(undefined, {
      onSuccess: () => {
        localStorage.removeItem("hms_token");
        qc.clear();
        navigate(`~${BASE}/login`);
      },
      onError: () => toast({ title: "Помилка виходу", variant: "destructive" }),
    });
  }, [logout, qc, navigate, BASE, toast]);

  const goTo = (path: string) => {
    navigate(`~${BASE}${path}`);
    setMobileOpen(false);
  };

  const isActive = (path: string) => {
    if (path === "/dashboard") return location === "/dashboard" || location === "/";
    return location.startsWith(path);
  };

  const isSuperAdmin = user?.role === "super_admin";
  const userRole = user?.role || "";

  // Fetch org modules — only for non-super_admin (super_admin sees everything)
  const { data: orgData } = useGetMyOrganization();
  // The API computes the effective module list (plan + add-ons − disabled,
  // api-server/src/lib/entitlements.ts) and returns it as `modules`.
  // The sidebar only displays it. Without the field (older API) → no restriction.
  const serverModules: unknown = (orgData as any)?.modules;
  const isModuleEnabled = (moduleKey?: string): boolean => {
    if (!moduleKey) return true;                         // no gate → always visible
    if (isSuperAdmin) return true;                       // super_admin sees everything
    if (!Array.isArray(serverModules)) return true;
    // "fb,pms" = every listed module is required (e.g. minibar is charged to a room).
    return moduleKey.split(",").every(k => serverModules.includes(k.trim()));
  };

  const SidebarContent = () => (
    <div className="flex flex-col h-full">
      {/* Brand header */}
      <div className="px-5 pt-6 pb-4 space-y-3">
        <MaisonLogo size={36} textVariant="dark" />
        {isSuperAdmin && (
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-amber-500/15 border border-amber-500/20 rounded-lg">
            <Crown className="w-3 h-3 text-amber-400" />
            <span className="text-xs text-amber-300 font-medium">Super Admin</span>
          </div>
        )}
      </div>

      {/* Nav sections */}
      <nav className="flex-1 overflow-y-auto px-3 pb-4 space-y-5">
        {NAV.map((section) => {
          const visibleItems = section.items.filter(item =>
            (!item.roles || item.roles.includes(userRole)) &&
            isPathAllowedForRole(userRole, item.path) &&
            isModuleEnabled(item.moduleKey)
          );
          if (!visibleItems.length) return null;
          const isAdminSection = section.label.includes("Адміністрація");
          return (
            <div key={section.label}>
              {isAdminSection && (
                <div className="mx-3 mb-3 border-t border-amber-500/20" />
              )}
              <div className="px-3 mb-1.5">
                <span className={`text-[10px] font-semibold uppercase tracking-widest ${isAdminSection ? "text-amber-400/60" : "text-white/25"}`}>
                  {isAdminSection ? "Адміністрація" : section.label}
                </span>
              </div>
              <div className="space-y-0.5">
                {visibleItems.map(item => {
                  const active = isActive(item.path);
                  const Icon = item.icon;
                  const isAdminItem = isAdminSection;
                  return (
                    <button
                      key={item.path}
                      onClick={() => goTo(item.path)}
                      className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-sm transition-all group ${
                        active
                          ? isAdminItem
                            ? "bg-amber-500/15 text-amber-200 font-medium shadow-sm"
                            : "bg-white/12 text-white font-medium shadow-sm"
                          : isAdminItem
                            ? "text-amber-400/70 hover:bg-amber-500/10 hover:text-amber-300"
                            : "text-white/50 hover:bg-white/7 hover:text-white/80"
                      }`}
                    >
                      <Icon className={`w-4 h-4 shrink-0 ${active ? (isAdminItem ? "text-amber-300" : "text-indigo-300") : isAdminItem ? "text-amber-400/60 group-hover:text-amber-400" : "text-white/35 group-hover:text-white/60"}`} />
                      <span className="truncate text-left">{item.name}</span>
                      {active && <ChevronRight className={`w-3 h-3 ml-auto shrink-0 ${isAdminItem ? "text-amber-400/50" : "text-white/30"}`} />}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>

      {/* Bottom user section */}
      <div className="p-3 border-t border-white/8 space-y-0.5">
        {(userRole === "super_admin" || userRole === "owner" || userRole === "manager") && (
          <button
            onClick={() => goTo("/settings")}
            className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-sm transition-all ${
              isActive("/settings") ? "bg-white/12 text-white" : "text-white/50 hover:bg-white/7 hover:text-white/80"
            }`}
          >
            <Settings className="w-4 h-4" />
            <span>Налаштування</span>
          </button>
        )}
        <button
          onClick={handleLogout}
          className="w-full flex items-center gap-3 px-3 py-2 rounded-xl text-sm text-white/50 hover:bg-white/7 hover:text-white/80 transition-all"
        >
          <LogOut className="w-4 h-4" />
          <span>Вийти</span>
        </button>

        {/* User card */}
        <div className="mt-2 px-3 py-2.5 rounded-xl bg-white/6 border border-white/8">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-gradient-to-br from-indigo-400 to-violet-500 flex items-center justify-center text-xs font-bold text-white uppercase shrink-0">
              {user?.name?.[0] || "U"}
            </div>
            <div className="overflow-hidden flex-1">
              <p className="text-sm font-medium text-white/85 truncate">{user?.name || "Користувач"}</p>
              <p className="text-[11px] text-white/35 truncate">{user?.role || "—"}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#F7F8FC] text-foreground">
      {/* Desktop sidebar */}
      <aside className="w-60 shrink-0 hidden md:flex flex-col bg-[#1a1d2e] border-r border-white/5 fixed top-0 left-0 h-screen z-30 overflow-hidden">
        {SidebarContent()}
      </aside>

      {/* Mobile sidebar overlay */}
      {mobileOpen && (
        <div className="md:hidden fixed inset-0 z-50 flex">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setMobileOpen(false)} />
          <aside className="relative w-64 bg-[#1a1d2e] h-full overflow-hidden flex flex-col">
            {SidebarContent()}
          </aside>
        </div>
      )}

      {/* Main content — offset for fixed sidebar */}
      <main className="flex-1 flex flex-col min-w-0 md:ml-60">
        {/* Top bar */}
        <header className="sticky top-0 z-20 flex items-center justify-between px-5 py-3 bg-white/80 backdrop-blur-xl border-b border-gray-200/60">
          {/* Mobile menu toggle */}
          <button
            onClick={() => setMobileOpen(true)}
            className="md:hidden w-9 h-9 rounded-xl flex items-center justify-center text-gray-500 hover:bg-gray-100 transition-colors"
          >
            <Menu className="w-5 h-5" />
          </button>

          {/* Current page breadcrumb — desktop */}
          <div className="hidden md:flex items-center gap-2 text-sm text-gray-500">
            <span className="font-medium text-gray-800">
              {NAV.flatMap(s => s.items).find(i => isActive(i.path))?.name || "Maison HD"}
            </span>
          </div>

          <div className="flex items-center gap-2 ml-auto">
            {/* Cmd+K trigger */}
            <button
              onClick={() => setCmdOpen(true)}
              className="hidden md:flex items-center gap-2 h-8 px-3 rounded-lg bg-gray-100 hover:bg-gray-200 text-xs text-gray-400 transition-colors"
            >
              <Search className="w-3.5 h-3.5" />
              <span>Пошук</span>
              <kbd className="text-[10px] bg-white border border-gray-200 px-1 py-0.5 rounded font-mono ml-1">⌘K</kbd>
            </button>
            <NotificationBell />
          </div>
        </header>

        {/* Impersonation banner */}
        {typeof window !== "undefined" && localStorage.getItem("hms_super_admin_token") && (
          <div className="bg-amber-500 text-white text-xs px-4 py-2 flex items-center justify-between gap-3">
            <span className="font-semibold">🔑 Режим імперсонації — ви переглядаєте акаунт тенанта від імені Super Admin</span>
            <button
              onClick={() => {
                const superToken = localStorage.getItem("hms_super_admin_token") || "";
                localStorage.setItem("hms_token", superToken);
                localStorage.removeItem("hms_super_admin_token");
                window.location.href = (import.meta.env.VITE_ROUTER_BASE ?? import.meta.env.BASE_URL).replace(/\/$/, "") + "/admin";
              }}
              className="shrink-0 bg-white/20 hover:bg-white/30 px-3 py-1 rounded-lg font-bold transition-colors"
            >
              ← Повернутись до Super Admin
            </button>
          </div>
        )}

        {/* Page content */}
        <div className="flex-1 overflow-auto">
          {children}
        </div>
      </main>

      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} />
    </div>
  );
}
