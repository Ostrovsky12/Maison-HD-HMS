import { useState, useEffect, useRef, useCallback } from "react";
import { AppLayout } from "@/components/layout/app-layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import {
  Package, Truck, FileText, BookOpen, Trash2, Plus, Edit2, Search,
  AlertTriangle, CheckCircle2, XCircle, Loader2, ChevronRight,
  BarChart3, Sparkles, Upload, Eye, Check, X, ArrowLeft, RefreshCw,
  Building2, Phone, Mail, MapPin, Calculator, Beef, Wine, Info,
  ShoppingCart, ClipboardList, Warehouse, TrendingUp, TrendingDown,
  DollarSign, PieChart as PieChartIcon, Activity,
  Mic, MicOff, Image as ImageIcon, Paperclip, Volume2, Utensils, Users, FlaskConical, Clock, Zap, Printer,
} from "lucide-react";
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  PieChart, Pie, Cell,
} from "recharts";
import { useLocation } from "wouter";
import { UktzedField } from "@/components/excise/uktzed-field";
import { StampScanner } from "@/components/excise/stamp-scanner";
import { OpenBottlesPanel } from "@/components/excise/open-bottles-panel";
import { formatUktzed, isValidUktzed } from "@/components/excise/excise-api";
import { Switch } from "@/components/ui/switch";

const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "");
const API_BASE = BASE.replace("/maison-hd", "") + "/api";
const API = API_BASE + "/fb/warehouse";
const API_FB = API_BASE + "/fb";
const token = () => localStorage.getItem("hms_token") || "";
const apiFetch = (path: string, opts: RequestInit = {}) =>
  fetch(API + path, { ...opts, headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(opts.headers || {}) } });
const apiFbFetch = (path: string, opts: RequestInit = {}) =>
  fetch(API_FB + path, { ...opts, headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(opts.headers || {}) } });

const UNIT_OPTIONS = ["кг", "г", "л", "мл", "шт", "пляш", "упак", "пор", "пач"];
const CATEGORY_OPTIONS = ["М'ясо та риба", "Овочі та фрукти", "Молочні продукти", "Бакалія", "Напої", "Алкоголь", "Спеції та соуси", "Хліб та випічка", "Заморожені", "Інше"];
const WRITEOFF_REASONS: Record<string, string> = {
  production:  "Виробниче списання",
  staff_meal:  "Харчування штату",
  tasting:     "Пропрацювання/дегустація",
  spoilage:    "Псування",
  expired:     "Прострочення",
  damage:      "Пошкодження/бій",
  inventory:   "Коригування (інвентаризація)",
  auto_sale:   "Авто-списання (продаж)",
  other:       "Інше",
};

const WRITEOFF_REASON_META: Record<string, { icon: any; color: string; hint: string }> = {
  production: { icon: Utensils,     color: "text-orange-500", hint: "Списання при приготуванні страв (залишки обрізки, кістки тощо)" },
  staff_meal: { icon: Users,        color: "text-blue-500",   hint: "Харчування персоналу за рахунок закладу" },
  tasting:    { icon: FlaskConical, color: "text-purple-500", hint: "Дегустація, розробка нових страв, навчання" },
  spoilage:   { icon: AlertTriangle,color: "text-yellow-500", hint: "Зіпсований товар, неналежне зберігання" },
  expired:    { icon: Clock,        color: "text-red-500",    hint: "Товар з вичерпаним терміном придатності" },
  damage:     { icon: XCircle,      color: "text-red-600",    hint: "Бій посуду, пошкодження при зберіганні" },
  inventory:  { icon: ClipboardList,color: "text-gray-500",   hint: "Коригування за результатами інвентаризації" },
  auto_sale:  { icon: Zap,          color: "text-green-500",  hint: "Автоматичне списання при продажу (POS)" },
  other:      { icon: FileText,     color: "text-gray-400",   hint: "Вкажіть причину у коментарі" },
};

// ── Компонент VoiceMicButton (Web Speech API, uk-UA) ────────────────────────
function VoiceMicButton({
  onTranscript, onEnd, className = "", size = 16, language = "uk-UA"
}: { onTranscript: (t: string) => void; onEnd?: (t: string) => void; className?: string; size?: number; language?: string }) {
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<any>(null);
  const transcriptRef = useRef("");

  const toggle = () => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      alert("Голосовий ввід не підтримується. Використовуйте Google Chrome або Microsoft Edge.");
      return;
    }
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    transcriptRef.current = "";
    const recognition = new SR();
    recognition.lang = language;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (e: any) => {
      const text = Array.from(e.results).map((r: any) => r[0].transcript).join(" ");
      transcriptRef.current = text;
      onTranscript(text);
    };
    recognition.onerror = () => { setListening(false); };
    recognition.onend = () => {
      setListening(false);
      onEnd?.(transcriptRef.current);
    };
    recognition.start();
    recognitionRef.current = recognition;
    setListening(true);
  };

  return (
    <button
      onClick={toggle}
      title={listening ? "Зупинити запис (клік)" : "Голосовий ввід (uk-UA)"}
      className={`inline-flex items-center justify-center rounded-full transition-all ${
        listening
          ? "bg-red-100 text-red-600 ring-2 ring-red-300 animate-pulse p-2"
          : "text-gray-400 hover:text-violet-600 hover:bg-violet-50 p-2"
      } ${className}`}
    >
      {listening ? <MicOff size={size} /> : <Mic size={size} />}
    </button>
  );
}
const VAT_RATES = [
  { value: "20", label: "20% — стандартна" },
  { value: "7", label: "7% — пільгова" },
  { value: "0", label: "0% — звільнено від ПДВ" },
];

const STOCK_STATUS: Record<string, { label: string; color: string; icon: any }> = {
  critical: { label: "Відсутній", color: "bg-red-100 text-red-700 border-red-200", icon: XCircle },
  low: { label: "Мало", color: "bg-orange-100 text-orange-700 border-orange-200", icon: AlertTriangle },
  warning: { label: "Запас малий", color: "bg-yellow-100 text-yellow-700 border-yellow-200", icon: AlertTriangle },
  ok: { label: "Норма", color: "bg-green-100 text-green-700 border-green-200", icon: CheckCircle2 },
};

type Tab = "stock" | "ingredients" | "suppliers" | "receipts" | "recipes" | "writeoffs" | "analytics" | "inventory" | "bottles";

export default function FbWarehousePage() {
  const [tab, setTab] = useState<Tab>(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    return (t === "bottles" || t === "ingredients" || t === "receipts") ? t : "stock";
  });
  const { toast } = useToast();
  const [, navigate] = useLocation();

  return (
    <AppLayout>
      <div className="flex flex-col h-full">
        {/* Header */}
        <div className="flex items-center gap-3 px-6 py-4 border-b bg-white">
          <button onClick={() => navigate("/fb")} className="text-gray-400 hover:text-gray-600 transition-colors">
            <ArrowLeft size={20} />
          </button>
          <Warehouse size={22} className="text-violet-600" />
          <div>
            <h1 className="text-xl font-bold text-gray-900">F&B Склад</h1>
            <p className="text-xs text-gray-500">Інгредієнти · Постачальники · Накладні · Тех. Карти · Списання</p>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 px-6 pt-3 border-b bg-gray-50 overflow-x-auto">
          {([
            { key: "stock", label: "Залишки", icon: BarChart3 },
            { key: "ingredients", label: "Інгредієнти", icon: Package },
            { key: "suppliers", label: "Постачальники", icon: Truck },
            { key: "receipts", label: "Накладні", icon: FileText },
            { key: "recipes", label: "Тех. Карти", icon: BookOpen },
            { key: "bottles", label: "Відкриті пляшки", icon: Wine },
            { key: "writeoffs", label: "Списання", icon: Trash2 },
            { key: "inventory", label: "Інвентаризація", icon: ClipboardList },
            { key: "analytics", label: "Аналітика", icon: TrendingUp },
          ] as { key: Tab; label: string; icon: any }[]).map(t => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                tab === t.key
                  ? "border-violet-600 text-violet-700 bg-white"
                  : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-white"
              }`}
            >
              <t.icon size={15} />
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-auto bg-gray-50 p-6">
          {tab === "stock" && <StockTab toast={toast} />}
          {tab === "ingredients" && <IngredientsTab toast={toast} />}
          {tab === "suppliers" && <SuppliersTab toast={toast} />}
          {tab === "receipts" && <ReceiptsTab toast={toast} />}
          {tab === "recipes" && <RecipesTab toast={toast} />}
          {tab === "bottles" && <OpenBottlesPanel toast={toast} />}
          {tab === "writeoffs" && <WriteoffsTab toast={toast} />}
          {tab === "inventory" && <InventoryTab toast={toast} />}
          {tab === "analytics" && <AnalyticsTab toast={toast} />}
        </div>
      </div>
    </AppLayout>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: STOCK LEVELS
// ═══════════════════════════════════════════════════════════════════

function StockTab({ toast }: { toast: any }) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch("/stock-levels");
      const j = await r.json();
      setData(j);
    } catch { toast({ title: "Помилка завантаження", variant: "destructive" }); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  const filtered = (data?.ingredients || []).filter((i: any) => {
    const matchSearch = !search || i.name.toLowerCase().includes(search.toLowerCase());
    const matchFilter = filter === "all" || i.stock_status === filter;
    return matchSearch && matchFilter;
  });

  const summary = data?.summary;

  return (
    <div className="space-y-4">
      {/* Summary cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Всього позицій", value: summary?.total || 0, icon: Package, color: "text-blue-600" },
          { label: "Відсутні", value: summary?.critical || 0, icon: XCircle, color: "text-red-600" },
          { label: "Мало запасу", value: summary?.low || 0, icon: AlertTriangle, color: "text-orange-600" },
          { label: "Вартість складу", value: `${parseFloat(summary?.total_value || "0").toLocaleString("uk-UA")} ₴`, icon: BarChart3, color: "text-green-600" },
        ].map(card => (
          <Card key={card.label} className="shadow-none border">
            <CardContent className="p-4 flex items-center gap-3">
              <card.icon size={22} className={card.color} />
              <div>
                <div className="text-xs text-gray-500">{card.label}</div>
                <div className="font-bold text-gray-900">{card.value}</div>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Filters */}
      <div className="flex gap-2 flex-wrap">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-2.5 text-gray-400" />
          <Input placeholder="Пошук..." value={search} onChange={e => setSearch(e.target.value)} className="pl-8 w-48 h-9 text-sm" />
        </div>
        {["all", "critical", "low", "warning", "ok"].map(f => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
              filter === f ? "bg-violet-600 text-white border-violet-600" : "bg-white text-gray-600 border-gray-200 hover:border-violet-300"
            }`}
          >
            {f === "all" ? "Всі" : STOCK_STATUS[f]?.label}
          </button>
        ))}
        <button onClick={load} className="ml-auto p-1.5 text-gray-400 hover:text-gray-600">
          <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      {/* Table */}
      <Card className="shadow-none border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Інгредієнт</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Залишок</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Мінімум</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Ціна/од.</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Вартість</th>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Постачальник</th>
                <th className="text-center px-4 py-2.5 font-medium text-gray-600">Статус</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={7} className="text-center py-8 text-gray-400"><Loader2 className="animate-spin inline" size={20} /></td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={7} className="text-center py-8 text-gray-400">Немає позицій</td></tr>
              ) : filtered.map((ing: any) => {
                const st = STOCK_STATUS[ing.stock_status] || STOCK_STATUS.ok;
                const Icon = st.icon;
                return (
                  <tr key={ing.id} className="border-b hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900">{ing.name}</div>
                      {ing.category && <div className="text-xs text-gray-400">{ing.category}</div>}
                    </td>
                    <td className="px-4 py-3 text-right font-medium">
                      <span className={ing.stock_status === "critical" ? "text-red-600" : ing.stock_status === "low" ? "text-orange-600" : "text-gray-900"}>
                        {parseFloat(ing.current_stock || 0).toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {ing.unit}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right text-gray-500">{parseFloat(ing.min_stock || 0).toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {ing.unit}</td>
                    <td className="px-4 py-3 text-right text-gray-700">{parseFloat(ing.cost_per_unit || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                    <td className="px-4 py-3 text-right font-medium text-gray-900">{parseFloat(ing.stock_value || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                    <td className="px-4 py-3 text-gray-500 text-sm">{ing.supplier_name || "—"}</td>
                    <td className="px-4 py-3 text-center">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border ${st.color}`}>
                        <Icon size={11} /> {st.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: INGREDIENTS
// ═══════════════════════════════════════════════════════════════════

function IngredientsTab({ toast }: { toast: any }) {
  const [items, setItems] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [modal, setModal] = useState<any>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [ir, sr] = await Promise.all([apiFetch("/ingredients"), apiFetch("/suppliers")]);
    const [ij, sj] = await Promise.all([ir.json(), sr.json()]);
    setItems(ij.ingredients || []);
    setSuppliers(sj.suppliers || []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openNew = () => setModal({ name: "", unit: "кг", category: "", current_stock: 0, min_stock: 0, cost_per_unit: 0, supplier_id: "", is_excise: false, uktzed_code: "", alcohol_volume_pct: "" });
  const openEdit = (i: any) => setModal({ ...i, supplier_id: i.supplier_id?.toString() || "" });

  const save = async () => {
    if (!modal?.name) return toast({ title: "Вкажіть назву", variant: "destructive" });
    const excise = modal.is_excise || modal.category === "Алкоголь";
    if (excise && !isValidUktzed(modal.uktzed_code)) {
      return toast({ title: "Вкажіть код УКТЗЕД", description: "Для алкоголю й тютюну код обов'язковий — він потрапляє у фіскальний чек. Натисніть «Підібрати».", variant: "destructive" });
    }
    setSaving(true);
    try {
      const body = {
        ...modal,
        supplier_id: modal.supplier_id ? parseInt(modal.supplier_id) : null,
        is_excise: excise,
        uktzed_code: modal.uktzed_code ? String(modal.uktzed_code).replace(/\D/g, "") : null,
        alcohol_volume_pct: modal.alcohol_volume_pct === "" || modal.alcohol_volume_pct === null || modal.alcohol_volume_pct === undefined ? null : Number(modal.alcohol_volume_pct),
      };
      const r = modal.id
        ? await apiFetch(`/ingredients/${modal.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await apiFetch("/ingredients", { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) throw new Error((await r.json()).error);
      toast({ title: modal.id ? "Збережено" : "Додано" });
      setModal(null);
      load();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const remove = async (id: number) => {
    await apiFetch(`/ingredients/${id}`, { method: "DELETE" });
    load();
    toast({ title: "Видалено" });
  };

  const filtered = items.filter(i => !search || i.name.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <div className="relative flex-1 max-w-xs">
          <Search size={14} className="absolute left-2.5 top-2.5 text-gray-400" />
          <Input placeholder="Пошук інгредієнтів..." value={search} onChange={e => setSearch(e.target.value)} className="pl-8 h-9 text-sm" />
        </div>
        <Button onClick={openNew} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Додати
        </Button>
      </div>

      <Card className="shadow-none border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Назва</th>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Категорія</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Залишок</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Мінімум</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Ціна/од.</th>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Постачальник</th>
                <th className="px-4 py-2.5"></th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={7} className="text-center py-8 text-gray-400"><Loader2 className="animate-spin inline" size={20} /></td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan={7} className="text-center py-8 text-gray-400">Немає інгредієнтів. Додайте перший!</td></tr>
              ) : filtered.map(ing => (
                <tr key={ing.id} className="border-b hover:bg-gray-50 transition-colors">
                  <td className="px-4 py-3 font-medium text-gray-900">
                    {ing.name}
                    {(ing.is_excise || ing.category === "Алкоголь") && (
                      <span className={`ml-2 text-[10px] font-mono px-1.5 py-0.5 rounded ${ing.uktzed_code ? "bg-purple-50 text-purple-700" : "bg-red-50 text-red-600"}`}>
                        {ing.uktzed_code ? `УКТЗЕД ${formatUktzed(ing.uktzed_code)}` : "немає УКТЗЕД"}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-gray-500">{ing.category || "—"}</td>
                  <td className="px-4 py-3 text-right">
                    <span className={parseFloat(ing.current_stock) <= parseFloat(ing.min_stock) && parseFloat(ing.current_stock) > 0 ? "text-orange-600 font-medium" : parseFloat(ing.current_stock) === 0 ? "text-red-600 font-medium" : "text-gray-900"}>
                      {parseFloat(ing.current_stock || 0).toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {ing.unit}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right text-gray-500">{parseFloat(ing.min_stock || 0).toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {ing.unit}</td>
                  <td className="px-4 py-3 text-right text-gray-700">{parseFloat(ing.cost_per_unit || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                  <td className="px-4 py-3 text-gray-500 text-xs">{ing.supplier_name || "—"}</td>
                  <td className="px-4 py-3">
                    <div className="flex gap-1 justify-end">
                      <button onClick={() => openEdit(ing)} className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded transition-colors"><Edit2 size={14} /></button>
                      <button onClick={() => remove(ing.id)} className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors"><Trash2 size={14} /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Dialog open={!!modal} onOpenChange={() => setModal(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{modal?.id ? "Редагувати інгредієнт" : "Новий інгредієнт"}</DialogTitle>
          </DialogHeader>
          {modal && (
            <div className="space-y-3">
              <div><Label>Назва *</Label><Input value={modal.name} onChange={e => setModal((m: any) => ({ ...m, name: e.target.value }))} placeholder="Напр. Куряча грудка" /></div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Одиниця виміру</Label>
                  <Select value={modal.unit} onValueChange={v => setModal((m: any) => ({ ...m, unit: v }))}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{UNIT_OPTIONS.map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Категорія</Label>
                  <Select value={modal.category || "_none"} onValueChange={v => setModal((m: any) => ({ ...m, category: v === "_none" ? "" : v }))}>
                    <SelectTrigger><SelectValue placeholder="Виберіть..." /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="_none">Без категорії</SelectItem>
                      {CATEGORY_OPTIONS.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div><Label>Залишок</Label><Input type="number" min="0" step="0.001" value={modal.current_stock} onChange={e => setModal((m: any) => ({ ...m, current_stock: e.target.value }))} /></div>
                <div><Label>Мінімум</Label><Input type="number" min="0" step="0.001" value={modal.min_stock} onChange={e => setModal((m: any) => ({ ...m, min_stock: e.target.value }))} /></div>
                <div><Label>Ціна/од. ₴</Label><Input type="number" min="0" step="0.0001" value={modal.cost_per_unit} onChange={e => setModal((m: any) => ({ ...m, cost_per_unit: e.target.value }))} /></div>
              </div>
              <div>
                <Label>Постачальник</Label>
                <Select value={modal.supplier_id || "_none"} onValueChange={v => setModal((m: any) => ({ ...m, supplier_id: v === "_none" ? "" : v }))}>
                  <SelectTrigger><SelectValue placeholder="Виберіть постачальника..." /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="_none">Без постачальника</SelectItem>
                    {suppliers.map((s: any) => <SelectItem key={s.id} value={s.id.toString()}>{s.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div><Label>Штрих-код</Label><Input value={modal.barcode || ""} onChange={e => setModal((m: any) => ({ ...m, barcode: e.target.value }))} placeholder="Необов'язково" /></div>
              <div className="rounded-lg border p-3 space-y-3">
                <div className="flex items-center gap-2">
                  <Switch checked={!!modal.is_excise || modal.category === "Алкоголь"}
                    onCheckedChange={v => setModal((m: any) => ({ ...m, is_excise: v, category: v && !m.category ? "Алкоголь" : m.category }))} />
                  <Wine size={15} className="text-purple-600" />
                  <span className="text-sm font-medium">Підакцизний (алкоголь, тютюн)</span>
                </div>
                {(modal.is_excise || modal.category === "Алкоголь") && (
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <Label>Код УКТЗЕД *</Label>
                      <UktzedField value={modal.uktzed_code} onChange={v => setModal((m: any) => ({ ...m, uktzed_code: v }))} name={modal.name} required />
                    </div>
                    <div>
                      <Label>Міцність, %</Label>
                      <Input type="number" min="0" max="100" step="0.1" value={modal.alcohol_volume_pct ?? ""} onChange={e => setModal((m: any) => ({ ...m, alcohol_volume_pct: e.target.value }))} placeholder="40" />
                    </div>
                    <p className="col-span-3 text-[11px] text-gray-500">
                      Код переходить у товари, техкарти й коктейлі з цим інгредієнтом і друкується у фіскальному чеку. Одиниця «пляш» — пляшка продається цілою (марка на кожну); «л/мл» — розлив (марка сканується при відкритті пляшки).
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>Скасувати</Button>
            <Button onClick={save} disabled={saving} className="bg-violet-600 hover:bg-violet-700 text-white">
              {saving ? <Loader2 size={16} className="animate-spin" /> : "Зберегти"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: SUPPLIERS
// ═══════════════════════════════════════════════════════════════════

function SuppliersTab({ toast }: { toast: any }) {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<any>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await apiFetch("/suppliers");
    const j = await r.json();
    setItems(j.suppliers || []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openNew = () => setModal({ name: "", contact_name: "", phone: "", email: "", address: "", edrpou: "", ipn: "", is_vat_payer: false, payment_terms: "готівка", delivery_days: 1, notes: "" });
  const openEdit = (s: any) => setModal({ ...s });

  const save = async () => {
    if (!modal?.name) return toast({ title: "Вкажіть назву", variant: "destructive" });
    setSaving(true);
    try {
      const r = modal.id
        ? await apiFetch(`/suppliers/${modal.id}`, { method: "PATCH", body: JSON.stringify(modal) })
        : await apiFetch("/suppliers", { method: "POST", body: JSON.stringify(modal) });
      if (!r.ok) throw new Error((await r.json()).error);
      toast({ title: modal.id ? "Збережено" : "Додано" });
      setModal(null);
      load();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const remove = async (id: number) => {
    await apiFetch(`/suppliers/${id}`, { method: "DELETE" });
    load();
    toast({ title: "Видалено" });
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button onClick={openNew} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Додати постачальника
        </Button>
      </div>

      {loading ? (
        <div className="text-center py-12 text-gray-400"><Loader2 className="animate-spin inline" size={22} /></div>
      ) : items.length === 0 ? (
        <Card className="shadow-none border">
          <CardContent className="py-12 text-center text-gray-400">
            <Truck size={32} className="mx-auto mb-3 opacity-30" />
            <p>Немає постачальників. Додайте першого!</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {items.map(s => (
            <Card key={s.id} className="shadow-none border hover:border-violet-200 transition-colors">
              <CardContent className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-semibold text-gray-900">{s.name}</h3>
                      {s.is_vat_payer && <Badge variant="outline" className="text-xs text-blue-600 border-blue-200">Платник ПДВ</Badge>}
                      {s.edrpou && <span className="text-xs text-gray-400">ЄДРПОУ: {s.edrpou}</span>}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-3 text-sm text-gray-500">
                      {s.contact_name && <span className="flex items-center gap-1"><Building2 size={12} />{s.contact_name}</span>}
                      {s.phone && <span className="flex items-center gap-1"><Phone size={12} />{s.phone}</span>}
                      {s.email && <span className="flex items-center gap-1"><Mail size={12} />{s.email}</span>}
                      {s.address && <span className="flex items-center gap-1"><MapPin size={12} />{s.address}</span>}
                    </div>
                    <div className="mt-1 flex gap-3 text-xs text-gray-400">
                      <span>Оплата: {s.payment_terms}</span>
                      <span>Доставка: {s.delivery_days} дн.</span>
                      {s.ingredient_count > 0 && <span>{s.ingredient_count} інгредієнтів</span>}
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <button onClick={() => openEdit(s)} className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded transition-colors"><Edit2 size={14} /></button>
                    <button onClick={() => remove(s.id)} className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors"><Trash2 size={14} /></button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={!!modal} onOpenChange={() => setModal(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{modal?.id ? "Редагувати постачальника" : "Новий постачальник"}</DialogTitle>
          </DialogHeader>
          {modal && (
            <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-1">
              <div><Label>Назва *</Label><Input value={modal.name} onChange={e => setModal((m: any) => ({ ...m, name: e.target.value }))} placeholder="ТОВ Продукти Плюс" /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>ЄДРПОУ</Label><Input value={modal.edrpou || ""} onChange={e => setModal((m: any) => ({ ...m, edrpou: e.target.value }))} placeholder="12345678" /></div>
                <div><Label>ІПН</Label><Input value={modal.ipn || ""} onChange={e => setModal((m: any) => ({ ...m, ipn: e.target.value }))} placeholder="123456789012" /></div>
              </div>
              <div className="flex items-center gap-2">
                <input type="checkbox" id="vat" checked={modal.is_vat_payer} onChange={e => setModal((m: any) => ({ ...m, is_vat_payer: e.target.checked }))} className="w-4 h-4 accent-violet-600" />
                <Label htmlFor="vat" className="cursor-pointer">Платник ПДВ</Label>
              </div>
              <div><Label>Контактна особа</Label><Input value={modal.contact_name || ""} onChange={e => setModal((m: any) => ({ ...m, contact_name: e.target.value }))} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Телефон</Label><Input value={modal.phone || ""} onChange={e => setModal((m: any) => ({ ...m, phone: e.target.value }))} placeholder="+380..." /></div>
                <div><Label>Email</Label><Input value={modal.email || ""} onChange={e => setModal((m: any) => ({ ...m, email: e.target.value }))} /></div>
              </div>
              <div><Label>Адреса</Label><Input value={modal.address || ""} onChange={e => setModal((m: any) => ({ ...m, address: e.target.value }))} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Умови оплати</Label>
                  <Select value={modal.payment_terms || "готівка"} onValueChange={v => setModal((m: any) => ({ ...m, payment_terms: v }))}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {["готівка", "безготівка", "відстрочка 7 дн", "відстрочка 14 дн", "відстрочка 30 дн"].map(t => <SelectItem key={t} value={t}>{t}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div><Label>Доставка (дні)</Label><Input type="number" min="0" value={modal.delivery_days} onChange={e => setModal((m: any) => ({ ...m, delivery_days: parseInt(e.target.value) || 1 }))} /></div>
              </div>
              <div><Label>Примітки</Label><Textarea value={modal.notes || ""} onChange={e => setModal((m: any) => ({ ...m, notes: e.target.value }))} rows={2} /></div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>Скасувати</Button>
            <Button onClick={save} disabled={saving} className="bg-violet-600 hover:bg-violet-700 text-white">
              {saving ? <Loader2 size={16} className="animate-spin" /> : "Зберегти"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: RECEIPTS (Накладні)
// ═══════════════════════════════════════════════════════════════════

const PAYMENT_LABELS: Record<string, string> = { unpaid: "Неоплачена", cash: "Готівкова", bank: "Безготівкова" };
const PAYMENT_COLORS: Record<string, string> = {
  unpaid: "bg-red-100 text-red-700 border-red-200",
  cash: "bg-green-100 text-green-700 border-green-200",
  bank: "bg-blue-100 text-blue-700 border-blue-200",
};

type ReceiptView = "list" | "new" | "detail" | "ai";

function ReceiptsTab({ toast }: { toast: any }) {
  const [view, setView] = useState<ReceiptView>("list");
  const [receipts, setReceipts] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<any>(null);

  // Filters
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [filterSupplier, setFilterSupplier] = useState("_all");
  const [filterPayment, setFilterPayment] = useState("_all");

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    if (filterSupplier !== "_all") params.set("supplier_id", filterSupplier);
    if (filterPayment !== "_all") params.set("payment_type", filterPayment);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const [rr, sr] = await Promise.all([apiFetch(`/receipts${qs}`), apiFetch("/suppliers")]);
    const [rj, sj] = await Promise.all([rr.json(), sr.json()]);
    setReceipts(rj.receipts || []);
    setSummary(rj.summary || null);
    setSuppliers(sj.suppliers || []);
    setLoading(false);
  }, [dateFrom, dateTo, filterSupplier, filterPayment]);

  useEffect(() => { load(); }, [load]);

  const openReceipt = async (id: number) => {
    const r = await apiFetch(`/receipts/${id}`);
    const j = await r.json();
    setSelected(j);
    setView("detail");
  };

  const confirm = async (id: number) => {
    const r = await apiFetch(`/receipts/${id}/confirm`, { method: "POST" });
    if (r.ok) { toast({ title: "Накладну підтверджено. Залишки оновлено." }); load(); setView("list"); }
    else toast({ title: (await r.json()).error, variant: "destructive" });
  };

  const STATUS_COLORS: Record<string, string> = {
    draft: "bg-gray-100 text-gray-600 border-gray-200",
    confirmed: "bg-green-100 text-green-700 border-green-200",
    cancelled: "bg-red-100 text-red-600 border-red-200",
  };
  const STATUS_UA: Record<string, string> = { draft: "Чернетка", confirmed: "Підтверджено", cancelled: "Скасовано" };

  if (view === "ai") return <AiScanView suppliers={suppliers} onBack={() => { setView("list"); load(); }} toast={toast} />;
  if (view === "new") return <NewReceiptView suppliers={suppliers} onBack={() => { setView("list"); load(); }} toast={toast} />;

  if (view === "detail" && selected) return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={() => setView("list")} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
        <div>
          <h2 className="font-bold text-gray-900">Накладна {selected.receipt?.receipt_no || `#${selected.receipt?.id}`}</h2>
          <div className="text-xs text-gray-500">{selected.receipt?.receipt_date} · {selected.receipt?.supplier_name || "Без постачальника"}</div>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Select value={selected.receipt?.payment_type || "unpaid"} onValueChange={async v => {
            await apiFetch(`/receipts/${selected.receipt.id}`, { method: "PATCH", body: JSON.stringify({ payment_type: v }) });
            setSelected((s: any) => ({ ...s, receipt: { ...s.receipt, payment_type: v } }));
            load();
          }}>
            <SelectTrigger className={`h-7 text-xs border rounded-full px-2.5 py-0 ${PAYMENT_COLORS[selected.receipt?.payment_type || "unpaid"]}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="unpaid">Неоплачена</SelectItem>
              <SelectItem value="cash">Готівкова</SelectItem>
              <SelectItem value="bank">Безготівкова</SelectItem>
            </SelectContent>
          </Select>
          <span className={`px-2 py-0.5 rounded-full text-xs border ${STATUS_COLORS[selected.receipt?.status]}`}>{STATUS_UA[selected.receipt?.status]}</span>
        </div>
      </div>

      <Card className="shadow-none border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Позиція</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">К-сть</th>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Од.</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Ціна</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">Сума</th>
                <th className="text-right px-4 py-2.5 font-medium text-gray-600">ПДВ %</th>
                <th className="text-left px-4 py-2.5 font-medium text-gray-600">Інгредієнт</th>
              </tr>
            </thead>
            <tbody>
              {(selected.items || []).map((item: any) => (
                <tr key={item.id} className="border-b">
                  <td className="px-4 py-2.5">
                    {item.name}
                    {item.is_new_ingredient && <Badge className="ml-2 text-[10px] bg-amber-100 text-amber-700 border-amber-200" variant="outline">новий</Badge>}
                  </td>
                  <td className="px-4 py-2.5 text-right">{parseFloat(item.quantity).toLocaleString("uk-UA", { maximumFractionDigits: 3 })}</td>
                  <td className="px-4 py-2.5">{item.unit}</td>
                  <td className="px-4 py-2.5 text-right">{parseFloat(item.price_per_unit).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                  <td className="px-4 py-2.5 text-right font-medium">{parseFloat(item.total_price).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                  <td className="px-4 py-2.5 text-right text-gray-500">{item.vat_rate}%</td>
                  <td className="px-4 py-2.5 text-gray-500 text-xs">{item.ingredient_name || "—"}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-gray-50 border-t">
              <tr>
                <td colSpan={4} className="px-4 py-2.5 font-medium text-right">Разом:</td>
                <td className="px-4 py-2.5 font-bold">{parseFloat(selected.receipt?.total_amount || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                <td colSpan={2} className="px-4 py-2.5 text-gray-500 text-xs">ПДВ: {parseFloat(selected.receipt?.vat_amount || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>

      {selected.receipt?.notes && (
        <Card className="shadow-none border"><CardContent className="p-3 text-sm text-gray-600">{selected.receipt.notes}</CardContent></Card>
      )}

      {selected.receipt?.status === "draft" && (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setView("list")}>Назад</Button>
          <Button onClick={() => confirm(selected.receipt.id)} className="bg-green-600 hover:bg-green-700 text-white gap-1.5">
            <Check size={15} /> Підтвердити та оновити залишки
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="flex gap-2 justify-end">
        <Button variant="outline" onClick={() => setView("ai")} size="sm" className="gap-1.5 border-violet-200 text-violet-700 hover:bg-violet-50">
          <Sparkles size={15} /> AI-сканування накладної
        </Button>
        <Button onClick={() => setView("new")} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Нова накладна
        </Button>
      </div>

      {summary && parseFloat(summary.total_unpaid) > 0 && (
        <Card className="shadow-none border border-red-200 bg-red-50">
          <CardContent className="p-3">
            <div className="flex flex-wrap gap-4 items-center">
              <div>
                <div className="text-xs text-red-500 font-medium">Загальна заборгованість</div>
                <div className="text-xl font-bold text-red-700">{parseFloat(summary.total_unpaid).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</div>
                <div className="text-xs text-red-400">{summary.count_unpaid} неоплачених накладних</div>
              </div>
              <div className="flex gap-3 ml-auto text-sm">
                <div className="text-center">
                  <div className="text-xs text-gray-500">Готівка</div>
                  <div className="font-semibold text-green-700">{parseFloat(summary.total_cash || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</div>
                </div>
                <div className="text-center">
                  <div className="text-xs text-gray-500">Безготівка</div>
                  <div className="font-semibold text-blue-700">{parseFloat(summary.total_bank || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <Card className="shadow-none border">
        <CardContent className="p-3">
          <div className="flex flex-wrap gap-2 items-end">
            <div>
              <div className="text-xs text-gray-500 mb-1">Дата від</div>
              <Input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} className="h-8 text-sm w-36" />
            </div>
            <div>
              <div className="text-xs text-gray-500 mb-1">до</div>
              <Input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} className="h-8 text-sm w-36" />
            </div>
            <div>
              <div className="text-xs text-gray-500 mb-1">Постачальник</div>
              <Select value={filterSupplier} onValueChange={setFilterSupplier}>
                <SelectTrigger className="h-8 text-sm w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="_all">Всі постачальники</SelectItem>
                  {suppliers.map((s: any) => <SelectItem key={s.id} value={s.id.toString()}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <div className="text-xs text-gray-500 mb-1">Оплата</div>
              <Select value={filterPayment} onValueChange={setFilterPayment}>
                <SelectTrigger className="h-8 text-sm w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="_all">Всі</SelectItem>
                  <SelectItem value="unpaid">Неоплачені</SelectItem>
                  <SelectItem value="cash">Готівкові</SelectItem>
                  <SelectItem value="bank">Безготівкові</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {(dateFrom || dateTo || filterSupplier !== "_all" || filterPayment !== "_all") && (
              <Button variant="ghost" size="sm" className="h-8 text-xs text-gray-400" onClick={() => { setDateFrom(""); setDateTo(""); setFilterSupplier("_all"); setFilterPayment("_all"); }}>
                ✕ Скинути
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {loading ? (
        <div className="text-center py-12 text-gray-400"><Loader2 className="animate-spin inline" size={22} /></div>
      ) : receipts.length === 0 ? (
        <Card className="shadow-none border">
          <CardContent className="py-12 text-center text-gray-400">
            <FileText size={32} className="mx-auto mb-3 opacity-30" />
            <p className="mb-4">Накладних не знайдено. Змініть фільтри або створіть нову!</p>
            <Button onClick={() => setView("ai")} variant="outline" size="sm" className="gap-1.5">
              <Sparkles size={14} /> AI-сканування
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card className="shadow-none border overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Накладна</th>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Дата</th>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Постачальник</th>
                  <th className="text-right px-4 py-2.5 font-medium text-gray-600">Сума</th>
                  <th className="text-center px-4 py-2.5 font-medium text-gray-600">Оплата</th>
                  <th className="text-center px-4 py-2.5 font-medium text-gray-600">Статус</th>
                  <th className="px-4 py-2.5"></th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((r: any) => (
                  <tr key={r.id} className="border-b hover:bg-gray-50 transition-colors cursor-pointer" onClick={() => openReceipt(r.id)}>
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900 flex items-center gap-1.5">
                        {r.receipt_no || `#${r.id}`}
                        {r.invoice_image && <Paperclip size={11} className="text-violet-400" title="Є вкладення фото накладної" />}
                      </div>
                      {r.notes?.includes("голосовий") && <div className="text-xs text-blue-500 flex items-center gap-0.5 mt-0.5"><Mic size={9} /> Голос (AI)</div>}
                      {r.notes?.includes("AI-скан") && <div className="text-xs text-violet-500 flex items-center gap-0.5 mt-0.5"><Sparkles size={9} /> AI-скановано</div>}
                    </td>
                    <td className="px-4 py-3 text-gray-600">{r.receipt_date}</td>
                    <td className="px-4 py-3 text-gray-600">{r.supplier_name || "—"}</td>
                    <td className="px-4 py-3 text-right font-medium">{parseFloat(r.total_amount || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                    <td className="px-4 py-3 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-xs border ${PAYMENT_COLORS[r.payment_type || "unpaid"]}`}>
                        {PAYMENT_LABELS[r.payment_type || "unpaid"]}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-xs border ${STATUS_COLORS[r.status]}`}>{STATUS_UA[r.status]}</span>
                    </td>
                    <td className="px-4 py-3 text-gray-400"><ChevronRight size={14} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

// ── AI Scan View ──────────────────────────────────────────────────

// ── Inline picker для прив'язки інгредієнту у AI-скані ───────────────────────
function IngredientPicker({ value, isNew, suggestions, allIngredients, onChange }: {
  value: number | null;
  isNew: boolean;
  suggestions: any[];
  allIngredients: any[];
  onChange: (ing: any | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const current = value ? allIngredients.find((i: any) => i.id === value) : null;
  const displayList = search.length >= 1
    ? allIngredients.filter((i: any) => i.name.toLowerCase().includes(search.toLowerCase())).slice(0, 20)
    : suggestions.length > 0
      ? allIngredients.filter((i: any) => suggestions.some((s: any) => s.id === i.id)).slice(0, 8)
      : allIngredients.slice(0, 8);

  return (
    <div className="relative" ref={ref}>
      {isNew ? (
        <button
          onClick={() => { setSearch(""); setOpen(v => !v); }}
          className="text-left w-full group"
        >
          <span className="text-[10px] bg-amber-100 text-amber-700 border border-amber-200 rounded px-1.5 py-0.5 font-medium flex items-center gap-1 w-full">
            ⚡ Новий&nbsp;
            <span className="text-amber-500 underline group-hover:text-amber-700">Обрати</span>
          </span>
          {suggestions.length > 0 && !open && (
            <div className="text-[9px] text-gray-400 mt-0.5">Схоже: {suggestions.slice(0, 2).map((s: any) => s.name).join(", ")}</div>
          )}
        </button>
      ) : (
        <div className="flex items-center gap-1 flex-wrap">
          <span className="text-[10px] text-green-700 bg-green-50 border border-green-200 rounded px-1.5 py-0.5 max-w-[120px] truncate" title={current?.name}>
            ✓ {current?.name || `ID:${value}`}
          </span>
          <button onClick={() => { setSearch(""); setOpen(v => !v); }} className="text-[10px] text-gray-400 hover:text-violet-600 underline">
            змінити
          </button>
        </div>
      )}

      {open && (
        <div className="absolute z-50 bg-white border border-gray-200 shadow-xl rounded-lg p-2 w-64 top-full left-0 mt-1">
          <input
            autoFocus
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Пошук інгредієнту..."
            className="w-full text-xs border rounded px-2 py-1 mb-1.5 focus:outline-none focus:ring-1 focus:ring-violet-300"
          />
          <div className="max-h-48 overflow-y-auto space-y-0.5">
            <button
              onClick={() => { onChange(null); setOpen(false); setSearch(""); }}
              className="w-full text-left text-[11px] px-2 py-1 rounded hover:bg-red-50 text-gray-400 hover:text-red-500 border border-dashed border-gray-200"
            >
              — Позначити як новий інгредієнт
            </button>
            {!search && suggestions.length > 0 && (
              <div className="text-[9px] text-gray-400 px-1 pt-1 pb-0.5">Схожі збіги:</div>
            )}
            {displayList.map((ing: any) => {
              const isSuggested = suggestions.some((s: any) => s.id === ing.id);
              const suggScore = isSuggested ? suggestions.find((s: any) => s.id === ing.id)?.score : null;
              return (
                <button
                  key={ing.id}
                  onClick={() => { onChange(ing); setOpen(false); setSearch(""); }}
                  className={`w-full text-left text-[11px] px-2 py-1.5 rounded flex items-center justify-between gap-1 ${
                    ing.id === value ? "bg-green-50 text-green-700 border border-green-200" :
                    isSuggested ? "bg-blue-50 text-blue-700 hover:bg-blue-100" : "hover:bg-gray-50 text-gray-700"
                  }`}
                >
                  <span className="truncate">{ing.name}</span>
                  <span className="shrink-0 text-[9px] text-gray-400">{ing.unit}{suggScore ? ` · ${suggScore}%` : ""}</span>
                </button>
              );
            })}
            {displayList.length === 0 && (
              <div className="text-[11px] text-gray-400 px-2 py-2 text-center">Нічого не знайдено</div>
            )}
            {!search && (
              <div className="text-[9px] text-gray-400 px-1 pt-1 border-t mt-1">Введіть назву для пошуку серед {allIngredients.length} інгредієнтів</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function AiScanView({ suppliers, onBack, toast }: { suppliers: any[]; onBack: () => void; toast: any }) {
  const [step, setStep] = useState<"input" | "reviewing" | "saving">("input");
  const [inputMode, setInputMode] = useState<"text" | "voice">("text");
  const [inputText, setInputText] = useState("");
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageBase64, setImageBase64] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [parsed, setParsed] = useState<any>(null);
  const [newCount, setNewCount] = useState(0);
  const currentNewCount = parsed ? (parsed.items || []).filter((i: any) => i.is_new_ingredient).length : newCount;
  const [supplierId, setSupplierId] = useState<string>("");
  const [aiPaymentType, setAiPaymentType] = useState<string>("unpaid");
  const fileRef = useRef<HTMLInputElement>(null);
  const [allIngredients, setAllIngredients] = useState<any[]>([]);
  useEffect(() => {
    apiFetch("/ingredients").then(r => r.json()).then(j => setAllIngredients(j.ingredients || [])).catch(() => {});
  }, []);

  const [imageMime, setImageMime] = useState<string>("image/jpeg");
  const handleImageSelect = async (file: File) => {
    setImageFile(file);
    setInputText("");
    setImageMime(file.type || "image/jpeg");
    // Конвертуємо в base64 одразу при виборі
    const b64 = await new Promise<string>((res) => {
      const reader = new FileReader();
      reader.onload = () => res((reader.result as string).split(",")[1]);
      reader.readAsDataURL(file);
    });
    setImageBase64(b64);
  };

  const scan = async () => {
    const textToScan = inputMode === "voice" ? voiceTranscript : inputText;
    if (!textToScan && !imageBase64) return toast({ title: "Вставте текст, завантажте фото або промовте накладну", variant: "destructive" });
    setScanning(true);
    try {
      let body: any = {};
      let endpoint = "/receipts/ai-scan";
      if (imageBase64) {
        body = { image_base64: imageBase64, image_mime: imageMime };
      } else if (inputMode === "voice") {
        body = { text: voiceTranscript };
        endpoint = "/receipts/ai-voice-receipt";
      } else {
        body = { text: textToScan };
      }
      const r = await apiFetch(endpoint, { method: "POST", body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Помилка AI");
      // Auto-link high-confidence (≥80%) suggestions
      const autoLinkedParsed = {
        ...j.parsed,
        items: (j.parsed?.items || []).map((item: any) => {
          if (item.is_new_ingredient && item.suggested_ingredient_id) {
            return { ...item, ingredient_id: item.suggested_ingredient_id,
              is_new_ingredient: false, match_confidence: (item.suggestions?.[0]?.score || 80), suggestions: [] };
          }
          return item;
        })
      };
      setParsed(autoLinkedParsed);
      setNewCount((autoLinkedParsed.items || []).filter((i: any) => i.is_new_ingredient).length);
      if (j.parsed?.supplier_id) setSupplierId(j.parsed.supplier_id.toString());
      setStep("reviewing");
    } catch (e: any) {
      toast({ title: e.message, variant: "destructive" });
    } finally { setScanning(false); }
  };

  const saveReceipt = async () => {
    if (!parsed) return;
    setStep("saving");
    try {
      // Якщо AI знайшов назву постачальника, але не підібрав ID — авто-створюємо
      let finalSupplierId: number | null = supplierId ? parseInt(supplierId) : null;
      if (!finalSupplierId && parsed.supplier_name && supplierId !== "_skip") {
        try {
          const sr = await apiFetch("/suppliers", {
            method: "POST",
            body: JSON.stringify({ name: parsed.supplier_name, edrpou: parsed.supplier_edrpou || null })
          });
          if (sr.ok) {
            const { supplier } = await sr.json();
            finalSupplierId = supplier.id;
          }
        } catch { /* ігноруємо якщо вже існує — буде null */ }
      }

      const cr = await apiFetch("/receipts", {
        method: "POST",
        body: JSON.stringify({
          supplier_id: finalSupplierId,
          receipt_no: parsed.receipt_no,
          receipt_date: parsed.receipt_date,
          payment_type: aiPaymentType,
          notes: inputMode === "voice"
            ? "Імпортовано через голосовий ввід (AI)"
            : imageBase64 ? "Імпортовано через AI-сканування (фото)" : "Імпортовано через AI-сканування",
          invoice_image: imageBase64 || null,
        })
      });
      const { receipt } = await cr.json();

      await apiFetch(`/receipts/${receipt.id}/items`, {
        method: "PUT",
        body: JSON.stringify({
          items: parsed.items.map((item: any) => ({
            ...item,
            receipt_unit: item.receipt_unit || item.unit,
            conversion_factor: item.conversion_factor || 1,
            uktzed_code: item.uktzed_code ? String(item.uktzed_code).replace(/\D/g, "") : null,
          }))
        })
      });

      toast({ title: `Накладну збережено! ${currentNewCount > 0 ? `${currentNewCount} нових інгредієнтів додано.` : ""}` });
      onBack();
    } catch (e: any) {
      toast({ title: e.message, variant: "destructive" });
      setStep("reviewing");
    }
  };

  const updateItem = (idx: number, field: string, value: any) => {
    setParsed((p: any) => ({
      ...p,
      items: p.items.map((item: any, i: number) => {
        if (i !== idx) return item;
        if (field === "__link") {
          const linked = allIngredients.find((x: any) => x.id === value.id);
          return { ...item, ingredient_id: value.id, is_new_ingredient: false,
            match_confidence: value.score, suggestions: [],
            ...(value.unit ? { unit: value.unit } : {}),
            ...(linked && (linked.is_excise || linked.category === "Алкоголь")
              ? { is_excise: true, uktzed_code: item.uktzed_code || linked.uktzed_code || "" } : {}) };
        }
        if (field === "__unlink") {
          // Unlink — mark as new again
          return { ...item, ingredient_id: null, is_new_ingredient: true, match_confidence: 0 };
        }
        return { ...item, [field]: value };
      })
    }));
  };

  if (step === "input") return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
        <div>
          <h2 className="font-bold text-gray-900 flex items-center gap-2"><Sparkles size={18} className="text-violet-500" /> AI-сканування накладної</h2>
          <p className="text-xs text-gray-500">Завантажте фото або вставте текст накладної — AI розпізнає всі позиції автоматично</p>
        </div>
      </div>

      <Card className="shadow-none border">
        <CardContent className="p-5 space-y-4">
          {/* Перемикач режиму вводу */}
          <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
            {([
              { key: "text", icon: FileText, label: "Фото або текст" },
              { key: "voice", icon: Mic, label: "Голосовий ввід" },
            ] as const).map(tab => (
              <button
                key={tab.key}
                onClick={() => setInputMode(tab.key)}
                className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-md text-sm font-medium transition-all ${inputMode === tab.key ? "bg-white shadow-sm text-violet-700" : "text-gray-500 hover:text-gray-700"}`}
              >
                <tab.icon size={14} /> {tab.label}
              </button>
            ))}
          </div>

          {inputMode === "text" ? (
            <>
              {/* Фото */}
              <div
                className="border-2 border-dashed border-gray-200 rounded-xl p-6 text-center cursor-pointer hover:border-violet-300 hover:bg-violet-50 transition-colors"
                onClick={() => fileRef.current?.click()}
              >
                {imageFile ? (
                  <div className="flex items-center justify-center gap-2">
                    <ImageIcon size={20} className="text-violet-500" />
                    <span className="text-sm font-medium text-gray-700">{imageFile.name}</span>
                    <button className="text-gray-400 hover:text-red-500 ml-1" onClick={e => { e.stopPropagation(); setImageFile(null); setImageBase64(null); }}>
                      <X size={14} />
                    </button>
                  </div>
                ) : (
                  <>
                    <Upload size={24} className="mx-auto mb-2 text-gray-300" />
                    <p className="text-sm font-medium text-gray-600">Завантажити фото накладної</p>
                    <p className="text-xs text-gray-400 mt-1">JPG, PNG, HEIC (до 10 МБ) · Фото буде збережено як вкладення</p>
                  </>
                )}
                <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={e => { if (e.target.files?.[0]) handleImageSelect(e.target.files[0]); }} />
              </div>

              {!imageFile && (
                <>
                  <div className="flex items-center gap-3">
                    <div className="flex-1 h-px bg-gray-200" />
                    <span className="text-xs text-gray-400 font-medium">АБО текст</span>
                    <div className="flex-1 h-px bg-gray-200" />
                  </div>
                  <div>
                    <Textarea
                      value={inputText}
                      onChange={e => setInputText(e.target.value)}
                      placeholder={"Видаткова накладна №123 від 10.04.2026\nПостачальник: ТОВ Агро-Плюс\n\n1. Куряча грудка охол. 10 кг × 120 грн = 1200 грн\n2. Масло вершкове 82.5% 5 кг × 180 грн = 900 грн\n..."}
                      rows={6}
                      className="font-mono text-xs"
                    />
                  </div>
                </>
              )}
            </>
          ) : (
            /* Голосовий режим */
            <div className="space-y-3">
              <div className="bg-violet-50 border border-violet-100 rounded-xl p-4 text-center">
                <VoiceMicButton
                  onTranscript={t => setVoiceTranscript(t)}
                  size={28}
                  className="mx-auto mb-3 !p-4"
                />
                <p className="text-xs text-violet-600 font-medium mb-1">Натисніть мікрофон та продиктуйте накладну</p>
                <p className="text-xs text-gray-400">Приклад: "Накладна від Агро-Плюс, 10 квітня. Куряча грудка 10 кілограм по 120 гривень, масло вершкове 5 кілограм по 180 гривень"</p>
              </div>
              {voiceTranscript && (
                <div className="bg-gray-50 border rounded-lg p-3">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-xs font-medium text-gray-600">Розпізнаний текст:</p>
                    <button className="text-xs text-gray-400 hover:text-red-500" onClick={() => setVoiceTranscript("")}>Очистити</button>
                  </div>
                  <p className="text-sm text-gray-700 italic">"{voiceTranscript}"</p>
                </div>
              )}
            </div>
          )}

          <Button
            onClick={scan}
            disabled={scanning || (inputMode === "text" ? !inputText && !imageBase64 : !voiceTranscript)}
            className="w-full bg-violet-600 hover:bg-violet-700 text-white gap-2"
          >
            {scanning ? <><Loader2 size={16} className="animate-spin" /> AI обробляє...</> : <><Sparkles size={16} /> Розпізнати накладну</>}
          </Button>
        </CardContent>
      </Card>

      <Card className="shadow-none border bg-blue-50 border-blue-100">
        <CardContent className="p-4">
          <div className="flex gap-3 items-start">
            <Info size={16} className="text-blue-500 mt-0.5 shrink-0" />
            <div className="text-sm text-blue-700">
              <p className="font-medium mb-1">Як працює AI-розпізнавання:</p>
              <ul className="space-y-0.5 text-xs text-blue-600">
                <li>• Автоматично витягує номер, дату, постачальника та всі позиції</li>
                <li>• Зіставляє товари з вашою базою інгредієнтів</li>
                <li>• Нові товари (яких немає в базі) додаються автоматично</li>
                <li>• Ви перевіряєте результат перед підтвердженням</li>
              </ul>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );

  if (step === "reviewing" && parsed) return (
    <div className="max-w-3xl mx-auto space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={() => setStep("input")} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
        <div>
          <h2 className="font-bold text-gray-900">Перевірте результат AI-розпізнавання</h2>
          <p className="text-xs text-gray-500">Відредагуйте якщо потрібно, потім збережіть</p>
        </div>
        {currentNewCount > 0 && (
          <Badge className="ml-auto bg-amber-100 text-amber-700 border-amber-200 text-xs" variant="outline">
            {currentNewCount} нових інгредієнтів буде додано
          </Badge>
        )}
      </div>

      <Card className="shadow-none border">
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div><Label className="text-xs">Номер накладної</Label>
              <Input value={parsed.receipt_no || ""} onChange={e => setParsed((p: any) => ({ ...p, receipt_no: e.target.value }))} className="h-8 text-sm" />
            </div>
            <div><Label className="text-xs">Дата</Label>
              <Input type="date" value={parsed.receipt_date || ""} onChange={e => setParsed((p: any) => ({ ...p, receipt_date: e.target.value }))} className="h-8 text-sm" />
            </div>
            <div>
              <div className="flex items-center gap-1.5 mb-1">
                <Label className="text-xs">Постачальник</Label>
                {!supplierId && parsed.supplier_name && (
                  <span className="text-[10px] bg-amber-100 text-amber-700 border border-amber-200 rounded px-1.5 py-0.5 font-medium">
                    ⚡ Буде створено автоматично
                  </span>
                )}
                {supplierId && (
                  <span className="text-[10px] bg-green-100 text-green-700 border border-green-200 rounded px-1.5 py-0.5 font-medium">
                    ✓ В базі
                  </span>
                )}
              </div>
              <Select value={supplierId || "_none"} onValueChange={v => setSupplierId(v === "_none" ? "" : v)}>
                <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="Виберіть або залиште для авто-створення..." /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="_none">{parsed.supplier_name ? `⚡ ${parsed.supplier_name} (новий)` : "— Без постачальника —"}</SelectItem>
                  {suppliers.map((s: any) => <SelectItem key={s.id} value={s.id.toString()}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs">Розрахунок</Label>
              <Select value={aiPaymentType} onValueChange={setAiPaymentType}>
                <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="unpaid">Неоплачена</SelectItem>
                  <SelectItem value="cash">Готівкова</SelectItem>
                  <SelectItem value="bank">Безготівкова</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="shadow-none border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-3 py-2 font-medium text-gray-600">Назва в накладній</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600">К-сть</th>
                <th className="text-left px-3 py-2 font-medium text-gray-600">Од.</th>
                <th className="text-center px-3 py-2 font-medium text-gray-600 w-20">
                  <span>× Конв.</span>
                  <div className="text-[10px] text-gray-400 font-normal">(якщо не база)</div>
                </th>
                <th className="text-right px-3 py-2 font-medium text-gray-600">Ціна/од.</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600">Сума</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600">ПДВ</th>
                <th className="px-3 py-2 font-medium text-gray-600">Прив'язка до складу</th>
              </tr>
            </thead>
            <tbody>
              {(parsed.items || []).map((item: any, idx: number) => {
                const conv = item.conversion_factor || 1;
                return (
                  <tr key={idx} className={`border-b ${item.item_type === "product" ? "bg-orange-50/50" : item.is_new_ingredient ? "bg-amber-50" : ""}`}>
                    <td className="px-3 py-2">
                      {/* Тип: інгредієнт чи товар */}
                      <div className="flex gap-0.5 mb-1">
                        <button
                          onClick={() => updateItem(idx, "item_type", "ingredient")}
                          className={`text-[9px] px-1.5 py-0.5 rounded-l border transition-colors ${item.item_type !== "product" ? "bg-violet-600 text-white border-violet-600" : "bg-white text-gray-400 border-gray-200 hover:border-violet-300"}`}
                        >🔬 Інгредієнт</button>
                        <button
                          onClick={() => updateItem(idx, "item_type", "product")}
                          className={`text-[9px] px-1.5 py-0.5 rounded-r border transition-colors ${item.item_type === "product" ? "bg-orange-500 text-white border-orange-500" : "bg-white text-gray-400 border-gray-200 hover:border-orange-300"}`}
                        >📦 Товар</button>
                      </div>
                      <Input value={item.name} onChange={e => updateItem(idx, "name", e.target.value)} className="h-7 text-xs border-0 bg-transparent p-0 focus:bg-white focus:border focus:px-2 transition-all" />
                      {item.pack_info && (
                        <div className="flex items-center gap-1 mt-0.5">
                          <span className="text-[10px] bg-blue-50 text-blue-600 border border-blue-200 rounded px-1 py-0.5 font-medium">📦 {item.pack_info} → {item.quantity} {item.unit}</span>
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Input type="number" value={item.quantity} onChange={e => updateItem(idx, "quantity", parseFloat(e.target.value))} className="h-7 text-xs w-20 text-right" />
                    </td>
                    <td className="px-3 py-2">
                      <Select value={item.unit || "кг"} onValueChange={v => updateItem(idx, "unit", v)}>
                        <SelectTrigger className="h-7 text-xs w-16"><SelectValue /></SelectTrigger>
                        <SelectContent>{UNIT_OPTIONS.map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                      </Select>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <Input type="number" min="0.0001" step="0.001" value={conv}
                        onChange={e => updateItem(idx, "conversion_factor", parseFloat(e.target.value) || 1)}
                        className="h-7 text-xs text-center w-16 mx-auto" />
                      {conv !== 1 && (
                        <div className="text-[10px] text-green-600">
                          ={(item.quantity * conv).toFixed(3)} база
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Input type="number" value={item.price_per_unit} onChange={e => updateItem(idx, "price_per_unit", parseFloat(e.target.value))} className="h-7 text-xs w-24 text-right" />
                      {conv !== 1 && item.price_per_unit > 0 && (
                        <div className="text-[10px] text-gray-400 text-right">{(item.price_per_unit / conv).toFixed(2)} ₴/база</div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-medium text-xs">
                      {((item.quantity || 0) * (item.price_per_unit || 0)).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴
                    </td>
                    <td className="px-3 py-2 text-right text-gray-500 text-xs">{item.vat_rate || 20}%</td>
                    <td className="px-3 py-2 min-w-[150px]">
                      <IngredientPicker
                        value={item.ingredient_id}
                        isNew={!!item.is_new_ingredient}
                        suggestions={item.suggestions || []}
                        allIngredients={allIngredients}
                        onChange={(ing) => {
                          if (ing) updateItem(idx, "__link", { id: ing.id, name: ing.name, unit: ing.unit, score: 99 });
                          else updateItem(idx, "__unlink", null);
                        }}
                      />
                      <ReceiptLineExcise line={item} onChange={patch => Object.entries(patch).forEach(([k, v]) => updateItem(idx, k, v))} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot className="bg-gray-50 border-t">
              <tr>
                <td colSpan={5} className="px-3 py-2 text-right font-medium text-sm">Разом:</td>
                <td className="px-3 py-2 text-right font-bold text-sm">
                  {(parsed.items || []).reduce((s: number, i: any) => s + (i.quantity || 0) * (i.price_per_unit || 0), 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴
                </td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>

      {currentNewCount > 0 && (
        <Card className="shadow-none border bg-amber-50 border-amber-100">
          <CardContent className="p-3 flex gap-2 items-center">
            <Sparkles size={15} className="text-amber-600 shrink-0" />
            <p className="text-sm text-amber-700">
              <strong>{currentNewCount} нових інгредієнтів</strong> будуть додані до бази складу при збереженні.
              Або прив{"'"}яжіть їх до існуючих — натисніть на підказку в колонці Статус.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="flex gap-2 justify-end">
        <Button variant="outline" onClick={() => setStep("input")}>Назад</Button>
        <Button onClick={saveReceipt} className="bg-green-600 hover:bg-green-700 text-white gap-1.5">
          <Check size={15} /> Зберегти накладну
        </Button>
      </div>
    </div>
  );

  return (
    <div className="text-center py-12 text-gray-400">
      <Loader2 className="animate-spin inline" size={24} />
      <p className="mt-2">Зберігаємо...</p>
    </div>
  );
}

// ── New Receipt (Manual) ──────────────────────────────────────────

const EMPTY_RECEIPT_LINE = { ingredient_id: "", name: "", quantity: 1, receipt_unit: "кг", unit: "кг", conversion_factor: 1, price_per_unit: 0, vat_rate: 20, item_type: "ingredient", is_excise: false, uktzed_code: "", excise_stamps: [] as string[] };

/** Excise part of a receipt line: УКТЗЕД (required) and the stamps of the bottles received. */
function ReceiptLineExcise({ line, onChange }: { line: any; onChange: (patch: any) => void }) {
  const [scan, setScan] = useState(false);
  const stamps: string[] = line.excise_stamps || [];
  const expected = ["шт", "пляш"].includes(String(line.receipt_unit || line.unit)) ? Math.round(Number(line.quantity) || 0) : null;
  if (!line.is_excise) {
    return (
      <button onClick={() => onChange({ is_excise: true })} className="mt-1 text-[10px] text-purple-600 hover:underline">
        🍷 Це алкоголь/тютюн
      </button>
    );
  }
  return (
    <div className="mt-1.5 rounded-md border border-purple-200 bg-purple-50/60 p-1.5 space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-medium text-purple-700">🍷 Акцизний товар · УКТЗЕД *</span>
        <button onClick={() => onChange({ is_excise: false })} className="text-[10px] text-gray-400 hover:text-gray-600">не акциз</button>
      </div>
      <UktzedField compact value={line.uktzed_code} onChange={v => onChange({ uktzed_code: v })} name={line.name} required />
      <button onClick={() => setScan(v => !v)} className="text-[10px] text-purple-700 hover:underline">
        Марки пляшок: {stamps.length}{expected ? ` з ${expected}` : ""} {scan ? "▲" : "▼"} <span className="text-gray-400">(необов'язково)</span>
      </button>
      {scan && (
        <div className="space-y-1">
          <StampScanner autoFocus onScan={raw => {
            if (stamps.includes(raw)) return;
            onChange({ excise_stamps: [...stamps, raw] });
          }} placeholder="Скануйте марки підряд" />
          <div className="flex flex-wrap gap-1">
            {stamps.map(st => (
              <span key={st} className="text-[10px] font-mono bg-white border rounded px-1 inline-flex items-center gap-0.5">
                {st.slice(0, 24)}
                <button onClick={() => onChange({ excise_stamps: stamps.filter(x => x !== st) })}><X size={10} /></button>
              </span>
            ))}
          </div>
          <p className="text-[10px] text-gray-500">Марки з приходу підтягнуться при відкритті пляшки: бармену не треба обирати товар вручну.</p>
        </div>
      )}
    </div>
  );
}

function NewReceiptView({ suppliers, onBack, toast }: { suppliers: any[]; onBack: () => void; toast: any }) {
  const [form, setForm] = useState({ supplier_id: "", receipt_no: "", receipt_date: new Date().toISOString().split("T")[0], notes: "", payment_type: "unpaid" });
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [lines, setLines] = useState<any[]>([{ ...EMPTY_RECEIPT_LINE }]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    apiFetch("/ingredients").then(r => r.json()).then(j => setIngredients(j.ingredients || []));
  }, []);

  const addLine = () => setLines(l => [...l, { ...EMPTY_RECEIPT_LINE }]);
  const removeLine = (i: number) => setLines(l => l.filter((_, idx) => idx !== i));
  const updateLine = (i: number, field: string, value: any) => setLines(l => l.map((line, idx) => {
    if (idx !== i) return line;
    const updated = { ...line, [field]: value };
    // При зміні інгредієнту — підставляємо базову одиницю і скидаємо конвертацію
    if (field === "ingredient_id") {
      const ing = ingredients.find((x: any) => x.id.toString() === value);
      if (ing) {
        updated.name = ing.name; updated.unit = ing.unit; updated.receipt_unit = ing.unit; updated.conversion_factor = 1;
        updated.is_excise = !!ing.is_excise || ing.category === "Алкоголь";
        updated.uktzed_code = ing.uktzed_code || "";
      }
    }
    return updated;
  }));
  const patchLine = (i: number, patch: any) => setLines(l => l.map((line, idx) => idx === i ? { ...line, ...patch } : line));

  const save = async () => {
    const noCode = lines.filter(l => l.is_excise && !isValidUktzed(l.uktzed_code));
    if (noCode.length) {
      toast({ title: "Вкажіть код УКТЗЕД", description: `Акцизні позиції без коду: ${noCode.map(l => l.name || "без назви").join(", ")}`, variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const cr = await apiFetch("/receipts", { method: "POST", body: JSON.stringify(form) });
      const { receipt } = await cr.json();
      await apiFetch(`/receipts/${receipt.id}/items`, {
        method: "PUT",
        body: JSON.stringify({
          items: lines.map(l => ({
            ...l,
            ingredient_id: l.ingredient_id ? parseInt(l.ingredient_id) : null,
            conversion_factor: l.conversion_factor || 1,
            receipt_unit: l.receipt_unit || l.unit,
            uktzed_code: l.uktzed_code ? String(l.uktzed_code).replace(/\D/g, "") : null,
            is_new_ingredient: !l.ingredient_id && l.item_type !== "product" ? (l.is_new_ingredient ?? !!l.is_excise) : l.is_new_ingredient,
          }))
        })
      });
      toast({ title: "Накладну створено" });
      onBack();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const total = lines.reduce((s, l) => s + (l.quantity || 0) * (l.price_per_unit || 0), 0);

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
        <h2 className="font-bold text-gray-900">Нова накладна</h2>
      </div>

      <Card className="shadow-none border">
        <CardContent className="p-4 grid grid-cols-2 md:grid-cols-4 gap-3">
          <div><Label className="text-xs">Номер накладної</Label><Input value={form.receipt_no} onChange={e => setForm(f => ({ ...f, receipt_no: e.target.value }))} placeholder="№ 123" className="h-8 text-sm" /></div>
          <div><Label className="text-xs">Дата</Label><Input type="date" value={form.receipt_date} onChange={e => setForm(f => ({ ...f, receipt_date: e.target.value }))} className="h-8 text-sm" /></div>
          <div>
            <Label className="text-xs">Постачальник</Label>
            <Select value={form.supplier_id || "_none"} onValueChange={v => setForm(f => ({ ...f, supplier_id: v === "_none" ? "" : v }))}>
              <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="Виберіть..." /></SelectTrigger>
              <SelectContent>
                <SelectItem value="_none">Без постачальника</SelectItem>
                {suppliers.map((s: any) => <SelectItem key={s.id} value={s.id.toString()}>{s.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">Розрахунок</Label>
            <Select value={form.payment_type} onValueChange={v => setForm(f => ({ ...f, payment_type: v }))}>
              <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="unpaid">Неоплачена</SelectItem>
                <SelectItem value="cash">Готівкова</SelectItem>
                <SelectItem value="bank">Безготівкова</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Підказка */}
      <div className="flex items-start gap-2 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 text-xs text-blue-700">
        <span className="text-base leading-none mt-0.5">💡</span>
        <span>
          <strong>Конвертація одиниць:</strong> Якщо товар надходить в ящиках/упаковках, вкажіть одиницю приходу (напр. "ящик") та коефіцієнт — скільки базових одиниць в 1 одиниці приходу (напр. 24 шт/ящик). Ціна вказується за одиницю приходу. Собівартість та залишки на складі автоматично перерахуються в базових одиницях.
        </span>
      </div>

      <Card className="shadow-none border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-3 py-2 font-medium text-gray-600 min-w-[180px]">Інгредієнт/Товар</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600 w-20">К-сть</th>
                <th className="text-left px-3 py-2 font-medium text-gray-600 w-24">
                  <span>Од. в документі</span>
                  <div className="text-[10px] text-gray-400 font-normal">шт/ящик/упак/л…</div>
                </th>
                <th className="text-center px-3 py-2 font-medium text-gray-600 w-20">
                  <span>× Кіл-сть</span>
                  <div className="text-[10px] text-gray-400 font-normal">в базов. од.</div>
                </th>
                <th className="text-left px-3 py-2 font-medium text-gray-600 w-16">
                  <span>Склад</span>
                  <div className="text-[10px] text-gray-400 font-normal">базова од.</div>
                </th>
                <th className="text-right px-3 py-2 font-medium text-gray-600 w-28">Ціна/од. ₴</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600 w-24">Сума ₴</th>
                <th className="text-right px-3 py-2 font-medium text-gray-600 w-16">ПДВ</th>
                <th className="w-8"></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, idx) => {
                const conv = line.conversion_factor || 1;
                const baseQty = (line.quantity || 0) * conv;
                const costPerBase = conv !== 1 && line.price_per_unit ? line.price_per_unit / conv : null;
                const hasConversion = conv !== 1 || line.receipt_unit !== line.unit;
                return (
                  <tr key={idx} className={`border-b ${line.item_type === "product" ? "bg-orange-50/40" : hasConversion ? "bg-amber-50/30" : ""}`}>
                    <td className="px-3 py-2">
                      {/* Тип позиції: інгредієнт або товар */}
                      <div className="flex gap-0.5 mb-1.5">
                        <button
                          onClick={() => updateLine(idx, "item_type", "ingredient")}
                          className={`text-[10px] px-2 py-0.5 rounded-l border transition-colors ${line.item_type !== "product" ? "bg-violet-600 text-white border-violet-600" : "bg-white text-gray-400 border-gray-200 hover:border-violet-300"}`}
                        >
                          🔬 Інгредієнт
                        </button>
                        <button
                          onClick={() => updateLine(idx, "item_type", "product")}
                          className={`text-[10px] px-2 py-0.5 rounded-r border transition-colors ${line.item_type === "product" ? "bg-orange-500 text-white border-orange-500" : "bg-white text-gray-400 border-gray-200 hover:border-orange-300"}`}
                        >
                          📦 Товар
                        </button>
                      </div>
                      {line.item_type === "product" ? (
                        <Input value={line.name} onChange={e => updateLine(idx, "name", e.target.value)} placeholder="Назва товару..." className="h-7 text-xs" />
                      ) : (
                        <>
                          <Select value={line.ingredient_id || "_none"} onValueChange={v => updateLine(idx, "ingredient_id", v === "_none" ? "" : v)}>
                            <SelectTrigger className="h-7 text-xs"><SelectValue placeholder="Виберіть або вручну..." /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="_none">Вільний ввід</SelectItem>
                              {ingredients.map((i: any) => (
                                <SelectItem key={i.id} value={i.id.toString()}>
                                  {i.name} <span className="text-gray-400">({i.current_stock} {i.unit})</span>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {!line.ingredient_id && (
                            <Input value={line.name} onChange={e => updateLine(idx, "name", e.target.value)} placeholder="Назва інгредієнту..." className="mt-1 h-7 text-xs" />
                          )}
                        </>
                      )}
                      <ReceiptLineExcise line={line} onChange={patch => patchLine(idx, patch)} />
                    </td>
                    <td className="px-3 py-2">
                      <Input type="number" min="0" step="0.001" value={line.quantity}
                        onChange={e => updateLine(idx, "quantity", parseFloat(e.target.value) || 0)}
                        className="h-7 text-xs text-right" />
                    </td>
                    <td className="px-3 py-2">
                      {/* Одиниця в накладній — може бути ящик, упак, пляш і т.д. */}
                      <Input value={line.receipt_unit || line.unit}
                        onChange={e => updateLine(idx, "receipt_unit", e.target.value)}
                        className="h-7 text-xs w-full" placeholder="кг, шт, ящик…" />
                    </td>
                    <td className="px-3 py-2 text-center">
                      {/* Скільки базових одиниць в 1 одиниці приходу */}
                      <Input type="number" min="0.0001" step="0.001" value={line.conversion_factor || 1}
                        onChange={e => updateLine(idx, "conversion_factor", parseFloat(e.target.value) || 1)}
                        className="h-7 text-xs text-center w-full" />
                    </td>
                    <td className="px-3 py-2 text-center">
                      {/* Базова одиниця складу */}
                      <span className="text-xs text-gray-500 font-medium">{line.unit || "—"}</span>
                      {hasConversion && (
                        <div className="text-[10px] text-green-600 font-medium">
                          ={baseQty.toFixed(baseQty % 1 === 0 ? 0 : 3)} {line.unit}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Input type="number" min="0" step="0.01" value={line.price_per_unit}
                        onChange={e => updateLine(idx, "price_per_unit", parseFloat(e.target.value) || 0)}
                        className="h-7 text-xs text-right" />
                      {costPerBase !== null && (
                        <div className="text-[10px] text-gray-400 text-right">
                          {costPerBase.toFixed(2)} ₴/{line.unit}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right text-xs font-medium">
                      {((line.quantity || 0) * (line.price_per_unit || 0)).toLocaleString("uk-UA", { minimumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-2">
                      <Select value={line.vat_rate?.toString() || "20"} onValueChange={v => updateLine(idx, "vat_rate", parseInt(v))}>
                        <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                        <SelectContent>{VAT_RATES.map(v => <SelectItem key={v.value} value={v.value}>{v.value}%</SelectItem>)}</SelectContent>
                      </Select>
                    </td>
                    <td className="px-3 py-2">
                      <button onClick={() => removeLine(idx)} className="text-gray-300 hover:text-red-500 transition-colors"><X size={14} /></button>
                    </td>
                  </tr>
                );
              })}
              <tr>
                <td colSpan={9} className="px-3 py-2">
                  <button onClick={addLine} className="text-xs text-violet-600 hover:text-violet-700 flex items-center gap-1 font-medium">
                    <Plus size={13} /> Додати позицію
                  </button>
                </td>
              </tr>
            </tbody>
            <tfoot className="bg-gray-50 border-t">
              <tr>
                <td colSpan={6} className="px-3 py-2 text-right font-medium">Разом:</td>
                <td className="px-3 py-2 text-right font-bold">{total.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>

      <div><Label className="text-xs">Примітки</Label><Textarea value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} rows={2} className="text-sm" /></div>

      <div className="flex gap-2 justify-end">
        <Button variant="outline" onClick={onBack}>Скасувати</Button>
        <Button onClick={save} disabled={saving} className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          {saving ? <Loader2 size={15} className="animate-spin" /> : <><Check size={15} /> Зберегти чернетку</>}
        </Button>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: RECIPE CARDS (Технологічні карти)
// ═══════════════════════════════════════════════════════════════════

// ── Print Dialog: Технологічна + Калькуляційна карта ──────────────

function RecipePrintDialog({ open, onClose, recipe, items, orgName }: { open: boolean; onClose: () => void; recipe: any; items: any[]; orgName: string }) {
  const [tab, setTab] = useState<"tech" | "calc">("tech");

  const totalCost = items.reduce((s: number, i: any) => s + parseFloat(i.net_quantity || 0) * parseFloat(i.cost_per_unit || 0), 0);
  const markupPct = parseFloat(recipe?.markup_pct || 200);
  const sellingPrice = recipe?.menu_item_price ? parseFloat(recipe.menu_item_price) : totalCost * (1 + markupPct / 100);

  const handlePrint = () => {
    const style = document.createElement("style");
    style.id = "__print_recipe_style";
    style.textContent = `
      @media print {
        body > * { display: none !important; }
        body > #print-recipe-root { display: block !important; }
        #print-recipe-root { position: fixed; inset: 0; background: white; z-index: 99999; overflow: auto; }
      }
    `;
    document.head.appendChild(style);
    const el = document.getElementById("print-recipe-content");
    const root = document.createElement("div");
    root.id = "print-recipe-root";
    root.innerHTML = el?.innerHTML || "";
    document.body.appendChild(root);
    window.print();
    document.body.removeChild(root);
    document.head.removeChild(style);
  };

  const today = new Date().toLocaleDateString("uk-UA");

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-3xl max-h-[92vh] flex flex-col p-0">
        <DialogHeader className="px-5 pt-4 pb-3 border-b flex-row items-center justify-between">
          <DialogTitle className="flex items-center gap-2"><Printer size={16} /> Друкована форма</DialogTitle>
          <Button onClick={handlePrint} size="sm" className="bg-gray-900 hover:bg-gray-700 text-white gap-1.5">
            <Printer size={14} /> Друкувати
          </Button>
        </DialogHeader>

        <Tabs value={tab} onValueChange={v => setTab(v as any)} className="flex-1 flex flex-col overflow-hidden">
          <TabsList className="mx-5 mt-3 w-fit">
            <TabsTrigger value="tech">Технологічна карта (ДП-8)</TabsTrigger>
            <TabsTrigger value="calc">Калькуляційна карта (ОП-1)</TabsTrigger>
          </TabsList>

          <div className="flex-1 overflow-y-auto px-5 pb-5">
            <div id="print-recipe-content">
              {tab === "tech" && (
                <div className="mt-4 font-serif text-[13px] text-gray-900 bg-white">
                  {/* Header */}
                  <div className="text-center mb-4">
                    <div className="font-semibold text-base uppercase tracking-wide">{orgName}</div>
                    <div className="text-xs text-gray-500 mt-0.5">Технологічна карта № {recipe?.card_number || recipe?.id}</div>
                    <div className="text-xs text-gray-500">Дата затвердження: {today}</div>
                  </div>

                  {/* Title */}
                  <div className="border-t-2 border-b-2 border-gray-800 py-2 text-center mb-4">
                    <div className="text-base font-bold uppercase tracking-wider">ТЕХНОЛОГІЧНА КАРТА</div>
                    <div className="text-sm font-semibold mt-0.5">«{recipe?.name}»</div>
                    {recipe?.menu_item_name && <div className="text-xs text-gray-500 mt-0.5">Страва: {recipe.menu_item_name}</div>}
                  </div>

                  {/* Yield/Time info */}
                  <div className="grid grid-cols-3 gap-4 mb-4 text-xs">
                    <div className="border p-2 text-center">
                      <div className="text-gray-500 uppercase text-[10px] tracking-wide">Вихід (1 порція)</div>
                      <div className="font-bold text-sm mt-0.5">{recipe?.yield_quantity} {recipe?.yield_unit}</div>
                    </div>
                    <div className="border p-2 text-center">
                      <div className="text-gray-500 uppercase text-[10px] tracking-wide">Час підготовки</div>
                      <div className="font-bold text-sm mt-0.5">{recipe?.prep_time_min || 0} хв</div>
                    </div>
                    <div className="border p-2 text-center">
                      <div className="text-gray-500 uppercase text-[10px] tracking-wide">Час приготування</div>
                      <div className="font-bold text-sm mt-0.5">{recipe?.cook_time_min || 0} хв</div>
                    </div>
                  </div>

                  {/* Ingredients table */}
                  <table className="w-full border-collapse mb-4 text-xs">
                    <thead>
                      <tr className="bg-gray-100">
                        <th className="border border-gray-400 px-2 py-1.5 text-left font-semibold" rowSpan={2}>Найменування продуктів</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold" colSpan={2}>На 1 порцію</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold" rowSpan={2}>Од. виміру</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold" rowSpan={2}>% відходів</th>
                      </tr>
                      <tr className="bg-gray-100">
                        <th className="border border-gray-400 px-2 py-1 text-center font-semibold">Брутто</th>
                        <th className="border border-gray-400 px-2 py-1 text-center font-semibold">Нетто</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item: any, idx: number) => (
                        <tr key={idx} className={idx % 2 === 1 ? "bg-gray-50" : ""}>
                          <td className="border border-gray-400 px-2 py-1.5">{item.ingredient_name}</td>
                          <td className="border border-gray-400 px-2 py-1.5 text-center">{parseFloat(item.gross_quantity).toLocaleString("uk-UA", { maximumFractionDigits: 3 })}</td>
                          <td className="border border-gray-400 px-2 py-1.5 text-center font-medium">{parseFloat(item.net_quantity).toLocaleString("uk-UA", { maximumFractionDigits: 3 })}</td>
                          <td className="border border-gray-400 px-2 py-1.5 text-center">{item.unit}</td>
                          <td className="border border-gray-400 px-2 py-1.5 text-center">{item.loss_pct || 0}%</td>
                        </tr>
                      ))}
                      <tr className="bg-gray-100 font-semibold">
                        <td className="border border-gray-400 px-2 py-1.5">Вихід готової страви</td>
                        <td className="border border-gray-400 px-2 py-1.5 text-center" colSpan={2}>{recipe?.yield_quantity} {recipe?.yield_unit}</td>
                        <td className="border border-gray-400 px-2 py-1.5" colSpan={2}></td>
                      </tr>
                    </tbody>
                  </table>

                  {/* Nutrition table */}
                  {(recipe?.nutrition_proteins || recipe?.nutrition_fats || recipe?.nutrition_carbs || recipe?.nutrition_calories) && (
                    <div className="mb-4">
                      <div className="font-semibold text-xs mb-1 uppercase tracking-wide">Харчова цінність (на 100 г)</div>
                      <table className="w-full border-collapse text-xs">
                        <thead>
                          <tr className="bg-gray-100">
                            <th className="border border-gray-400 px-2 py-1 text-center">Білки, г</th>
                            <th className="border border-gray-400 px-2 py-1 text-center">Жири, г</th>
                            <th className="border border-gray-400 px-2 py-1 text-center">Вуглеводи, г</th>
                            <th className="border border-gray-400 px-2 py-1 text-center">Енергетична цінність, ккал</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{recipe.nutrition_proteins ?? "—"}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{recipe.nutrition_fats ?? "—"}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{recipe.nutrition_carbs ?? "—"}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{recipe.nutrition_calories ?? "—"}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Technology */}
                  {recipe?.technology && (
                    <div className="mb-4">
                      <div className="font-semibold text-xs mb-1 uppercase tracking-wide border-b border-gray-300 pb-1">Технологія приготування</div>
                      <div className="text-xs leading-relaxed whitespace-pre-wrap pl-2">{recipe.technology}</div>
                    </div>
                  )}

                  {/* Storage + Allergens */}
                  {(recipe?.storage_temp || recipe?.storage_days || recipe?.allergens) && (
                    <div className="mb-4 text-xs grid grid-cols-2 gap-3">
                      {(recipe?.storage_temp || recipe?.storage_days) && (
                        <div>
                          <div className="font-semibold uppercase tracking-wide text-[10px] mb-0.5">Умови зберігання</div>
                          <div>{recipe.storage_temp && `Температура: ${recipe.storage_temp}`}</div>
                          <div>{recipe.storage_days && `Термін придатності: ${recipe.storage_days} діб`}</div>
                        </div>
                      )}
                      {recipe?.allergens && (
                        <div>
                          <div className="font-semibold uppercase tracking-wide text-[10px] mb-0.5">Алергени</div>
                          <div>{recipe.allergens}</div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Signatures */}
                  <div className="mt-6 pt-4 border-t border-gray-300 grid grid-cols-3 gap-6 text-xs">
                    <div>
                      <div className="font-semibold mb-4">Розробив:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                    <div>
                      <div className="font-semibold mb-4">Завідувач виробництва:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                    <div>
                      <div className="font-semibold mb-4">Затвердив:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                  </div>
                </div>
              )}

              {tab === "calc" && (
                <div className="mt-4 font-serif text-[13px] text-gray-900 bg-white">
                  {/* Header */}
                  <div className="text-center mb-4">
                    <div className="font-semibold text-base uppercase tracking-wide">{orgName}</div>
                    <div className="text-xs text-gray-500 mt-0.5">Калькуляційна картка № {recipe?.card_number || recipe?.id}</div>
                  </div>

                  <div className="border-t-2 border-b-2 border-gray-800 py-2 text-center mb-4">
                    <div className="text-base font-bold uppercase tracking-wider">КАЛЬКУЛЯЦІЙНА КАРТКА (форма ОП-1)</div>
                    <div className="text-sm font-semibold mt-0.5">«{recipe?.name}»</div>
                  </div>

                  <div className="text-xs mb-3 flex justify-between">
                    <span>Дата складання: {today}</span>
                    <span>Вихід: {recipe?.yield_quantity} {recipe?.yield_unit}</span>
                  </div>

                  {/* Main calc table */}
                  <table className="w-full border-collapse mb-4 text-xs">
                    <thead>
                      <tr className="bg-gray-100">
                        <th className="border border-gray-400 px-2 py-1.5 text-left font-semibold w-8">№</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-left font-semibold">Найменування сировини</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold">Од. вим.</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold">К-сть на 100 пор.</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold">Ціна (грн)</th>
                        <th className="border border-gray-400 px-2 py-1.5 text-center font-semibold">Сума (грн)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item: any, idx: number) => {
                        const netQty100 = parseFloat(item.net_quantity) * 100;
                        const cpUnit = parseFloat(item.cost_per_unit || 0);
                        const amount = netQty100 * cpUnit;
                        return (
                          <tr key={idx} className={idx % 2 === 1 ? "bg-gray-50" : ""}>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{idx + 1}</td>
                            <td className="border border-gray-400 px-2 py-1.5">{item.ingredient_name}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{item.unit}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-center">{netQty100.toLocaleString("uk-UA", { maximumFractionDigits: 3 })}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-right">{cpUnit.toLocaleString("uk-UA", { minimumFractionDigits: 2 })}</td>
                            <td className="border border-gray-400 px-2 py-1.5 text-right font-medium">{amount.toLocaleString("uk-UA", { minimumFractionDigits: 2 })}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-gray-100 font-semibold">
                        <td className="border border-gray-400 px-2 py-1.5" colSpan={5} align="right">Загальна вартість сировинного набору на 100 порцій:</td>
                        <td className="border border-gray-400 px-2 py-1.5 text-right">{(totalCost * 100).toLocaleString("uk-UA", { minimumFractionDigits: 2 })}</td>
                      </tr>
                    </tfoot>
                  </table>

                  {/* Calculation summary */}
                  <div className="border border-gray-400 text-xs">
                    <div className="grid grid-cols-2 border-b border-gray-400">
                      <div className="px-3 py-1.5 border-r border-gray-400 font-semibold">Вартість сировини на 1 порцію</div>
                      <div className="px-3 py-1.5 text-right font-bold">{totalCost.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} грн</div>
                    </div>
                    <div className="grid grid-cols-2 border-b border-gray-400">
                      <div className="px-3 py-1.5 border-r border-gray-400">Націнка, %</div>
                      <div className="px-3 py-1.5 text-right">{markupPct.toLocaleString("uk-UA", { maximumFractionDigits: 0 })} %</div>
                    </div>
                    <div className="grid grid-cols-2 border-b border-gray-400">
                      <div className="px-3 py-1.5 border-r border-gray-400">Сума націнки</div>
                      <div className="px-3 py-1.5 text-right">{(totalCost * markupPct / 100).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} грн</div>
                    </div>
                    <div className="grid grid-cols-2 bg-gray-100">
                      <div className="px-3 py-2 border-r border-gray-400 font-bold uppercase tracking-wide">Продажна ціна 1 порції</div>
                      <div className="px-3 py-2 text-right font-bold text-base">{sellingPrice.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} грн</div>
                    </div>
                  </div>

                  {/* Vield info */}
                  <div className="text-xs mt-2 mb-4 text-gray-500">
                    Вихід 1 порції: {recipe?.yield_quantity} {recipe?.yield_unit} · Дата розрахунку: {today}
                  </div>

                  {/* Signatures */}
                  <div className="mt-6 pt-4 border-t border-gray-300 grid grid-cols-3 gap-6 text-xs">
                    <div>
                      <div className="font-semibold mb-4">Завідувач виробництва:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                    <div>
                      <div className="font-semibold mb-4">Бухгалтер-калькулятор:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                    <div>
                      <div className="font-semibold mb-4">Керівник:</div>
                      <div className="border-b border-gray-400 mb-0.5"></div>
                      <div className="text-gray-500">(підпис, прізвище)</div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function RecipesTab({ toast }: { toast: any }) {
  const [recipes, setRecipes] = useState<any[]>([]);
  const [items, setItems] = useState<any[]>([]);
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<any>(null);
  const [editModal, setEditModal] = useState<any>(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [voiceModal, setVoiceModal] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceParsing, setVoiceParsing] = useState(false);

  const [orgName, setOrgName] = useState("Заклад громадського харчування");

  const load = useCallback(async () => {
    setLoading(true);
    const [rr, ir, ingr, pr] = await Promise.all([
      apiFetch("/recipes"), apiFbFetch("/items"), apiFetch("/ingredients"),
      fetch(`${API_BASE}/properties`, { headers: { Authorization: `Bearer ${localStorage.getItem("hms_token")}` } }),
    ]);
    const [rj, ij, ingj, pj] = await Promise.all([rr.json(), ir.json(), ingr.json(), pr.json()]);
    setRecipes(rj.recipes || []);
    setItems(ij.items || []);
    setIngredients(ingj.ingredients || []);
    const props = Array.isArray(pj) ? pj : (pj.properties || []);
    if (props[0]?.name) setOrgName(props[0].name);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openRecipe = async (id: number) => {
    const r = await apiFetch(`/recipes/${id}`);
    const j = await r.json();
    setSelected(j);
  };

  const openNew = (prefill?: any) => setEditModal(prefill ?? { name: "", menu_item_id: "", yield_quantity: 1, yield_unit: "пор", prep_time_min: 15, cook_time_min: 15, technology: "", notes: "", markup_pct: 200, card_number: "", nutrition_proteins: "", nutrition_fats: "", nutrition_carbs: "", nutrition_calories: "", storage_temp: "", storage_days: "", allergens: "", _lines: [] });

  const parseVoiceRecipe = async () => {
    if (!voiceTranscript.trim()) return;
    setVoiceParsing(true);
    try {
      const r = await apiFetch("/recipes/ai-voice-recipe", { method: "POST", body: JSON.stringify({ text: voiceTranscript }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      const p = j.parsed;
      openNew({
        name: p.name || "",
        menu_item_id: "",
        yield_quantity: p.yield_quantity || 1,
        yield_unit: p.yield_unit || "пор",
        prep_time_min: p.prep_time_min || 15,
        cook_time_min: p.cook_time_min || 30,
        technology: p.technology || "",
        notes: p.notes ? `${p.notes}\n[Голосовий ввід: "${voiceTranscript.slice(0, 60)}${voiceTranscript.length > 60 ? "..." : ""}"]` : `[Голосовий ввід: "${voiceTranscript.slice(0, 80)}${voiceTranscript.length > 80 ? "..." : ""}"]`,
        markup_pct: 200,
        card_number: "",
        nutrition_proteins: "",
        nutrition_fats: "",
        nutrition_carbs: "",
        nutrition_calories: "",
        storage_temp: "",
        storage_days: "",
        allergens: "",
        _lines: (p.items || []).map((item: any) => ({
          ingredient_id: item.ingredient_id?.toString() || "",
          gross_quantity: item.gross_quantity || 0,
          net_quantity: item.net_quantity || 0,
          unit: item.unit || "кг",
          loss_pct: item.loss_pct || 0,
          _name: item.name || "",
          _is_new: item.is_new_ingredient || false,
        })),
      });
      setVoiceModal(false);
      setVoiceTranscript("");
      toast({ title: "AI розпізнав тех. карту — перевірте та збережіть" });
    } catch (e: any) {
      toast({ title: e.message || "Помилка розпізнавання", variant: "destructive" });
    } finally {
      setVoiceParsing(false);
    }
  };

  const openEdit = (r: any, recipeItems: any[]) => setEditModal({
    ...r,
    menu_item_id: r.menu_item_id?.toString() || "",
    markup_pct: r.markup_pct ?? 200,
    nutrition_proteins: r.nutrition_proteins ?? "",
    nutrition_fats: r.nutrition_fats ?? "",
    nutrition_carbs: r.nutrition_carbs ?? "",
    nutrition_calories: r.nutrition_calories ?? "",
    storage_temp: r.storage_temp ?? "",
    storage_days: r.storage_days ?? "",
    allergens: r.allergens ?? "",
    card_number: r.card_number ?? "",
    _lines: recipeItems.map((i: any) => ({ ...i, ingredient_id: i.ingredient_id?.toString() })),
  });

  const save = async () => {
    if (!editModal?.name) return toast({ title: "Вкажіть назву", variant: "destructive" });
    setSaving(true);
    try {
      const body = { ...editModal, menu_item_id: editModal.menu_item_id ? parseInt(editModal.menu_item_id) : null };
      const r = editModal.id
        ? await apiFetch(`/recipes/${editModal.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await apiFetch("/recipes", { method: "POST", body: JSON.stringify(body) });
      const j = await r.json();
      const recipeId = j.recipe.id;

      if (editModal._lines?.length) {
        await apiFetch(`/recipes/${recipeId}/items`, {
          method: "PUT",
          body: JSON.stringify({ items: editModal._lines.map((l: any) => ({ ...l, ingredient_id: parseInt(l.ingredient_id) })) })
        });
      }

      toast({ title: editModal.id ? "Збережено" : "Тех. карту створено" });
      setEditModal(null);
      load();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const addIngredientLine = () => {
    setEditModal((m: any) => ({
      ...m,
      _lines: [...(m._lines || []), { ingredient_id: "", gross_quantity: 0, net_quantity: 0, unit: "кг", loss_pct: 0 }]
    }));
  };

  const updateIngLine = (idx: number, field: string, value: any) => {
    setEditModal((m: any) => ({
      ...m,
      _lines: m._lines.map((l: any, i: number) => {
        if (i !== idx) return l;
        const updated = { ...l, [field]: value };
        if (field === "gross_quantity" || field === "loss_pct") {
          const gross = parseFloat(field === "gross_quantity" ? value : l.gross_quantity) || 0;
          const loss = parseFloat(field === "loss_pct" ? value : l.loss_pct) || 0;
          updated.net_quantity = +(gross * (1 - loss / 100)).toFixed(4);
        }
        if (field === "ingredient_id") {
          const ing = ingredients.find((i: any) => i.id.toString() === value);
          if (ing) updated.unit = ing.unit;
        }
        return updated;
      })
    }));
  };

  if (selected) return (
    <div className="max-w-2xl mx-auto space-y-4">
      {printOpen && <RecipePrintDialog open={printOpen} onClose={() => setPrintOpen(false)} recipe={selected.recipe} items={selected.items || []} orgName={orgName} />}

      <div className="flex items-center gap-3">
        <button onClick={() => setSelected(null)} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
        <div>
          <h2 className="font-bold text-gray-900">{selected.recipe?.name}</h2>
          {selected.recipe?.menu_item_name && <p className="text-xs text-gray-500">Страва: {selected.recipe.menu_item_name} ({parseFloat(selected.recipe.menu_item_price || 0).toLocaleString("uk-UA")} ₴)</p>}
          {selected.recipe?.card_number && <p className="text-xs text-gray-400">Картка №{selected.recipe.card_number}</p>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {selected.recipe?.margin_pct && (
            <Badge className="bg-green-100 text-green-700 border-green-200" variant="outline">
              Маржа: {selected.recipe.margin_pct}%
            </Badge>
          )}
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => openEdit(selected.recipe, selected.items || [])}>
            <Edit2 size={13} /> Редагувати
          </Button>
          <Button size="sm" className="gap-1.5 bg-gray-900 hover:bg-gray-700 text-white" onClick={() => setPrintOpen(true)}>
            <Printer size={13} /> Друкувати
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3">
        {[
          { label: "Собівартість", value: `${parseFloat(selected.recipe?.cost_per_portion || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴` },
          { label: "Вихід", value: `${selected.recipe?.yield_quantity} ${selected.recipe?.yield_unit}` },
          { label: "Час приготування", value: `${(selected.recipe?.prep_time_min || 0) + (selected.recipe?.cook_time_min || 0)} хв` },
        ].map(card => (
          <Card key={card.label} className="shadow-none border">
            <CardContent className="p-3 text-center">
              <div className="text-xs text-gray-500">{card.label}</div>
              <div className="font-bold text-gray-900 mt-0.5">{card.value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card className="shadow-none border overflow-hidden">
        <CardHeader className="px-4 py-3 border-b bg-gray-50"><CardTitle className="text-sm font-medium text-gray-700">Склад (інгредієнти)</CardTitle></CardHeader>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left px-4 py-2 font-medium text-gray-600">Інгредієнт</th>
                <th className="text-right px-4 py-2 font-medium text-gray-600">Брутто</th>
                <th className="text-right px-4 py-2 font-medium text-gray-600">Нетто</th>
                <th className="text-left px-4 py-2 font-medium text-gray-600">Од.</th>
                <th className="text-right px-4 py-2 font-medium text-gray-600">% втрат</th>
                <th className="text-right px-4 py-2 font-medium text-gray-600">Вартість</th>
              </tr>
            </thead>
            <tbody>
              {(selected.items || []).map((item: any) => (
                <tr key={item.id} className="border-b">
                  <td className="px-4 py-2.5 font-medium">{item.ingredient_name}</td>
                  <td className="px-4 py-2.5 text-right">{parseFloat(item.gross_quantity).toLocaleString("uk-UA", { maximumFractionDigits: 4 })}</td>
                  <td className="px-4 py-2.5 text-right">{parseFloat(item.net_quantity).toLocaleString("uk-UA", { maximumFractionDigits: 4 })}</td>
                  <td className="px-4 py-2.5 text-gray-500">{item.unit}</td>
                  <td className="px-4 py-2.5 text-right text-gray-500">{item.loss_pct}%</td>
                  <td className="px-4 py-2.5 text-right font-medium">
                    {(parseFloat(item.net_quantity) * parseFloat(item.cost_per_unit || 0)).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-gray-50 border-t">
              <tr>
                <td colSpan={5} className="px-4 py-2.5 text-right font-medium">Собівартість порції:</td>
                <td className="px-4 py-2.5 text-right font-bold">{parseFloat(selected.recipe?.cost_per_portion || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>

      {selected.recipe?.technology && (
        <Card className="shadow-none border">
          <CardHeader className="px-4 py-2 border-b bg-gray-50"><CardTitle className="text-xs font-medium text-gray-600">Технологія приготування</CardTitle></CardHeader>
          <CardContent className="p-4 text-sm text-gray-700 whitespace-pre-wrap">{selected.recipe.technology}</CardContent>
        </Card>
      )}

      {(selected.recipe?.nutrition_proteins || selected.recipe?.nutrition_fats || selected.recipe?.nutrition_carbs || selected.recipe?.nutrition_calories) && (
        <Card className="shadow-none border">
          <CardHeader className="px-4 py-2 border-b bg-gray-50"><CardTitle className="text-xs font-medium text-gray-600">Харчова цінність (на 100 г)</CardTitle></CardHeader>
          <CardContent className="p-4">
            <div className="grid grid-cols-4 gap-3 text-center text-sm">
              {[
                { label: "Білки", value: selected.recipe.nutrition_proteins, unit: "г" },
                { label: "Жири", value: selected.recipe.nutrition_fats, unit: "г" },
                { label: "Вуглеводи", value: selected.recipe.nutrition_carbs, unit: "г" },
                { label: "Калорії", value: selected.recipe.nutrition_calories, unit: "ккал" },
              ].map(n => n.value != null && (
                <div key={n.label}>
                  <div className="text-xs text-gray-500">{n.label}</div>
                  <div className="font-bold text-gray-900">{n.value} <span className="text-xs font-normal text-gray-400">{n.unit}</span></div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {(selected.recipe?.storage_temp || selected.recipe?.storage_days || selected.recipe?.allergens || selected.recipe?.markup_pct) && (
        <div className="grid grid-cols-2 gap-3">
          {(selected.recipe?.storage_temp || selected.recipe?.storage_days) && (
            <Card className="shadow-none border">
              <CardContent className="p-3">
                <div className="text-xs text-gray-500 mb-1">Умови зберігання</div>
                {selected.recipe.storage_temp && <div className="text-sm">{selected.recipe.storage_temp}</div>}
                {selected.recipe.storage_days && <div className="text-sm text-gray-600">Термін: {selected.recipe.storage_days} діб</div>}
              </CardContent>
            </Card>
          )}
          {selected.recipe?.allergens && (
            <Card className="shadow-none border border-amber-100 bg-amber-50">
              <CardContent className="p-3">
                <div className="text-xs text-amber-600 font-medium mb-1">⚠ Алергени</div>
                <div className="text-sm text-amber-800">{selected.recipe.allergens}</div>
              </CardContent>
            </Card>
          )}
          {selected.recipe?.markup_pct && (
            <Card className="shadow-none border">
              <CardContent className="p-3">
                <div className="text-xs text-gray-500 mb-1">Торгова націнка</div>
                <div className="font-bold text-gray-900">{selected.recipe.markup_pct}%</div>
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 justify-end">
        <Button onClick={() => { setVoiceTranscript(""); setVoiceModal(true); }} size="sm" variant="outline" className="gap-1.5 border-blue-200 text-blue-600 hover:bg-blue-50">
          <Mic size={14} /> Голосова тех. карта
        </Button>
        <Button onClick={() => openNew()} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Нова тех. карта
        </Button>
      </div>

      {loading ? (
        <div className="text-center py-12"><Loader2 className="animate-spin inline text-gray-400" size={22} /></div>
      ) : recipes.length === 0 ? (
        <Card className="shadow-none border">
          <CardContent className="py-12 text-center text-gray-400">
            <BookOpen size={32} className="mx-auto mb-3 opacity-30" />
            <p>Немає технологічних карт</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {recipes.map(r => (
            <Card key={r.id} className="shadow-none border hover:border-violet-200 cursor-pointer transition-colors" onClick={() => openRecipe(r.id)}>
              <CardContent className="p-4 flex items-center gap-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-semibold text-gray-900">{r.name}</h3>
                    {r.margin_pct && (
                      <Badge variant="outline" className={`text-xs ${parseFloat(r.margin_pct) >= 60 ? "text-green-600 border-green-200" : parseFloat(r.margin_pct) >= 40 ? "text-yellow-600 border-yellow-200" : "text-red-600 border-red-200"}`}>
                        маржа {r.margin_pct}%
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 flex gap-3">
                    {r.menu_item_name && <span>Страва: {r.menu_item_name}</span>}
                    {r.cost_per_portion && <span>Собівартість: {parseFloat(r.cost_per_portion).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴/пор</span>}
                    <span>Вихід: {r.yield_quantity} {r.yield_unit}</span>
                  </div>
                </div>
                <ChevronRight size={16} className="text-gray-300" />
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={!!editModal} onOpenChange={() => setEditModal(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh]">
          <DialogHeader>
            <DialogTitle>Технологічна карта</DialogTitle>
          </DialogHeader>
          {editModal && (
            <div className="space-y-3 overflow-y-auto max-h-[65vh] pr-1">
              <div><Label>Назва *</Label><Input value={editModal.name} onChange={e => setEditModal((m: any) => ({ ...m, name: e.target.value }))} /></div>
              <div>
                <Label>Страва з меню (необов'язково)</Label>
                <Select value={editModal.menu_item_id?.toString() || "_none"} onValueChange={v => setEditModal((m: any) => ({ ...m, menu_item_id: v === "_none" ? "" : v }))}>
                  <SelectTrigger><SelectValue placeholder="Прив'язати до страви..." /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="_none">Не прив'язано</SelectItem>
                    {items.map((i: any) => <SelectItem key={i.id} value={i.id.toString()}>{i.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-4 gap-3">
                <div><Label className="text-xs">Вихід</Label><Input type="number" min="0.1" step="0.1" value={editModal.yield_quantity} onChange={e => setEditModal((m: any) => ({ ...m, yield_quantity: e.target.value }))} /></div>
                <div><Label className="text-xs">Од. виходу</Label>
                  <Select value={editModal.yield_unit} onValueChange={v => setEditModal((m: any) => ({ ...m, yield_unit: v }))}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{["пор", "кг", "г", "л", "шт"].map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <div><Label className="text-xs">Підготовка (хв)</Label><Input type="number" min="0" value={editModal.prep_time_min} onChange={e => setEditModal((m: any) => ({ ...m, prep_time_min: parseInt(e.target.value) || 0 }))} /></div>
                <div><Label className="text-xs">Приготування (хв)</Label><Input type="number" min="0" value={editModal.cook_time_min} onChange={e => setEditModal((m: any) => ({ ...m, cook_time_min: parseInt(e.target.value) || 0 }))} /></div>
              </div>

              <div className="border rounded-lg overflow-hidden">
                <div className="bg-gray-50 px-3 py-2 border-b flex items-center justify-between">
                  <span className="text-sm font-medium text-gray-700">Інгредієнти</span>
                  <button onClick={addIngredientLine} className="text-xs text-violet-600 hover:text-violet-700 flex items-center gap-1 font-medium">
                    <Plus size={12} /> Додати
                  </button>
                </div>
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="text-left px-2 py-1.5 text-gray-600">Інгредієнт</th>
                      <th className="text-right px-2 py-1.5 text-gray-600">Брутто</th>
                      <th className="text-right px-2 py-1.5 text-gray-600">% втрат</th>
                      <th className="text-right px-2 py-1.5 text-gray-600">Нетто</th>
                      <th className="text-left px-2 py-1.5 text-gray-600 w-16">Од.</th>
                      <th className="w-6"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {(editModal._lines || []).map((line: any, idx: number) => (
                      <tr key={idx} className="border-b">
                        <td className="px-2 py-1.5">
                          <Select value={line.ingredient_id?.toString() || "_none"} onValueChange={v => updateIngLine(idx, "ingredient_id", v === "_none" ? "" : v)}>
                            <SelectTrigger className="h-7 text-xs"><SelectValue placeholder="Виберіть..." /></SelectTrigger>
                            <SelectContent>{ingredients.map((i: any) => <SelectItem key={i.id} value={i.id.toString()}>{i.name}</SelectItem>)}</SelectContent>
                          </Select>
                        </td>
                        <td className="px-2 py-1.5"><Input type="number" min="0" step="0.001" value={line.gross_quantity} onChange={e => updateIngLine(idx, "gross_quantity", parseFloat(e.target.value) || 0)} className="h-7 text-xs text-right w-20" /></td>
                        <td className="px-2 py-1.5"><Input type="number" min="0" max="100" value={line.loss_pct} onChange={e => updateIngLine(idx, "loss_pct", parseFloat(e.target.value) || 0)} className="h-7 text-xs text-right w-16" /></td>
                        <td className="px-2 py-1.5 text-right font-medium">{parseFloat(line.net_quantity || 0).toFixed(3)}</td>
                        <td className="px-2 py-1.5">
                          <Select value={line.unit} onValueChange={v => updateIngLine(idx, "unit", v)}>
                            <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>{UNIT_OPTIONS.map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                          </Select>
                        </td>
                        <td className="px-2 py-1.5"><button onClick={() => setEditModal((m: any) => ({ ...m, _lines: m._lines.filter((_: any, i: number) => i !== idx) }))} className="text-gray-300 hover:text-red-500 transition-colors"><X size={12} /></button></td>
                      </tr>
                    ))}
                    {!editModal._lines?.length && (
                      <tr><td colSpan={6} className="text-center py-3 text-gray-400 text-xs">Додайте інгредієнти</td></tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div><Label>Технологія приготування</Label><Textarea value={editModal.technology || ""} onChange={e => setEditModal((m: any) => ({ ...m, technology: e.target.value }))} rows={3} placeholder="Опишіть технологію приготування..." /></div>
              <div><Label>Примітки</Label><Textarea value={editModal.notes || ""} onChange={e => setEditModal((m: any) => ({ ...m, notes: e.target.value }))} rows={2} /></div>

              <details className="border rounded-lg">
                <summary className="px-3 py-2 cursor-pointer text-sm font-medium text-gray-700 bg-gray-50 hover:bg-gray-100 rounded-lg select-none">
                  Додаткові відомості (харчова цінність, зберігання, алергени)
                </summary>
                <div className="p-3 space-y-3">
                  <div>
                    <Label className="text-xs text-gray-500 mb-1 block">Номер картки</Label>
                    <Input value={editModal.card_number || ""} onChange={e => setEditModal((m: any) => ({ ...m, card_number: e.target.value }))} placeholder="ТК-001" className="h-8 text-sm w-32" />
                  </div>
                  <div>
                    <Label className="text-xs text-gray-500 mb-1 block">Харчова цінність на 100 г</Label>
                    <div className="grid grid-cols-4 gap-2">
                      <div><Label className="text-xs">Білки (г)</Label><Input type="number" min="0" step="0.1" value={editModal.nutrition_proteins || ""} onChange={e => setEditModal((m: any) => ({ ...m, nutrition_proteins: e.target.value }))} className="h-8 text-sm" /></div>
                      <div><Label className="text-xs">Жири (г)</Label><Input type="number" min="0" step="0.1" value={editModal.nutrition_fats || ""} onChange={e => setEditModal((m: any) => ({ ...m, nutrition_fats: e.target.value }))} className="h-8 text-sm" /></div>
                      <div><Label className="text-xs">Вуглеводи (г)</Label><Input type="number" min="0" step="0.1" value={editModal.nutrition_carbs || ""} onChange={e => setEditModal((m: any) => ({ ...m, nutrition_carbs: e.target.value }))} className="h-8 text-sm" /></div>
                      <div><Label className="text-xs">Калорії (ккал)</Label><Input type="number" min="0" step="1" value={editModal.nutrition_calories || ""} onChange={e => setEditModal((m: any) => ({ ...m, nutrition_calories: e.target.value }))} className="h-8 text-sm" /></div>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div><Label className="text-xs">Умови зберігання</Label><Input value={editModal.storage_temp || ""} onChange={e => setEditModal((m: any) => ({ ...m, storage_temp: e.target.value }))} placeholder="+2°С до +6°С" className="h-8 text-sm" /></div>
                    <div><Label className="text-xs">Термін (діб)</Label><Input type="number" min="1" value={editModal.storage_days || ""} onChange={e => setEditModal((m: any) => ({ ...m, storage_days: e.target.value }))} className="h-8 text-sm" /></div>
                    <div><Label className="text-xs">Торгова націнка %</Label><Input type="number" min="0" value={editModal.markup_pct ?? 200} onChange={e => setEditModal((m: any) => ({ ...m, markup_pct: parseFloat(e.target.value) || 200 }))} className="h-8 text-sm" /></div>
                  </div>
                  <div><Label className="text-xs">Алергени</Label><Input value={editModal.allergens || ""} onChange={e => setEditModal((m: any) => ({ ...m, allergens: e.target.value }))} placeholder="Глютен, молоко, яйця..." className="h-8 text-sm" /></div>
                </div>
              </details>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditModal(null)}>Скасувати</Button>
            <Button onClick={save} disabled={saving} className="bg-violet-600 hover:bg-violet-700 text-white">
              {saving ? <Loader2 size={16} className="animate-spin" /> : "Зберегти"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Голосовий ввід тех. карти ── */}
      <Dialog open={voiceModal} onOpenChange={v => { if (!v) setVoiceModal(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Mic size={16} className="text-blue-600" /> Голосовий ввід тех. карти</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-1">
            <div className="bg-blue-50 border border-blue-100 rounded-lg p-3 text-xs text-blue-700 space-y-1">
              <p className="font-medium">Приклад що сказати:</p>
              <p className="italic opacity-80">"Тех. карта Борщ Прасолів. Вихід 350 грам. Буряк 200 грам, капуста 150 грам, картопля 120 грам, цибуля 80 грам, морква 60 грам, томатна паста 40 грам. Технологія: буряк відварити окремо, капусту нашаткувати, зварити разом 40 хвилин."</p>
            </div>

            <div className="flex items-center gap-3">
              <VoiceMicButton
                onTranscript={t => setVoiceTranscript(t)}
                onEnd={t => setVoiceTranscript(t)}
                size={18}
                className="shrink-0"
              />
              <div className="flex-1">
                <p className="text-xs text-gray-500 mb-1">Натисніть мікрофон і диктуйте тех. карту</p>
                {voiceTranscript ? (
                  <div className="flex items-start gap-2 bg-gray-50 border rounded p-2">
                    <p className="text-sm text-gray-700 flex-1 italic">"{voiceTranscript}"</p>
                    <button className="text-xs text-gray-400 hover:text-red-500 shrink-0" onClick={() => setVoiceTranscript("")}>✕</button>
                  </div>
                ) : (
                  <p className="text-sm text-gray-400">Очікую голосовий ввід...</p>
                )}
              </div>
            </div>

            <div className="border-t pt-3">
              <p className="text-xs text-gray-500 mb-2">Або введіть текст вручну:</p>
              <textarea
                className="w-full h-20 text-sm border rounded-md p-2 resize-none focus:outline-none focus:ring-1 focus:ring-blue-300"
                placeholder="Назва страви, інгредієнти, кількості, технологія..."
                value={voiceTranscript}
                onChange={e => setVoiceTranscript(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setVoiceModal(false)}>Скасувати</Button>
            <Button
              onClick={parseVoiceRecipe}
              disabled={voiceParsing || !voiceTranscript.trim()}
              className="bg-blue-600 hover:bg-blue-700 text-white gap-1.5"
            >
              {voiceParsing ? <><Loader2 size={14} className="animate-spin" /> Розпізнаю...</> : <><Sparkles size={14} /> Розпізнати AI</>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: WRITE-OFFS (Списання)
// ═══════════════════════════════════════════════════════════════════

function WriteoffsTab({ toast }: { toast: any }) {
  const [writeoffs, setWriteoffs] = useState<any[]>([]);
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [voiceModal, setVoiceModal] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceParsing, setVoiceParsing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [wr, ir] = await Promise.all([apiFetch("/writeoffs"), apiFetch("/ingredients")]);
    const [wj, ij] = await Promise.all([wr.json(), ir.json()]);
    setWriteoffs(wj.writeoffs || []);
    setIngredients(ij.ingredients || []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const openNew = (prefill?: any) => setModal({
    writeoff_date: new Date().toISOString().split("T")[0],
    reason: "production",
    notes: "",
    notes_detail: "",
    items: [{ ingredient_id: "", quantity: 0, unit: "кг", notes: "" }],
    ...(prefill || {}),
  });

  const addItem = () => setModal((m: any) => ({ ...m, items: [...m.items, { ingredient_id: "", quantity: 0, unit: "кг", notes: "" }] }));
  const removeItem = (idx: number) => setModal((m: any) => ({ ...m, items: m.items.filter((_: any, i: number) => i !== idx) }));
  const updateItem = (idx: number, field: string, value: any) => setModal((m: any) => ({
    ...m,
    items: m.items.map((item: any, i: number) => {
      if (i !== idx) return item;
      const updated = { ...item, [field]: value };
      if (field === "ingredient_id") {
        const ing = ingredients.find((ing: any) => ing.id.toString() === value);
        if (ing) updated.unit = ing.unit;
      }
      return updated;
    })
  }));

  const save = async () => {
    const validItems = modal.items.filter((i: any) => i.ingredient_id && i.quantity > 0);
    if (!validItems.length) return toast({ title: "Додайте позиції для списання", variant: "destructive" });
    setSaving(true);
    try {
      const r = await apiFetch("/writeoffs", {
        method: "POST",
        body: JSON.stringify({
          ...modal,
          items: validItems.map((i: any) => ({ ...i, ingredient_id: parseInt(i.ingredient_id) }))
        })
      });
      if (!r.ok) throw new Error((await r.json()).error);
      toast({ title: "Списання створено" });
      setModal(null);
      load();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const confirm = async (id: number) => {
    const r = await apiFetch(`/writeoffs/${id}/confirm`, { method: "POST" });
    if (r.ok) { toast({ title: "Списання підтверджено. Залишки оновлено." }); load(); }
    else toast({ title: (await r.json()).error, variant: "destructive" });
  };

  // ── Голосовий парсинг списання ──────────────────────────────────
  const parseVoice = async () => {
    if (!voiceTranscript.trim()) return;
    setVoiceParsing(true);
    try {
      const r = await apiFetch("/ai-voice-writeoff", { method: "POST", body: JSON.stringify({ text: voiceTranscript }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      const p = j.parsed;
      // Pre-fill the modal with parsed data
      openNew({
        writeoff_date: p.writeoff_date || new Date().toISOString().split("T")[0],
        reason: p.reason || "other",
        notes: p.notes || `Голосовий ввід: "${voiceTranscript.slice(0, 80)}${voiceTranscript.length > 80 ? "..." : ""}"`,
        notes_detail: p.notes || "",
        items: (p.items || []).map((item: any) => ({
          ingredient_id: item.ingredient_id?.toString() || "",
          quantity: item.quantity || 0,
          unit: item.unit || "кг",
          notes: "",
        })),
      });
      setVoiceModal(false);
      setVoiceTranscript("");
      toast({ title: "AI розпізнав списання — перевірте та збережіть" });
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setVoiceParsing(false); }
  };

  const STATUS_COLORS: Record<string, string> = {
    draft: "bg-gray-100 text-gray-600 border-gray-200",
    confirmed: "bg-green-100 text-green-700 border-green-200",
  };
  const STATUS_UA: Record<string, string> = { draft: "Чернетка", confirmed: "Підтверджено" };
  const needsDetail = (r: string) => ["tasting", "other", "damage", "spoilage"].includes(r);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 justify-end">
        <Button onClick={() => { setVoiceTranscript(""); setVoiceModal(true); }} size="sm" variant="outline" className="gap-1.5 border-blue-200 text-blue-600 hover:bg-blue-50">
          <Mic size={14} /> Голосове списання
        </Button>
        <Button onClick={() => openNew()} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Нове списання
        </Button>
      </div>

      {loading ? (
        <div className="text-center py-12"><Loader2 className="animate-spin inline text-gray-400" size={22} /></div>
      ) : writeoffs.length === 0 ? (
        <Card className="shadow-none border">
          <CardContent className="py-12 text-center text-gray-400">
            <Trash2 size={32} className="mx-auto mb-3 opacity-30" />
            <p className="mb-3">Немає актів списання</p>
            <Button onClick={() => { setVoiceTranscript(""); setVoiceModal(true); }} variant="outline" size="sm" className="gap-1.5 text-blue-600 border-blue-200">
              <Mic size={13} /> Спробувати голосовий ввід
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card className="shadow-none border overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Дата</th>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Причина</th>
                  <th className="text-left px-4 py-2.5 font-medium text-gray-600">Коментар</th>
                  <th className="text-right px-4 py-2.5 font-medium text-gray-600">Сума</th>
                  <th className="text-right px-4 py-2.5 font-medium text-gray-600">Позицій</th>
                  <th className="text-center px-4 py-2.5 font-medium text-gray-600">Статус</th>
                  <th className="px-4 py-2.5"></th>
                </tr>
              </thead>
              <tbody>
                {writeoffs.map((w: any) => {
                  const meta = WRITEOFF_REASON_META[w.reason];
                  const Icon = meta?.icon || FileText;
                  return (
                    <tr key={w.id} className="border-b hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3 text-gray-700 text-xs">{w.writeoff_date}</td>
                      <td className="px-4 py-3">
                        <div className={`flex items-center gap-1.5 text-xs font-medium ${meta?.color || "text-gray-600"}`}>
                          <Icon size={13} /> {WRITEOFF_REASONS[w.reason] || w.reason}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-500 max-w-[180px] truncate" title={w.notes_detail || w.notes || ""}>
                        {w.notes_detail || w.notes || "—"}
                      </td>
                      <td className="px-4 py-3 text-right font-medium text-xs">{parseFloat(w.total_amount || 0).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</td>
                      <td className="px-4 py-3 text-right text-gray-500 text-xs">{w.item_count}</td>
                      <td className="px-4 py-3 text-center">
                        <span className={`px-2 py-0.5 rounded-full text-xs border ${STATUS_COLORS[w.status]}`}>{STATUS_UA[w.status]}</span>
                      </td>
                      <td className="px-4 py-3">
                        {w.status === "draft" && (
                          <Button size="sm" variant="outline" onClick={() => confirm(w.id)} className="h-7 text-xs gap-1 text-green-600 border-green-200 hover:bg-green-50">
                            <Check size={12} /> Підтвердити
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* ── Голосовий ввід списання ── */}
      <Dialog open={voiceModal} onOpenChange={v => { if (!v) { setVoiceModal(false); setVoiceTranscript(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Mic size={18} className="text-blue-500" /> Голосове списання</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="bg-blue-50 border border-blue-100 rounded-xl p-5 text-center">
              <VoiceMicButton
                onTranscript={t => setVoiceTranscript(t)}
                size={30}
                className="mx-auto mb-3 !p-4"
              />
              <p className="text-xs text-blue-600 font-medium">Натисніть мікрофон та продиктуйте</p>
              <p className="text-xs text-gray-400 mt-1">
                Приклад: "Виробниче списання, сьогодні. Борошно 500 грам, масло 200 грам, яйця 6 штук"
              </p>
            </div>

            {voiceTranscript && (
              <div className="bg-gray-50 border rounded-lg p-3">
                <div className="flex items-center justify-between mb-1">
                  <p className="text-xs font-medium text-gray-600">Розпізнаний текст:</p>
                  <button className="text-xs text-gray-400 hover:text-red-500" onClick={() => setVoiceTranscript("")}>Очистити</button>
                </div>
                <p className="text-sm text-gray-700 italic">"{voiceTranscript}"</p>
              </div>
            )}

            <p className="text-xs text-gray-400 text-center">
              Або вкажіть причину і позиції вручну → <button className="text-violet-600 underline" onClick={() => { setVoiceModal(false); openNew(); }}>Ручний ввід</button>
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setVoiceModal(false)}>Скасувати</Button>
            <Button onClick={parseVoice} disabled={!voiceTranscript || voiceParsing} className="bg-blue-600 hover:bg-blue-700 text-white gap-1.5">
              {voiceParsing ? <><Loader2 size={14} className="animate-spin" /> AI обробляє...</> : <><Sparkles size={14} /> Розпізнати</>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Ручний ввід списання ── */}
      <Dialog open={!!modal} onOpenChange={() => setModal(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Акт списання</DialogTitle>
          </DialogHeader>
          {modal && (
            <div className="space-y-3 max-h-[65vh] overflow-y-auto pr-1">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs">Дата</Label>
                  <Input type="date" value={modal.writeoff_date} onChange={e => setModal((m: any) => ({ ...m, writeoff_date: e.target.value }))} className="h-8 text-sm" />
                </div>
                <div>
                  <Label className="text-xs">Причина</Label>
                  <Select value={modal.reason} onValueChange={v => setModal((m: any) => ({ ...m, reason: v }))}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {Object.entries(WRITEOFF_REASONS)
                        .filter(([k]) => k !== "auto_sale")
                        .map(([k, v]) => {
                          const meta = WRITEOFF_REASON_META[k];
                          const Icon = meta?.icon || FileText;
                          return (
                            <SelectItem key={k} value={k}>
                              <div className="flex items-center gap-1.5">
                                <Icon size={13} className={meta?.color} /> {v}
                              </div>
                            </SelectItem>
                          );
                        })}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* Підказка по причині */}
              {modal.reason && WRITEOFF_REASON_META[modal.reason] && (
                <div className={`flex items-start gap-2 px-3 py-2 rounded-lg bg-gray-50 text-xs text-gray-500`}>
                  <Info size={12} className="mt-0.5 shrink-0" />
                  {WRITEOFF_REASON_META[modal.reason].hint}
                </div>
              )}

              {/* Коментар (обов'язковий для деяких причин) */}
              {needsDetail(modal.reason) && (
                <div>
                  <Label className="text-xs">
                    Коментар {["other", "tasting"].includes(modal.reason) ? "(обов'язково)" : "(необов'язково)"}
                  </Label>
                  <div className="relative">
                    <Textarea
                      value={modal.notes_detail || ""}
                      onChange={e => setModal((m: any) => ({ ...m, notes_detail: e.target.value }))}
                      placeholder={
                        modal.reason === "tasting" ? "Напр.: Дегустація нового меню, страва Карпаччо — 3 порції на відбір шеф-кухарем..." :
                        modal.reason === "other" ? "Вкажіть причину списання..." :
                        modal.reason === "damage" ? "Напр.: Розбито 2 ящики томатів при розвантаженні..." :
                        "Деталі списання..."
                      }
                      rows={2}
                      className="text-sm pr-10"
                    />
                    <div className="absolute right-2 top-2">
                      <VoiceMicButton
                        size={13}
                        onTranscript={t => setModal((m: any) => ({ ...m, notes_detail: t }))}
                        className="!p-1"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Позиції */}
              <div className="border rounded-lg overflow-hidden">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="text-left px-3 py-2 text-xs font-medium text-gray-600">Інгредієнт</th>
                      <th className="text-right px-3 py-2 text-xs font-medium text-gray-600">К-сть</th>
                      <th className="text-left px-3 py-2 text-xs font-medium text-gray-600 w-16">Од.</th>
                      <th className="w-6"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {modal.items.map((item: any, idx: number) => (
                      <tr key={idx} className="border-b">
                        <td className="px-3 py-1.5">
                          <Select value={item.ingredient_id?.toString() || "_none"} onValueChange={v => updateItem(idx, "ingredient_id", v === "_none" ? "" : v)}>
                            <SelectTrigger className="h-7 text-xs"><SelectValue placeholder="Виберіть..." /></SelectTrigger>
                            <SelectContent>
                              {ingredients.map((i: any) => (
                                <SelectItem key={i.id} value={i.id.toString()}>
                                  {i.name} <span className="text-gray-400">({parseFloat(i.current_stock || 0).toLocaleString("uk-UA", { maximumFractionDigits: 2 })} {i.unit})</span>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </td>
                        <td className="px-3 py-1.5">
                          <Input type="number" min="0" step="0.001" value={item.quantity} onChange={e => updateItem(idx, "quantity", parseFloat(e.target.value) || 0)} className="h-7 text-xs text-right w-20" />
                        </td>
                        <td className="px-3 py-1.5">
                          <Select value={item.unit} onValueChange={v => updateItem(idx, "unit", v)}>
                            <SelectTrigger className="h-7 text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>{UNIT_OPTIONS.map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                          </Select>
                        </td>
                        <td className="px-3 py-1.5">
                          <button onClick={() => removeItem(idx)} className="text-gray-300 hover:text-red-500 transition-colors"><X size={12} /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="px-3 py-2">
                  <button onClick={addItem} className="text-xs text-violet-600 hover:text-violet-700 flex items-center gap-1 font-medium">
                    <Plus size={12} /> Додати позицію
                  </button>
                </div>
              </div>

              <div>
                <Label className="text-xs">Внутрішня примітка</Label>
                <Textarea value={modal.notes || ""} onChange={e => setModal((m: any) => ({ ...m, notes: e.target.value }))} rows={2} className="text-sm" placeholder="Необов'язково..." />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>Скасувати</Button>
            <Button onClick={save} disabled={saving} className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
              {saving ? <Loader2 size={16} className="animate-spin" /> : <><Check size={14} /> Зберегти чернетку</>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: INVENTORY — Інвентаризація
// ═══════════════════════════════════════════════════════════════════

function InventoryTab({ toast }: { toast: any }) {
  const [sessions, setSessions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newForm, setNewForm] = useState({ name: "", date: new Date().toISOString().slice(0, 10), notes: "" });
  const [showNewForm, setShowNewForm] = useState(false);
  const [selected, setSelected] = useState<any>(null);
  const [lines, setLines] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [search, setSearch] = useState("");

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch("/inventory");
      const j = await r.json();
      setSessions(j.sessions || []);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadSessions(); }, [loadSessions]);

  const openSession = async (session: any) => {
    const r = await apiFetch(`/inventory/${session.id}`);
    const j = await r.json();
    setSelected(j.session);
    setLines((j.lines || []).map((l: any) => ({ ...l, actual_qty_input: l.actual_qty !== null ? String(l.actual_qty) : "" })));
    setSearch("");
  };

  const createSession = async () => {
    if (!newForm.name) return toast({ title: "Вкажіть назву", variant: "destructive" });
    setCreating(true);
    try {
      const r = await apiFetch("/inventory", { method: "POST", body: JSON.stringify(newForm) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      toast({ title: "Інвентаризацію створено" });
      setShowNewForm(false);
      setNewForm({ name: "", date: new Date().toISOString().slice(0, 10), notes: "" });
      await openSession(j.session);
      loadSessions();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setCreating(false); }
  };

  const saveLines = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      const payload = lines.map(l => ({ id: l.id, actual_qty: l.actual_qty_input !== "" ? l.actual_qty_input : null }));
      await apiFetch(`/inventory/${selected.id}/lines`, { method: "PUT", body: JSON.stringify({ lines: payload }) });
      toast({ title: "Збережено" });
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setSaving(false); }
  };

  const completeSession = async () => {
    if (!selected) return;
    if (!confirm("Завершити інвентаризацію? Залишки на складі будуть оновлені до фактичних значень.")) return;
    setCompleting(true);
    try {
      const payload = lines.map(l => ({ id: l.id, actual_qty: l.actual_qty_input !== "" ? l.actual_qty_input : null }));
      await apiFetch(`/inventory/${selected.id}/lines`, { method: "PUT", body: JSON.stringify({ lines: payload }) });
      const r = await apiFetch(`/inventory/${selected.id}/complete`, { method: "POST" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      toast({ title: `Завершено! Оновлено ${j.updated} позицій. Відхилення: ${parseFloat(j.variance_total).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴` });
      setSelected(null);
      loadSessions();
    } catch (e: any) { toast({ title: e.message, variant: "destructive" }); }
    finally { setCompleting(false); }
  };

  const deleteSession = async (s: any) => {
    if (!confirm(`Видалити інвентаризацію "${s.name}"?`)) return;
    await apiFetch(`/inventory/${s.id}`, { method: "DELETE" });
    toast({ title: "Видалено" });
    loadSessions();
  };

  const updateLine = (id: number, value: string) => {
    setLines(ls => ls.map(l => l.id === id ? { ...l, actual_qty_input: value } : l));
  };

  if (selected) {
    const isCompleted = selected.status === "completed";
    const filtered = lines.filter(l => !search || l.ingredient_name.toLowerCase().includes(search.toLowerCase()));
    const grouped: Record<string, any[]> = {};
    filtered.forEach(l => {
      const cat = l.category || "Без категорії";
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(l);
    });

    const counted = lines.filter(l => l.actual_qty_input !== "").length;
    const total = lines.length;
    const variance = lines.reduce((s, l) => {
      if (l.actual_qty_input === "") return s;
      const diff = parseFloat(l.actual_qty_input || 0) - parseFloat(l.system_qty || 0);
      return s + Math.abs(diff * parseFloat(l.cost_per_unit || 0));
    }, 0);

    return (
      <div className="space-y-4 max-w-4xl mx-auto">
        <div className="flex items-center gap-3">
          <button onClick={() => setSelected(null)} className="text-gray-400 hover:text-gray-600"><ArrowLeft size={18} /></button>
          <div className="flex-1">
            <h2 className="font-bold text-gray-900">{selected.name}</h2>
            <p className="text-xs text-gray-500">{new Date(selected.date).toLocaleDateString("uk-UA")} · {counted}/{total} підраховано</p>
          </div>
          <span className={`px-2.5 py-1 rounded-full text-xs font-medium ${isCompleted ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
            {isCompleted ? "Завершено" : "Чернетка"}
          </span>
          {!isCompleted && (
            <>
              <Button variant="outline" size="sm" onClick={saveLines} disabled={saving}>
                {saving ? <Loader2 size={14} className="animate-spin" /> : <><Check size={14} className="mr-1" />Зберегти</>}
              </Button>
              <Button size="sm" className="bg-green-600 hover:bg-green-700 text-white gap-1" onClick={completeSession} disabled={completing}>
                {completing ? <Loader2 size={14} className="animate-spin" /> : <><CheckCircle2 size={14} />Завершити</>}
              </Button>
            </>
          )}
        </div>

        <div className="grid grid-cols-3 gap-3">
          <Card className="shadow-none border"><CardContent className="p-3 text-center">
            <div className="text-xs text-gray-500">Підраховано</div>
            <div className="font-bold text-gray-900">{counted} / {total}</div>
            <div className="mt-1 bg-gray-100 rounded-full h-1.5 overflow-hidden">
              <div className="bg-violet-500 h-full transition-all" style={{ width: total > 0 ? `${(counted / total) * 100}%` : "0%" }} />
            </div>
          </CardContent></Card>
          <Card className="shadow-none border"><CardContent className="p-3 text-center">
            <div className="text-xs text-gray-500">Відхилень (₴)</div>
            <div className={`font-bold ${variance > 0 ? "text-red-600" : "text-gray-900"}`}>{variance.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</div>
          </CardContent></Card>
          <Card className="shadow-none border"><CardContent className="p-3 text-center">
            <div className="text-xs text-gray-500">Залишилось</div>
            <div className="font-bold text-gray-900">{total - counted}</div>
          </CardContent></Card>
        </div>

        <div className="relative max-w-xs">
          <Search size={14} className="absolute left-2.5 top-2.5 text-gray-400" />
          <Input placeholder="Пошук..." value={search} onChange={e => setSearch(e.target.value)} className="pl-8 h-9 text-sm" />
        </div>

        {Object.entries(grouped).map(([cat, catLines]) => (
          <Card key={cat} className="shadow-none border overflow-hidden">
            <CardHeader className="px-4 py-2.5 bg-gray-50 border-b">
              <CardTitle className="text-sm font-medium text-gray-700">{cat} <span className="text-gray-400 font-normal">({catLines.length})</span></CardTitle>
            </CardHeader>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium text-gray-600">Інгредієнт</th>
                    <th className="text-right px-4 py-2 font-medium text-gray-600">Система</th>
                    <th className="text-right px-4 py-2 font-medium text-gray-600">Фактично</th>
                    <th className="text-right px-4 py-2 font-medium text-gray-600">Відхилення</th>
                    <th className="text-right px-4 py-2 font-medium text-gray-600">Сума ₴</th>
                  </tr>
                </thead>
                <tbody>
                  {catLines.map(line => {
                    const hasActual = line.actual_qty_input !== "";
                    const actualNum = hasActual ? parseFloat(line.actual_qty_input || 0) : null;
                    const sysNum = parseFloat(line.system_qty || 0);
                    const diff = actualNum !== null ? actualNum - sysNum : null;
                    const diffVal = diff !== null ? diff * parseFloat(line.cost_per_unit || 0) : null;
                    return (
                      <tr key={line.id} className={`border-b transition-colors ${hasActual ? "bg-green-50/30" : "hover:bg-gray-50"}`}>
                        <td className="px-4 py-2.5 font-medium text-gray-900">{line.ingredient_name}</td>
                        <td className="px-4 py-2.5 text-right text-gray-500">{sysNum.toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {line.unit}</td>
                        <td className="px-4 py-2.5">
                          {isCompleted ? (
                            <span className="block text-right font-medium">
                              {actualNum !== null ? actualNum.toLocaleString("uk-UA", { maximumFractionDigits: 3 }) : "—"} {line.unit}
                            </span>
                          ) : (
                            <div className="flex items-center gap-1 justify-end">
                              <Input
                                type="number" min="0" step="0.001"
                                value={line.actual_qty_input}
                                onChange={e => updateLine(line.id, e.target.value)}
                                placeholder={sysNum.toLocaleString("uk-UA", { maximumFractionDigits: 3 })}
                                className="h-7 text-xs text-right w-24"
                              />
                              <span className="text-xs text-gray-400">{line.unit}</span>
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {diff !== null ? (
                            <span className={`font-medium text-sm ${diff < 0 ? "text-red-600" : diff > 0 ? "text-green-600" : "text-gray-400"}`}>
                              {diff > 0 ? "+" : ""}{diff.toLocaleString("uk-UA", { maximumFractionDigits: 3 })} {line.unit}
                            </span>
                          ) : <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-4 py-2.5 text-right text-xs">
                          {diffVal !== null ? (
                            <span className={diffVal < 0 ? "text-red-600" : diffVal > 0 ? "text-green-600" : "text-gray-400"}>
                              {diffVal > 0 ? "+" : ""}{diffVal.toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴
                            </span>
                          ) : <span className="text-gray-300">—</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-semibold text-gray-900">Інвентаризації</h2>
          <p className="text-xs text-gray-500">Перерахунок залишків та звірка зі складом</p>
        </div>
        <Button onClick={() => setShowNewForm(true)} size="sm" className="bg-violet-600 hover:bg-violet-700 text-white gap-1.5">
          <Plus size={15} /> Нова інвентаризація
        </Button>
      </div>

      {loading ? (
        <div className="text-center py-12"><Loader2 className="animate-spin inline text-gray-400" size={22} /></div>
      ) : sessions.length === 0 ? (
        <Card className="shadow-none border">
          <CardContent className="py-12 text-center text-gray-400">
            <ClipboardList size={32} className="mx-auto mb-3 opacity-30" />
            <p className="font-medium mb-1">Немає інвентаризацій</p>
            <p className="text-xs">Створіть першу — система автоматично підтягне всі інгредієнти зі складу</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {sessions.map(s => (
            <Card
              key={s.id}
              className="shadow-none border hover:border-violet-200 cursor-pointer transition-colors"
              onClick={() => openSession(s)}
            >
              <CardContent className="p-4 flex items-center gap-3">
                <ClipboardList size={18} className={s.status === "completed" ? "text-green-500" : "text-amber-500"} />
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-gray-900">{s.name}</h3>
                    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${s.status === "completed" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                      {s.status === "completed" ? "Завершено" : "Чернетка"}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 flex gap-3">
                    <span>{new Date(s.date).toLocaleDateString("uk-UA")}</span>
                    <span>{s.counted_count}/{s.line_count} підраховано</span>
                    {s.variance_total > 0 && <span className="text-red-500">Відхилення: {parseFloat(s.variance_total).toLocaleString("uk-UA", { minimumFractionDigits: 2 })} ₴</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {s.status !== "completed" && (
                    <button onClick={e => { e.stopPropagation(); deleteSession(s); }} className="p-1.5 text-gray-300 hover:text-red-500 rounded transition-colors">
                      <Trash2 size={14} />
                    </button>
                  )}
                  <ChevronRight size={16} className="text-gray-300" />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={showNewForm} onOpenChange={setShowNewForm}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Нова інвентаризація</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>Назва *</Label>
              <Input value={newForm.name} onChange={e => setNewForm(f => ({ ...f, name: e.target.value }))} placeholder="Напр. Тижнева інвентаризація квітень 2026" />
            </div>
            <div>
              <Label>Дата</Label>
              <Input type="date" value={newForm.date} onChange={e => setNewForm(f => ({ ...f, date: e.target.value }))} />
            </div>
            <div>
              <Label>Примітки</Label>
              <Textarea value={newForm.notes} onChange={e => setNewForm(f => ({ ...f, notes: e.target.value }))} rows={2} className="text-sm" />
            </div>
            <p className="text-xs text-gray-500 bg-blue-50 border border-blue-100 rounded-lg p-3">
              Система автоматично створить рядки для всіх активних інгредієнтів зі складу з поточними залишками.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowNewForm(false)}>Скасувати</Button>
            <Button onClick={createSession} disabled={creating} className="bg-violet-600 hover:bg-violet-700 text-white">
              {creating ? <Loader2 size={16} className="animate-spin mr-2" /> : null}Створити
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// TAB: ANALYTICS
// ═══════════════════════════════════════════════════════════════════

const WASTE_COLORS = ["#f97316", "#ef4444", "#eab308", "#8b5cf6", "#6b7280"];
const PIE_COLORS   = ["#7c3aed", "#6d28d9", "#5b21b6", "#4c1d95", "#7e22ce",
                      "#9333ea", "#a855f7", "#c084fc", "#ddd6fe", "#3b0764"];

const fmtUah = (v: number | string | null | undefined) => {
  const n = Number(v ?? 0);
  if (!n) return "0 ₴";
  return n.toLocaleString("uk-UA", { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + " ₴";
};
const fmtPct = (v: number | string | null | undefined) => Number(v ?? 0).toFixed(1) + "%";
const fcColor = (pct: number) =>
  pct <= 25 ? "text-green-600" : pct <= 35 ? "text-yellow-600" : pct <= 45 ? "text-orange-600" : "text-red-600";
const fcBar = (pct: number) =>
  pct <= 25 ? "bg-green-500" : pct <= 35 ? "bg-yellow-500" : pct <= 45 ? "bg-orange-500" : "bg-red-500";

function AnalyticsTab({ toast }: { toast: any }) {
  const [data, setData]      = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod]  = useState("30");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch(`/analytics?days=${period}`);
      if (!r.ok) throw new Error((await r.json()).error);
      setData(await r.json());
    } catch (e: any) {
      toast({ title: "Помилка аналітики", description: e.message, variant: "destructive" });
    } finally { setLoading(false); }
  }, [period]);

  useEffect(() => { load(); }, [load]);

  if (loading) return (
    <div className="flex items-center justify-center h-64">
      <Loader2 className="animate-spin h-8 w-8 text-violet-500" />
    </div>
  );
  if (!data) return null;

  const { kpi, food_cost_by_dish, stock_movement, waste_by_reason, top_stock_value, top_usage } = data;

  const movementChart = (() => {
    const all = (stock_movement || []).map((d: any) => ({
      date: new Date(d.date).toLocaleDateString("uk-UA", { day: "2-digit", month: "2-digit" }),
      "Надходження": Number(d.receipts_amount),
      "Списання": Number(d.writeoffs_amount),
    }));
    if (all.length <= 14) return all;
    const step = Math.ceil(all.length / 14);
    return all.filter((_: any, i: number) => i % step === 0 || i === all.length - 1);
  })();

  const wasteChart = (waste_by_reason || []).map((w: any) => ({
    name: WRITEOFF_REASONS[w.reason] || w.reason,
    value: Number(w.total_cost),
  }));

  const topStockChart = (top_stock_value || []).map((i: any) => ({
    name: i.name.length > 14 ? i.name.slice(0, 13) + "…" : i.name,
    value: Number(i.stock_value),
  }));

  const hasMovement = movementChart.some((d: any) => d["Надходження"] > 0 || d["Списання"] > 0);

  return (
    <div className="space-y-5">
      {/* Header + Period */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
          <Activity size={20} className="text-violet-600" /> F&B Аналітика
        </h2>
        <div className="flex gap-1 bg-white border rounded-lg p-1 shadow-sm">
          {[{ v: "7", l: "7 д" }, { v: "30", l: "30 д" }, { v: "90", l: "3 міс" }, { v: "365", l: "Рік" }].map(p => (
            <button key={p.v} onClick={() => setPeriod(p.v)}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${period === p.v ? "bg-violet-600 text-white shadow" : "text-gray-500 hover:text-violet-600"}`}
            >{p.l}</button>
          ))}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Закуплено", value: fmtUah(kpi?.total_purchased), sub: `за ${period} днів`, icon: DollarSign, col: "bg-violet-50 text-violet-600" },
          { label: "Відходи/Списання", value: fmtUah(kpi?.total_waste), sub: `за ${period} днів`, icon: Trash2, col: "bg-red-50 text-red-500" },
          { label: "Ср. Food Cost", value: kpi?.avg_food_cost_pct ? fmtPct(kpi.avg_food_cost_pct) : "—", sub: "≤25% — відмінно", icon: TrendingDown, col: "bg-amber-50 text-amber-600", vc: fcColor(Number(kpi?.avg_food_cost_pct ?? 0)) },
          { label: "Вартість залишків", value: fmtUah(kpi?.stock_total_value), sub: `${kpi?.ingredients_total || 0} інгр.`, icon: Package, col: "bg-green-50 text-green-600" },
        ].map((c, i) => (
          <Card key={i} className="border-0 shadow-sm">
            <CardContent className="p-4">
              <div className="flex items-center gap-2 mb-2">
                <div className={`p-1.5 rounded-lg ${c.col}`}><c.icon size={15} /></div>
                <span className="text-xs text-gray-500 font-medium leading-tight">{c.label}</span>
              </div>
              <p className={`text-xl font-bold ${(c as any).vc || "text-gray-900"}`}>{c.value}</p>
              <p className="text-xs text-gray-400 mt-0.5">{c.sub}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Stock Movement */}
      <Card className="border-0 shadow-sm">
        <CardHeader className="pb-2 pt-4">
          <CardTitle className="text-sm font-semibold text-gray-700 flex items-center gap-2">
            <Activity size={15} className="text-violet-500" /> Рух складу — надходження та списання
          </CardTitle>
        </CardHeader>
        <CardContent className="pb-4">
          {!hasMovement ? (
            <div className="h-40 flex items-center justify-center text-gray-400 text-sm bg-gray-50 rounded-lg">
              Немає підтверджених накладних або списань за цей період
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={movementChart} margin={{ top: 5, right: 10, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: "#9ca3af" }} />
                <YAxis tick={{ fontSize: 10, fill: "#9ca3af" }} tickFormatter={v => v >= 1000 ? `${(v / 1000).toFixed(0)}k` : String(v)} />
                <Tooltip formatter={(v: any) => fmtUah(v)} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Line type="monotone" dataKey="Надходження" stroke="#7c3aed" strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} />
                <Line type="monotone" dataKey="Списання" stroke="#ef4444" strokeWidth={2} strokeDasharray="5 3" dot={false} activeDot={{ r: 4 }} />
              </LineChart>
            </ResponsiveContainer>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Food Cost table */}
        <Card className="border-0 shadow-sm">
          <CardHeader className="pb-2 pt-4">
            <CardTitle className="text-sm font-semibold text-gray-700 flex items-center gap-2">
              <Calculator size={15} className="text-violet-500" /> Food Cost по стравах
              <span className="ml-auto text-xs font-normal text-gray-400">собівартість → ціна</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0 pb-2">
            {food_cost_by_dish.length === 0 ? (
              <div className="py-10 text-center text-gray-400 text-sm bg-gray-50 m-3 rounded-lg">
                Немає тех. карт із собівартістю.<br />Введіть ціни у Меню та собівартість у Тех. Картах.
              </div>
            ) : (
              <div className="divide-y max-h-80 overflow-y-auto">
                {food_cost_by_dish.map((d: any, i: number) => {
                  const pct = Number(d.food_cost_pct);
                  return (
                    <div key={i} className="px-4 py-2.5 hover:bg-gray-50">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-sm font-medium text-gray-800 truncate max-w-[50%]">{d.name}</span>
                        <div className="flex items-center gap-3 shrink-0 ml-2">
                          <span className="text-xs text-gray-400">{fmtUah(d.cost_per_portion)} → {fmtUah(d.selling_price)}</span>
                          <span className={`text-xs font-bold tabular-nums ${fcColor(pct)}`}>{fmtPct(pct)}</span>
                        </div>
                      </div>
                      <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                        <div className={`h-full rounded-full ${fcBar(pct)}`} style={{ width: `${Math.min(pct, 100)}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Waste by reason */}
        <Card className="border-0 shadow-sm">
          <CardHeader className="pb-2 pt-4">
            <CardTitle className="text-sm font-semibold text-gray-700 flex items-center gap-2">
              <Trash2 size={15} className="text-red-500" /> Списання по причинах
            </CardTitle>
          </CardHeader>
          <CardContent>
            {wasteChart.length === 0 ? (
              <div className="h-40 flex items-center justify-center text-gray-400 text-sm bg-gray-50 rounded-lg">
                Немає підтверджених списань за цей період
              </div>
            ) : (
              <div className="flex items-center gap-4">
                <ResponsiveContainer width="45%" height={160}>
                  <PieChart>
                    <Pie data={wasteChart} dataKey="value" nameKey="name" innerRadius={38} outerRadius={68} paddingAngle={3}>
                      {wasteChart.map((_: any, i: number) => <Cell key={i} fill={WASTE_COLORS[i % WASTE_COLORS.length]} />)}
                    </Pie>
                    <Tooltip formatter={(v: any) => fmtUah(v)} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="flex-1 space-y-2 min-w-0">
                  {wasteChart.map((w: any, i: number) => (
                    <div key={i} className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: WASTE_COLORS[i % WASTE_COLORS.length] }} />
                        <span className="text-xs text-gray-600 truncate">{w.name}</span>
                      </div>
                      <span className="text-xs font-semibold text-gray-800 shrink-0">{fmtUah(w.value)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Top stock value */}
        <Card className="border-0 shadow-sm">
          <CardHeader className="pb-2 pt-4">
            <CardTitle className="text-sm font-semibold text-gray-700 flex items-center gap-2">
              <TrendingUp size={15} className="text-green-500" /> Топ-10 залишків за вартістю
            </CardTitle>
          </CardHeader>
          <CardContent>
            {topStockChart.length === 0 ? (
              <div className="h-44 flex items-center justify-center text-gray-400 text-sm bg-gray-50 rounded-lg">Немає залишків</div>
            ) : (
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={topStockChart} layout="vertical" margin={{ top: 0, right: 10, bottom: 0, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 9, fill: "#9ca3af" }} tickFormatter={v => v >= 1000 ? `${(v / 1000).toFixed(0)}k` : String(v)} />
                  <YAxis type="category" dataKey="name" tick={{ fontSize: 9, fill: "#6b7280" }} width={88} />
                  <Tooltip formatter={(v: any) => fmtUah(v)} contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                  <Bar dataKey="value" name="Вартість" radius={[0, 4, 4, 0]}>
                    {topStockChart.map((_: any, i: number) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        {/* Top purchased */}
        <Card className="border-0 shadow-sm">
          <CardHeader className="pb-2 pt-4">
            <CardTitle className="text-sm font-semibold text-gray-700 flex items-center gap-2">
              <ShoppingCart size={15} className="text-blue-500" /> Топ-10 закупівель за сумою
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0 pb-2">
            {(top_usage || []).length === 0 ? (
              <div className="py-10 text-center text-gray-400 text-sm bg-gray-50 m-3 rounded-lg">
                Немає підтверджених накладних за цей період
              </div>
            ) : (
              <div className="divide-y max-h-[220px] overflow-y-auto">
                {(top_usage || []).map((u: any, i: number) => (
                  <div key={i} className="flex items-center justify-between px-4 py-2.5 hover:bg-gray-50">
                    <div className="flex items-center gap-2.5">
                      <span className="text-xs font-bold text-gray-300 w-4 text-right shrink-0">{i + 1}</span>
                      <div>
                        <p className="text-sm font-medium text-gray-800">{u.name}</p>
                        <p className="text-xs text-gray-400">{Number(u.total_received).toFixed(2)} {u.unit}</p>
                      </div>
                    </div>
                    <span className="text-sm font-bold text-violet-700 shrink-0">{fmtUah(u.total_cost)}</span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
