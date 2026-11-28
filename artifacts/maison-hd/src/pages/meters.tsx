/**
 * Показники лічильників: вода, електрика, газ, тепло — загальні (ввід) та
 * по точках (SPA, готель, будинки, ресторан…). Внесення з телефона з фото,
 * звіт за місяць зі споживанням по точках і небалансом
 * «загальний − сума точок».
 */
import { useMemo, useState } from "react";
import { AppLayout } from "@/components/layout/app-layout";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { useGetMe } from "@workspace/api-client-react";
import { Gauge, Camera, Download, Plus, AlertTriangle, Droplets, Zap, Flame, Thermometer } from "lucide-react";

const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
const API_ROOT = BASE.replace("/maison-hd", "");
const tok = () => localStorage.getItem("hms_token") || "";
const apiFetch = async (path: string, opts: RequestInit = {}) => {
  const r = await fetch(API_ROOT + path, {
    ...opts,
    headers: { Authorization: `Bearer ${tok()}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
};

const RESOURCE: Record<string, { label: string; icon: any; color: string }> = {
  water: { label: "Холодна вода", icon: Droplets, color: "text-sky-600" },
  hot_water: { label: "Гаряча вода", icon: Droplets, color: "text-rose-500" },
  electricity: { label: "Електроенергія", icon: Zap, color: "text-amber-500" },
  gas: { label: "Газ", icon: Flame, color: "text-orange-600" },
  heat: { label: "Тепло", icon: Thermometer, color: "text-red-600" },
};
const POINT: Record<string, string> = {
  total: "Загальний (ввід)", hotel: "Готель", spa: "SPA", houses: "Будинки", restaurant: "Ресторан",
  pool: "Басейн", laundry: "Пральня", kitchen: "Кухня", other: "Інше",
};
const SETUP_ROLES = ["super_admin", "owner", "manager", "technician"];
const today = () => new Date().toISOString().slice(0, 10);
const num = (v: any, d = 3) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("uk-UA", { maximumFractionDigits: d }));

async function uploadPhoto(file: File): Promise<string> {
  const r = await fetch(`${API_ROOT}/api/storage/uploads/request-url`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name, size: file.size, contentType: file.type }),
  });
  if (!r.ok) throw new Error("Не вдалося підготувати завантаження фото");
  const { uploadURL, objectPath } = await r.json();
  const up = await fetch(uploadURL, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
  if (!up.ok) throw new Error("Не вдалося завантажити фото");
  return `${API_ROOT}/api/storage${objectPath}`;
}

function ReadingRow({ m, onSaved }: { m: any; onSaved: () => void }) {
  const { toast } = useToast();
  const [value, setValue] = useState("");
  const [date, setDate] = useState(today());
  const [isReset, setIsReset] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const R = RESOURCE[m.resource] ?? RESOURCE.water;
  const delta = value !== "" && m.last_value != null && !isReset ? (Number(value) - Number(m.last_value)) * Number(m.multiplier || 1) : null;

  async function save() {
    setBusy(true);
    try {
      const r = await apiFetch(`/api/meters/${m.id}/readings`, {
        method: "POST",
        body: JSON.stringify({ value: Number(value.replace(",", ".")), readingDate: date, isReset, photoUrl: photo }),
      });
      toast({ title: "Показник збережено", description: r.reading.consumption != null ? `Спожито ${num(r.reading.consumption)} ${m.unit}` : undefined });
      setValue(""); setPhoto(null); setIsReset(false);
      onSaved();
    } catch (e: any) {
      toast({ title: e.message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`bg-white rounded-xl border p-3 ${m.is_due ? "border-amber-300" : ""}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-sm flex items-center gap-1.5">
            <R.icon className={`w-4 h-4 ${R.color}`} />{m.name}
          </div>
          <div className="text-xs text-gray-500">
            {POINT[m.point] ?? m.point}{m.parent_name ? ` · від «${m.parent_name}»` : ""}{m.serial_number ? ` · № ${m.serial_number}` : ""}
          </div>
        </div>
        <div className="text-right text-xs text-gray-500 shrink-0">
          <div>Останній: <b className="text-gray-800">{num(m.last_value)}</b> {m.unit}</div>
          <div>{m.last_reading_date ?? "ще не вносили"}</div>
          {m.is_due && <div className="text-amber-600 font-medium">Потрібно внести</div>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 mt-2">
        <Input inputMode="decimal" className="w-32" placeholder="Показник" value={value} onChange={(e) => setValue(e.target.value)} />
        <Input type="date" className="w-40" value={date} max={today()} onChange={(e) => setDate(e.target.value)} />
        <label className="text-xs text-gray-600 flex items-center gap-1 cursor-pointer">
          <input type="checkbox" checked={isReset} onChange={(e) => setIsReset(e.target.checked)} /> Новий лічильник / скидання
        </label>
        <label className={`text-xs flex items-center gap-1 cursor-pointer ${photo ? "text-green-600" : "text-gray-600"}`}>
          <Camera className="w-4 h-4" />{photo ? "Фото додано" : "Фото"}
          <input type="file" accept="image/*" capture="environment" className="hidden" onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            try { setPhoto(await uploadPhoto(f)); } catch (err: any) { toast({ title: err.message, variant: "destructive" }); }
          }} />
        </label>
        <Button size="sm" disabled={busy || value === "" || Number.isNaN(Number(value.replace(",", ".")))} onClick={save}>Зберегти</Button>
        {delta != null && Number.isFinite(delta) && (
          <span className={`text-xs ${delta < 0 ? "text-red-600" : "text-gray-500"}`}>
            {delta < 0 ? "Менше за попередній!" : `≈ ${num(delta)} ${m.unit}`}
          </span>
        )}
      </div>
    </div>
  );
}

function MonthReport() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const q = useQuery({ queryKey: ["meters-summary", month], queryFn: () => apiFetch(`/api/meters/summary?month=${month}`) });
  const s = q.data;
  async function downloadCsv() {
    const r = await fetch(`${API_ROOT}/api/meters/export.csv?month=${month}`, { headers: { Authorization: `Bearer ${tok()}` } });
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `meters-${month}.csv`;
    a.click();
  }
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Input type="month" className="w-44" value={month} onChange={(e) => setMonth(e.target.value)} />
        <Button variant="outline" size="sm" onClick={downloadCsv}><Download className="w-4 h-4 mr-1" />CSV</Button>
      </div>
      <p className="text-xs text-gray-500">Споживання рахується між сусідніми показниками і зараховується до місяця, в якому внесено пізніший показник. Вносьте показники в останній день місяця.</p>
      {s && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {Object.entries(s.byResource as Record<string, any>).map(([k, v]) => {
              const R = RESOURCE[k] ?? RESOURCE.water;
              return (
                <div key={k} className="bg-white rounded-xl border p-3">
                  <div className="text-xs text-gray-500 flex items-center gap-1"><R.icon className={`w-3.5 h-3.5 ${R.color}`} />{R.label}</div>
                  <div className="text-xl font-bold">{num(v.consumption)} <span className="text-sm font-normal text-gray-500">{v.unit}</span></div>
                  {v.cost > 0 && <div className="text-xs text-gray-500">≈ {num(v.cost, 2)} грн</div>}
                </div>
              );
            })}
          </div>
          {s.balances.map((b: any) => (
            <div key={b.meterId} className="bg-white rounded-xl border p-3">
              <div className="font-semibold text-sm mb-2">{b.name}: загальний vs точки</div>
              <table className="w-full text-sm">
                <tbody>
                  <tr className="border-b"><td className="py-1">Загальний лічильник</td><td className="text-right font-medium">{num(b.total)} {b.unit}</td></tr>
                  {b.points.map((p: any) => (
                    <tr key={p.meterId} className="border-b text-gray-700"><td className="py-1 pl-3">{p.name} <span className="text-xs text-gray-400">({POINT[p.point] ?? p.point})</span></td><td className="text-right">{num(p.consumption)}</td></tr>
                  ))}
                  <tr className="border-b"><td className="py-1">Сума точок</td><td className="text-right">{num(b.sumOfPoints)}</td></tr>
                  <tr className={Math.abs(b.imbalancePct ?? 0) > 5 ? "text-red-600 font-semibold" : "font-semibold"}>
                    <td className="py-1 flex items-center gap-1">{Math.abs(b.imbalancePct ?? 0) > 5 && <AlertTriangle className="w-4 h-4" />}Небаланс (втрати / без обліку)</td>
                    <td className="text-right">{num(b.imbalance)} {b.unit}{b.imbalancePct != null ? ` · ${b.imbalancePct}%` : ""}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          ))}
          <div className="bg-white rounded-xl border overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs text-gray-500 border-b"><tr><th className="text-left p-2">Лічильник</th><th className="text-left p-2">Точка</th><th className="text-right p-2">Спожито</th><th className="text-right p-2">Вартість</th></tr></thead>
              <tbody>
                {s.meters.map((m: any) => (
                  <tr key={m.id} className="border-b">
                    <td className="p-2">{m.name}</td><td className="p-2 text-gray-500">{POINT[m.point] ?? m.point}</td>
                    <td className="p-2 text-right">{num(m.consumption)} {m.unit}{m.readings === 0 ? <span className="text-xs text-amber-600"> · немає показників</span> : null}</td>
                    <td className="p-2 text-right">{m.cost != null ? `${num(m.cost, 2)} грн` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function MeterSetup({ meters, onSaved }: { meters: any[]; onSaved: () => void }) {
  const { toast } = useToast();
  const [f, setF] = useState({ name: "", resource: "water", point: "hotel", parentMeterId: "", serialNumber: "", multiplier: "1", tariff: "", readingIntervalDays: "30" });
  const parents = meters.filter((m) => m.resource === f.resource && !m.parent_meter_id);
  const create = useMutation({
    mutationFn: () => apiFetch("/api/meters", {
      method: "POST",
      body: JSON.stringify({
        ...f, parentMeterId: f.parentMeterId ? Number(f.parentMeterId) : null,
        multiplier: Number(f.multiplier || 1), tariff: f.tariff === "" ? null : Number(f.tariff.replace(",", ".")),
        readingIntervalDays: Number(f.readingIntervalDays || 30),
      }),
    }),
    onSuccess: () => { toast({ title: "Лічильник додано" }); setF((x) => ({ ...x, name: "", serialNumber: "" })); onSaved(); },
    onError: (e: any) => toast({ title: e.message, variant: "destructive" }),
  });
  const sel = "border rounded-lg px-3 py-2 text-sm w-full";
  return (
    <div className="bg-white rounded-xl border p-4 space-y-3">
      <div className="font-semibold text-sm flex items-center gap-1"><Plus className="w-4 h-4" />Новий лічильник</div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <Input placeholder="Назва, напр. «Вода — SPA»" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <select className={sel} value={f.resource} onChange={(e) => setF({ ...f, resource: e.target.value, parentMeterId: "" })}>
          {Object.entries(RESOURCE).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <select className={sel} value={f.point} onChange={(e) => setF({ ...f, point: e.target.value })}>
          {Object.entries(POINT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select className={sel} value={f.parentMeterId} onChange={(e) => setF({ ...f, parentMeterId: e.target.value })} disabled={f.point === "total"}>
          <option value="">Без загального лічильника</option>
          {parents.map((p) => <option key={p.id} value={p.id}>Входить у: {p.name}</option>)}
        </select>
        <Input placeholder="Серійний №" value={f.serialNumber} onChange={(e) => setF({ ...f, serialNumber: e.target.value })} />
        <Input placeholder="Тариф, грн за одиницю" inputMode="decimal" value={f.tariff} onChange={(e) => setF({ ...f, tariff: e.target.value })} />
        <div>
          <label className="text-xs text-gray-500">Коефіцієнт трансформації</label>
          <Input inputMode="decimal" value={f.multiplier} onChange={(e) => setF({ ...f, multiplier: e.target.value })} />
        </div>
        <div>
          <label className="text-xs text-gray-500">Нагадувати кожні, днів</label>
          <Input type="number" min={1} max={366} value={f.readingIntervalDays} onChange={(e) => setF({ ...f, readingIntervalDays: e.target.value })} />
        </div>
      </div>
      <Button size="sm" disabled={!f.name.trim() || create.isPending} onClick={() => create.mutate()}>Додати</Button>
    </div>
  );
}

export default function MetersPage() {
  const qc = useQueryClient();
  const { data: me } = useGetMe();
  const canSetup = SETUP_ROLES.includes(String((me as any)?.role ?? ""));
  const [tab, setTab] = useState<"enter" | "report" | "setup">("enter");
  const metersQ = useQuery({ queryKey: ["meters"], queryFn: () => apiFetch("/api/meters") });
  const meters: any[] = metersQ.data?.meters ?? [];
  const grouped = useMemo(() => {
    const g: Record<string, any[]> = {};
    for (const m of meters) (g[m.resource] ??= []).push(m);
    return g;
  }, [meters]);
  const dueCount = meters.filter((m) => m.is_due).length;
  const refresh = () => { qc.invalidateQueries({ queryKey: ["meters"] }); qc.invalidateQueries({ queryKey: ["meters-summary"] }); };
  const tabBtn = (k: typeof tab, label: string) => (
    <button onClick={() => setTab(k)} className={`px-3 py-1.5 rounded-full text-sm ${tab === k ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-700"}`}>{label}</button>
  );

  return (
    <AppLayout>
      <div className="max-w-4xl mx-auto p-4 space-y-4">
        <div className="flex items-center gap-2">
          <Gauge className="w-6 h-6 text-blue-600" />
          <h1 className="text-xl font-bold">Показники лічильників</h1>
          {dueCount > 0 && <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">Потрібно внести: {dueCount}</span>}
        </div>
        <div className="flex gap-2 flex-wrap">
          {tabBtn("enter", "Внести показники")}
          {tabBtn("report", "Звіт за місяць")}
          {canSetup && tabBtn("setup", "Лічильники")}
        </div>

        {tab === "enter" && (
          <div className="space-y-4">
            {!meters.length && !metersQ.isLoading && (
              <div className="text-center text-gray-500 py-10">
                Лічильників ще немає. {canSetup ? "Додайте їх на вкладці «Лічильники»." : "Попросіть керівника або техніка додати їх."}
              </div>
            )}
            {Object.entries(grouped).map(([res, list]) => (
              <div key={res} className="space-y-2">
                <div className="text-sm font-semibold text-gray-700">{RESOURCE[res]?.label ?? res}</div>
                {list.map((m) => <ReadingRow key={m.id} m={m} onSaved={refresh} />)}
              </div>
            ))}
          </div>
        )}
        {tab === "report" && <MonthReport />}
        {tab === "setup" && canSetup && (
          <div className="space-y-3">
            <MeterSetup meters={meters} onSaved={refresh} />
            <div className="bg-white rounded-xl border divide-y">
              {meters.map((m) => (
                <div key={m.id} className="p-3 text-sm flex justify-between gap-2">
                  <span>{m.parent_meter_id ? "↳ " : ""}{m.name} <span className="text-xs text-gray-400">{RESOURCE[m.resource]?.label} · {POINT[m.point] ?? m.point}</span></span>
                  <span className="text-xs text-gray-500">{m.tariff != null ? `${m.tariff} грн/${m.unit}` : ""} {Number(m.multiplier) !== 1 ? `×${m.multiplier}` : ""}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}
