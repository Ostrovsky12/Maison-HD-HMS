import { useCallback, useEffect, useState } from "react";
import { Loader2, Wine, CheckCircle2 } from "lucide-react";
import { StampScanner } from "./stamp-scanner";
import { exciseFetch, formatUktzed, loadExciseMode, saveExciseMode } from "./excise-api";
import { Switch } from "@/components/ui/switch";

/**
 * Bar screen: scan a stamp when a bottle is opened; mark it empty when it's
 * finished. Portions and cocktails then take this bottle's stamp into the
 * receipt automatically.
 */
export function OpenBottlesPanel({ toast }: { toast: (t: { title: string; description?: string; variant?: "destructive" }) => void }) {
  const [stamps, setStamps] = useState<any[]>([]);
  const [ingredients, setIngredients] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [mode, setMode] = useState<"strict" | "warn">("strict");
  useEffect(() => { loadExciseMode().then(setMode); }, []);
  const toggleMode = async (strict: boolean) => {
    const next = strict ? "strict" : "warn";
    if (await saveExciseMode(next)) { setMode(next); toast({ title: strict ? "Оплата без марок блокується" : "Каса лише попереджає про марки" }); }
    else toast({ title: "Не вдалося зберегти налаштування", variant: "destructive" });
  };

  const load = useCallback(async () => {
    setLoading(true);
    const [s, i] = await Promise.all([exciseFetch("/stamps?status=open"), exciseFetch("/ingredients")]);
    setStamps(s.ok ? s.data.stamps || [] : []);
    setIngredients(i.ok ? i.data.ingredients || [] : []);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  const open = async (raw: string, ingredientId?: number) => {
    setBusy(true);
    try {
      const r = await exciseFetch<any>("/stamps/open", { method: "POST", body: JSON.stringify({ raw, ingredient_id: ingredientId }) });
      if (r.status === 422 && r.data?.needIngredient) { setPending(raw); return; }
      if (!r.ok) { toast({ title: r.data?.error || "Не вдалося відкрити пляшку", variant: "destructive" }); return; }
      setPending(null);
      toast({ title: r.data.already ? "Пляшка вже відкрита" : "Пляшку відкрито", description: r.data.stamp?.label });
      load();
    } finally { setBusy(false); }
  };

  const finish = async (id: number) => {
    const r = await exciseFetch(`/stamps/${id}/finish`, { method: "POST" });
    if (!r.ok) { toast({ title: (r.data as any)?.error || "Помилка", variant: "destructive" }); return; }
    toast({ title: "Пляшку закінчено" });
    load();
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-2">
        <p className="text-sm font-semibold text-amber-900 flex items-center gap-2"><Wine className="w-4 h-4" /> Відкрити нову пляшку</p>
        <p className="text-xs text-amber-800">
          Відскануйте марку один раз при відкритті. Усі порції й коктейлі з цієї пляшки отримають її марку в чеку автоматично (ДПС: марка вноситься при першому відкритті пляшки).
        </p>
        <StampScanner onScan={raw => open(raw)} busy={busy} />
        {pending && (
          <div className="pt-1">
            <p className="text-xs text-gray-700 mb-1.5">Марки {pending} немає в приходах. Яку пляшку відкриваєте?</p>
            <div className="flex flex-wrap gap-1.5">
              {ingredients.map(ing => (
                <button key={ing.id} onClick={() => open(pending, ing.id)} className="text-xs px-2.5 py-1.5 rounded-lg bg-white border hover:border-violet-400">
                  {ing.name}
                </button>
              ))}
              {!ingredients.length && <span className="text-xs text-red-600">Немає акцизних інгредієнтів. Позначте алкоголь в інгредієнтах і вкажіть УКТЗЕД.</span>}
            </div>
          </div>
        )}
      </div>

      <div className="rounded-xl border bg-white p-3 flex items-start gap-3">
        <Switch checked={mode === "strict"} onCheckedChange={toggleMode} />
        <div>
          <p className="text-sm font-medium text-gray-800">Не проводити оплату алкоголю без УКТЗЕД і марки</p>
          <p className="text-xs text-gray-500">Рекомендовано. Вимкніть лише на час, поки заповнюєте коди в меню й на складі: каса попереджатиме, але дозволить оплату.</p>
        </div>
      </div>

      <div>
        <p className="text-sm font-semibold text-gray-800 mb-2">Відкриті пляшки</p>
        {loading ? <Loader2 className="w-5 h-5 animate-spin text-gray-400" /> : stamps.length === 0 ? (
          <p className="text-sm text-gray-400">Немає відкритих пляшок</p>
        ) : (
          <div className="grid sm:grid-cols-2 gap-2">
            {stamps.map(s => (
              <div key={s.id} className="rounded-xl border p-3 flex items-center gap-3 bg-white">
                <span className="text-2xl">🍾</span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{s.ingredient_name || s.item_name || "—"}</p>
                  <p className="text-[11px] font-mono text-gray-500">{s.label}{s.ingredient_uktzed ? ` · УКТЗЕД ${formatUktzed(s.ingredient_uktzed)}` : ""}</p>
                  <p className="text-[10px] text-gray-400">відкрито {s.opened_at ? new Date(s.opened_at).toLocaleString("uk-UA") : ""}</p>
                </div>
                <button onClick={() => finish(s.id)} className="text-xs px-2.5 py-1.5 rounded-lg border text-gray-600 hover:bg-gray-50 inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Закінчилась
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
