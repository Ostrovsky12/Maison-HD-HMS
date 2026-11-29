import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Sparkles, Loader2, Check, History, BookOpen } from "lucide-react";
import { exciseFetch, formatUktzed, isValidUktzed, type UktzedSuggestion } from "./excise-api";

/**
 * УКТЗЕД input with a helper: suggestions by product name (codes this venue
 * already uses first, then the built-in dictionary of alcohol/tobacco codes).
 */
export function UktzedField({
  value, onChange, name, volumeL, required, inherited, compact, autoSuggest = true,
}: {
  value?: string | null;
  onChange: (code: string) => void;
  /** Product name the helper searches by. */
  name?: string;
  volumeL?: number | null;
  required?: boolean;
  /** Code inherited from the tech card, shown when the field is empty. */
  inherited?: string | null;
  compact?: boolean;
  autoSuggest?: boolean;
}) {
  const [suggestions, setSuggestions] = useState<UktzedSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = String(value || "");
  const invalid = current.trim() !== "" && !isValidUktzed(current);
  const missing = required && !current.trim() && !inherited;

  const load = async (q: string) => {
    if (!q || q.trim().length < 2) { setSuggestions([]); return; }
    setLoading(true);
    try {
      const params = new URLSearchParams({ q });
      if (volumeL) params.set("volume", String(volumeL));
      const r = await exciseFetch<{ suggestions: UktzedSuggestion[] }>(`/uktzed/suggest?${params}`);
      setSuggestions(r.ok ? r.data.suggestions || [] : []);
    } finally { setLoading(false); }
  };

  // Suggest as soon as the name is typed and the code is still empty.
  useEffect(() => {
    if (!autoSuggest || current.trim()) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { load(name || "").then(() => setOpen(true)); }, 450);
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, volumeL]);

  const pick = (s: UktzedSuggestion) => { onChange(s.code); setOpen(false); };

  return (
    <div className="relative">
      <div className="flex gap-1.5">
        <Input
          value={current}
          onChange={e => onChange(e.target.value)}
          onFocus={() => suggestions.length && setOpen(true)}
          placeholder={inherited ? `${formatUktzed(inherited)} (з техкарти)` : "напр. 2208 60"}
          inputMode="numeric"
          className={`${compact ? "h-7 text-xs" : ""} font-mono ${invalid || missing ? "border-red-400 focus-visible:ring-red-400" : ""}`}
        />
        <button
          type="button"
          onClick={() => { load(name || current).then(() => setOpen(true)); }}
          className={`shrink-0 inline-flex items-center gap-1 rounded-md border px-2 ${compact ? "h-7 text-[11px]" : "h-9 text-xs"} text-violet-700 border-violet-200 bg-violet-50 hover:bg-violet-100`}
          title="Підібрати код за назвою"
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          {!compact && "Підібрати"}
        </button>
      </div>
      {invalid && <p className="text-[11px] text-red-600 mt-1">Код УКТЗЕД — 4, 6, 8 або 10 цифр</p>}
      {missing && !invalid && <p className="text-[11px] text-red-600 mt-1">Обов'язково для алкоголю й тютюну — потрапляє у фіскальний чек</p>}
      {!current && inherited && <p className="text-[11px] text-emerald-700 mt-1">У чек піде {formatUktzed(inherited)} — код основного алкогольного інгредієнта техкарти</p>}
      {open && suggestions.length > 0 && (
        <div className="absolute z-50 mt-1 w-full min-w-[260px] rounded-lg border bg-white shadow-lg overflow-hidden">
          {suggestions.map(s => (
            <button
              key={s.code}
              type="button"
              onClick={() => pick(s)}
              className="w-full text-left px-3 py-2 hover:bg-violet-50 flex items-start gap-2 border-b last:border-b-0"
            >
              {s.source === "history"
                ? <History className="w-3.5 h-3.5 mt-0.5 text-emerald-600 shrink-0" />
                : <BookOpen className="w-3.5 h-3.5 mt-0.5 text-violet-500 shrink-0" />}
              <span className="flex-1 min-w-0">
                <span className="font-mono text-sm text-gray-900">{formatUktzed(s.code)}</span>
                <span className="block text-xs text-gray-600 truncate">{s.title}</span>
                <span className="block text-[10px] text-gray-400">{s.hint}</span>
              </span>
              {current.replace(/\D/g, "") === s.code && <Check className="w-4 h-4 text-violet-600" />}
            </button>
          ))}
          <div className="px-3 py-1.5 bg-gray-50 text-[10px] text-gray-500">
            Точніший 10-значний код є в накладній або ТТН постачальника — його можна вписати замість коду групи.
          </div>
          <button type="button" onClick={() => setOpen(false)} className="w-full text-[11px] text-gray-400 py-1 hover:text-gray-600">Закрити</button>
        </div>
      )}
    </div>
  );
}
