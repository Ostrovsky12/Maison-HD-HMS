import {
  useState, useMemo, useRef, useEffect, useCallback,
} from "react";
import { AppLayout } from "@/components/layout/app-layout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BookingDialog } from "@/components/booking/booking-dialog";
import { GroupBookingWizard } from "@/components/booking/group-booking-wizard";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { format, addDays, subDays, parseISO, differenceInDays, differenceInCalendarDays, startOfWeek, endOfWeek } from "date-fns";
import { uk } from "date-fns/locale";
import {
  ChevronLeft, ChevronRight, Plus, Maximize2, Minimize2, Filter, X,
  Layers, Home, BedDouble, TreePine, Building2, Star, Tent, MapPin,
  Calendar, CalendarDays, Search, Loader2, LogIn, LogOut, Banknote,
  Sparkles, Wrench, Lock, Users, Eye, RefreshCw, ZoomIn, ZoomOut,
  Sun, Moon, AlertCircle, Hammer, Phone,
} from "lucide-react";

// ─── Constants ────────────────────────────────────────────────────────────────
const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "");
const API = BASE.replace("/maison-hd", "") + "/api";
const tok = () => localStorage.getItem("hms_token") || "";
const apiFetch = (path: string, opts: RequestInit = {}) =>
  fetch(API + path, { ...opts, headers: { Authorization: `Bearer ${tok()}`, "Content-Type": "application/json", ...(opts.headers || {}) } });

const SIDEBAR_W = 96;
const HEADER_H = 48;
const MIN_DAY_W = 32;
const MAX_DAY_W = 110;
const ROW_H_COMPACT = 18;
const ROW_H_NORMAL = 26;
const ROW_H_EXTENDED = 34;
const CAT_H = 16;

const ds = (d: Date | string) => typeof d === "string" ? d : format(d, "yyyy-MM-dd");
const dp = (s: string) => parseISO(s);
const fmtDay = (s: string) => format(dp(s), "d", { locale: uk });
const fmtWeekday = (s: string) => format(dp(s), "EEE", { locale: uk });
const fmtMonth = (s: string) => format(dp(s), "LLL", { locale: uk });
const fmtMoney = (n: number) => Math.round(n).toLocaleString("uk-UA");

// ─── Status definitions ────────────────────────────────────────────────────────
type BookingStatus =
  | "inquiry" | "tentative" | "pending" | "confirmed"
  | "partial" | "paid" | "checked_in" | "checked_out"
  | "cancelled" | "no_show" | "blocked" | "maintenance" | "owner";

const STATUS_DEF: Record<string, { label: string; bg: string; text: string; border: string; pattern?: string }> = {
  inquiry:     { label: "Запит",        bg: "bg-gray-100",    text: "text-gray-700",   border: "border-gray-400 border-dashed" },
  tentative:   { label: "Tentative",   bg: "bg-yellow-100",  text: "text-yellow-900", border: "border-yellow-400 border-dashed" },
  pending:     { label: "Очікує",      bg: "bg-amber-200",   text: "text-amber-900",  border: "border-amber-400" },
  confirmed:   { label: "Підтверджено", bg: "bg-blue-500",    text: "text-white",      border: "border-blue-600" },
  partial:     { label: "Часткова оплата", bg: "bg-orange-400", text: "text-white",   border: "border-orange-600" },
  paid:        { label: "Оплачено",    bg: "bg-emerald-500", text: "text-white",      border: "border-emerald-600" },
  checked_in:  { label: "Проживає",   bg: "bg-green-600",   text: "text-white",      border: "border-green-700" },
  checked_out: { label: "Виїхав",     bg: "bg-slate-300",   text: "text-slate-700",  border: "border-slate-400" },
  cancelled:   { label: "Скасовано",  bg: "bg-red-100",     text: "text-red-400",    border: "border-red-300 border-dashed", pattern: "cancelled" },
  no_show:     { label: "No-show",    bg: "bg-red-700",     text: "text-white",      border: "border-red-800" },
  blocked:     { label: "Заблоковано", bg: "bg-gray-500",   text: "text-white",      border: "border-gray-600", pattern: "striped" },
  maintenance: { label: "Ремонт",     bg: "bg-orange-300",  text: "text-orange-900", border: "border-orange-400", pattern: "striped" },
  owner:       { label: "Власник",    bg: "bg-purple-400",  text: "text-white",      border: "border-purple-500" },
};

const getStatusFromBooking = (b: any): string => {
  if (b.status === "cancelled") return "cancelled";
  if (b.status === "checked_in") return "checked_in";
  if (b.status === "checked_out") return "checked_out";
  if (b.status === "pending") return b.paymentStatus === "partial" ? "partial" : "pending";
  if (b.status === "confirmed") {
    if (b.paymentStatus === "paid") return "paid";
    if (b.paymentStatus === "partial") return "partial";
    return "confirmed";
  }
  return b.status || "inquiry";
};

// ─── Overlays ─────────────────────────────────────────────────────────────────
type Overlay = "none" | "heatmap" | "housekeeping" | "payment" | "maintenance";
const OVERLAY_LABELS: Record<Overlay, string> = {
  none: "Вимкнено", heatmap: "Завантаженість", housekeeping: "Прибирання",
  payment: "Оплата", maintenance: "Ремонт",
};

// ─── Property type icons ──────────────────────────────────────────────────────
const PROP_ICON: Record<string, any> = {
  hotel: BedDouble, house: Home, villa: Star, apartment: Building2,
  glamping: TreePine, camping: MapPin, bungalow: Tent, other: Home,
};

// ─── Interaction model ────────────────────────────────────────────────────────
// Pointer-based (mouse + touch + pen). Mouse: drag starts after a 4px move.
// Touch: long-press (350 ms) starts a drag, a quick tap = click, a swipe scrolls.
type DragKind = "move" | "resize-l" | "resize-r" | "create" | "tap";
interface DragState {
  kind: DragKind;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  booking?: any;
  origUnitId: number;
  origIn: string;
  origOut: string;
  anchorIdx: number;
  active: boolean;
  timer?: number;
}
interface Ghost { bookingId: number | null; unitId: number; checkIn: string; checkOut: string; conflict: boolean }
interface PendingMove {
  booking: any;
  unitId: number;
  checkIn: string;
  checkOut: string;
  price: number | null;
  priceLoading: boolean;
  updatePrice: boolean;
  saving: boolean;
}
type CtxMenu =
  | { x: number; y: number; kind: "booking"; booking: any }
  | { x: number; y: number; kind: "cell"; unitId: number; date: string }
  | { x: number; y: number; kind: "block"; block: any };

const AVAIL_H = 18;
const LONG_PRESS_MS = 350;
const LOCKED_STATUSES = ["checked_out", "cancelled", "no_show"];
const HK_NEXT: Record<string, string> = { clean: "dirty", dirty: "in_progress", in_progress: "clean" };
const HK_LABEL: Record<string, string> = { clean: "Прибрано", dirty: "Брудно", in_progress: "Прибирається" };
const HK_DOT: Record<string, string> = { clean: "bg-green-400", dirty: "bg-red-400", in_progress: "bg-amber-400" };

const isSameDayBk = (b: any) => b.checkIn === b.checkOut || b.nights === 0;
const canDragBk = (b: any) => !isSameDayBk(b) && !LOCKED_STATUSES.includes(b.status);
const canChangeCheckIn = (b: any) => canDragBk(b) && b.status !== "checked_in";
const nightsOf = (ci: string, co: string) => differenceInCalendarDays(dp(co), dp(ci));
const bkBalance = (b: any) => Number(b.totalAmount || 0) - Number(b.paidAmount || 0);

// ─── Main Chess Page ──────────────────────────────────────────────────────────
export default function ChessPage() {
  const { toast } = useToast();
  const gridRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // ── View state ──
  const [startDate, setStartDate] = useState(() => ds(new Date()));
  const [days, setDays] = useState(21);
  const [dayW, setDayW] = useState(64);
  const [rowMode, setRowMode] = useState<"compact" | "normal" | "extended">("normal");
  const [compact, setCompact] = useState(false);
  const rowH = compact ? ROW_H_COMPACT : rowMode === "compact" ? ROW_H_COMPACT : rowMode === "extended" ? ROW_H_EXTENDED : ROW_H_NORMAL;

  // ── Filters ──
  const [filterProp, setFilterProp] = useState("all");
  const [filterCat, setFilterCat] = useState("all");
  const [filterStatus, setFilterStatus] = useState("all");
  const [filterSearch, setFilterSearch] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>("none");

  // ── Booking search ──
  const [bkQuery, setBkQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const [curMatch, setCurMatch] = useState(0);
  const [flashId, setFlashId] = useState<number | null>(null);
  const pendingFocus = useRef<number | null>(null);

  // ── Data ──
  const [calData, setCalData] = useState<any>(null);
  const [blocks, setBlocks] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const loadSeq = useRef(0);

  // ── Drag / create / move ──
  const drag = useRef<DragState | null>(null);
  const [ghost, setGhostState] = useState<Ghost | null>(null);
  const ghostRef = useRef<Ghost | null>(null);
  const setGhost = (g: Ghost | null | ((prev: Ghost | null) => Ghost | null)) => {
    ghostRef.current = typeof g === "function" ? g(ghostRef.current) : g;
    setGhostState(ghostRef.current);
  };
  const [dragging, setDragging] = useState(false);
  const [pendingMove, setPendingMove] = useState<PendingMove | null>(null);

  // ── Dialogs ──
  const [newBk, setNewBk] = useState<{ open: boolean; unitId?: number; checkIn?: string; checkOut?: string }>({ open: false });
  const [groupBooking, setGroupBooking] = useState<{ open: boolean; checkIn?: string }>({ open: false });
  const [detailBk, setDetailBk] = useState<any>(null);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showGroups, setShowGroups] = useState(false);
  const [hoveredBk, setHoveredBk] = useState<{ bk: any; x: number; y: number } | null>(null);
  const [hoverGroup, setHoverGroup] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);

  const today = ds(new Date());
  const modalOpen = !!detailBk || newBk.open || groupBooking.open || showDatePicker || showGroups || !!pendingMove;

  const loadData = useCallback(async () => {
    const seq = ++loadSeq.current;
    setRefreshing(true);
    const p = new URLSearchParams({ startDate, days: String(days) });
    if (filterProp !== "all") p.set("propertyId", filterProp);
    if (filterCat !== "all") p.set("category", filterCat);
    try {
      const [calR, blkR] = await Promise.all([
        apiFetch(`/bookings/calendar?${p}`),
        apiFetch("/accommodation/blocks"),
      ]);
      if (seq !== loadSeq.current) return; // a newer request superseded this one
      if (calR.ok) setCalData(await calR.json());
      if (blkR.ok) { const d = await blkR.json(); setBlocks(d.blocks || []); }
    } catch {
      if (seq === loadSeq.current) toast({ title: "Не вдалося завантажити шахівку", variant: "destructive" });
    } finally {
      if (seq === loadSeq.current) { setLoading(false); setRefreshing(false); }
    }
  }, [startDate, days, filterProp, filterCat]);

  useEffect(() => { loadData(); }, [loadData]);

  // Sync scroll between header and grid
  const onGridScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (headerRef.current) headerRef.current.scrollLeft = el.scrollLeft;
    if (sidebarRef.current) sidebarRef.current.scrollTop = el.scrollTop;
    setCtxMenu(null);
  }, []);

  // ── Data derived ──
  const units: any[] = calData?.units || [];
  const bookings: any[] = calData?.bookings || [];
  const dates: string[] = calData?.dates || [];
  // Positions are relative to the window the loaded data belongs to (not the one being fetched)
  const baseDate: string = calData?.startDate || startDate;
  const dayIdx = useCallback((d: string) => differenceInCalendarDays(dp(d), dp(baseDate)), [baseDate]);

  const properties = useMemo(() => {
    const m = new Map<string, string>();
    units.forEach(u => m.set(String(u.propertyId), u.propertyName));
    return Array.from(m.entries()).map(([id, name]) => ({ id, name }));
  }, [units]);

  const categories = useMemo(() => {
    const s = new Set(units.map(u => u.category).filter(Boolean));
    return Array.from(s);
  }, [units]);

  const filteredUnits = useMemo(() => {
    let list = units;
    if (filterProp !== "all") list = list.filter(u => String(u.propertyId) === filterProp);
    if (filterCat !== "all") list = list.filter(u => u.category === filterCat);
    if (filterSearch) {
      const q = filterSearch.toLowerCase();
      list = list.filter(u => u.name.toLowerCase().includes(q) || u.propertyName.toLowerCase().includes(q));
    }
    return list;
  }, [units, filterProp, filterCat, filterSearch]);

  const unitById = useMemo(() => new Map(units.map(u => [u.id, u])), [units]);

  // All bookings per unit (used for conflict checks, independent of the status filter)
  const bookingMap = useMemo(() => {
    const m = new Map<number, any[]>();
    bookings.forEach(b => {
      if (!m.has(b.unitId)) m.set(b.unitId, []);
      m.get(b.unitId)!.push(b);
    });
    return m;
  }, [bookings]);

  const statusMatches = useCallback((b: any) => {
    if (filterStatus === "all") return true;
    if (filterStatus === "debt") return bkBalance(b) > 0;
    return getStatusFromBooking(b) === filterStatus;
  }, [filterStatus]);

  const blocksByUnit = useMemo(() => {
    const m = new Map<number, any[]>();
    blocks.forEach(bl => {
      if (!Array.isArray(bl.units_detail)) return;
      bl.units_detail.forEach((ud: any) => {
        if (!m.has(ud.id)) m.set(ud.id, []);
        m.get(ud.id)!.push(bl);
      });
    });
    return m;
  }, [blocks]);

  // Group units: property header → subgroup header → units (matching номерний фонд)
  type Row =
    | { type: "group";    label: string; propId: number }
    | { type: "subgroup"; label: string; propId: number; groupId: number | null }
    | { type: "unit";     unit: any };

  const rows = useMemo<Row[]>(() => {
    const res: Row[] = [];
    const sorted = [...filteredUnits].sort((a, b) => {
      if (a.propertySortOrder !== b.propertySortOrder) return (a.propertySortOrder ?? 0) - (b.propertySortOrder ?? 0);
      if (a.propertyId !== b.propertyId) return a.propertyId - b.propertyId;
      if ((a.unitGroupSortOrder ?? 9999) !== (b.unitGroupSortOrder ?? 9999)) return (a.unitGroupSortOrder ?? 9999) - (b.unitGroupSortOrder ?? 9999);
      if ((a.unitGroupId ?? 999999) !== (b.unitGroupId ?? 999999)) return (a.unitGroupId ?? 999999) - (b.unitGroupId ?? 999999);
      if (a.unitSortOrder !== b.unitSortOrder) return (a.unitSortOrder ?? 0) - (b.unitSortOrder ?? 0);
      return a.name.localeCompare(b.name);
    });
    const seenProps = new Set<number>();
    const seenGroups = new Set<string>();
    sorted.forEach(u => {
      if (!seenProps.has(u.propertyId)) {
        seenProps.add(u.propertyId);
        res.push({ type: "group", label: u.propertyName || "Без назви", propId: u.propertyId });
      }
      if (u.unitGroupId != null) {
        const gKey = `${u.propertyId}:${u.unitGroupId}`;
        if (!seenGroups.has(gKey)) {
          seenGroups.add(gKey);
          res.push({ type: "subgroup", label: u.unitGroupName || "Група", propId: u.propertyId, groupId: u.unitGroupId });
        }
      }
      res.push({ type: "unit", unit: u });
    });
    return res;
  }, [filteredUnits]);

  // Vertical layout of rows (for pointer → row hit-testing and scroll-to)
  const rowLayout = useMemo(() => {
    let top = 0;
    return rows.map(row => {
      const h = row.type === "unit" ? rowH : CAT_H;
      const item = { row, top, h };
      top += h;
      return item;
    });
  }, [rows, rowH]);
  const totalH = rowLayout.length ? rowLayout[rowLayout.length - 1].top + rowLayout[rowLayout.length - 1].h : 0;
  const unitTop = useMemo(() => {
    const m = new Map<number, number>();
    rowLayout.forEach(r => { if (r.row.type === "unit") m.set(r.row.unit.id, r.top); });
    return m;
  }, [rowLayout]);

  // ── Occupancy / availability per date (single pass over bookings) ──
  const availability = useMemo(() => {
    const ids = new Set(filteredUnits.map(u => u.id));
    const occ = new Array(dates.length).fill(0);
    const mark = (unitId: number, ci: string, co: string, seen: Set<string>) => {
      const from = Math.max(0, dayIdx(ci));
      const to = Math.min(dates.length, dayIdx(co));
      for (let i = from; i < to; i++) {
        const k = `${unitId}:${i}`;
        if (seen.has(k)) continue;
        seen.add(k);
        occ[i]++;
      }
    };
    const seen = new Set<string>();
    bookings.forEach(b => {
      if (!ids.has(b.unitId) || b.status === "cancelled" || isSameDayBk(b)) return;
      mark(b.unitId, b.checkIn, b.checkOut, seen);
    });
    blocks.forEach(bl => {
      if (!Array.isArray(bl.units_detail)) return;
      bl.units_detail.forEach((ud: any) => { if (ids.has(ud.id)) mark(ud.id, bl.start_date, bl.end_date, seen); });
    });
    const total = filteredUnits.length;
    return dates.map((d, i) => ({ date: d, occupied: occ[i], free: Math.max(0, total - occ[i]), pct: total ? occ[i] / total : 0 }));
  }, [dates, bookings, blocks, filteredUnits, dayIdx]);

  // ── Booking search ──
  const matches = useMemo(() => {
    const q = bkQuery.trim().toLowerCase().replace(/^#/, "");
    if (!q) return [] as any[];
    const qDigits = q.replace(/\D/g, "");
    return bookings
      .filter(b => {
        if (String(b.id) === q) return true;
        if ((b.guestName || "").toLowerCase().includes(q)) return true;
        if ((b.groupName || "").toLowerCase().includes(q)) return true;
        if (qDigits.length >= 4 && (b.phone || "").replace(/\D/g, "").includes(qDigits)) return true;
        return false;
      })
      .sort((a, b) => (a.checkIn < b.checkIn ? -1 : 1));
  }, [bookings, bkQuery]);
  const matchIds = useMemo(() => new Set(matches.map(b => b.id)), [matches]);
  useEffect(() => { setMatchIdx(0); setCurMatch(0); }, [bkQuery]);

  const scrollToBooking = useCallback((b: any) => {
    const el = gridRef.current;
    if (!el) return;
    const top = unitTop.get(b.unitId);
    if (top !== undefined) el.scrollTop = Math.max(0, top - el.clientHeight / 3);
    const idx = Math.max(0, dayIdx(b.checkIn));
    el.scrollLeft = Math.max(0, idx * dayW - el.clientWidth / 4);
    setFlashId(b.id);
    window.setTimeout(() => setFlashId(f => (f === b.id ? null : f)), 2500);
  }, [unitTop, dayIdx, dayW]);

  const jumpToMatch = async (dir: 1 | -1 = 1) => {
    if (matches.length) {
      const i = (matchIdx + (dir === 1 ? 0 : -2) + matches.length * 2) % matches.length;
      scrollToBooking(matches[i]);
      setCurMatch(i + 1);
      setMatchIdx((i + 1) % matches.length);
      return;
    }
    // Not in the loaded window: try a booking number lookup
    const id = parseInt(bkQuery.trim().replace(/^#/, ""), 10);
    if (!Number.isFinite(id) || id <= 0) { toast({ title: "Нічого не знайдено у видимому періоді" }); return; }
    const r = await apiFetch(`/bookings/${id}`);
    if (!r.ok) { toast({ title: `Бронювання #${id} не знайдено`, variant: "destructive" }); return; }
    const bk = await r.json();
    const ci = String(bk.checkIn || bk.check_in || "").slice(0, 10);
    if (!ci) return;
    pendingFocus.current = id;
    setStartDate(ds(subDays(dp(ci), 2)));
  };

  // After a reload triggered by a search jump, focus the booking
  useEffect(() => {
    if (pendingFocus.current == null) return;
    const b = bookings.find(x => x.id === pendingFocus.current);
    if (!b) return;
    pendingFocus.current = null;
    requestAnimationFrame(() => scrollToBooking(b));
  }, [bookings, scrollToBooking]);

  // ── Navigation / zoom ──
  const navigate = useCallback((delta: number) => setStartDate(s => ds(addDays(dp(s), delta))), []);
  const goToday = useCallback(() => {
    setStartDate(ds(new Date()));
    if (gridRef.current) gridRef.current.scrollLeft = 0;
  }, []);
  const zoomIn = useCallback(() => setDayW(w => Math.min(MAX_DAY_W, w + 10)), []);
  const zoomOut = useCallback(() => setDayW(w => Math.max(MIN_DAY_W, w - 10)), []);

  // Ctrl/⌘ + wheel → zoom anchored under the cursor; horizontal wheel at an edge → shift by a week
  const dayWRef = useRef(dayW);
  dayWRef.current = dayW;
  const edgeShiftAt = useRef(0);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const w = dayWRef.current;
        const xIn = e.clientX - rect.left;
        const dayAtCursor = (el.scrollLeft + xIn) / w;
        const next = Math.max(MIN_DAY_W, Math.min(MAX_DAY_W, Math.round(w * (e.deltaY < 0 ? 1.12 : 0.89))));
        if (next === w) return;
        setDayW(next);
        requestAnimationFrame(() => { el.scrollLeft = dayAtCursor * next - xIn; });
        return;
      }
      const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
      if (!dx) return;
      const max = el.scrollWidth - el.clientWidth;
      const now = Date.now();
      if (now - edgeShiftAt.current < 600) return;
      if (dx > 0 && el.scrollLeft >= max - 1) { edgeShiftAt.current = now; navigate(7); }
      else if (dx < 0 && el.scrollLeft <= 0) { edgeShiftAt.current = now; navigate(-7); }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [loading, navigate]);

  // ── Keyboard shortcuts ──
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "Escape") {
        if (drag.current) { cancelDrag(); return; }
        if (ctxMenu) { setCtxMenu(null); return; }
        if (detailBk) { setDetailBk(null); return; }
      }
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (modalOpen || document.querySelector("[role='dialog']")) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "ArrowLeft") navigate(e.shiftKey ? -1 : -7);
      else if (e.key === "ArrowRight") navigate(e.shiftKey ? 1 : 7);
      else if (e.key === "t" || e.key === "T" || e.key === "е" || e.key === "Е") goToday();
      else if (e.key === "+" || e.key === "=") zoomIn();
      else if (e.key === "-") zoomOut();
      else if (e.key === "c" || e.key === "C" || e.key === "с" || e.key === "С") setCompact(v => !v);
      else if (e.key === "/") { e.preventDefault(); searchRef.current?.focus(); }
      else if (e.key === "n" || e.key === "N" || e.key === "т" || e.key === "Т") setNewBk({ open: true });
      else return;
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [modalOpen, ctxMenu, detailBk, navigate, goToday, zoomIn, zoomOut]);

  // ── Presets ──
  const presets = [
    { label: "7 д", days: 7 }, { label: "14 д", days: 14 },
    { label: "21 д", days: 21 }, { label: "30 д", days: 30 },
    { label: "60 д", days: 60 },
  ];

  // ── Hit-testing & conflicts ──
  const pointToCell = (clientX: number, clientY: number) => {
    const el = gridRef.current;
    if (!el) return { idx: 0, unitId: null as number | null };
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left + el.scrollLeft;
    const y = clientY - rect.top + el.scrollTop;
    const idx = Math.floor(x / dayW);
    let unitId: number | null = null;
    for (const r of rowLayout) {
      if (y >= r.top && y < r.top + r.h) { if (r.row.type === "unit") unitId = r.row.unit.id; break; }
    }
    return { idx, unitId };
  };

  const hasConflict = (unitId: number, ci: string, co: string, excludeId: number | null) =>
    (bookingMap.get(unitId) || []).some(b =>
      b.id !== excludeId && b.status !== "cancelled" && !isSameDayBk(b) && b.checkIn < co && b.checkOut > ci,
    ) ||
    (blocksByUnit.get(unitId) || []).some(bl => bl.start_date < co && bl.end_date > ci);

  const cellIsFree = (unitId: number, date: string) => !hasConflict(unitId, date, ds(addDays(dp(date), 1)), null);

  // ── Pointer handlers ──
  const cancelDrag = () => {
    if (drag.current?.timer) window.clearTimeout(drag.current.timer);
    drag.current = null;
    setGhost(null);
    setDragging(false);
  };

  const activateDrag = () => {
    const d = drag.current;
    if (!d || d.active) return;
    d.active = true;
    setDragging(true);
    setHoveredBk(null);
    if (d.pointerType === "touch") navigator.vibrate?.(15);
    if (d.kind === "create") {
      const date = dates[d.anchorIdx];
      setGhost({ bookingId: null, unitId: d.origUnitId, checkIn: date, checkOut: ds(addDays(dp(date), 1)), conflict: false });
    } else if (d.booking) {
      setGhost({ bookingId: d.booking.id, unitId: d.origUnitId, checkIn: d.origIn, checkOut: d.origOut, conflict: false });
    }
  };

  const beginDrag = (e: React.PointerEvent, init: Omit<DragState, "pointerId" | "pointerType" | "startX" | "startY" | "active">) => {
    setCtxMenu(null);
    drag.current = {
      ...init,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
    };
    if (e.pointerType === "touch" && init.kind !== "tap") {
      drag.current.timer = window.setTimeout(activateDrag, LONG_PRESS_MS);
    } else if (init.kind === "create") {
      activateDrag();
    }
  };

  const onBarPointerDown = (b: any, kind: DragKind, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const effective: DragKind = canDragBk(b) ? kind : "tap";
    beginDrag(e, {
      kind: effective,
      booking: b,
      origUnitId: b.unitId,
      origIn: b.checkIn,
      origOut: b.checkOut,
      anchorIdx: pointToCell(e.clientX, e.clientY).idx,
    });
  };

  const onRowPointerDown = (unitId: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const { idx } = pointToCell(e.clientX, e.clientY);
    const date = dates[idx];
    if (!date || !cellIsFree(unitId, date)) return;
    beginDrag(e, { kind: "create", origUnitId: unitId, origIn: date, origOut: date, anchorIdx: idx });
  };

  // Latest-closure handlers for window listeners
  const handlers = useRef({ move: (_e: PointerEvent) => {}, up: (_e: PointerEvent) => {} });
  handlers.current.move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
    if (!d.active) {
      if (d.pointerType === "touch") { if (dist > 8) cancelDrag(); return; }
      if (d.kind === "tap" || dist < 4) return;
      activateDrag();
    }
    const { idx, unitId } = pointToCell(e.clientX, e.clientY);
    if (d.kind === "create") {
      const a = Math.min(d.anchorIdx, idx), z = Math.max(d.anchorIdx, idx);
      const ci = dates[Math.max(0, a)] || dates[0];
      const co = ds(addDays(dp(dates[Math.min(dates.length - 1, z)] || ci), 1));
      setGhost({ bookingId: null, unitId: d.origUnitId, checkIn: ci, checkOut: co, conflict: hasConflict(d.origUnitId, ci, co, null) });
      return;
    }
    const b = d.booking;
    const delta = idx - d.anchorIdx;
    let ci = d.origIn, co = d.origOut, target = d.origUnitId;
    if (d.kind === "move") {
      if (unitId != null) target = unitId;
      if (canChangeCheckIn(b)) {
        ci = ds(addDays(dp(d.origIn), delta));
        co = ds(addDays(dp(d.origOut), delta));
      }
    } else if (d.kind === "resize-r") {
      co = ds(addDays(dp(d.origOut), delta));
      if (co <= ci) co = ds(addDays(dp(ci), 1));
    } else if (d.kind === "resize-l") {
      ci = ds(addDays(dp(d.origIn), delta));
      if (ci >= co) ci = ds(subDays(dp(co), 1));
    }
    setGhost(g => (g && g.unitId === target && g.checkIn === ci && g.checkOut === co)
      ? g
      : { bookingId: b.id, unitId: target, checkIn: ci, checkOut: co, conflict: hasConflict(target, ci, co, b.id) });
  };
  handlers.current.up = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    if (d.timer) window.clearTimeout(d.timer);
    const g = ghostRef.current;
    drag.current = null;
    setDragging(false);
    setGhost(null);

    if (!d.active) {
      // Plain click / tap
      if (d.booking) { setDetailBk(d.booking); setHoveredBk(null); }
      else if (d.kind === "create") {
        const date = dates[d.anchorIdx];
        setNewBk({ open: true, unitId: d.origUnitId, checkIn: date, checkOut: ds(addDays(dp(date), 1)) });
      }
      return;
    }
    if (!g) return;
    if (d.kind === "create") {
      if (g.conflict) { toast({ title: "Ці дати вже зайняті", variant: "destructive" }); return; }
      setNewBk({ open: true, unitId: g.unitId, checkIn: g.checkIn, checkOut: g.checkOut });
      return;
    }
    const b = d.booking;
    if (g.unitId === b.unitId && g.checkIn === b.checkIn && g.checkOut === b.checkOut) return;
    if (g.conflict) {
      toast({ title: "Номер зайнятий на ці дати", description: "Оберіть інший номер або період", variant: "destructive" });
      return;
    }
    openMoveConfirm(b, g.unitId, g.checkIn, g.checkOut);
  };

  useEffect(() => {
    const mv = (e: PointerEvent) => handlers.current.move(e);
    const up = (e: PointerEvent) => handlers.current.up(e);
    const cancel = (e: PointerEvent) => { if (drag.current && e.pointerId === drag.current.pointerId) cancelDrag(); };
    // While a touch drag is active, stop the browser from scrolling the grid
    const tm = (e: TouchEvent) => { if (drag.current?.active) e.preventDefault(); };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("touchmove", tm, { passive: false });
    return () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("touchmove", tm);
    };
  }, []);

  // Close context menu on outside click
  const ctxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: PointerEvent) => { if (!ctxRef.current?.contains(e.target as Node)) setCtxMenu(null); };
    const close = () => setCtxMenu(null);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("resize", close);
    return () => { window.removeEventListener("pointerdown", onDown); window.removeEventListener("resize", close); };
  }, [ctxMenu]);

  // ── Move / resize confirmation ──
  const openMoveConfirm = async (b: any, unitId: number, checkIn: string, checkOut: string) => {
    const nightsChanged = nightsOf(checkIn, checkOut) !== nightsOf(b.checkIn, b.checkOut);
    setPendingMove({ booking: b, unitId, checkIn, checkOut, price: null, priceLoading: true, updatePrice: nightsChanged, saving: false });
    try {
      const r = await apiFetch(`/bookings/pricing-preview?${new URLSearchParams({ unitId: String(unitId), checkIn, checkOut })}`);
      const j = r.ok ? await r.json() : null;
      const price = j && Number.isFinite(Number(j.totalAmount)) ? Number(j.totalAmount) : null;
      setPendingMove(p => p && p.booking.id === b.id ? { ...p, price, priceLoading: false, updatePrice: p.updatePrice && price !== null } : p);
    } catch {
      setPendingMove(p => p && p.booking.id === b.id ? { ...p, priceLoading: false, updatePrice: false } : p);
    }
  };

  const putBooking = async (id: number, body: any) => {
    const r = await apiFetch(`/bookings/${id}`, { method: "PUT", body: JSON.stringify(body) });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.message || j.error || `Помилка ${r.status}`);
    }
    return r.json();
  };

  const confirmMove = async () => {
    const pm = pendingMove;
    if (!pm) return;
    const b = pm.booking;
    setPendingMove({ ...pm, saving: true });
    const body: any = { unitId: pm.unitId, checkIn: pm.checkIn, checkOut: pm.checkOut };
    const priceChanged = pm.updatePrice && pm.price !== null && pm.price !== Number(b.totalAmount);
    if (priceChanged) body.totalAmount = pm.price;
    try {
      await putBooking(b.id, body);
      setPendingMove(null);
      loadData();
      const undo = async () => {
        try {
          const back: any = { unitId: b.unitId, checkIn: b.checkIn, checkOut: b.checkOut };
          if (priceChanged) back.totalAmount = Number(b.totalAmount);
          await putBooking(b.id, back);
          toast({ title: "Зміну скасовано" });
        } catch (err: any) {
          toast({ title: "Не вдалося відмінити", description: err.message, variant: "destructive" });
        }
        loadData();
      };
      const toUnit = unitById.get(pm.unitId)?.name || "";
      toast({
        title: "Бронювання оновлено ✓",
        description: `${toUnit} · ${format(dp(pm.checkIn), "d MMM", { locale: uk })} → ${format(dp(pm.checkOut), "d MMM", { locale: uk })}`,
        action: <ToastAction altText="Відмінити" onClick={undo}>Відмінити</ToastAction>,
      });
    } catch (err: any) {
      setPendingMove(p => p ? { ...p, saving: false } : p);
      toast({ title: "Не вдалося перемістити", description: err.message, variant: "destructive" });
    }
  };

  // ── Quick actions ──
  const doCheckin = async (id: number) => {
    const r = await apiFetch(`/bookings/${id}/checkin`, { method: "POST" });
    if (!r.ok) { const j = await r.json().catch(() => ({})); toast({ title: "Check-in не виконано", description: j.message || j.error, variant: "destructive" }); return; }
    toast({ title: "Check-in виконано ✓" }); loadData(); setDetailBk(null);
  };
  const doCheckout = async (id: number) => {
    const r = await apiFetch(`/bookings/${id}/checkout`, { method: "POST" });
    if (!r.ok) { const j = await r.json().catch(() => ({})); toast({ title: "Check-out не виконано", description: j.message || j.error, variant: "destructive" }); return; }
    toast({ title: "Check-out виконано ✓" }); loadData(); setDetailBk(null);
  };
  const doCancel = async (id: number) => {
    if (!confirm("Скасувати бронювання?")) return;
    await apiFetch(`/bookings/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason: "" }) });
    toast({ title: "Скасовано", variant: "destructive" }); loadData(); setDetailBk(null);
  };
  const doPayment = async (id: number, amount: number, payMethod?: string, viaRegister?: boolean) => {
    await apiFetch(`/console/booking/${id}/payment`, { method: "POST", body: JSON.stringify({ amount, method: payMethod || "cash", viaRegister: viaRegister || false }) });
    const label = payMethod === "card" ? "Картка" : "Готівка";
    const reg = viaRegister ? " (через касу)" : "";
    toast({ title: `Оплата ${fmtMoney(amount)} ₴ зарахована — ${label}${reg}` }); loadData(); setDetailBk(null);
  };
  const createBlock = async (unitId: number, date: string, blockType: "renovation" | "other") => {
    const r = await apiFetch("/accommodation/blocks", {
      method: "POST",
      body: JSON.stringify({
        title: blockType === "renovation" ? "Ремонт" : "Блокування",
        blockType, unitIds: [unitId], startDate: date, endDate: ds(addDays(dp(date), 1)),
      }),
    });
    if (!r.ok) { const j = await r.json().catch(() => ({})); toast({ title: "Не вдалося заблокувати", description: j.error || j.message, variant: "destructive" }); return; }
    toast({ title: "Номер заблоковано на ніч ✓" }); loadData();
  };
  const removeBlock = async (bl: any) => {
    if (!confirm(`Зняти блокування «${bl.title || "Блок"}»?`)) return;
    const r = await apiFetch(`/accommodation/blocks/${bl.id}`, { method: "DELETE" });
    if (!r.ok) { toast({ title: "Не вдалося зняти блокування", variant: "destructive" }); return; }
    toast({ title: "Блокування знято ✓" }); loadData();
  };
  const cycleHousekeeping = async (u: any) => {
    const next = HK_NEXT[u.housekeepingStatus || "clean"] || "clean";
    const prev = u.housekeepingStatus;
    const patch = (status: string) => setCalData((cd: any) => cd ? { ...cd, units: cd.units.map((x: any) => x.id === u.id ? { ...x, housekeepingStatus: status } : x) } : cd);
    patch(next);
    const r = await apiFetch("/housekeeping/unit-statuses", { method: "PATCH", body: JSON.stringify({ unitId: u.id, housekeepingStatus: next }) });
    if (!r.ok) { patch(prev); toast({ title: "Не вдалося змінити статус прибирання", variant: "destructive" }); return; }
    toast({ title: `${u.name}: ${HK_LABEL[next]}` });
  };

  const totalW = dates.length * dayW;
  const todayIdx = dayIdx(today);
  const nowFrac = (() => { const n = new Date(); return (n.getHours() + n.getMinutes() / 60) / 24; })();

  if (loading) return (
    <AppLayout>
      <div className="flex items-center justify-center h-[80vh]">
        <Loader2 className="h-8 w-8 animate-spin text-blue-500" />
      </div>
    </AppLayout>
  );

  // Geometry of a multi-day bar (split-cell: check-in = right 40%, check-out = left 40%)
  const barGeom = (ci: string, co: string) => {
    const si = dayIdx(ci), ei = dayIdx(co);
    if (ei <= 0 || si >= dates.length) return null;
    const overflow = si < 0, underflow = ei > dates.length;
    const left = overflow ? 1 : si * dayW + Math.round(dayW * 0.6) + 1;
    const right = underflow ? dates.length * dayW - 1 : ei * dayW + Math.round(dayW * 0.4) - 1;
    if (right <= left) return null;
    return { left, width: Math.max(2, right - left), overflow, underflow };
  };

  const statusOptions = Object.entries(STATUS_DEF).filter(([k]) => !["owner", "blocked", "maintenance", "cancelled"].includes(k));

  return (
    <AppLayout>
      <div className="flex flex-col h-[calc(100vh-0px)] overflow-hidden bg-white">

        {/* ─── TOOLBAR ─────────────────────────────────────────────────── */}
        <div className="flex-shrink-0 bg-white border-b border-gray-200 px-3 py-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            {/* Navigate */}
            <button onClick={() => navigate(-days)} className="p-1.5 rounded-lg hover:bg-gray-100" title="Назад (←)"><ChevronLeft className="h-4 w-4" /></button>
            <button onClick={goToday} className="px-2.5 py-1 text-xs font-semibold rounded-lg border border-gray-300 hover:bg-gray-50" title="Сьогодні (T)">Сьогодні</button>
            <button onClick={() => navigate(days)} className="p-1.5 rounded-lg hover:bg-gray-100" title="Вперед (→)"><ChevronRight className="h-4 w-4" /></button>

            {/* Date display */}
            <button onClick={() => setShowDatePicker(true)} className="flex items-center gap-1 px-2.5 py-1 text-sm font-semibold text-gray-700 rounded-lg hover:bg-gray-50">
              <Calendar className="h-4 w-4 text-gray-400" />
              {format(dp(startDate), "dd MMM", { locale: uk })} – {format(addDays(dp(startDate), days - 1), "dd MMM yyyy", { locale: uk })}
            </button>

            <div className="h-5 w-px bg-gray-200 mx-0.5" />

            {/* Range presets */}
            <div className="flex gap-0.5">
              {presets.map(p => (
                <button key={p.days} onClick={() => setDays(p.days)}
                  className={`px-2 py-1 text-xs font-medium rounded-md transition ${days === p.days ? "bg-blue-600 text-white" : "text-gray-500 hover:bg-gray-100"}`}>
                  {p.label}
                </button>
              ))}
            </div>

            <div className="h-5 w-px bg-gray-200 mx-0.5" />

            {/* Zoom */}
            <button onClick={zoomOut} className="p-1.5 rounded-lg hover:bg-gray-100" title="Зменшити (- або Ctrl+колесо)"><ZoomOut className="h-4 w-4" /></button>
            <span className="text-xs text-gray-400 w-7 text-center">{dayW}px</span>
            <button onClick={zoomIn} className="p-1.5 rounded-lg hover:bg-gray-100" title="Збільшити (+ або Ctrl+колесо)"><ZoomIn className="h-4 w-4" /></button>

            <div className="h-5 w-px bg-gray-200 mx-0.5" />

            {/* Row density */}
            <div className="flex gap-0.5">
              {(["compact","normal","extended"] as const).map(m => (
                <button key={m} onClick={() => { setRowMode(m); setCompact(false); }}
                  className={`px-2 py-1 text-xs rounded-md transition ${rowMode === m && !compact ? "bg-gray-700 text-white" : "text-gray-500 hover:bg-gray-100"}`}>
                  {m === "compact" ? "S" : m === "normal" ? "M" : "L"}
                </button>
              ))}
            </div>

            {/* Booking search */}
            <div className="relative">
              <Search className="absolute left-2 top-1.5 h-3.5 w-3.5 text-gray-400" />
              <Input ref={searchRef} className="pl-7 pr-12 h-7 text-xs w-52" placeholder="Гість, телефон, #бронь  ( / )"
                value={bkQuery}
                onChange={e => setBkQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter") { e.preventDefault(); jumpToMatch(e.shiftKey ? -1 : 1); }
                  if (e.key === "Escape") { setBkQuery(""); (e.target as HTMLInputElement).blur(); }
                }} />
              {bkQuery && (
                <span className="absolute right-2 top-1.5 text-[10px] text-gray-400 tabular-nums">
                  {matches.length ? (curMatch ? `${curMatch}/${matches.length}` : `${matches.length}`) : "0"}
                </span>
              )}
            </div>

            {/* Filters */}
            <button onClick={() => setShowFilters(v => !v)}
              className={`flex items-center gap-1 px-2 py-1 text-xs rounded-lg transition ${showFilters ? "bg-blue-50 text-blue-700" : "text-gray-500 hover:bg-gray-100"}`}>
              <Filter className="h-3.5 w-3.5" /> Фільтри
              {(filterProp !== "all" || filterCat !== "all" || filterStatus !== "all" || filterSearch) && (
                <span className="bg-blue-600 text-white text-[9px] rounded-full px-1">!</span>
              )}
            </button>

            {/* Groups settings */}
            <button onClick={() => setShowGroups(v => !v)}
              className={`flex items-center gap-1 px-2 py-1 text-xs rounded-lg transition ${showGroups ? "bg-violet-50 text-violet-700" : "text-gray-500 hover:bg-gray-100"}`}>
              <Layers className="h-3.5 w-3.5" /> Групи
            </button>

            {/* Overlay */}
            <Select value={overlay} onValueChange={v => setOverlay(v as Overlay)}>
              <SelectTrigger className="h-7 w-36 text-xs">
                <Layers className="h-3.5 w-3.5 mr-1 text-gray-400" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.entries(OVERLAY_LABELS) as [Overlay, string][]).map(([v, l]) => (
                  <SelectItem key={v} value={v} className="text-xs">{l}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Refresh */}
            <button onClick={() => loadData()} className="p-1.5 rounded-lg hover:bg-gray-100 ml-auto" title="Оновити">
              <RefreshCw className={`h-4 w-4 text-gray-400 ${refreshing ? "animate-spin" : ""}`} />
            </button>

            {/* Add booking */}
            <Button size="sm" className="h-7 text-xs bg-blue-600 hover:bg-blue-700" onClick={() => setNewBk({ open: true })} title="Нове бронювання (N)">
              <Plus className="h-3.5 w-3.5 mr-1" /> Бронювання
            </Button>
            <Button size="sm" variant="outline" className="h-7 text-xs border-violet-200 text-violet-700 hover:bg-violet-50" onClick={() => setGroupBooking({ open: true })}>
              <Users className="h-3.5 w-3.5 mr-1" /> Групове
            </Button>
          </div>

          {/* Filters row */}
          {showFilters && (
            <div className="flex items-center gap-2 mt-2 pt-2 border-t border-gray-100 flex-wrap">
              <div className="relative">
                <Search className="absolute left-2 top-1.5 h-3.5 w-3.5 text-gray-400" />
                <Input className="pl-7 h-7 text-xs w-36" placeholder="Пошук номеру…" value={filterSearch} onChange={e => setFilterSearch(e.target.value)} />
              </div>
              <Select value={filterProp} onValueChange={setFilterProp}>
                <SelectTrigger className="h-7 w-36 text-xs"><SelectValue placeholder="Всі об'єкти" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="text-xs">Всі об'єкти</SelectItem>
                  {properties.map(p => <SelectItem key={p.id} value={p.id} className="text-xs">{p.name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={filterCat} onValueChange={setFilterCat}>
                <SelectTrigger className="h-7 w-32 text-xs"><SelectValue placeholder="Категорія" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="text-xs">Всі категорії</SelectItem>
                  {categories.map(c => <SelectItem key={c} value={c} className="text-xs">{c}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={filterStatus} onValueChange={setFilterStatus}>
                <SelectTrigger className="h-7 w-40 text-xs"><SelectValue placeholder="Статус" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="text-xs">Всі статуси</SelectItem>
                  <SelectItem value="debt" className="text-xs">З боргом</SelectItem>
                  {statusOptions.map(([k, def]) => <SelectItem key={k} value={k} className="text-xs">{def.label}</SelectItem>)}
                </SelectContent>
              </Select>
              {(filterProp !== "all" || filterCat !== "all" || filterStatus !== "all" || filterSearch) && (
                <button onClick={() => { setFilterProp("all"); setFilterCat("all"); setFilterStatus("all"); setFilterSearch(""); }}
                  className="text-xs text-red-500 hover:text-red-700 flex items-center gap-1">
                  <X className="h-3 w-3" /> Скинути
                </button>
              )}
              <span className="text-xs text-gray-400 ml-auto">{filteredUnits.length} об'єктів</span>
            </div>
          )}
        </div>

        {/* ─── BOOKING HOVER CARD ─────────────────────────────────────── */}
        {hoveredBk && !dragging && !ctxMenu && (() => {
          const { bk, x, y } = hoveredBk;
          const status = getStatusFromBooking(bk);
          const def = STATUS_DEF[status] || STATUS_DEF.confirmed;
          const total = Number(bk.totalAmount || 0);
          const paid = Number(bk.paidAmount || 0);
          const balance = total - paid;
          const uah = (n: number) => new Intl.NumberFormat("uk-UA", { style: "currency", currency: "UAH", maximumFractionDigits: 0 }).format(n);
          const fmt = (s: string) => format(parseISO(s), "d MMM", { locale: uk });
          const tooltipW = 232;
          const tooltipH = 190;
          const left = x + 14 + tooltipW > window.innerWidth ? x - tooltipW - 8 : x + 14;
          const top  = y + 14 + tooltipH > window.innerHeight ? y - tooltipH - 8 : y + 14;
          return (
            <div className="fixed z-[9999] pointer-events-none" style={{ left, top }}>
              <div className="bg-white border border-gray-200 rounded-xl shadow-xl w-56 overflow-hidden">
                <div className={`px-3 py-2 flex items-center gap-2 ${def.bg}`}>
                  <span className={`text-[11px] font-bold ${def.text}`}>{def.label}</span>
                  <span className={`text-[11px] ${def.text} opacity-80 ml-auto`}>#{bk.id}</span>
                </div>
                <div className="px-3 py-2.5 space-y-1.5">
                  <p className="text-sm font-semibold text-gray-800 truncate">{bk.guestName || "—"}</p>
                  {bk.groupBookingId && (
                    <p className="text-[11px] text-violet-600 font-medium flex items-center gap-1"><Users className="h-3 w-3" /> Групове{bk.groupName ? `: ${bk.groupName}` : ""}</p>
                  )}
                  {isSameDayBk(bk) ? (
                    <div className="space-y-0.5 text-xs text-gray-500">
                      <div className="font-medium text-gray-700">{fmt(bk.checkIn)}</div>
                      {bk.checkinTime && (
                        <div className="flex items-center gap-1">
                          <span className="text-indigo-500 font-semibold tabular-nums">{bk.checkinTime} – {bk.checkoutTime || "—"}</span>
                          <span className="ml-auto bg-indigo-50 text-indigo-600 text-[9px] font-bold px-1.5 py-0.5 rounded-full">SPA / slot</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 text-xs text-gray-500">
                      <span>{fmt(bk.checkIn)}</span>
                      <span className="text-gray-300">→</span>
                      <span>{fmt(bk.checkOut)}</span>
                      <span className="ml-auto text-gray-400">{bk.nights}н · {bk.guestsCount || 1} гост.</span>
                    </div>
                  )}
                  {bk.phone && <div className="text-xs text-gray-500 tabular-nums">{bk.phone}</div>}
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-500">Сума</span>
                    <span className="font-semibold text-gray-800">{uah(total)}</span>
                  </div>
                  {paid > 0 && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-gray-500">Оплачено</span>
                      <span className="font-semibold text-emerald-600">{uah(paid)}</span>
                    </div>
                  )}
                  {balance > 0 && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-gray-500">Залишок</span>
                      <span className="font-semibold text-red-500">{uah(balance)}</span>
                    </div>
                  )}
                  {canDragBk(bk) && (
                    <p className="text-[10px] text-gray-400 pt-1 border-t border-gray-100">Тягніть, щоб перемістити · краї — змінити дати · ПКМ — меню</p>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

        {/* ─── CHESS GRID ──────────────────────────────────────────────── */}
        <div className="flex-1 overflow-hidden flex relative">

          {/* Sticky left sidebar */}
          <div className="flex-shrink-0 z-20" style={{ width: SIDEBAR_W }}>
            {/* Corner */}
            <div className="bg-gray-50 border-b border-r border-gray-200 flex flex-col" style={{ height: HEADER_H + AVAIL_H }}>
              <div className="flex-1 flex items-end px-2 pb-2">
                <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">Номер</span>
              </div>
              <div className="flex items-center px-2 border-t border-gray-200 text-[9px] font-semibold text-gray-400 uppercase tracking-wider" style={{ height: AVAIL_H }}>
                Вільно
              </div>
            </div>
            {/* Unit names — scrollable vertically but synced */}
            <div ref={sidebarRef} className="overflow-hidden border-r border-gray-200 bg-white" style={{ height: `calc(100% - ${HEADER_H + AVAIL_H}px)` }}>
              {rows.map((row, i) => {
                if (row.type === "group") {
                  return (
                    <div key={i} className="flex items-center px-2 bg-gray-100 border-b border-gray-200" style={{ height: CAT_H }}>
                      <span className="text-[10px] font-bold text-gray-600 uppercase tracking-wider truncate">{row.label}</span>
                    </div>
                  );
                }
                if (row.type === "subgroup") {
                  return (
                    <div key={i} className="flex items-center gap-1 px-3 bg-gray-50 border-b border-gray-200" style={{ height: CAT_H }}>
                      <span className="text-[9px] font-semibold text-indigo-500 uppercase tracking-wide truncate">▸ {row.label}</span>
                    </div>
                  );
                }
                const u = row.unit;
                const hk = u.housekeepingStatus as string | null;
                const isGhostRow = ghost && ghost.unitId === u.id;
                return (
                  <div key={i}
                    className={`flex items-center gap-1 px-2 border-b border-gray-100 transition-colors cursor-default
                      ${isGhostRow ? (ghost!.conflict ? "bg-red-50" : "bg-blue-50") : overlay === "housekeeping" && hk === "dirty" ? "bg-red-50/60" : overlay === "housekeeping" && hk === "in_progress" ? "bg-amber-50/60" : "hover:bg-blue-50/30"}`}
                    style={{ height: rowH }}
                    title={[u.name, u.category, u.maxCapacity ? `до ${u.maxCapacity} гост.` : null].filter(Boolean).join(" · ")}>
                    <p className="text-xs font-semibold text-gray-800 truncate leading-tight flex-1 min-w-0">{u.name}</p>
                    {hk && (
                      <button type="button"
                        onClick={() => cycleHousekeeping(u)}
                        className={`flex-shrink-0 rounded-full ring-offset-1 hover:ring-2 hover:ring-gray-300 ${HK_DOT[hk] || "bg-gray-300"} ${overlay === "housekeeping" ? "w-2.5 h-2.5" : "w-2 h-2 opacity-70"}`}
                        title={`${HK_LABEL[hk] || hk} — клік, щоб змінити`} />
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Scrollable grid area */}
          <div className="flex-1 overflow-hidden flex flex-col">
            {/* Date header + availability row */}
            <div ref={headerRef} className="overflow-hidden flex-shrink-0 border-b border-gray-200 bg-gray-50" style={{ height: HEADER_H + AVAIL_H }}>
              <div className="flex" style={{ width: totalW, height: HEADER_H }}>
                {dates.map((d, i) => {
                  const isToday = d === today;
                  const isWeekend = [0, 6].includes(dp(d).getDay());
                  const occ = overlay === "heatmap" ? (availability[i]?.pct || 0) : 0;
                  const isMonthStart = dp(d).getDate() === 1 || i === 0;
                  return (
                    <div key={d} className={`flex-shrink-0 flex flex-col items-center justify-end pb-2 border-r border-gray-200 transition-colors relative ${isWeekend && !isToday ? "bg-rose-50/30" : ""}`}
                      style={{ width: dayW }}>
                      {isMonthStart && (
                        <span className="absolute top-2 left-1.5 text-[10px] font-bold text-gray-400 uppercase tracking-wider">{fmtMonth(d)}</span>
                      )}
                      {isToday && <div className="absolute top-0 left-0 right-0 bottom-0 bg-blue-50/80 border-x border-blue-300" />}
                      {overlay === "heatmap" && occ > 0 && (
                        <div className="absolute bottom-0 left-0 right-0" style={{ height: `${occ * 100}%`, background: `rgba(239,68,68,${occ * 0.5})`, opacity: 0.5 }} />
                      )}
                      <span className={`text-[10px] font-medium leading-none relative z-10 ${isToday ? "text-blue-500 font-semibold" : isWeekend ? "text-rose-400" : "text-gray-400"}`}>{fmtWeekday(d)}</span>
                      <span className={`text-base font-bold leading-none mt-0.5 relative z-10 ${isToday ? "text-blue-700" : isWeekend ? "text-rose-600" : "text-gray-700"}`}>{fmtDay(d)}</span>
                      {isToday && <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-500 z-20" />}
                    </div>
                  );
                })}
              </div>
              <div className="flex border-t border-gray-200" style={{ width: totalW, height: AVAIL_H }}>
                {availability.map(a => {
                  const cls = a.free === 0 ? "bg-red-100 text-red-700" : a.pct >= 0.8 ? "bg-amber-50 text-amber-700" : "text-emerald-700";
                  return (
                    <div key={a.date} className={`flex-shrink-0 flex items-center justify-center border-r border-gray-200 text-[10px] font-semibold tabular-nums ${cls}`}
                      style={{ width: dayW }}
                      title={`${format(dp(a.date), "d MMMM", { locale: uk })}: вільно ${a.free} з ${filteredUnits.length}, завантаження ${Math.round(a.pct * 100)}%`}>
                      {dayW >= 52 ? `${a.free} · ${Math.round(a.pct * 100)}%` : a.free}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Grid body */}
            <div ref={gridRef} className="flex-1 overflow-auto" onScroll={onGridScroll}>
              <div className={`select-none ${dragging ? "cursor-grabbing" : ""}`} style={{ width: totalW, height: totalH, position: "relative" }}>
                {/* Background columns: weekends, today, heatmap */}
                <div className="absolute inset-0 flex pointer-events-none">
                  {dates.map((d, i) => {
                    const isToday = d === today;
                    const isWeekend = [0, 6].includes(dp(d).getDay());
                    const occPct = overlay === "heatmap" ? (availability[i]?.pct || 0) : 0;
                    return (
                      <div key={d} className={`flex-shrink-0 h-full border-r border-gray-100 ${isToday ? "bg-blue-50/40" : isWeekend ? "bg-rose-50/25" : ""}`}
                        style={{ width: dayW, background: occPct > 0 ? `rgba(239,68,68,${occPct * 0.18})` : undefined }} />
                    );
                  })}
                </div>
                {/* Current-time line */}
                {todayIdx >= 0 && todayIdx < dates.length && (
                  <div className="absolute top-0 bottom-0 w-px bg-blue-500/70 z-[15] pointer-events-none" style={{ left: todayIdx * dayW + Math.round(dayW * nowFrac) }} />
                )}

                {rowLayout.map(({ row, top, h }, ri) => {
                  if (row.type !== "unit") {
                    return (
                      <div key={ri} className={`absolute left-0 border-b border-gray-200 ${row.type === "group" ? "bg-gray-100" : "bg-gray-50"}`}
                        style={{ top, height: h, width: totalW }} />
                    );
                  }
                  const u = row.unit;
                  const unitBookings = (bookingMap.get(u.id) || []).filter(statusMatches);
                  const unitBlocks = blocksByUnit.get(u.id) || [];
                  const hk = u.housekeepingStatus;

                  return (
                    <div key={ri}
                      className={`absolute left-0 border-b border-gray-100 hover:bg-blue-50/20 cursor-cell ${overlay === "housekeeping" && hk === "dirty" ? "bg-red-50/40" : overlay === "housekeeping" && hk === "in_progress" ? "bg-amber-50/40" : ""}`}
                      style={{ top, height: h, width: totalW, touchAction: "pan-x pan-y" }}
                      onPointerDown={(e) => onRowPointerDown(u.id, e)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        const { idx } = pointToCell(e.clientX, e.clientY);
                        const date = dates[idx];
                        if (date && cellIsFree(u.id, date)) setCtxMenu({ x: e.clientX, y: e.clientY, kind: "cell", unitId: u.id, date });
                      }}
                    >
                      {unitBookings.map(b => {
                        const status = getStatusFromBooking(b);
                        const def = STATUS_DEF[status] || STATUS_DEF.confirmed;
                        const paid = overlay === "payment";
                        const paymentBg = paid ? (b.paymentStatus === "paid" ? "bg-emerald-500" : b.paymentStatus === "partial" ? "bg-orange-400" : "bg-red-400") : "";
                        const isDragSource = ghost?.bookingId === b.id;
                        const isGroupHover = !!hoverGroup && b.groupBookingId === hoverGroup;
                        const highlight = flashId === b.id
                          ? "ring-4 ring-yellow-400 animate-pulse z-[16]"
                          : matchIds.has(b.id) ? "ring-2 ring-yellow-400 z-[14]"
                          : isGroupHover ? "ring-2 ring-violet-500 ring-offset-1 z-[14]" : "";
                        const commonHandlers = {
                          onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); setHoveredBk(null); setCtxMenu({ x: e.clientX, y: e.clientY, kind: "booking", booking: b }); },
                          onMouseEnter: (e: React.MouseEvent) => { if (!drag.current?.active) setHoveredBk({ bk: b, x: e.clientX, y: e.clientY }); if (b.groupBookingId) setHoverGroup(b.groupBookingId); },
                          onMouseMove: (e: React.MouseEvent) => setHoveredBk(hv => hv ? { ...hv, x: e.clientX, y: e.clientY } : null),
                          onMouseLeave: () => { setHoveredBk(null); setHoverGroup(null); },
                        };

                        // ── Same-day (SPA/джакузі/басейн) ──────────────────
                        if (isSameDayBk(b)) {
                          const dateIdx = dayIdx(b.checkIn);
                          if (dateIdx < 0 || dateIdx >= dates.length) return null;
                          const parseHHMM = (t: string | null) => {
                            if (!t) return null;
                            const [hh, mm] = t.split(":").map(Number);
                            return (hh + mm / 60) / 24;
                          };
                          const tIn  = parseHHMM(b.checkinTime);
                          const tOut = parseHHMM(b.checkoutTime);
                          const hasValidTime = tIn !== null && tOut !== null && tOut > tIn;
                          const cellLeft = dateIdx * dayW;
                          const barLeft = hasValidTime ? cellLeft + Math.round(dayW * tIn!) + 1 : cellLeft + 2;
                          const barRight = hasValidTime ? cellLeft + Math.round(dayW * tOut!) - 1 : cellLeft + dayW - 2;
                          const barWidth = Math.max(4, barRight - barLeft);
                          return (
                            <div key={b.id}
                              className={`absolute rounded-md border cursor-pointer select-none overflow-hidden flex items-center transition-shadow hover:brightness-90 hover:shadow-md z-10
                                ${paid ? paymentBg + " text-white border-transparent" : `${def.bg} ${def.text} ${def.border}`} ${highlight}`}
                              style={{ left: barLeft, width: barWidth, top: 2, bottom: 2 }}
                              onPointerDown={(e) => onBarPointerDown(b, "tap", e)}
                              {...commonHandlers}
                            >
                              {barWidth > 20 && (
                                <div className="flex flex-col justify-center px-1.5 min-w-0 w-full leading-tight">
                                  {barWidth > 36 && b.checkinTime && (
                                    <span className="text-[9px] opacity-80 font-medium tabular-nums">{b.checkinTime}–{b.checkoutTime}</span>
                                  )}
                                  {barWidth > 48 && (
                                    <span className="text-[10px] font-bold truncate">{b.guestName?.split(" ")[0] || "—"}</span>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        }

                        // ── Multi-day bookings ───────────────────────────────
                        const geo = barGeom(b.checkIn, b.checkOut);
                        if (!geo) return null;
                        const { left: barLeft, width: barWidth, overflow: isOverflow, underflow: isUnderflow } = geo;
                        const draggable = canDragBk(b);
                        const resizableL = canChangeCheckIn(b) && !isOverflow && barWidth > 24;
                        const resizableR = draggable && !isUnderflow && barWidth > 24;
                        const balance = bkBalance(b);

                        return (
                          <div key={b.id}
                            className={`absolute top-1 bottom-1 rounded-md border select-none overflow-hidden flex items-center transition-shadow hover:brightness-95 hover:shadow-md z-10
                              ${draggable ? "cursor-grab" : "cursor-pointer"}
                              ${paid ? paymentBg + " text-white border-transparent" : `${def.bg} ${def.text} ${def.border}`}
                              ${isDragSource ? "opacity-40" : ""}
                              ${isOverflow ? "rounded-l-none" : ""} ${isUnderflow ? "rounded-r-none" : ""} ${highlight}`}
                            style={{ left: barLeft, width: barWidth, touchAction: dragging ? "none" : "pan-x pan-y" }}
                            onPointerDown={(e) => onBarPointerDown(b, "move", e)}
                            {...commonHandlers}
                          >
                            {(def.pattern === "striped" || def.pattern === "cancelled") && (
                              <div className="absolute inset-0 opacity-20"
                                style={{ backgroundImage: def.pattern === "cancelled" ? "repeating-linear-gradient(-45deg,#ef4444 0,#ef4444 2px,transparent 0,transparent 8px)" : "repeating-linear-gradient(45deg,rgba(0,0,0,0.3) 0,rgba(0,0,0,0.3) 2px,transparent 0,transparent 8px)", backgroundSize: "8px 8px" }} />
                            )}
                            {/* Group marker */}
                            {b.groupBookingId && <div className="absolute left-0 top-0 bottom-0 w-1 bg-violet-600/80" />}
                            {/* Debt marker */}
                            {balance > 0 && b.status === "checked_in" && <div className="absolute right-0 top-0 w-0 h-0 border-t-[7px] border-l-[7px] border-t-red-600 border-l-transparent" title="Є борг" />}

                            {barWidth > 30 && (
                              <div className="flex items-center gap-1 px-1.5 min-w-0 w-full pointer-events-none">
                                {barWidth > 42 && (
                                  <span className="text-[11px] font-semibold truncate leading-tight flex-1">
                                    {b.guestName?.split(" ")[0] || "—"}
                                    {barWidth > 80 && b.guestName?.split(" ")[1] ? ` ${b.guestName.split(" ")[1][0]}.` : ""}
                                  </span>
                                )}
                                {barWidth > 120 && <span className="text-[9px] opacity-60 flex-shrink-0">{b.nights}н</span>}
                              </div>
                            )}
                            {barWidth <= 30 && (
                              <div className="w-full h-full flex items-center justify-center pointer-events-none">
                                <div className="w-1.5 h-1.5 rounded-full bg-current opacity-70" />
                              </div>
                            )}

                            {/* Resize handles */}
                            {resizableL && (
                              <div className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-black/15"
                                onPointerDown={(e) => onBarPointerDown(b, "resize-l", e)} />
                            )}
                            {resizableR && (
                              <div className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-black/15"
                                onPointerDown={(e) => onBarPointerDown(b, "resize-r", e)} />
                            )}
                          </div>
                        );
                      })}

                      {/* Block bars */}
                      {unitBlocks.map(bl => {
                        const geo = barGeom(bl.start_date, bl.end_date);
                        if (!geo) return null;
                        const statusKey = bl.block_type === "renovation" || bl.block_type === "maintenance" ? "maintenance" : bl.block_type === "owner_stay" ? "owner" : "blocked";
                        const def = STATUS_DEF[statusKey];
                        return (
                          <div key={`bl-${bl.id}`}
                            className={`absolute top-1 bottom-1 rounded-md border flex items-center overflow-hidden opacity-80 z-10 cursor-context-menu ${def.bg} ${def.text} ${def.border}`}
                            style={{ left: geo.left, width: geo.width }}
                            title={`${bl.title || def.label}${bl.reason ? ` — ${bl.reason}` : ""} · ПКМ — зняти`}
                            onPointerDown={(e) => e.stopPropagation()}
                            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setCtxMenu({ x: e.clientX, y: e.clientY, kind: "block", block: bl }); }}>
                            <div className="absolute inset-0 opacity-20"
                              style={{ backgroundImage: "repeating-linear-gradient(45deg,rgba(0,0,0,0.4) 0,rgba(0,0,0,0.4) 2px,transparent 0,transparent 8px)", backgroundSize: "8px 8px" }} />
                            {geo.width > 50 && (
                              <span className="px-1.5 text-[9px] font-bold uppercase tracking-wide truncate z-10">{bl.title || def.label}</span>
                            )}
                          </div>
                        );
                      })}

                      {/* Drag / create ghost */}
                      {ghost && ghost.unitId === u.id && (() => {
                        const geo = barGeom(ghost.checkIn, ghost.checkOut);
                        if (!geo) return null;
                        const n = nightsOf(ghost.checkIn, ghost.checkOut);
                        return (
                          <div className={`absolute top-1 bottom-1 rounded-md border-2 border-dashed z-20 pointer-events-none flex items-center justify-center gap-1 shadow-lg
                              ${ghost.conflict ? "bg-red-200/80 border-red-500 text-red-800" : "bg-blue-200/80 border-blue-500 text-blue-800"}`}
                            style={{ left: geo.left, width: geo.width }}>
                            {geo.width > 24 && (
                              <span className="text-[10px] font-bold truncate px-1">
                                {ghost.conflict ? "Зайнято" : geo.width > 110
                                  ? `${format(dp(ghost.checkIn), "d MMM", { locale: uk })} → ${format(dp(ghost.checkOut), "d MMM", { locale: uk })} · ${n}н`
                                  : `${n}н`}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* ─── Status legend ──────────────────────────────────────────── */}
        <div className="flex-shrink-0 border-t border-gray-200 bg-gray-50 px-3 py-1.5 flex items-center gap-2 overflow-x-auto">
          <span className="text-[10px] text-gray-400 font-medium mr-1 flex-shrink-0">Статуси:</span>
          {statusOptions.map(([key, def]) => (
            <button key={key} type="button"
              onClick={() => setFilterStatus(s => s === key ? "all" : key)}
              className={`flex items-center gap-1 flex-shrink-0 rounded px-1 ${filterStatus === key ? "bg-white ring-1 ring-blue-400" : "hover:bg-white"}`}
              title="Клік — показати лише цей статус">
              <div className={`w-3 h-3 rounded-sm ${def.bg} border ${def.border} flex-shrink-0`} />
              <span className="text-[10px] text-gray-500">{def.label}</span>
            </button>
          ))}
          <div className="flex items-center gap-1 flex-shrink-0 ml-1">
            <div className="w-1 h-3 bg-violet-600 rounded-sm" />
            <span className="text-[10px] text-gray-500">Групове</span>
          </div>
          <span className="text-[10px] text-gray-300 ml-2 flex-shrink-0">· Тягніть бронь — перемістити · краї — дати · ПКМ — меню · T сьогодні · ←→ тиждень (Shift — день) · Ctrl+колесо зум · / пошук · N нова</span>
        </div>
      </div>

      {/* ─── CONTEXT MENU ───────────────────────────────────────────────── */}
      {ctxMenu && (() => {
        const W = 220;
        const left = Math.min(ctxMenu.x, window.innerWidth - W - 8);
        const top = Math.min(ctxMenu.y, window.innerHeight - 260);
        const Item = ({ icon: Icon, label, onClick, danger, disabled }: any) => (
          <button type="button" disabled={disabled}
            onClick={() => { setCtxMenu(null); onClick(); }}
            className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left disabled:opacity-40 ${danger ? "text-red-600 hover:bg-red-50" : "text-gray-700 hover:bg-gray-100"}`}>
            <Icon className="h-3.5 w-3.5 flex-shrink-0" /> {label}
          </button>
        );
        let content: React.ReactNode = null;
        if (ctxMenu.kind === "booking") {
          const b = ctxMenu.booking;
          const canIn = ["pending", "confirmed"].includes(b.status) && b.checkIn <= today;
          const canOut = b.status === "checked_in";
          const canCancel = !["checked_in", "checked_out", "cancelled"].includes(b.status);
          content = (<>
            <div className="px-3 py-1.5 border-b border-gray-100">
              <p className="text-xs font-semibold text-gray-800 truncate">{b.guestName}</p>
              <p className="text-[10px] text-gray-400">#{b.id} · {format(dp(b.checkIn), "d MMM", { locale: uk })} → {format(dp(b.checkOut), "d MMM", { locale: uk })}</p>
            </div>
            <Item icon={Eye} label="Відкрити картку" onClick={() => setDetailBk(b)} />
            {canIn && <Item icon={LogIn} label="Check-in" onClick={() => doCheckin(b.id)} />}
            {canOut && <Item icon={LogOut} label="Check-out" onClick={() => doCheckout(b.id)} />}
            {bkBalance(b) > 0 && <Item icon={Banknote} label={`Прийняти оплату (${fmtMoney(bkBalance(b))} ₴)`} onClick={() => setDetailBk(b)} />}
            {b.phone && <Item icon={Phone} label="Скопіювати телефон" onClick={() => { navigator.clipboard?.writeText(b.phone); toast({ title: "Телефон скопійовано" }); }} />}
            {b.groupBookingId && <Item icon={Users} label="Показати всю групу" onClick={() => { setBkQuery(b.groupName || b.guestName || ""); }} />}
            {canCancel && <Item icon={X} label="Скасувати бронювання" danger onClick={() => doCancel(b.id)} />}
          </>);
        } else if (ctxMenu.kind === "cell") {
          const { unitId, date } = ctxMenu;
          const unit = unitById.get(unitId);
          content = (<>
            <div className="px-3 py-1.5 border-b border-gray-100">
              <p className="text-xs font-semibold text-gray-800 truncate">{unit?.name}</p>
              <p className="text-[10px] text-gray-400">{format(dp(date), "EEEE, d MMMM", { locale: uk })}</p>
            </div>
            <Item icon={Plus} label="Нове бронювання" onClick={() => setNewBk({ open: true, unitId, checkIn: date, checkOut: ds(addDays(dp(date), 1)) })} />
            <Item icon={Users} label="Групове бронювання з цієї дати" onClick={() => setGroupBooking({ open: true, checkIn: date })} />
            <Item icon={Hammer} label="Заблокувати на ніч (ремонт)" onClick={() => createBlock(unitId, date, "renovation")} />
            <Item icon={Lock} label="Заблокувати на ніч (інше)" onClick={() => createBlock(unitId, date, "other")} />
          </>);
        } else {
          const bl = ctxMenu.block;
          content = (<>
            <div className="px-3 py-1.5 border-b border-gray-100">
              <p className="text-xs font-semibold text-gray-800 truncate">{bl.title || "Блокування"}</p>
              <p className="text-[10px] text-gray-400">{format(dp(bl.start_date), "d MMM", { locale: uk })} → {format(dp(bl.end_date), "d MMM", { locale: uk })}</p>
            </div>
            <Item icon={X} label="Зняти блокування" danger onClick={() => removeBlock(bl)} />
          </>);
        }
        return (
          <div ref={ctxRef} className="fixed z-[10000] bg-white border border-gray-200 rounded-xl shadow-2xl py-1 overflow-hidden"
            style={{ left, top, width: W }}
            onContextMenu={e => e.preventDefault()}>
            {content}
          </div>
        );
      })()}

      {/* ─── MOVE / RESIZE CONFIRMATION ─────────────────────────────────── */}
      <Dialog open={!!pendingMove} onOpenChange={(o) => { if (!o && !pendingMove?.saving) setPendingMove(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Змінити бронювання #{pendingMove?.booking.id}</DialogTitle></DialogHeader>
          {pendingMove && (() => {
            const b = pendingMove.booking;
            const fromUnit = unitById.get(b.unitId)?.name || `#${b.unitId}`;
            const toUnit = unitById.get(pendingMove.unitId)?.name || `#${pendingMove.unitId}`;
            const nOld = nightsOf(b.checkIn, b.checkOut);
            const nNew = nightsOf(pendingMove.checkIn, pendingMove.checkOut);
            const f = (s: string) => format(dp(s), "d MMM yyyy", { locale: uk });
            const priceDiffers = pendingMove.price !== null && pendingMove.price !== Number(b.totalAmount);
            return (
              <div className="space-y-3 text-sm">
                <p className="font-semibold text-gray-800">{b.guestName}</p>
                <div className="grid grid-cols-[auto_1fr_1fr] gap-x-3 gap-y-1 text-xs">
                  <span />
                  <span className="text-gray-400 font-semibold uppercase text-[10px]">Було</span>
                  <span className="text-blue-600 font-semibold uppercase text-[10px]">Стане</span>
                  <span className="text-gray-500">Номер</span>
                  <span>{fromUnit}</span>
                  <span className={toUnit !== fromUnit ? "font-semibold text-blue-700" : ""}>{toUnit}</span>
                  <span className="text-gray-500">Заїзд</span>
                  <span>{f(b.checkIn)}</span>
                  <span className={pendingMove.checkIn !== b.checkIn ? "font-semibold text-blue-700" : ""}>{f(pendingMove.checkIn)}</span>
                  <span className="text-gray-500">Виїзд</span>
                  <span>{f(b.checkOut)}</span>
                  <span className={pendingMove.checkOut !== b.checkOut ? "font-semibold text-blue-700" : ""}>{f(pendingMove.checkOut)}</span>
                  <span className="text-gray-500">Ночей</span>
                  <span>{nOld}</span>
                  <span className={nNew !== nOld ? "font-semibold text-blue-700" : ""}>{nNew}</span>
                  <span className="text-gray-500">Сума</span>
                  <span>{fmtMoney(Number(b.totalAmount))} ₴</span>
                  <span>{pendingMove.priceLoading ? <Loader2 className="h-3 w-3 animate-spin inline" /> : pendingMove.price !== null ? `${fmtMoney(pendingMove.price)} ₴ за тарифом` : "—"}</span>
                </div>
                {priceDiffers && (
                  <label className="flex items-start gap-2 text-xs bg-amber-50 border border-amber-200 rounded-lg p-2 cursor-pointer">
                    <input type="checkbox" className="mt-0.5" checked={pendingMove.updatePrice}
                      onChange={e => setPendingMove(p => p ? { ...p, updatePrice: e.target.checked } : p)} />
                    <span>Перерахувати суму за тарифом: <b>{fmtMoney(pendingMove.price!)} ₴</b> замість {fmtMoney(Number(b.totalAmount))} ₴
                      {Number(b.paidAmount) > 0 && <span className="block text-amber-700">Уже оплачено {fmtMoney(Number(b.paidAmount))} ₴</span>}
                    </span>
                  </label>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <Button variant="outline" size="sm" disabled={pendingMove.saving} onClick={() => setPendingMove(null)}>Скасувати</Button>
                  <Button size="sm" className="bg-blue-600 hover:bg-blue-700" disabled={pendingMove.saving || pendingMove.priceLoading} onClick={confirmMove}>
                    {pendingMove.saving && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />} Підтвердити
                  </Button>
                </div>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* ─── BOOKING DETAIL DRAWER ──────────────────────────────────────── */}
      {detailBk && (
        <div className="fixed inset-0 z-50 flex justify-end" onClick={() => setDetailBk(null)}>
          <div className="w-full max-w-md bg-white shadow-2xl border-l border-gray-200 flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}>
            <BookingDrawer
              booking={detailBk}
              onClose={() => setDetailBk(null)}
              onCheckin={doCheckin}
              onCheckout={doCheckout}
              onCancel={doCancel}
              onPayment={doPayment}
            />
          </div>
        </div>
      )}

      {/* ─── NEW BOOKING DIALOG ─────────────────────────────────────────── */}
      <BookingDialog
        open={newBk.open}
        unitId={newBk.unitId}
        checkIn={newBk.checkIn}
        checkOut={newBk.checkOut}
        onClose={() => setNewBk({ open: false })}
        onSuccess={() => { setNewBk({ open: false }); loadData(); toast({ title: "Бронювання створено ✓" }); }}
      />
      <GroupBookingWizard
        open={groupBooking.open}
        checkIn={groupBooking.checkIn || startDate}
        checkOut={ds(addDays(dp(groupBooking.checkIn || startDate), 1))}
        onClose={() => setGroupBooking({ open: false })}
        onSuccess={() => { setGroupBooking({ open: false }); loadData(); }}
      />

      {/* Date picker */}
      <Dialog open={showDatePicker} onOpenChange={setShowDatePicker}>
        <DialogContent className="max-w-xs">
          <DialogHeader><DialogTitle>Перейти до дати</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div><Label className="text-xs">Початкова дата</Label>
              <Input type="date" value={startDate} onChange={e => e.target.value && setStartDate(e.target.value)} />
            </div>
            <div className="flex gap-2 flex-wrap">
              {[
                { label: "Пн цього тижня", val: ds(startOfWeek(new Date(), { weekStartsOn: 1 })) },
                { label: "-1 міс", val: ds(addDays(new Date(), -30)) },
                { label: "+1 міс", val: ds(addDays(new Date(), 30)) },
              ].map(p => (
                <Button key={p.label} variant="outline" size="sm" onClick={() => { setStartDate(p.val); setShowDatePicker(false); }}>{p.label}</Button>
              ))}
            </div>
            <Button className="w-full" onClick={() => setShowDatePicker(false)}>Закрити</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* ─── GROUPS PANEL ───────────────────────────────────────────────── */}
      {showGroups && (
        <GroupsPanel
          preferredPropertyId={filterProp === "all" ? undefined : Number(filterProp)}
          onClose={() => setShowGroups(false)}
          onSaved={() => loadData()}
        />
      )}
    </AppLayout>
  );
}

// ─── Booking Drawer ───────────────────────────────────────────────────────────
function BookingDrawer({ booking: b, onClose, onCheckin, onCheckout, onCancel, onPayment }: any) {
  const status = getStatusFromBooking(b);
  const def = STATUS_DEF[status] || STATUS_DEF.confirmed;
  const debt = parseFloat(b.totalAmount || 0) - parseFloat(b.paidAmount || 0);
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState<"cash" | "card">("cash");
  const [viaRegister, setViaRegister] = useState(false);
  const nights = b.nights || differenceInDays(dp(b.checkOut), dp(b.checkIn));

  return (
    <>
      <div className={`flex-shrink-0 p-4 ${def.bg} ${def.text}`}>
        <div className="flex items-start justify-between">
          <div>
            <p className="font-bold text-base">{b.guestName || "—"}</p>
            <p className="text-sm opacity-80 mt-0.5">{b.bookingRef || `#${b.id}`}</p>
            <div className="flex items-center gap-2 mt-1.5 flex-wrap">
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full bg-white/20 uppercase`}>{def.label}</span>
              <span className="text-xs opacity-80">{nights} ночей</span>
              {(b.payOnArrival || b.pay_on_arrival) && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-orange-400 text-white uppercase">Оплата при заїзді</span>
              )}
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        <InfoCard>
          <InfoRow label="Кімната/об'єкт" value={b.unitName || "—"} />
          <InfoRow label="Заїзд" value={`${b.checkIn} о ${b.checkinTime || "14:00"}`} />
          <InfoRow label="Виїзд" value={`${b.checkOut} о ${b.checkoutTime || "12:00"}`} />
          <InfoRow label="Гостей" value={`${b.guestsCount || 1} ос.`} />
          <InfoRow label="Джерело" value={b.source || "—"} />
          {b.phone && <InfoRow label="Телефон" value={b.phone} link={`tel:${b.phone}`} />}
          {b.email && <InfoRow label="Email" value={b.email} link={`mailto:${b.email}`} />}
        </InfoCard>

        <InfoCard>
          <InfoRow label="Сума" value={`${fmtMoney(parseFloat(b.totalAmount || 0))} ₴`} bold />
          <InfoRow label="Оплачено" value={`${fmtMoney(parseFloat(b.paidAmount || 0))} ₴`} />
          {debt > 10 && <InfoRow label="Борг" value={`${fmtMoney(debt)} ₴`} red />}
          <div className="w-full bg-gray-200 rounded-full h-1.5 mt-1">
            <div className="bg-emerald-400 h-1.5 rounded-full" style={{ width: `${Math.min(100, (parseFloat(b.paidAmount || 0) / Math.max(1, parseFloat(b.totalAmount || 1))) * 100)}%` }} />
          </div>
        </InfoCard>

        {b.internalNotes && (
          <div className="bg-orange-50 rounded-xl p-3 text-sm text-orange-800 border border-orange-200 flex items-center gap-2">
            <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
            {b.internalNotes}
          </div>
        )}
        {b.notes && (
          <div className="bg-amber-50 rounded-xl p-3 text-sm text-amber-800 border border-amber-200">{b.notes}</div>
        )}

        {/* Payment registration */}
        {debt > 0 && b.status !== "cancelled" && (
          <div className="bg-gray-50 rounded-xl p-3 space-y-2">
            <p className="text-xs font-semibold text-gray-600">Зареєструвати оплату</p>
            {/* Method toggle */}
            <div className="grid grid-cols-2 gap-1.5">
              <button type="button" onClick={() => setPayMethod("cash")}
                className={`flex items-center justify-center gap-1.5 h-9 rounded-lg border-2 text-xs font-semibold transition-all ${payMethod === "cash" ? "border-emerald-500 bg-emerald-50 text-emerald-700" : "border-gray-200 bg-white text-gray-500 hover:border-gray-300"}`}>
                <Banknote className="h-3.5 w-3.5" /> Готівка
              </button>
              <button type="button" onClick={() => { setPayMethod("card"); setViaRegister(false); }}
                className={`flex items-center justify-center gap-1.5 h-9 rounded-lg border-2 text-xs font-semibold transition-all ${payMethod === "card" ? "border-blue-500 bg-blue-50 text-blue-700" : "border-gray-200 bg-white text-gray-500 hover:border-gray-300"}`}>
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" /></svg>
                Картка (термінал)
              </button>
            </div>
            {/* Via register checkbox — only for cash */}
            {payMethod === "cash" && (
              <label className="flex items-center gap-2 cursor-pointer select-none px-0.5">
                <input type="checkbox" checked={viaRegister} onChange={e => setViaRegister(e.target.checked)}
                  className="w-4 h-4 rounded border-gray-300 text-emerald-600 focus:ring-emerald-500" />
                <span className="text-xs text-gray-600 font-medium">Провести через касу (фіскальний реєстратор)</span>
              </label>
            )}
            {/* Quick amounts */}
            <div className="flex gap-1 flex-wrap">
              {[debt, Math.round(debt / 2), 500, 1000, 2000].filter(v => v > 0 && v <= debt).map(v => (
                <button key={v} onClick={() => setPayAmt(String(v))}
                  className="text-xs px-2 py-1 bg-white border border-gray-300 rounded-lg hover:border-emerald-400 hover:text-emerald-700 font-medium transition">
                  {fmtMoney(v)} ₴
                </button>
              ))}
            </div>
            <div className="flex gap-2">
              <Input type="number" placeholder="Сума ₴" value={payAmt} onChange={e => setPayAmt(e.target.value)} className="text-sm h-9" />
              <Button size="sm"
                className={`h-9 flex-shrink-0 ${payMethod === "card" ? "bg-blue-600 hover:bg-blue-700" : "bg-emerald-600 hover:bg-emerald-700"}`}
                onClick={() => { if (!payAmt || parseFloat(payAmt) <= 0) return; onPayment(b.id, parseFloat(payAmt), payMethod, viaRegister); }}>
                {payMethod === "card" ? <svg className="h-3.5 w-3.5 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" /></svg> : <Banknote className="h-3.5 w-3.5 mr-1" />}
                {payMethod === "card" ? "Картка" : viaRegister ? "Готівка (каса)" : "Готівка"}
              </Button>
            </div>
          </div>
        )}

        {/* Quick actions */}
        <div className="space-y-2">
          <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest">Дії</p>
          <div className="grid grid-cols-2 gap-2">
            {b.status !== "checked_in" && b.status !== "checked_out" && b.status !== "cancelled" && (
              <ActionBtn icon={LogIn} label="Check-in" onClick={() => onCheckin(b.id)} color="green" />
            )}
            {b.status === "checked_in" && (
              <ActionBtn icon={LogOut} label="Check-out" onClick={() => onCheckout(b.id)} color="purple" />
            )}
            {b.status !== "cancelled" && b.status !== "checked_out" && (
              <ActionBtn icon={X} label="Скасувати" onClick={() => onCancel(b.id)} color="red" />
            )}
            <ActionBtn icon={Eye} label="Деталі" onClick={() => window.open(`${BASE}/bookings`, "_blank")} color="blue" />
          </div>
        </div>
      </div>
    </>
  );
}

function InfoCard({ children }: { children: React.ReactNode }) {
  return <div className="bg-gray-50 rounded-xl p-3 space-y-1.5">{children}</div>;
}
function InfoRow({ label, value, bold, red, link }: { label: string; value: string; bold?: boolean; red?: boolean; link?: string }) {
  return (
    <div className="flex justify-between text-sm">
      <span className="text-gray-500">{label}</span>
      {link ? (
        <a href={link} className="font-medium text-blue-600 hover:underline">{value}</a>
      ) : (
        <span className={`font-medium ${bold ? "text-blue-700 font-bold" : red ? "text-red-600 font-bold" : "text-gray-800"}`}>{value}</span>
      )}
    </div>
  );
}
function ActionBtn({ icon: Icon, label, onClick, color }: any) {
  const colors: Record<string, string> = {
    green: "bg-green-600 hover:bg-green-700",
    purple: "bg-purple-600 hover:bg-purple-700",
    red: "bg-red-50 text-red-600 hover:bg-red-100 border border-red-200",
    blue: "bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200",
  };
  const isOutline = ["red","blue"].includes(color);
  return (
    <button onClick={onClick} className={`flex items-center justify-center gap-1.5 py-2 rounded-xl text-xs font-semibold transition ${isOutline ? colors[color] : colors[color] + " text-white"}`}>
      <Icon className="h-3.5 w-3.5" /> {label}
    </button>
  );
}

// ─── Groups Panel ─────────────────────────────────────────────────────────────
function GroupsPanel({ preferredPropertyId, onClose, onSaved }: {
  preferredPropertyId?: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();

  type Grp = { id: number; name: string; sort_order: number; unitCount: number; tourist_tax_rate: number; organization_id?: number };
  type UnitRow = { id: number; name: string; category: string; propertyId: number; sort_order: number };
  type Organization = { id: number; name: string };

  const [groups, setGroups] = useState<Grp[]>([]);
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [editingTax, setEditingTax] = useState<number | null>(null);
  const [editTaxVal, setEditTaxVal] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const [addingGroup, setAddingGroup] = useState(false);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState("");

  const load = async () => {
    setLoading(true);
    const [gRes, uRes, orgRes] = await Promise.all([
      apiFetch("/properties"),
      apiFetch("/units"),
      apiFetch("/organizations"),
    ]);
    if (gRes.ok) {
      const g: Grp[] = await gRes.json();
      setGroups(g.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)));
      setExpanded(new Set(g.map(x => x.id)));
      setSelectedOrganizationId(current => {
        if (current) return current;
        const preferred = preferredPropertyId
          ? g.find(property => property.id === preferredPropertyId)?.organization_id
          : undefined;
        const organizationIds = [...new Set(g.map(property => property.organization_id).filter(Boolean))];
        const inferredOrgId = preferred || (organizationIds.length === 1 ? organizationIds[0] : undefined);
        return inferredOrgId ? String(inferredOrgId) : "";
      });
    }
    if (uRes.ok) {
      const u = await uRes.json();
      setUnits(u.map((x: any) => ({ id: x.id, name: x.name, category: x.category || "", propertyId: x.propertyId || x.property_id, sort_order: x.sort_order ?? 0 })));
    }
    if (orgRes.ok) {
      const orgs = await orgRes.json();
      const availableOrganizations = Array.isArray(orgs)
        ? orgs.map((org: any) => ({ id: org.id, name: org.name }))
        : [];
      setOrganizations(availableOrganizations);
      setSelectedOrganizationId(current =>
        current || (availableOrganizations.length === 1 ? String(availableOrganizations[0].id) : "")
      );
    }
    setLoading(false);
  };

  // ── Save tourist tax ──
  const saveTax = async (id: number) => {
    const rate = parseFloat(editTaxVal);
    if (isNaN(rate) || rate < 0) return;
    setSaving(true);
    await apiFetch(`/properties/${id}`, { method: "PATCH", body: JSON.stringify({ touristTaxRate: rate }) });
    toast({ title: `Туристичний збір збережено: ${rate} ₴/гість/ніч` });
    setEditingTax(null);
    setGroups(prev => prev.map(g => g.id === id ? { ...g, tourist_tax_rate: rate } : g));
    onSaved();
    setSaving(false);
  };

  useEffect(() => { load(); }, []);

  const unitsForGroup = (gId: number) =>
    units.filter(u => u.propertyId === gId).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));

  const toggleExpand = (id: number) => setExpanded(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  // ── Rename group ──
  const startEdit = (g: Grp) => { setEditing(g.id); setEditName(g.name); };
  const saveEdit = async (id: number) => {
    if (!editName.trim()) return;
    setSaving(true);
    const r = await apiFetch(`/properties/${id}`, { method: "PATCH", body: JSON.stringify({ name: editName.trim() }) });
    if (r.ok) { toast({ title: "Назву змінено" }); setEditing(null); await load(); onSaved(); }
    else toast({ title: "Помилка", variant: "destructive" });
    setSaving(false);
  };

  // ── Create group ──
  const createGroup = async () => {
    if (!newGroupName.trim()) return;
    setSaving(true);
    const payload: Record<string, unknown> = { name: newGroupName.trim(), type: "house" };
    if (selectedOrganizationId) payload.organizationId = Number(selectedOrganizationId);
    const r = await apiFetch("/properties", { method: "POST", body: JSON.stringify(payload) });
    if (r.ok) { toast({ title: "Групу створено ✓" }); setNewGroupName(""); setAddingGroup(false); await load(); onSaved(); }
    else {
      const error = await r.json().catch(() => ({}));
      toast({
        title: "Не вдалося створити групу",
        description: error.error || error.message || "Спробуйте ще раз.",
        variant: "destructive",
      });
    }
    setSaving(false);
  };

  // ── Delete group ──
  const deleteGroup = async (g: Grp) => {
    if (!confirm(`Видалити групу "${g.name}"? Видалення можливе тільки якщо вона порожня.`)) return;
    setSaving(true);
    const r = await apiFetch(`/properties/${g.id}`, { method: "DELETE" });
    if (r.ok) { toast({ title: "Групу видалено" }); await load(); onSaved(); }
    else { const d = await r.json().catch(() => ({})); toast({ title: d.error || "Помилка", variant: "destructive" }); }
    setSaving(false);
  };

  // ── Move group up/down ──
  const moveGroup = async (idx: number, dir: -1 | 1) => {
    const newGs = [...groups];
    const swap = idx + dir;
    if (swap < 0 || swap >= newGs.length) return;
    [newGs[idx], newGs[swap]] = [newGs[swap], newGs[idx]];
    const orders = newGs.map((g, i) => ({ id: g.id, sortOrder: i }));
    setGroups(newGs);
    await apiFetch("/properties/bulk-sort", { method: "PATCH", body: JSON.stringify({ orders }) });
    onSaved();
  };

  // ── Move unit to another group ──
  const moveUnit = async (unit: UnitRow, toGroupId: number) => {
    const unitsSrc = unitsForGroup(unit.propertyId).filter(u => u.id !== unit.id);
    const unitsDst = unitsForGroup(toGroupId);
    setSaving(true);
    // Re-assign sort_order in source
    const srcOrders = unitsSrc.map((u, i) => ({ id: u.id, sortOrder: i }));
    const nextSortOrder = unitsDst.length;
    await apiFetch(`/units/${unit.id}`, { method: "PUT", body: JSON.stringify({ propertyId: toGroupId, sortOrder: nextSortOrder }) });
    if (srcOrders.length > 0) await apiFetch("/units/bulk-sort", { method: "PATCH", body: JSON.stringify({ orders: srcOrders }) });
    toast({ title: `"${unit.name}" переміщено` });
    await load(); onSaved(); setSaving(false);
  };

  // ── Move unit up/down within group ──
  const moveUnitInGroup = async (unit: UnitRow, dir: -1 | 1) => {
    const list = unitsForGroup(unit.propertyId);
    const idx = list.findIndex(u => u.id === unit.id);
    if (idx + dir < 0 || idx + dir >= list.length) return;
    const swapped = [...list];
    [swapped[idx], swapped[idx + dir]] = [swapped[idx + dir], swapped[idx]];
    const orders = swapped.map((u, i) => ({ id: u.id, sortOrder: i }));
    setUnits(prev => {
      const others = prev.filter(u => u.propertyId !== unit.propertyId);
      return [...others, ...swapped.map((u, i) => ({ ...u, sort_order: i }))];
    });
    await apiFetch("/units/bulk-sort", { method: "PATCH", body: JSON.stringify({ orders }) });
    onSaved();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end" onClick={onClose}>
      <div className="w-full max-w-md bg-white shadow-2xl border-l border-gray-200 flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}>

        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-violet-50">
          <div>
            <h2 className="text-sm font-bold text-violet-800">Управління групами</h2>
            <p className="text-[11px] text-violet-500">Перейменовуйте, сортуйте, переміщуйте номери між групами</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-violet-100"><X className="h-4 w-4 text-violet-600" /></button>
        </div>

        {/* Add group */}
        <div className="px-4 py-2.5 border-b border-gray-100">
          {addingGroup ? (
            <div className="space-y-2">
              {organizations.length > 0 && (
                <select
                  value={selectedOrganizationId}
                  onChange={e => setSelectedOrganizationId(e.target.value)}
                  className="w-full text-sm border rounded-lg px-3 py-1.5 outline-none focus:ring-2 focus:ring-violet-300 bg-white"
                >
                  <option value="">— Оберіть готель / організацію —</option>
                  {organizations.map(org => <option key={org.id} value={String(org.id)}>{org.name}</option>)}
                </select>
              )}
              <div className="flex gap-2 items-center">
                <input autoFocus value={newGroupName} onChange={e => setNewGroupName(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") createGroup(); if (e.key === "Escape") setAddingGroup(false); }}
                  placeholder="Назва нової групи…" className="flex-1 text-sm border rounded-lg px-3 py-1.5 outline-none focus:ring-2 focus:ring-violet-300" />
                <button onClick={createGroup} disabled={saving || !newGroupName.trim() || (organizations.length > 0 && !selectedOrganizationId)} className="px-3 py-1.5 bg-violet-600 text-white text-xs rounded-lg hover:bg-violet-700 disabled:opacity-50">
                  {saving ? "…" : "Додати"}
                </button>
                <button onClick={() => setAddingGroup(false)} className="px-2 py-1.5 text-xs text-gray-500 hover:bg-gray-100 rounded-lg">✕</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setAddingGroup(true)} className="flex items-center gap-1.5 text-xs text-violet-600 hover:text-violet-800 font-medium py-0.5">
              <Plus className="h-3.5 w-3.5" /> Нова група
            </button>
          )}
        </div>

        {/* Groups list */}
        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-violet-400" /></div>
          ) : groups.length === 0 ? (
            <div className="text-center py-12 text-gray-400 text-sm">Немає груп. Створіть першу!</div>
          ) : groups.map((g, gi) => {
            const gUnits = unitsForGroup(g.id);
            const isOpen = expanded.has(g.id);
            return (
              <div key={g.id} className="border-b border-gray-100">
                {/* Group header */}
                <div className="flex items-center gap-1.5 px-3 py-2 bg-gray-50 hover:bg-violet-50 group transition">
                  <button onClick={() => toggleExpand(g.id)} className="text-gray-400 hover:text-violet-600">
                    <ChevronRight className={`h-3.5 w-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`} />
                  </button>

                  {editing === g.id ? (
                    <input autoFocus value={editName} onChange={e => setEditName(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") saveEdit(g.id); if (e.key === "Escape") setEditing(null); }}
                      className="flex-1 text-sm font-semibold border rounded px-2 py-0.5 outline-none focus:ring-2 focus:ring-violet-300" />
                  ) : (
                    <span onClick={() => toggleExpand(g.id)} className="flex-1 text-sm font-semibold text-gray-700 cursor-pointer select-none">
                      {g.name}
                      <span className="ml-2 text-[10px] font-normal text-gray-400">{gUnits.length} ном.</span>
                    </span>
                  )}

                  <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition">
                    {editing === g.id ? (
                      <>
                        <button onClick={() => saveEdit(g.id)} disabled={saving} className="px-2 py-0.5 text-[11px] bg-violet-600 text-white rounded hover:bg-violet-700">✓</button>
                        <button onClick={() => setEditing(null)} className="px-1 py-0.5 text-[11px] text-gray-400 hover:bg-gray-200 rounded">✕</button>
                      </>
                    ) : (
                      <button onClick={() => startEdit(g)} className="p-1 rounded hover:bg-gray-200" title="Перейменувати">
                        <svg className="h-3 w-3 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" /></svg>
                      </button>
                    )}
                    <button onClick={() => moveGroup(gi, -1)} disabled={gi === 0} className="p-1 rounded hover:bg-gray-200 disabled:opacity-20" title="Вище">
                      <svg className="h-3 w-3 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
                    </button>
                    <button onClick={() => moveGroup(gi, 1)} disabled={gi === groups.length - 1} className="p-1 rounded hover:bg-gray-200 disabled:opacity-20" title="Нижче">
                      <svg className="h-3 w-3 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                    </button>
                    <button onClick={() => deleteGroup(g)} className="p-1 rounded hover:bg-red-100" title="Видалити">
                      <svg className="h-3 w-3 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                    </button>
                  </div>
                </div>

                {/* Tourist tax row under group header */}
                {isOpen && (
                  <div className="flex items-center gap-2 px-8 py-1.5 bg-amber-50 border-b border-amber-100">
                    <svg className="h-3 w-3 text-amber-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
                    <span className="text-[10px] text-amber-700 font-medium flex-1">Туристичний збір:</span>
                    {editingTax === g.id ? (
                      <div className="flex items-center gap-1">
                        <input autoFocus type="number" step="0.01" min="0" value={editTaxVal}
                          onChange={e => setEditTaxVal(e.target.value)}
                          onKeyDown={e => { if (e.key === "Enter") saveTax(g.id); if (e.key === "Escape") setEditingTax(null); }}
                          className="w-20 text-[11px] border rounded px-1.5 py-0.5 outline-none focus:ring-2 focus:ring-amber-300" />
                        <span className="text-[10px] text-amber-600">₴/гість/ніч</span>
                        <button onClick={() => saveTax(g.id)} disabled={saving} className="px-1.5 py-0.5 text-[10px] bg-amber-500 text-white rounded hover:bg-amber-600">✓</button>
                        <button onClick={() => setEditingTax(null)} className="text-[10px] text-gray-400 hover:text-gray-600">✕</button>
                      </div>
                    ) : (
                      <button onClick={() => { setEditingTax(g.id); setEditTaxVal(String(g.tourist_tax_rate ?? 0)); }}
                        className="flex items-center gap-1 text-[10px] font-semibold text-amber-800 hover:text-amber-900 hover:bg-amber-100 rounded px-1.5 py-0.5 transition">
                        {g.tourist_tax_rate > 0 ? `${Number(g.tourist_tax_rate).toFixed(2)} ₴/гість/ніч` : "не встановлено"}
                        <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" /></svg>
                      </button>
                    )}
                  </div>
                )}

                {/* Units list */}
                {isOpen && (
                  <div>
                    {gUnits.length === 0 ? (
                      <div className="px-8 py-2 text-[11px] text-gray-400 italic">Порожня група</div>
                    ) : gUnits.map((u, ui) => (
                      <div key={u.id} className="flex items-center gap-2 px-8 py-1.5 hover:bg-gray-50 group/u transition">
                        <div className="flex-1 min-w-0">
                          <span className="text-xs font-medium text-gray-700">{u.name}</span>
                          {u.category && <span className="ml-1.5 text-[10px] text-gray-400">{u.category}</span>}
                        </div>
                        <div className="flex items-center gap-0.5 opacity-0 group-hover/u:opacity-100 transition">
                          <button onClick={() => moveUnitInGroup(u, -1)} disabled={ui === 0} className="p-0.5 rounded hover:bg-gray-200 disabled:opacity-20" title="Вище">
                            <svg className="h-3 w-3 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
                          </button>
                          <button onClick={() => moveUnitInGroup(u, 1)} disabled={ui === gUnits.length - 1} className="p-0.5 rounded hover:bg-gray-200 disabled:opacity-20" title="Нижче">
                            <svg className="h-3 w-3 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                          </button>
                          {groups.length > 1 && (
                            <select onChange={e => { if (e.target.value) moveUnit(u, parseInt(e.target.value)); e.target.value = ""; }}
                              defaultValue="" className="text-[10px] border rounded px-1 py-0.5 bg-white text-gray-500 cursor-pointer max-w-[100px]">
                              <option value="" disabled>→ перемістити</option>
                              {groups.filter(gg => gg.id !== g.id).map(gg => (
                                <option key={gg.id} value={gg.id}>{gg.name}</option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex justify-between items-center">
          <span className="text-[11px] text-gray-400">{groups.length} гр. · {units.length} номерів</span>
          <Button size="sm" variant="outline" onClick={onClose} className="text-xs">Закрити</Button>
        </div>
      </div>
    </div>
  );
}

