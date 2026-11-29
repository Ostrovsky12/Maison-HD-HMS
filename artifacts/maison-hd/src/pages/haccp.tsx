import { useCallback, useEffect, useMemo, useState } from "react";
import { AppLayout } from "@/components/layout/app-layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { QRCodeCanvas } from "qrcode.react";
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, ReferenceLine, CartesianGrid } from "recharts";
import {
  ShieldCheck, Thermometer, ClipboardCheck, ChefHat, Flame, Users, Tag, AlertTriangle, BookOpen, FileText, Settings,
  Loader2, Plus, Check, X, Copy, RefreshCw, Printer, Wifi, WifiOff, Camera, Edit2, Trash2, QrCode, Sparkles,
} from "lucide-react";
import { kFetch, API_ROOT } from "@/components/kitchen/kitchen-api";

type TabKey = "overview" | "temperature" | "tasks" | "brakerazh" | "cooking" | "staff" | "labels" | "corrective" | "journals" | "plan" | "settings";

const TABS: { key: TabKey; label: string; icon: any }[] = [
  { key: "overview", label: "Сьогодні", icon: ShieldCheck },
  { key: "temperature", label: "Температура", icon: Thermometer },
  { key: "tasks", label: "Санобробка й завдання", icon: ClipboardCheck },
  { key: "brakerazh", label: "Бракераж", icon: ChefHat },
  { key: "cooking", label: "Термообробка", icon: Flame },
  { key: "staff", label: "Персонал", icon: Users },
  { key: "labels", label: "Маркування", icon: Tag },
  { key: "corrective", label: "Коригувальні дії", icon: AlertTriangle },
  { key: "journals", label: "Журнали", icon: BookOpen },
  { key: "plan", label: "План HACCP", icon: FileText },
  { key: "settings", label: "Налаштування", icon: Settings },
];

const H = "/haccp";
const fmtTime = (d: any) => d ? new Date(d).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit" }) : "—";
const fmtDateTime = (d: any) => d ? new Date(d).toLocaleString("uk-UA", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const fmtDate = (d: any) => d ? new Date(d).toLocaleDateString("uk-UA") : "—";
const todayISO = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
const range = (min: any, max: any) => min !== null && max !== null ? `${Number(min)}…${Number(max)} °C` : min !== null ? `≥ ${Number(min)} °C` : max !== null ? `≤ ${Number(max)} °C` : "—";

/** Downscaled JPEG data URL (server limit 1 MB). */
function readPhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1024 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d")?.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.75));
    };
    img.onerror = reject;
    img.src = url;
  });
}

/** Prints the given HTML in a new window (journals, labels, QR codes). */
function printHtml(title: string, body: string) {
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(`<!DOCTYPE html><html lang="uk"><head><meta charset="UTF-8"><title>${title}</title>
    <style>body{font-family:Arial,sans-serif;font-size:11px;margin:12mm;color:#000} h1{font-size:15px;text-align:center;margin:0 0 4px}
    .sub{text-align:center;color:#555;margin-bottom:10px} table{width:100%;border-collapse:collapse} th,td{border:1px solid #444;padding:3px 5px;vertical-align:top}
    th{background:#eee} .dev{background:#fde2e2} .label{border:1px dashed #000;padding:8px;width:62mm;display:inline-block;margin:4px;font-size:12px}
    .label b{font-size:14px} .qr{display:inline-block;text-align:center;margin:8px;width:60mm} @media print{button{display:none}}</style></head>
    <body>${body}<script>window.onload=()=>setTimeout(()=>window.print(),300)</script></body></html>`);
  w.document.close();
}
const esc = (s: any) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

export default function HaccpPage() {
  const params = new URLSearchParams(window.location.search);
  const [tab, setTab] = useState<TabKey>(params.get("task") ? "tasks" : ((params.get("tab") as TabKey) || "overview"));
  const { toast } = useToast();
  return (
    <AppLayout>
      <div className="flex flex-col h-full">
        <div className="flex items-center gap-3 px-6 py-4 border-b bg-white">
          <ShieldCheck size={22} className="text-emerald-600" />
          <div>
            <h1 className="text-xl font-bold text-gray-900">HACCP</h1>
            <p className="text-xs text-gray-500">Журнали заповнюються самі: датчики, накладні, продажі, техкарти. Персонал лише підтверджує те, що бачить.</p>
          </div>
        </div>
        <div className="flex gap-1 px-6 pt-3 border-b bg-gray-50 overflow-x-auto">
          {TABS.map(t => (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`flex items-center gap-1.5 px-3 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${tab === t.key ? "border-emerald-600 text-emerald-700 bg-white" : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-white"}`}>
              <t.icon size={15} /> {t.label}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-auto bg-gray-50 p-6">
          {tab === "overview" && <OverviewTab toast={toast} go={setTab} />}
          {tab === "temperature" && <TemperatureTab toast={toast} />}
          {tab === "tasks" && <TasksTab toast={toast} openToken={params.get("task")} />}
          {tab === "brakerazh" && <BrakerazhTab toast={toast} />}
          {tab === "cooking" && <CookingTab toast={toast} />}
          {tab === "staff" && <StaffTab toast={toast} />}
          {tab === "labels" && <LabelsTab toast={toast} />}
          {tab === "corrective" && <CorrectiveTab toast={toast} />}
          {tab === "journals" && <JournalsTab toast={toast} />}
          {tab === "plan" && <PlanTab />}
          {tab === "settings" && <SettingsTab toast={toast} />}
        </div>
      </div>
    </AppLayout>
  );
}

function useLoad<T = any>(path: string, deps: any[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await kFetch(path);
    if (r.ok) { setData(r.data); setError(null); } else setError(r.data?.error || "Помилка завантаження");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);
  useEffect(() => { load(); }, [load]);
  return { data, error, load };
}

const Spinner = () => <div className="py-10 text-center"><Loader2 className="animate-spin inline text-gray-400" size={22} /></div>;
const ErrorBox = ({ error }: { error: string }) => <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>;

// ═══ Overview ═══════════════════════════════════════════════════════════════

function OverviewTab({ toast, go }: { toast: any; go: (t: TabKey) => void }) {
  const { data, error, load } = useLoad<any>(`${H}/overview`);
  useEffect(() => { const i = setInterval(load, 60_000); return () => clearInterval(i); }, [load]);
  const [starting, setStarting] = useState(false);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const eqBad = data.equipment.filter((e: any) => e.state === "out_of_range" || e.state === "offline");
  const manualMissing = data.equipment.filter((e: any) => !e.has_sensor && e.manual_today < 2 && e.kind !== "fryer");
  const empty = !data.equipment.length && !data.tasks.total;

  const quickStart = async () => {
    setStarting(true);
    const r = await kFetch(`${H}/quick-start`, { method: "POST", body: "{}" });
    setStarting(false);
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: `Створено: ${r.data.created_equipment} одиниць обладнання, ${r.data.created_tasks} завдань`, description: "Відредагуйте під свій заклад." });
    load();
  };

  const tile = (label: string, value: any, sub: string, tone: "ok" | "warn" | "bad", to: TabKey) => (
    <button onClick={() => go(to)} className={`text-left rounded-xl border p-4 transition-colors hover:shadow-sm ${tone === "bad" ? "bg-red-50 border-red-200" : tone === "warn" ? "bg-amber-50 border-amber-200" : "bg-white"}`}>
      <div className="text-xs text-gray-500">{label}</div>
      <div className={`text-2xl font-bold mt-1 ${tone === "bad" ? "text-red-700" : tone === "warn" ? "text-amber-700" : "text-gray-900"}`}>{value}</div>
      <div className="text-xs text-gray-500 mt-0.5">{sub}</div>
    </button>
  );

  return (
    <div className="space-y-4 max-w-5xl">
      {empty && (
        <Card className="shadow-none border-emerald-200 bg-emerald-50">
          <CardContent className="p-4 flex items-center gap-3">
            <Sparkles className="text-emerald-600" />
            <div className="flex-1 text-sm text-emerald-900">
              <div className="font-medium">Почніть зі стандартного набору</div>
              Додамо типові холодильники, графік санобробки, контроль шкідників і фритюру. Усе можна змінити.
            </div>
            <Button onClick={quickStart} disabled={starting} className="bg-emerald-600 hover:bg-emerald-700 text-white">
              {starting ? <Loader2 size={15} className="animate-spin" /> : "Швидкий старт"}
            </Button>
          </CardContent>
        </Card>
      )}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {tile("Обладнання", `${data.equipment.length - eqBad.length}/${data.equipment.length}`, eqBad.length ? `проблеми: ${eqBad.map((e: any) => e.name).join(", ")}` : "у нормі", eqBad.length ? "bad" : "ok", "temperature")}
        {tile("Завдання сьогодні", `${data.tasks.done}/${data.tasks.total}`, data.tasks.overdue.length ? `прострочено: ${data.tasks.overdue.length}` : "за графіком", data.tasks.overdue.length ? "bad" : data.tasks.done < data.tasks.total ? "warn" : "ok", "tasks")}
        {tile("Бракераж", data.brakerazh.pending, `з ${data.brakerazh.dishes} проданих страв не оцінено`, data.brakerazh.pending ? "warn" : "ok", "brakerazh")}
        {tile("Коригувальні дії", data.open_corrective, "відкриті", data.open_corrective ? "bad" : "ok", "corrective")}
        {tile("Термообробка", data.cooking.pending, `з ${data.cooking.dishes} страв з ККТ без заміру`, data.cooking.pending ? "warn" : "ok", "cooking")}
        {tile("Допуск персоналу", data.health_today, "записів сьогодні", data.health_today ? "ok" : "warn", "staff")}
        {tile("Медкнижки", data.medbooks_due, "спливають за 14 днів", data.medbooks_due ? "warn" : "ok", "staff")}
        {tile("Партії", data.expired_batches, `прострочено · ще ${data.expiring_batches} спливає до завтра`, data.expired_batches ? "bad" : data.expiring_batches ? "warn" : "ok", "journals")}
      </div>
      {manualMissing.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Без датчика, потрібні 2 заміри на день: {manualMissing.map((e: any) => `${e.name} (${e.manual_today}/2)`).join(", ")}.{" "}
          <button className="underline" onClick={() => go("temperature")}>Записати</button>
        </div>
      )}
      {data.tasks.overdue.length > 0 && (
        <Card className="shadow-none border-red-200">
          <CardHeader className="px-4 py-2 border-b bg-red-50"><CardTitle className="text-sm text-red-800">Прострочені завдання</CardTitle></CardHeader>
          <CardContent className="p-0">
            {data.tasks.overdue.map((t: any) => (
              <div key={t.id} className="px-4 py-2 border-b last:border-0 text-sm flex gap-2"><span className="flex-1">{t.title}</span><span className="text-gray-500">{t.zone}</span><span className="text-red-600">до {fmtTime(t.due_at)}</span></div>
            ))}
          </CardContent>
        </Card>
      )}
      <p className="text-xs text-gray-500">
        Автоматично ведуться: вхідний контроль (з накладних), температура (з датчиків), утилізація (зі списань), бракераж і термообробка (список страв з продажів і техкарт).
        Відхилення одразу створюють коригувальну дію й сповіщення в Telegram. Основа: Закон України № 771/97-ВР, наказ Мінагрополітики № 590.
      </p>
    </div>
  );
}

// ═══ Temperature ════════════════════════════════════════════════════════════

function TemperatureTab({ toast }: { toast: any }) {
  const { data, error, load } = useLoad<any>(`${H}/equipment`);
  const { data: ov, load: loadOv } = useLoad<any>(`${H}/overview`);
  const [edit, setEdit] = useState<any>(null);
  const [readingFor, setReadingFor] = useState<any>(null);
  const [chartFor, setChartFor] = useState<any>(null);
  const [chart, setChart] = useState<any[] | null>(null);
  const kinds = data?.kinds || {};
  const state = useMemo(() => new Map((ov?.equipment || []).map((e: any) => [e.id, e])), [ov]);
  const reload = () => { load(); loadOv(); };

  const save = async () => {
    const body = { ...edit, min_temp: edit.min_temp === "" ? null : edit.min_temp, max_temp: edit.max_temp === "" ? null : edit.max_temp };
    const r = edit.id ? await kFetch(`${H}/equipment/${edit.id}`, { method: "PATCH", body: JSON.stringify(body) })
      : await kFetch(`${H}/equipment`, { method: "POST", body: JSON.stringify(body) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    setEdit(null); reload();
  };
  const addReading = async () => {
    const r = await kFetch(`${H}/equipment/${readingFor.eq.id}/readings`, { method: "POST", body: JSON.stringify({ temp_c: Number(readingFor.temp), source: readingFor.source }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: r.data.in_range === false ? "Записано. Температура поза нормою — створено коригувальну дію" : "Записано", variant: r.data.in_range === false ? "destructive" : undefined });
    setReadingFor(null); reload();
  };
  const showChart = async (eq: any) => {
    setChartFor(eq); setChart(null);
    const r = await kFetch(`${H}/equipment/${eq.id}/readings?hours=48`);
    setChart((r.data?.readings || []).map((x: any) => ({ t: new Date(x.recorded_at).getTime(), temp: Number(x.temp_c) })));
  };
  const sensorUrl = (key: string) => `${window.location.origin}${API_ROOT}/haccp/ingest/${key}`;

  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="space-y-3 max-w-5xl">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">Датчик надсилає дані сам (Shelly, Home Assistant, TTN/LoRaWAN, будь-який HTTP). Без датчика — 2 заміри на день, вранці й увечері.</p>
        <Button size="sm" onClick={() => setEdit({ name: "", kind: "fridge", location: "", min_temp: 0, max_temp: 6, with_sensor: true, alert_after_min: 15, offline_after_min: 60 })} className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"><Plus size={14} /> Обладнання</Button>
      </div>
      {!data.equipment.length && <Card className="shadow-none border"><CardContent className="py-10 text-center text-gray-400 text-sm">Додайте холодильники й морозильні камери або скористайтесь «Швидкий старт» на вкладці «Сьогодні»</CardContent></Card>}
      <div className="grid md:grid-cols-2 gap-3">
        {data.equipment.map((e: any) => {
          const s: any = state.get(e.id) || {};
          const tone = s.state === "out_of_range" ? "border-red-300 bg-red-50" : s.state === "offline" ? "border-amber-300 bg-amber-50" : "bg-white";
          return (
            <Card key={e.id} className={`shadow-none border ${tone}`}>
              <CardContent className="p-4 space-y-2">
                <div className="flex items-start gap-2">
                  <div className="flex-1">
                    <div className="font-semibold text-gray-900">{e.name}</div>
                    <div className="text-xs text-gray-500">{kinds[e.kind]?.label || e.kind}{e.location ? ` · ${e.location}` : ""} · норма {range(e.min_temp, e.max_temp)}</div>
                  </div>
                  <div className="text-right">
                    <div className={`text-2xl font-bold ${s.state === "out_of_range" ? "text-red-700" : "text-gray-900"}`}>{e.last_temp !== null ? `${Number(e.last_temp)}°` : "—"}</div>
                    <div className="text-[11px] text-gray-500">{fmtDateTime(e.last_reading_at)}</div>
                  </div>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  {e.sensor_key ? (s.state === "offline" ? <Badge variant="outline" className="text-amber-700 border-amber-300 gap-1"><WifiOff size={11} /> датчик не на зв'язку</Badge>
                    : <Badge variant="outline" className="text-emerald-700 border-emerald-300 gap-1"><Wifi size={11} /> датчик</Badge>)
                    : <Badge variant="outline" className="text-gray-600">ручні заміри: {s.manual_today ?? 0}/2 сьогодні</Badge>}
                  {e.excursion_started_at && <Badge className="bg-red-600 text-white">поза нормою з {fmtTime(e.excursion_started_at)}</Badge>}
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={() => setReadingFor({ eq: e, temp: "", source: "manual" })}><Thermometer size={12} /> Замір</Button>
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => showChart(e)}>Графік 48 год</Button>
                  <Button size="sm" variant="ghost" className="h-7 text-xs gap-1" onClick={() => setEdit({ ...e, with_sensor: !!e.sensor_key, min_temp: e.min_temp ?? "", max_temp: e.max_temp ?? "" })}><Edit2 size={12} /></Button>
                </div>
                {e.sensor_key && (
                  <div className="rounded bg-gray-50 border px-2 py-1.5 text-[11px] text-gray-600 space-y-1">
                    <div className="flex items-center gap-1">
                      <span className="font-medium">Адреса для датчика:</span>
                      <code className="truncate flex-1">{sensorUrl(e.sensor_key)}</code>
                      <button title="Копіювати" onClick={() => { navigator.clipboard?.writeText(sensorUrl(e.sensor_key)); toast({ title: "Скопійовано" }); }}><Copy size={12} /></button>
                      <button title="Новий ключ (старий перестане працювати)" onClick={async () => { await kFetch(`${H}/equipment/${e.id}/rotate-key`, { method: "POST", body: "{}" }); reload(); }}><RefreshCw size={12} /></button>
                    </div>
                    <div>GET <code>?temp=4.2</code> або POST JSON <code>{"{ \"temperature\": 4.2 }"}</code>. Shelly H&T: Actions → URL; Home Assistant: rest_command.</div>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Dialog open={!!edit} onOpenChange={v => { if (!v) setEdit(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{edit?.id ? "Обладнання" : "Нове обладнання"}</DialogTitle></DialogHeader>
          {edit && (
            <div className="space-y-3">
              <div><Label>Назва</Label><Input value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} placeholder="Холодильник м'ясо" /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Тип</Label>
                  <Select value={edit.kind} onValueChange={v => setEdit({ ...edit, kind: v, min_temp: kinds[v]?.min ?? "", max_temp: kinds[v]?.max ?? "" })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{Object.entries(kinds).map(([k, v]: any) => <SelectItem key={k} value={k}>{v.label}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <div><Label>Де стоїть</Label><Input value={edit.location || ""} onChange={e => setEdit({ ...edit, location: e.target.value })} placeholder="Гарячий цех" /></div>
                <div><Label>Мін., °C</Label><Input type="number" value={edit.min_temp ?? ""} onChange={e => setEdit({ ...edit, min_temp: e.target.value })} /></div>
                <div><Label>Макс., °C</Label><Input type="number" value={edit.max_temp ?? ""} onChange={e => setEdit({ ...edit, max_temp: e.target.value })} /></div>
                <div><Label className="text-xs">Тривога після, хв поза нормою</Label><Input type="number" value={edit.alert_after_min} onChange={e => setEdit({ ...edit, alert_after_min: e.target.value })} /></div>
                <div><Label className="text-xs">Датчик «зник» після, хв</Label><Input type="number" value={edit.offline_after_min} onChange={e => setEdit({ ...edit, offline_after_min: e.target.value })} /></div>
              </div>
              <div className="flex items-center gap-2"><Switch checked={!!edit.with_sensor} onCheckedChange={v => setEdit({ ...edit, with_sensor: v })} /><span className="text-sm">Є датчик температури (Wi-Fi / LoRa)</span></div>
              <p className="text-[11px] text-gray-500">Тривога після кількох хвилин поза нормою прибирає хибні спрацювання, коли двері просто відкрили.</p>
            </div>
          )}
          <DialogFooter className="gap-2">
            {edit?.id && <Button variant="ghost" className="text-red-600 mr-auto" onClick={async () => { await kFetch(`${H}/equipment/${edit.id}`, { method: "DELETE" }); setEdit(null); reload(); }}><Trash2 size={14} /></Button>}
            <Button variant="outline" onClick={() => setEdit(null)}>Скасувати</Button>
            <Button onClick={save} className="bg-emerald-600 hover:bg-emerald-700 text-white">Зберегти</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!readingFor} onOpenChange={v => { if (!v) setReadingFor(null); }}>
        <DialogContent className="max-w-xs">
          <DialogHeader><DialogTitle>{readingFor?.eq?.name}</DialogTitle></DialogHeader>
          {readingFor && (
            <div className="space-y-3">
              <div className="text-xs text-gray-500">Норма {range(readingFor.eq.min_temp, readingFor.eq.max_temp)}</div>
              <Input type="number" step="0.1" autoFocus value={readingFor.temp} onChange={e => setReadingFor({ ...readingFor, temp: e.target.value })} placeholder="°C" className="text-2xl h-14 text-center" />
              <div className="flex items-center gap-2 text-sm"><Switch checked={readingFor.source === "probe"} onCheckedChange={v => setReadingFor({ ...readingFor, source: v ? "probe" : "manual" })} /> Щуп-термометр</div>
            </div>
          )}
          <DialogFooter><Button onClick={addReading} disabled={!readingFor?.temp} className="w-full bg-emerald-600 hover:bg-emerald-700 text-white">Записати</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!chartFor} onOpenChange={v => { if (!v) setChartFor(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>{chartFor?.name}: 48 годин</DialogTitle></DialogHeader>
          {!chart ? <Spinner /> : !chart.length ? <div className="py-8 text-center text-sm text-gray-400">Немає замірів</div> : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chart} margin={{ left: -10, right: 10, top: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                  <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} scale="time" tickFormatter={v => fmtTime(v)} fontSize={11} />
                  <YAxis fontSize={11} unit="°" />
                  <Tooltip labelFormatter={v => fmtDateTime(v)} formatter={(v: any) => [`${v} °C`, "t°"]} />
                  {chartFor?.max_temp !== null && <ReferenceLine y={Number(chartFor.max_temp)} stroke="#dc2626" strokeDasharray="4 4" />}
                  {chartFor?.min_temp !== null && <ReferenceLine y={Number(chartFor.min_temp)} stroke="#2563eb" strokeDasharray="4 4" />}
                  <Line type="monotone" dataKey="temp" stroke="#059669" dot={false} strokeWidth={2} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Tasks (sanitation, pest control, fryer oil) ════════════════════════════

const FREQ_UA: Record<string, string> = { shift: "щозміни", daily: "щодня", weekly: "щотижня", monthly: "щомісяця" };
const TASK_JOURNAL_UA: Record<string, string> = { sanitation: "Санобробка", pest: "Дезінсекція / дератизація", fryer: "Фритюрні жири" };

function TasksTab({ toast, openToken }: { toast: any; openToken: string | null }) {
  const { data, error, load } = useLoad<any>(`${H}/tasks`);
  const [edit, setEdit] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  useEffect(() => {
    if (!openToken) return;
    kFetch(`${H}/tasks/by-token/${openToken}`).then(r => {
      if (r.ok) setDone({ task: r.data.task, notes: "", chemicals: r.data.task.chemicals || "", photo: null, polar_pct: "", action: "" });
      else toast({ title: r.data?.error || "Завдання не знайдено", variant: "destructive" });
    });
  }, [openToken]);

  const qrUrl = (t: any) => `${window.location.origin}${(import.meta.env.BASE_URL || "/").replace(/\/$/, "")}/haccp?task=${t.qr_token}`;

  const save = async () => {
    const r = edit.id ? await kFetch(`${H}/tasks/${edit.id}`, { method: "PATCH", body: JSON.stringify(edit) })
      : await kFetch(`${H}/tasks`, { method: "POST", body: JSON.stringify(edit) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    setEdit(null); load();
  };
  const markDone = async () => {
    setBusy(true);
    const r = await kFetch(`${H}/tasks/${done.task.id}/done`, { method: "POST", body: JSON.stringify({
      notes: done.notes || null, chemicals: done.chemicals || null, photo: done.photo, action: done.action || null,
      polar_pct: done.polar_pct === "" ? null : Number(done.polar_pct),
    }) });
    setBusy(false);
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: r.data.log?.status === "deviation" ? "Записано з відхиленням — створено коригувальну дію" : "Виконано, записано в журнал", variant: r.data.log?.status === "deviation" ? "destructive" : undefined });
    setDone(null); load();
  };
  const printQr = () => {
    const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>("[data-task-qr]"));
    const body = canvases.map(c => `<div class="qr"><img src="${c.toDataURL()}" width="180"/><div><b>${esc(c.dataset.title)}</b></div><div>${esc(c.dataset.zone)}</div><div>Скануйте телефоном після виконання</div></div>`).join("");
    printHtml("QR-коди завдань HACCP", `<h1>QR-коди зон санобробки</h1>${body}`);
  };

  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="space-y-3 max-w-5xl">
      <div className="flex gap-2 justify-end">
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setQrOpen(true)} disabled={!data.tasks.length}><QrCode size={14} /> QR-коди на зони</Button>
        <Button size="sm" className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => setEdit({ title: "", journal: "sanitation", zone: "", frequency: "daily", due_time: "22:00", instructions: "", chemicals: "", requires_photo: false })}><Plus size={14} /> Завдання</Button>
      </div>
      <Card className="shadow-none border overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b text-xs text-gray-600"><tr>
            <th className="text-left px-4 py-2">Завдання</th><th className="text-left px-4 py-2">Зона</th><th className="text-left px-4 py-2">Як часто</th>
            <th className="text-left px-4 py-2">До</th><th className="text-left px-4 py-2">Стан</th><th className="px-4 py-2" /></tr></thead>
          <tbody>
            {!data.tasks.length && <tr><td colSpan={6} className="py-8 text-center text-gray-400">Немає завдань. Скористайтесь «Швидкий старт» на вкладці «Сьогодні».</td></tr>}
            {data.tasks.map((t: any) => (
              <tr key={t.id} className={`border-b ${t.overdue ? "bg-red-50" : ""}`}>
                <td className="px-4 py-2"><div className="font-medium">{t.title}</div><div className="text-[11px] text-gray-500">{TASK_JOURNAL_UA[t.journal]}{t.requires_photo ? " · потрібне фото" : ""}</div></td>
                <td className="px-4 py-2 text-gray-600">{t.zone || "—"}</td>
                <td className="px-4 py-2 text-gray-600">{FREQ_UA[t.frequency]}</td>
                <td className="px-4 py-2 text-gray-600">{fmtDateTime(t.due_at)}</td>
                <td className="px-4 py-2">{t.done ? <Badge className="bg-emerald-100 text-emerald-700 border-emerald-200" variant="outline">виконано {fmtTime(t.last_done_at)}</Badge>
                  : t.overdue ? <Badge className="bg-red-100 text-red-700 border-red-200" variant="outline">прострочено</Badge> : <Badge variant="outline">очікує</Badge>}</td>
                <td className="px-4 py-2 text-right whitespace-nowrap">
                  {!t.done && <Button size="sm" className="h-7 text-xs gap-1 bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => setDone({ task: t, notes: "", chemicals: t.chemicals || "", photo: null, polar_pct: "", action: "" })}><Check size={12} /> Виконано</Button>}
                  <button className="ml-2 text-gray-400 hover:text-gray-700" onClick={() => setEdit({ ...t, due_time: String(t.due_time).slice(0, 5) })}><Edit2 size={13} /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Dialog open={!!done} onOpenChange={v => { if (!v) setDone(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{done?.task?.title}</DialogTitle></DialogHeader>
          {done && (
            <div className="space-y-3">
              {done.task.instructions && <div className="rounded bg-gray-50 border p-2 text-xs whitespace-pre-wrap">{done.task.instructions}</div>}
              {done.task.journal === "fryer" && (
                <div>
                  <Label>Полярні сполуки, % (тестер)</Label>
                  <Input type="number" step="0.5" value={done.polar_pct} onChange={e => setDone({ ...done, polar_pct: e.target.value })} placeholder="напр. 18" />
                  <p className="text-[11px] text-gray-500 mt-1">Понад ліміт (див. Налаштування) олію треба замінити.</p>
                </div>
              )}
              {done.task.journal !== "fryer" && <div><Label>Засоби (назва, концентрація)</Label><Input value={done.chemicals} onChange={e => setDone({ ...done, chemicals: e.target.value })} placeholder="Хлорантоін 0,1 %" /></div>}
              <div><Label>Примітка</Label><Input value={done.notes} onChange={e => setDone({ ...done, notes: e.target.value })} /></div>
              <label className="flex items-center gap-2 text-sm text-emerald-700 cursor-pointer">
                <Camera size={15} /> {done.photo ? "Фото додано" : done.task.requires_photo ? "Додати фото (обов'язково)" : "Додати фото"}
                <input type="file" accept="image/*" capture="environment" className="hidden" onChange={async e => { const f = e.target.files?.[0]; if (f) setDone({ ...done, photo: await readPhoto(f) }); }} />
              </label>
              {done.photo && <img src={done.photo} alt="" className="h-24 rounded border" />}
            </div>
          )}
          <DialogFooter><Button onClick={markDone} disabled={busy || (done?.task?.requires_photo && !done?.photo)} className="w-full bg-emerald-600 hover:bg-emerald-700 text-white">{busy ? <Loader2 size={15} className="animate-spin" /> : "Підтвердити виконання"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!edit} onOpenChange={v => { if (!v) setEdit(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{edit?.id ? "Завдання" : "Нове завдання"}</DialogTitle></DialogHeader>
          {edit && (
            <div className="space-y-3">
              <div><Label>Що зробити</Label><Input value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} placeholder="Миття та дезінфекція дощок" /></div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Журнал</Label>
                  <Select value={edit.journal} onValueChange={v => setEdit({ ...edit, journal: v })}><SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{Object.entries(TASK_JOURNAL_UA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent></Select>
                </div>
                <div><Label>Зона</Label><Input value={edit.zone || ""} onChange={e => setEdit({ ...edit, zone: e.target.value })} placeholder="Холодний цех" /></div>
                <div><Label>Як часто</Label>
                  <Select value={edit.frequency} onValueChange={v => setEdit({ ...edit, frequency: v })}><SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>{Object.entries(FREQ_UA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent></Select>
                </div>
                <div><Label>Виконати до</Label><Input type="time" value={edit.due_time} onChange={e => setEdit({ ...edit, due_time: e.target.value })} /></div>
              </div>
              <div><Label>Інструкція</Label><Textarea rows={3} value={edit.instructions || ""} onChange={e => setEdit({ ...edit, instructions: e.target.value })} placeholder="1. Змити залишки. 2. Нанести розчин на 5 хв. 3. Змити водою." /></div>
              <div><Label>Засоби за замовчуванням</Label><Input value={edit.chemicals || ""} onChange={e => setEdit({ ...edit, chemicals: e.target.value })} /></div>
              <div className="flex items-center gap-2"><Switch checked={!!edit.requires_photo} onCheckedChange={v => setEdit({ ...edit, requires_photo: v })} /><span className="text-sm">Обов'язкове фото результату</span></div>
            </div>
          )}
          <DialogFooter className="gap-2">
            {edit?.id && <Button variant="ghost" className="text-red-600 mr-auto" onClick={async () => { await kFetch(`${H}/tasks/${edit.id}`, { method: "DELETE" }); setEdit(null); load(); }}><Trash2 size={14} /></Button>}
            <Button variant="outline" onClick={() => setEdit(null)}>Скасувати</Button>
            <Button onClick={save} className="bg-emerald-600 hover:bg-emerald-700 text-white">Зберегти</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={qrOpen} onOpenChange={setQrOpen}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle>QR-коди на зони</DialogTitle></DialogHeader>
          <p className="text-xs text-gray-500">Наклейте біля зони. Працівник сканує телефоном, ставить відмітку (і фото) — запис іде в журнал з часом і прізвищем.</p>
          <div className="grid grid-cols-3 gap-4">
            {data.tasks.map((t: any) => (
              <div key={t.id} className="text-center text-xs border rounded p-2">
                <QRCodeCanvas value={qrUrl(t)} size={140} data-task-qr data-title={t.title} data-zone={t.zone || ""} />
                <div className="font-medium mt-1">{t.title}</div><div className="text-gray-500">{t.zone}</div>
              </div>
            ))}
          </div>
          <DialogFooter><Button onClick={printQr} className="gap-1.5"><Printer size={14} /> Друкувати</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Brakerazh ══════════════════════════════════════════════════════════════

function BrakerazhTab({ toast }: { toast: any }) {
  const [day, setDay] = useState(todayISO());
  const { data, error, load } = useLoad<any>(`${H}/brakerazh?day=${day}`, [day]);
  const [form, setForm] = useState<any>(null);
  const submit = async () => {
    const r = await kFetch(`${H}/brakerazh`, { method: "POST", body: JSON.stringify({ ...form, item_id: form.dish.item_id, day, dish: undefined }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: form.verdict === "rejected" ? "Не допущено: страву поставлено на стоп, створено коригувальну дію" : "Допущено до реалізації", variant: form.verdict === "rejected" ? "destructive" : undefined });
    setForm(null); load();
  };
  if (error) return <ErrorBox error={error} />;
  return (
    <div className="space-y-3 max-w-4xl">
      <div className="flex items-center gap-3">
        <Input type="date" value={day} onChange={e => setDay(e.target.value)} className="w-44 h-8" />
        <p className="text-xs text-gray-500">Список — страви, які сьогодні реально продавались (з кас). Оцініть першу порцію кожної.</p>
      </div>
      {!data ? <Spinner /> : (
        <Card className="shadow-none border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b text-xs text-gray-600"><tr><th className="text-left px-4 py-2">Страва</th><th className="text-left px-4 py-2">Перший продаж</th><th className="text-right px-4 py-2">Продано</th><th className="text-left px-4 py-2">Оцінка</th><th /></tr></thead>
            <tbody>
              {!data.dishes.length && <tr><td colSpan={5} className="py-8 text-center text-gray-400">За день ще не було продажів страв</td></tr>}
              {data.dishes.map((d: any) => (
                <tr key={d.item_id} className="border-b">
                  <td className="px-4 py-2 font-medium">{d.name}</td>
                  <td className="px-4 py-2 text-gray-600">{fmtTime(d.first_at)}</td>
                  <td className="px-4 py-2 text-right">{d.qty}</td>
                  <td className="px-4 py-2">{d.log ? (d.log.status === "ok" ? <Badge variant="outline" className="text-emerald-700 border-emerald-200">допущено · {d.log.recorded_by_name}</Badge>
                    : <Badge variant="outline" className="text-red-700 border-red-200">не допущено</Badge>) : <span className="text-amber-600 text-xs">не оцінено</span>}</td>
                  <td className="px-4 py-2 text-right">{!d.log && <Button size="sm" className="h-7 text-xs" onClick={() => setForm({ dish: d, verdict: "allowed", appearance: "Відповідає", taste: "Відповідає", temperature_c: "", notes: "", stop_item: true })}>Оцінити</Button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <Dialog open={!!form} onOpenChange={v => { if (!v) setForm(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Бракераж: {form?.dish?.name}</DialogTitle></DialogHeader>
          {form && (
            <div className="space-y-3">
              {form.dish.output_weight && <div className="text-xs text-gray-500">Вихід за техкартою: {Number(form.dish.output_weight)} г</div>}
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Зовнішній вигляд</Label><Input value={form.appearance} onChange={e => setForm({ ...form, appearance: e.target.value })} /></div>
                <div><Label>Смак і запах</Label><Input value={form.taste} onChange={e => setForm({ ...form, taste: e.target.value })} /></div>
                <div><Label>Температура подачі, °C</Label><Input type="number" value={form.temperature_c} onChange={e => setForm({ ...form, temperature_c: e.target.value })} /></div>
              </div>
              <div><Label>Примітка</Label><Input value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} /></div>
              <div className="flex rounded-lg bg-gray-100 p-1 text-sm">
                <button onClick={() => setForm({ ...form, verdict: "allowed" })} className={`flex-1 rounded-md py-1.5 ${form.verdict === "allowed" ? "bg-emerald-600 text-white" : ""}`}>Допущено</button>
                <button onClick={() => setForm({ ...form, verdict: "rejected" })} className={`flex-1 rounded-md py-1.5 ${form.verdict === "rejected" ? "bg-red-600 text-white" : ""}`}>Не допущено</button>
              </div>
              {form.verdict === "rejected" && <div className="flex items-center gap-2 text-sm"><Switch checked={form.stop_item} onCheckedChange={v => setForm({ ...form, stop_item: v })} /> Поставити страву на стоп-лист</div>}
            </div>
          )}
          <DialogFooter><Button onClick={submit} className="w-full">Записати</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Cooking CCP ════════════════════════════════════════════════════════════

const STAGE_UA: Record<string, string> = { core: "Т° в товщі", holding: "Гаряче утримання", cooling: "Охолодження" };

function CookingTab({ toast }: { toast: any }) {
  const { data, error, load } = useLoad<any>(`${H}/cooking`);
  const [form, setForm] = useState<any>(null);
  const submit = async () => {
    const r = await kFetch(`${H}/cooking`, { method: "POST", body: JSON.stringify({ recipe_id: form.dish.recipe_id, temp_c: Number(form.temp_c), stage: form.stage, action: form.action || null }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: r.data.ok ? "У нормі, записано" : `Не відповідає (${r.data.limit} °C) — створено коригувальну дію`, variant: r.data.ok ? undefined : "destructive" });
    setForm(null); load();
  };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="space-y-3 max-w-4xl">
      <p className="text-xs text-gray-500">Страви з критичною точкою у техкарті (температура в товщі, охолодження), які сьогодні продавались. Межі беруться з техкарти, щуп-термометр — один замір на партію.</p>
      <Card className="shadow-none border overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b text-xs text-gray-600"><tr><th className="text-left px-4 py-2">Страва</th><th className="text-left px-4 py-2">Вимога</th><th className="text-left px-4 py-2">Заміри</th><th /></tr></thead>
          <tbody>
            {!data.dishes.length && <tr><td colSpan={4} className="py-8 text-center text-gray-400">Немає продажів страв з ККТ. Задайте температуру в техкартах (розділ HACCP).</td></tr>}
            {data.dishes.map((d: any) => (
              <tr key={d.recipe_id} className="border-b">
                <td className="px-4 py-2 font-medium">{d.name}<div className="text-[11px] text-gray-500">продано {d.qty}</div></td>
                <td className="px-4 py-2 text-xs text-gray-600">
                  {d.haccp_core_temp_c !== null && <div>≥ {Number(d.haccp_core_temp_c)} °C у товщі</div>}
                  {d.haccp_cool_to_c !== null && <div>охолодити до {Number(d.haccp_cool_to_c)} °C за {d.haccp_cool_minutes || "—"} хв</div>}
                </td>
                <td className="px-4 py-2 text-xs">
                  {d.logs.map((l: any) => <div key={l.id} className={l.status === "ok" ? "text-emerald-700" : "text-red-700"}>{STAGE_UA[l.data.stage]}: {l.data.temp_c} °C · {fmtTime(l.recorded_at)}</div>)}
                  {!d.logs.length && <span className="text-amber-600">немає</span>}
                </td>
                <td className="px-4 py-2 text-right"><Button size="sm" className="h-7 text-xs gap-1" onClick={() => setForm({ dish: d, stage: d.haccp_core_temp_c !== null ? "core" : "cooling", temp_c: "", action: "" })}><Thermometer size={12} /> Замір</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Dialog open={!!form} onOpenChange={v => { if (!v) setForm(null); }}>
        <DialogContent className="max-w-xs">
          <DialogHeader><DialogTitle>{form?.dish?.name}</DialogTitle></DialogHeader>
          {form && (
            <div className="space-y-3">
              <Select value={form.stage} onValueChange={v => setForm({ ...form, stage: v })}><SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(STAGE_UA).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent></Select>
              <Input type="number" step="0.1" autoFocus value={form.temp_c} onChange={e => setForm({ ...form, temp_c: e.target.value })} placeholder="°C" className="text-2xl h-14 text-center" />
              <Input value={form.action} onChange={e => setForm({ ...form, action: e.target.value })} placeholder="Що зроблено, якщо не в нормі" />
            </div>
          )}
          <DialogFooter><Button onClick={submit} disabled={!form?.temp_c} className="w-full">Записати</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Staff: admission and medical books ═════════════════════════════════════

function StaffTab({ toast }: { toast: any }) {
  const { data, error, load } = useLoad<any>(`${H}/health`);
  const [check, setCheck] = useState<any>(null);
  const [med, setMed] = useState<any>(null);
  const submit = async () => {
    const r = await kFetch(`${H}/health`, { method: "POST", body: JSON.stringify(check) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: r.data.admitted ? "Допущено до роботи" : "Не допущено — створено коригувальну дію", variant: r.data.admitted ? undefined : "destructive" });
    setCheck(null); load();
  };
  const saveMed = async () => {
    const r = med.id ? await kFetch(`${H}/medbooks/${med.id}`, { method: "PATCH", body: JSON.stringify(med) }) : await kFetch(`${H}/medbooks`, { method: "POST", body: JSON.stringify(med) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    setMed(null); load();
  };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const loggedToday = new Map(data.logs.map((l: any) => [l.title, l]));
  const soon = (d: any) => d && new Date(d).getTime() - Date.now() < 14 * 86400000;
  return (
    <div className="grid lg:grid-cols-2 gap-4 max-w-6xl">
      <Card className="shadow-none border">
        <CardHeader className="px-4 py-3 border-b bg-gray-50"><CardTitle className="text-sm">Допуск до зміни (сьогодні)</CardTitle></CardHeader>
        <CardContent className="p-0">
          {data.staff.map((u: any) => {
            const l: any = loggedToday.get(u.name);
            return (
              <div key={u.id} className="flex items-center gap-2 px-4 py-2 border-b last:border-0 text-sm">
                <span className="flex-1">{u.name}<span className="text-[11px] text-gray-400 ml-1">{u.role}</span></span>
                {l ? (l.status === "ok" ? <Badge variant="outline" className="text-emerald-700 border-emerald-200">допущено {fmtTime(l.recorded_at)}</Badge> : <Badge variant="outline" className="text-red-700 border-red-200">не допущено</Badge>)
                  : <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setCheck({ user_id: u.id, name: u.name, symptoms_free: true, no_wounds: true, no_sick_contacts: true, notes: "" })}>Відмітити</Button>}
              </div>
            );
          })}
        </CardContent>
      </Card>
      <Card className="shadow-none border">
        <CardHeader className="px-4 py-3 border-b bg-gray-50 flex-row items-center space-y-0"><CardTitle className="text-sm flex-1">Медичні книжки</CardTitle>
          <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={() => setMed({ full_name: "", position: "", medbook_no: "", valid_until: "" })}><Plus size={12} /> Додати</Button></CardHeader>
        <CardContent className="p-0">
          {!data.medbooks.length && <div className="py-6 text-center text-sm text-gray-400">Немає записів. Система нагадає за 14 днів до закінчення.</div>}
          {data.medbooks.map((m: any) => (
            <div key={m.id} className={`flex items-center gap-2 px-4 py-2 border-b last:border-0 text-sm ${soon(m.valid_until) ? "bg-amber-50" : ""}`}>
              <span className="flex-1">{m.full_name}<span className="text-[11px] text-gray-400 ml-1">{m.position}</span></span>
              <span className={soon(m.valid_until) ? "text-amber-700 font-medium" : "text-gray-600"}>до {fmtDate(m.valid_until)}</span>
              <button className="text-gray-400 hover:text-gray-700" onClick={() => setMed({ ...m, valid_until: m.valid_until ? String(m.valid_until).slice(0, 10) : "" })}><Edit2 size={13} /></button>
            </div>
          ))}
        </CardContent>
      </Card>
      <Dialog open={!!check} onOpenChange={v => { if (!v) setCheck(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle>{check?.name}</DialogTitle></DialogHeader>
          {check && (
            <div className="space-y-2 text-sm">
              {[["symptoms_free", "Немає температури, кашлю, розладу травлення"], ["no_wounds", "Немає порізів, гнійничкових уражень рук"], ["no_sick_contacts", "Немає контакту з інфекційними хворими"]].map(([k, l]) => (
                <label key={k} className="flex items-center gap-2"><input type="checkbox" checked={check[k]} onChange={e => setCheck({ ...check, [k]: e.target.checked })} /> {l}</label>
              ))}
              <Input value={check.notes} onChange={e => setCheck({ ...check, notes: e.target.value })} placeholder="Примітка" />
              <p className="text-[11px] text-gray-500">Медкнижка перевіряється автоматично.</p>
            </div>
          )}
          <DialogFooter><Button onClick={submit} className="w-full">Записати</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!med} onOpenChange={v => { if (!v) setMed(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle>Медична книжка</DialogTitle></DialogHeader>
          {med && (
            <div className="space-y-3">
              <div><Label>ПІБ</Label>
                <Input list="haccp-staff" value={med.full_name} onChange={e => { const u = data.staff.find((s: any) => s.name === e.target.value); setMed({ ...med, full_name: e.target.value, user_id: u?.id ?? med.user_id ?? null }); }} />
                <datalist id="haccp-staff">{data.staff.map((s: any) => <option key={s.id} value={s.name} />)}</datalist>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div><Label>Посада</Label><Input value={med.position || ""} onChange={e => setMed({ ...med, position: e.target.value })} /></div>
                <div><Label>№ книжки</Label><Input value={med.medbook_no || ""} onChange={e => setMed({ ...med, medbook_no: e.target.value })} /></div>
              </div>
              <div><Label>Дійсна до</Label><Input type="date" value={med.valid_until || ""} onChange={e => setMed({ ...med, valid_until: e.target.value })} /></div>
            </div>
          )}
          <DialogFooter className="gap-2">
            {med?.id && <Button variant="ghost" className="text-red-600 mr-auto" onClick={async () => { await kFetch(`${H}/medbooks/${med.id}`, { method: "DELETE" }); setMed(null); load(); }}><Trash2 size={14} /></Button>}
            <Button onClick={saveMed}>Зберегти</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Labels ═════════════════════════════════════════════════════════════════

function LabelsTab({ toast }: { toast: any }) {
  const [recipes, setRecipes] = useState<any[]>([]);
  const [form, setForm] = useState<any>({ recipe_id: "", name: "", quantity: "", unit: "кг", shelf_life_hours: "", copies: 1 });
  useEffect(() => { kFetch("/fb/warehouse/recipes").then(r => setRecipes(r.data?.recipes || [])); }, []);
  const print = async () => {
    const r = await kFetch(`${H}/labels`, { method: "POST", body: JSON.stringify({
      ...form, recipe_id: form.recipe_id ? Number(form.recipe_id) : null, quantity: form.quantity === "" ? null : Number(form.quantity),
      shelf_life_hours: form.shelf_life_hours === "" ? null : Number(form.shelf_life_hours),
    }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    const l = r.data.label;
    const one = `<div class="label"><b>${esc(l.title)}</b><br/>${l.quantity ? `${esc(l.quantity)} ${esc(l.unit || "")}<br/>` : ""}
      Виготовлено: ${esc(fmtDateTime(l.made_at))}<br/><b>Вжити до: ${esc(fmtDateTime(l.use_by))}</b><br/>${l.storage ? `Зберігати: ${esc(l.storage)}<br/>` : ""}Відп.: ${esc(l.by || "")}</div>`;
    printHtml("Етикетки", one.repeat(Math.max(1, Math.min(50, Number(form.copies) || 1))));
    toast({ title: "Етикетку записано в журнал маркування" });
  };
  const selected = recipes.find(r => String(r.id) === form.recipe_id);
  return (
    <Card className="shadow-none border max-w-lg">
      <CardContent className="p-4 space-y-3">
        <p className="text-xs text-gray-500">Етикетка на заготовку: дата виготовлення і «вжити до» рахуються з техкарти. Кожна етикетка — запис у журналі маркування.</p>
        <div><Label>Напівфабрикат / страва</Label>
          <Select value={form.recipe_id || "_none"} onValueChange={v => setForm({ ...form, recipe_id: v === "_none" ? "" : v })}><SelectTrigger><SelectValue placeholder="Виберіть техкарту" /></SelectTrigger>
            <SelectContent><SelectItem value="_none">Інше (вписати)</SelectItem>{recipes.map(r => <SelectItem key={r.id} value={String(r.id)}>{r.is_semi_finished ? "🥣 " : ""}{r.name}</SelectItem>)}</SelectContent></Select>
        </div>
        {!form.recipe_id && <div><Label>Назва</Label><Input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Соус бешамель" /></div>}
        <div className="grid grid-cols-3 gap-3">
          <div><Label>Кількість</Label><Input type="number" value={form.quantity} onChange={e => setForm({ ...form, quantity: e.target.value })} /></div>
          <div><Label>Од.</Label><Input value={form.unit} onChange={e => setForm({ ...form, unit: e.target.value })} /></div>
          <div><Label>Копій</Label><Input type="number" min="1" value={form.copies} onChange={e => setForm({ ...form, copies: e.target.value })} /></div>
        </div>
        <div><Label>Термін, годин {selected?.shelf_life_hours ? `(з техкарти: ${selected.shelf_life_hours})` : ""}</Label><Input type="number" value={form.shelf_life_hours} onChange={e => setForm({ ...form, shelf_life_hours: e.target.value })} placeholder={selected?.shelf_life_hours ? String(selected.shelf_life_hours) : "24"} /></div>
        <Button onClick={print} className="w-full gap-1.5"><Printer size={14} /> Друкувати етикетку</Button>
      </CardContent>
    </Card>
  );
}

// ═══ Corrective actions ═════════════════════════════════════════════════════

const SOURCE_UA: Record<string, string> = { temperature: "Температура", incoming: "Вхідний контроль", brakerazh: "Бракераж", cooking: "Термообробка", health: "Персонал", fryer: "Фритюр", sensor_offline: "Датчик" };

function CorrectiveTab({ toast }: { toast: any }) {
  const [status, setStatus] = useState("open");
  const { data, error, load } = useLoad<any>(`${H}/corrective?status=${status}`, [status]);
  const [resolve, setResolve] = useState<any>(null);
  const submit = async () => {
    const r = await kFetch(`${H}/corrective/${resolve.id}`, { method: "PATCH", body: JSON.stringify({ action: resolve.action }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    setResolve(null); load();
  };
  if (error) return <ErrorBox error={error} />;
  return (
    <div className="space-y-3 max-w-5xl">
      <div className="flex gap-1">
        {[["open", "Відкриті"], ["resolved", "Закриті"], ["all", "Усі"]].map(([k, l]) => (
          <Button key={k} size="sm" variant={status === k ? "default" : "outline"} className="h-7 text-xs" onClick={() => setStatus(k)}>{l}</Button>
        ))}
      </div>
      {!data ? <Spinner /> : (
        <Card className="shadow-none border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b text-xs text-gray-600"><tr><th className="text-left px-4 py-2">Коли</th><th className="text-left px-4 py-2">Звідки</th><th className="text-left px-4 py-2">Проблема</th><th className="text-left px-4 py-2">Що зроблено</th><th /></tr></thead>
            <tbody>
              {!data.actions.length && <tr><td colSpan={5} className="py-8 text-center text-gray-400">Немає записів</td></tr>}
              {data.actions.map((a: any) => (
                <tr key={a.id} className="border-b align-top">
                  <td className="px-4 py-2 whitespace-nowrap text-gray-600">{fmtDateTime(a.created_at)}</td>
                  <td className="px-4 py-2 text-gray-600">{SOURCE_UA[a.source] || a.source}{a.equipment_name ? ` · ${a.equipment_name}` : ""}</td>
                  <td className="px-4 py-2">{a.problem}</td>
                  <td className="px-4 py-2 text-gray-600">{a.action ? <>{a.action}{a.resolved_by_name ? <div className="text-[11px] text-gray-400">{a.resolved_by_name}, {fmtDateTime(a.resolved_at)}</div> : null}</> : "—"}</td>
                  <td className="px-4 py-2 text-right">{a.status === "open" && <Button size="sm" className="h-7 text-xs" onClick={() => setResolve({ id: a.id, problem: a.problem, action: a.action || "" })}>Закрити</Button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <Dialog open={!!resolve} onOpenChange={v => { if (!v) setResolve(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Коригувальна дія</DialogTitle></DialogHeader>
          {resolve && (
            <div className="space-y-2">
              <div className="text-sm text-gray-600">{resolve.problem}</div>
              <Textarea rows={3} value={resolve.action} onChange={e => setResolve({ ...resolve, action: e.target.value })} placeholder="Напр.: продукти перенесено в резервний холодильник, викликано майстра, 2 кг фаршу утилізовано" />
            </div>
          )}
          <DialogFooter><Button onClick={submit} disabled={(resolve?.action || "").trim().length < 3}>Закрити дію</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ═══ Journals (print) ═══════════════════════════════════════════════════════

const DATA_UA: Record<string, string> = {
  verdict: "Рішення", appearance: "Вигляд", taste: "Смак", temperature_c: "t°, °C", notes: "Примітка", commission: "Комісія",
  stage: "Етап", temp_c: "t°, °C", limit: "Межа", action: "Дія", zone: "Зона", chemicals: "Засоби", polar_pct: "Полярні, %",
  symptoms_free: "Без симптомів", no_wounds: "Без порізів", no_sick_contacts: "Без контактів", medbook_valid: "Медкнижка", admitted: "Допущено",
  quantity: "К-сть", unit: "Од.", made_at: "Виготовлено", use_by: "Вжити до", storage: "Зберігання", copies: "Копій",
  supplier: "Постачальник", receipt_no: "Накладна", batch_no: "Партія", expiry_date: "Придатний до", received_temp_c: "t° приймання",
  quality_ok: "Органолептика", problems: "Відхилення", accepted_with_deviation: "Прийнято з відхиленням", reason: "Причина", responsible: "Відповідальний",
  items: "Позиції", total: "Сума",
};
const fmtVal = (k: string, v: any): string => {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "так" : "ні";
  if (k === "verdict") return v === "allowed" ? "допущено" : "не допущено";
  if (k === "stage") return STAGE_UA[v] || v;
  if (k === "made_at" || k === "use_by") return fmtDateTime(v);
  if (Array.isArray(v)) return v.map(x => typeof x === "object" ? Object.values(x).filter(y => y !== null && y !== "").join(" ") : String(x)).join("; ");
  if (typeof v === "object") return Object.values(v).join(" ");
  return String(v);
};

function JournalsTab({ toast }: { toast: any }) {
  const { data: settings } = useLoad<any>(`${H}/settings`);
  const [journal, setJournal] = useState("temperature");
  const [from, setFrom] = useState(() => { const d = new Date(); d.setDate(1); return d.toLocaleDateString("sv-SE"); });
  const [to, setTo] = useState(todayISO());
  const { data, error } = useLoad<any>(`${H}/journal/${journal}?from=${from}&to=${to}`, [journal, from, to]);
  const journals: Record<string, string> = settings?.journals || {};

  const tableHtml = () => {
    if (!data) return "";
    const rows: any[] = data.rows;
    if (journal === "temperature") {
      return `<table><tr><th>Дата</th><th>Обладнання</th><th>Норма</th><th>Ранок</th><th>Вечір</th><th>Мін</th><th>Макс</th><th>Замірів</th><th>Поза нормою</th><th>Спосіб</th><th>Хто</th></tr>
        ${rows.map(r => `<tr class="${r.out_of_range ? "dev" : ""}"><td>${fmtDate(r.day)}</td><td>${esc(r.name)}</td><td>${esc(range(r.min_temp, r.max_temp))}</td><td>${r.t_morning ?? ""}</td><td>${r.t_evening ?? ""}</td><td>${r.t_min ?? ""}</td><td>${r.t_max ?? ""}</td><td>${r.readings}</td><td>${r.out_of_range || ""}</td><td>${r.automatic ? "датчик" : "вручну"}</td><td>${esc(r.recorded_by || "")}</td></tr>`).join("")}</table>`;
    }
    if (journal === "corrective") {
      return `<table><tr><th>Дата</th><th>Звідки</th><th>Проблема</th><th>Коригувальна дія</th><th>Хто, коли</th></tr>
        ${rows.map(r => `<tr><td>${fmtDateTime(r.created_at)}</td><td>${esc(SOURCE_UA[r.source] || r.source)}</td><td>${esc(r.problem)}</td><td>${esc(r.action || "")}</td><td>${esc(r.resolved_by_name || "")} ${r.resolved_at ? fmtDateTime(r.resolved_at) : ""}</td></tr>`).join("")}</table>`;
    }
    return `<table><tr><th>Дата, час</th><th>Запис</th><th>Дані</th><th>Стан</th><th>Хто</th></tr>
      ${rows.map(r => `<tr class="${r.status === "deviation" ? "dev" : ""}"><td>${fmtDateTime(r.recorded_at)}</td><td>${esc(r.title)}</td><td>${esc(Object.entries(r.data || {}).map(([k, v]) => { const s = fmtVal(k, v); return s ? `${DATA_UA[k] || k}: ${s}` : ""; }).filter(Boolean).join("; "))}</td><td>${r.status === "deviation" ? "відхилення" : "норма"}</td><td>${esc(r.recorded_by_name || "")}</td></tr>`).join("")}</table>`;
  };
  const print = () => printHtml(journals[journal] || "Журнал", `<h1>${esc(journals[journal] || "")}</h1><div class="sub">за ${fmtDate(from)} — ${fmtDate(to)} · сформовано автоматично</div>${tableHtml()}
    <p style="margin-top:16px">Відповідальна особа: ${esc(settings?.settings?.responsible_name || "_______________")} &nbsp;&nbsp; Підпис: ___________</p>`);

  return (
    <div className="space-y-3 max-w-6xl">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={journal} onValueChange={setJournal}><SelectTrigger className="w-96 h-8"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(journals).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent></Select>
        <Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="w-40 h-8" />
        <Input type="date" value={to} onChange={e => setTo(e.target.value)} className="w-40 h-8" />
        <Button size="sm" className="gap-1.5 ml-auto" onClick={print} disabled={!data?.rows?.length}><Printer size={14} /> Друк / PDF</Button>
      </div>
      {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : !data.rows.length ? <Card className="shadow-none border"><CardContent className="py-10 text-center text-sm text-gray-400">За період записів немає</CardContent></Card> : (
        <Card className="shadow-none border overflow-auto">
          <div className="p-3 text-xs [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_td]:border [&_th]:px-2 [&_td]:px-2 [&_th]:py-1 [&_td]:py-1 [&_th]:bg-gray-50 [&_th]:text-left [&_.dev]:bg-red-50"
            dangerouslySetInnerHTML={{ __html: tableHtml() }} />
        </Card>
      )}
    </div>
  );
}

// ═══ HACCP plan ═════════════════════════════════════════════════════════════

function PlanTab() {
  const { data, error } = useLoad<any>(`${H}/plan`);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const print = () => printHtml("План HACCP", `<h1>План HACCP (аналіз небезпечних чинників і ККТ)</h1><div class="sub">складено з технологічних карт</div>
    <table><tr><th>Продукт</th><th>Небезпечні чинники</th><th>ККТ і критичні межі</th><th>Моніторинг</th><th>Коригувальна дія</th><th>Зберігання</th></tr>
    ${data.plan.map((p: any) => `<tr><td>${esc(p.name)}${p.is_semi_finished ? " (н/ф)" : ""}</td><td>${esc(p.hazards.join("; "))}</td><td>${esc(p.ccp.join("; ") || "ПДП")}</td><td>${esc(p.monitoring)}</td><td>${esc(p.corrective)}</td><td>${esc([p.storage_temp, p.shelf_life_hours ? `${p.shelf_life_hours} год` : p.storage_days ? `${p.storage_days} діб` : ""].filter(Boolean).join(", "))}</td></tr>`).join("")}</table>`);
  const missing = data.plan.filter((p: any) => p.missing_ccp);
  return (
    <div className="space-y-3 max-w-6xl">
      <div className="flex items-center gap-2">
        <p className="text-xs text-gray-500 flex-1">План будується з техкарт: склад → типові небезпеки, межі ККТ → з полів HACCP техкарти. Доповніть техкарти, і план оновиться сам.</p>
        <Button size="sm" className="gap-1.5" onClick={print}><Printer size={14} /> Друк</Button>
      </div>
      {missing.length > 0 && <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">Схоже, потрібна ККТ (термообробка / охолодження), але межі не задано: {missing.map((p: any) => p.name).join(", ")}. Заповніть розділ HACCP у техкарті.</div>}
      <Card className="shadow-none border overflow-auto">
        <table className="w-full text-xs">
          <thead className="bg-gray-50 border-b text-gray-600"><tr><th className="text-left px-3 py-2">Продукт</th><th className="text-left px-3 py-2">Небезпечні чинники</th><th className="text-left px-3 py-2">ККТ</th><th className="text-left px-3 py-2">Моніторинг</th><th className="text-left px-3 py-2">Коригувальна дія</th></tr></thead>
          <tbody>
            {!data.plan.length && <tr><td colSpan={5} className="py-8 text-center text-gray-400">Немає техкарт</td></tr>}
            {data.plan.map((p: any) => (
              <tr key={p.id} className={`border-b align-top ${p.missing_ccp ? "bg-amber-50" : ""}`}>
                <td className="px-3 py-2 font-medium">{p.name}{p.is_semi_finished && <span className="text-gray-400"> (н/ф)</span>}</td>
                <td className="px-3 py-2">{p.hazards.map((h: string) => <div key={h}>{h}</div>)}</td>
                <td className="px-3 py-2">{p.ccp.length ? p.ccp.map((c: string) => <div key={c}>{c}</div>) : <span className="text-gray-400">ПДП</span>}</td>
                <td className="px-3 py-2 text-gray-600">{p.monitoring}</td>
                <td className="px-3 py-2 text-gray-600">{p.corrective}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ═══ Settings ═══════════════════════════════════════════════════════════════

function SettingsTab({ toast }: { toast: any }) {
  const { data, error } = useLoad<any>(`${H}/settings`);
  const [s, setS] = useState<any>(null);
  useEffect(() => { if (data) setS(data.settings); }, [data]);
  const save = async () => {
    const r = await kFetch(`${H}/settings`, { method: "PUT", body: JSON.stringify({ ...s, digest_hour: Number(s.digest_hour), fryer_polar_limit: Number(s.fryer_polar_limit), hot_holding_min: Number(s.hot_holding_min) }) });
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    toast({ title: "Збережено" });
  };
  if (error) return <ErrorBox error={error} />;
  if (!s) return <Spinner />;
  return (
    <Card className="shadow-none border max-w-lg">
      <CardContent className="p-4 space-y-3">
        <div><Label>Відповідальний за HACCP</Label><Input value={s.responsible_name} onChange={e => setS({ ...s, responsible_name: e.target.value })} placeholder="Шеф-кухар Іваненко О." /></div>
        <div className="flex items-center gap-2"><Switch checked={s.telegram_alerts} onCheckedChange={v => setS({ ...s, telegram_alerts: v })} /><span className="text-sm">Сповіщення в Telegram (температура, прострочені завдання, ранковий підсумок)</span></div>
        <div className="grid grid-cols-3 gap-3">
          <div><Label className="text-xs">Ранковий підсумок, год</Label><Input type="number" min="0" max="23" value={s.digest_hour} onChange={e => setS({ ...s, digest_hour: e.target.value })} /></div>
          <div><Label className="text-xs">Ліміт полярних сполук, %</Label><Input type="number" value={s.fryer_polar_limit} onChange={e => setS({ ...s, fryer_polar_limit: e.target.value })} /></div>
          <div><Label className="text-xs">Гаряче утримання від, °C</Label><Input type="number" value={s.hot_holding_min} onChange={e => setS({ ...s, hot_holding_min: e.target.value })} /></div>
        </div>
        <p className="text-[11px] text-gray-500">Telegram бере чат із налаштувань сповіщень закладу.</p>
        <Button onClick={save} className="bg-emerald-600 hover:bg-emerald-700 text-white">Зберегти</Button>
      </CardContent>
    </Card>
  );
}
