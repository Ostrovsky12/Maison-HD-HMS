import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CheckCircle2, Circle, Loader2, Wine, AlertTriangle, X } from "lucide-react";
import { StampScanner } from "./stamp-scanner";
import { exciseFetch, formatUktzed, type ExciseNeed, type OrderExcise } from "./excise-api";

/** Read-only check: does this order still need stamps or УКТЗЕД? */
export async function fetchOrderExcise(orderId: number): Promise<OrderExcise | null> {
  const r = await exciseFetch<OrderExcise>(`/orders/${orderId}`);
  return r.ok ? r.data : null;
}

type Target = { kind: "bottle"; ingredientId: number; label: string } | { kind: "unit"; orderItemId: number; label: string };

function targetsOf(excise: OrderExcise | null): Target[] {
  if (!excise) return [];
  const out: Target[] = [];
  for (const line of excise.lines) {
    for (const need of line.missing) {
      if (need.type === "open_bottle" && !out.some(t => t.kind === "bottle" && t.ingredientId === need.ingredientId)) {
        out.push({ kind: "bottle", ingredientId: need.ingredientId, label: `Відкрити пляшку «${need.ingredientName}»` });
      }
      if (need.type === "unit_stamps") {
        out.push({ kind: "unit", orderItemId: line.orderItemId, label: `«${line.name}»: марка ${need.scanned + 1} з ${need.required}` });
      }
    }
  }
  return out;
}

/**
 * Before payment: scan the stamp of each newly opened bottle (portions and
 * cocktails), and one stamp per bottle sold whole. Bottles opened earlier are
 * picked up automatically, so usually there is nothing to scan.
 */
export function ExciseCheckDialog({ orderId, initial, onReady, onClose, dark }: {
  orderId: number;
  initial?: OrderExcise | null;
  onReady: (excise: OrderExcise) => void;
  onClose: () => void;
  dark?: boolean;
}) {
  const [excise, setExcise] = useState<OrderExcise | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [targetKey, setTargetKey] = useState<string | null>(null);
  const [choose, setChoose] = useState<{ raw: string; options: { ingredientId: number; name: string }[] } | null>(null);

  const reload = useCallback(async () => {
    const data = await fetchOrderExcise(orderId);
    if (data) setExcise(data);
  }, [orderId]);
  useEffect(() => { if (!initial) reload(); }, [initial, reload]);

  const targets = targetsOf(excise);
  const keyOf = (t: Target) => t.kind === "bottle" ? `b${t.ingredientId}` : `u${t.orderItemId}`;
  const target = targets.find(t => keyOf(t) === targetKey) ?? targets[0];
  const missingUktzed = (excise?.missing || []).filter((m): m is Extract<ExciseNeed, { type: "uktzed" }> => m.type === "uktzed");
  const warnMode = excise?.mode === "warn";

  const scan = async (raw: string, ingredientOverride?: number) => {
    setBusy(true); setMessage(null);
    try {
      const body: any = { raw };
      if (ingredientOverride) body.ingredient_id = ingredientOverride;
      else if (target?.kind === "bottle") body.ingredient_id = target.ingredientId;
      else if (target?.kind === "unit") body.order_item_id = target.orderItemId;
      const r = await exciseFetch<any>(`/orders/${orderId}/scan`, { method: "POST", body: JSON.stringify(body) });
      if (r.status === 422 && r.data?.needIngredient && r.data.options?.length) {
        setChoose({ raw, options: r.data.options });
        return;
      }
      if (!r.ok) { setMessage({ ok: false, text: r.data?.error || "Не вдалося додати марку" }); return; }
      setChoose(null);
      setExcise(r.data);
      setTargetKey(null);
      setMessage({ ok: true, text: r.data.message || "Марку додано" });
    } finally { setBusy(false); }
  };

  const release = async (stampId: number) => {
    const r = await exciseFetch<OrderExcise>(`/orders/${orderId}/stamps/${stampId}`, { method: "DELETE" });
    if (r.ok) setExcise({ ...r.data, mode: excise?.mode });
  };

  const text = dark ? "text-white" : "text-gray-900";
  const muted = dark ? "text-white/50" : "text-gray-500";
  const card = dark ? "bg-white/5 border-white/10" : "bg-gray-50 border-gray-200";

  return (
    <Dialog open onOpenChange={o => !o && onClose()}>
      <DialogContent className={`max-w-lg max-h-[92vh] overflow-y-auto ${dark ? "bg-[#1e2235] border-white/10 text-white" : ""}`}>
        <DialogHeader>
          <DialogTitle className={`flex items-center gap-2 ${text}`}>
            <Wine className="w-4 h-4 text-amber-500" /> Акцизні марки для чека
          </DialogTitle>
        </DialogHeader>
        {!excise ? (
          <div className="py-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin" /></div>
        ) : (
          <div className="space-y-3">
            <p className={`text-xs ${muted}`}>
              Порції й коктейлі беруть марку відкритої пляшки автоматично. Сканувати треба лише нову пляшку при відкритті та кожну пляшку, що продається цілою.
            </p>
            <div className="space-y-1.5">
              {excise.lines.map(line => {
                const done = line.missing.length === 0;
                return (
                  <div key={line.orderItemId} className={`rounded-xl border px-3 py-2 ${done ? (dark ? "border-emerald-400/30 bg-emerald-500/10" : "border-emerald-200 bg-emerald-50") : card}`}>
                    <div className="flex items-center gap-2">
                      {done ? <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" /> : <Circle className="w-4 h-4 text-amber-500 shrink-0" />}
                      <span className={`text-sm font-medium flex-1 truncate ${text}`}>{line.name} × {line.quantity}</span>
                      <span className={`text-[11px] font-mono ${line.uktzed ? muted : "text-red-500"}`}>
                        {line.uktzed ? `УКТЗЕД ${formatUktzed(line.uktzed)}` : "без УКТЗЕД"}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1 pl-6">
                      {line.mode === "pour" && line.labels.map(label => (
                        <span key={label} className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${dark ? "bg-white/10 text-white/70" : "bg-white text-gray-600 border"}`}>🍾 {label}</span>
                      ))}
                      {line.mode === "unit" && line.unitStampIds.map((id, i) => (
                        <span key={id} className={`text-[10px] font-mono px-1.5 py-0.5 rounded inline-flex items-center gap-1 ${dark ? "bg-white/10 text-white/70" : "bg-white text-gray-600 border"}`}>
                          {line.labels[i]}
                          <button onClick={() => release(id)} title="Прибрати марку"><X className="w-3 h-3" /></button>
                        </span>
                      ))}
                      {line.missing.map((need, i) => (
                        <span key={i} className="text-[11px] text-amber-600">
                          {need.type === "open_bottle" && `Відкрийте нову пляшку «${need.ingredientName}» — відскануйте її марку`}
                          {need.type === "unit_stamps" && `Відскануйте марку кожної пляшки: ${need.scanned} з ${need.required}`}
                          {need.type === "uktzed" && "Додайте код УКТЗЕД у картці позиції меню"}
                          {need.type === "tech_card" && "У техкарті немає інгредієнта, позначеного як алкоголь. Позначте його на складі (з УКТЗЕД)"}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {targets.length > 0 && (
              <div className={`rounded-xl border p-3 space-y-2 ${dark ? "border-amber-400/30 bg-amber-500/10" : "border-amber-200 bg-amber-50"}`}>
                {targets.length > 1 && (
                  <div className="flex flex-wrap gap-1">
                    {targets.map(t => (
                      <button key={keyOf(t)} onClick={() => setTargetKey(keyOf(t))}
                        className={`text-[11px] px-2 py-1 rounded-full border ${keyOf(t) === (target && keyOf(target))
                          ? "bg-amber-500 border-amber-500 text-white" : dark ? "border-white/20 text-white/70" : "border-amber-300 text-amber-800 bg-white"}`}>
                        {t.label}
                      </button>
                    ))}
                  </div>
                )}
                <p className={`text-xs font-medium ${dark ? "text-amber-200" : "text-amber-800"}`}>Зараз: {target?.label}</p>
                <StampScanner onScan={raw => scan(raw)} busy={busy} dark={dark} />
              </div>
            )}

            {choose && (
              <div className={`rounded-xl border p-3 ${card}`}>
                <p className={`text-xs mb-2 ${text}`}>Яку пляшку відкриваєте?</p>
                <div className="flex flex-wrap gap-1.5">
                  {choose.options.map(o => (
                    <button key={o.ingredientId} onClick={() => scan(choose.raw, o.ingredientId)}
                      className="text-xs px-2.5 py-1.5 rounded-lg bg-violet-600 text-white">{o.name}</button>
                  ))}
                </div>
              </div>
            )}

            {message && (
              <p className={`text-xs ${message.ok ? "text-emerald-600" : "text-red-500"}`}>{message.ok ? "✓ " : ""}{message.text}</p>
            )}
            {missingUktzed.length > 0 && (
              <p className="text-xs text-red-500 flex gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0" />
                Без коду УКТЗЕД: {missingUktzed.map(m => `«${m.name}»`).join(", ")}. Додайте код у меню (або в інгредієнті техкарти).
              </p>
            )}

            <div className="flex gap-2 pt-1">
              <button onClick={onClose} className={`flex-1 h-10 rounded-xl border text-sm ${dark ? "border-white/15 text-white/70" : "border-gray-300 text-gray-700"}`}>Назад</button>
              <button
                disabled={!excise.complete && !warnMode}
                onClick={() => onReady(excise)}
                className="flex-[2] h-10 rounded-xl text-sm font-semibold bg-emerald-600 text-white disabled:opacity-40"
              >
                {excise.complete ? "Готово — до оплати" : warnMode ? "Продовжити без усіх марок" : `Залишилось: ${excise.missing.length}`}
              </button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
