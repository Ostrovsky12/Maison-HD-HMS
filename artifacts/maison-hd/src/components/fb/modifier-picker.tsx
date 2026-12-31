import { useCallback, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export type ChosenModifier = { optionId: number; optionName: string; priceDelta: number };
type Option = { id: number; name: string; price_delta: string | number; is_available: boolean };
type Group = { id: number; name: string; is_required: boolean; min_select: number; max_select: number; options: Option[] };

const limits = (g: Group) => ({
  min: Math.min(g.options.length, Math.max(g.is_required ? 1 : 0, Number(g.min_select) || 0)),
  max: Number(g.max_select) > 0 ? Number(g.max_select) : Infinity,
});

/**
 * pick() resolves at once with [] for dishes without add-ons, with the chosen
 * add-ons after the dialog, or null when staff cancel or the menu cannot load.
 */
export function useModifierPicker(loadGroups: (itemId: number) => Promise<any>) {
  const [request, setRequest] = useState<{ name: string; groups: Group[] } | null>(null);
  const [chosen, setChosen] = useState<number[]>([]);
  const resolver = useRef<((value: ChosenModifier[] | null) => void) | null>(null);
  const busy = useRef(false);

  const pick = useCallback(async (itemId: number, name: string): Promise<ChosenModifier[] | null> => {
    if (busy.current) return null;
    busy.current = true;
    try {
      const data = await loadGroups(itemId);
      if (!Array.isArray(data?.groups)) throw new Error("no groups");
      const groups: Group[] = data.groups
        .map((g: Group) => ({ ...g, options: g.options.filter(o => o.is_available !== false) }))
        .filter((g: Group) => g.options.length);
      if (!groups.length) { busy.current = false; return []; }
      setChosen([]);
      setRequest({ name, groups });
      return await new Promise(resolve => { resolver.current = resolve; });
    } catch {
      busy.current = false;
      alert("Не вдалося завантажити добавки. Спробуйте ще раз.");
      return null;
    }
  }, [loadGroups]);

  const finish = (value: ChosenModifier[] | null) => {
    setRequest(null);
    busy.current = false;
    resolver.current?.(value);
    resolver.current = null;
  };

  const toggle = (group: Group, id: number) => setChosen(prev => {
    if (prev.includes(id)) return prev.filter(x => x !== id);
    const inGroup = group.options.filter(o => prev.includes(o.id)).map(o => o.id);
    const { max } = limits(group);
    if (max === 1) return [...prev.filter(x => !inGroup.includes(x)), id];
    return inGroup.length >= max ? prev : [...prev, id];
  });

  const options = request?.groups.flatMap(g => g.options) ?? [];
  const ready = !!request && request.groups.every(g => g.options.filter(o => chosen.includes(o.id)).length >= limits(g).min);
  const confirm = () => finish(options.filter(o => chosen.includes(o.id))
    .map(o => ({ optionId: o.id, optionName: o.name, priceDelta: Number(o.price_delta) || 0 })));

  const dialog = request ? (
    <Dialog open onOpenChange={open => { if (!open) finish(null); }}>
      <DialogContent className="max-w-sm bg-white text-gray-900">
        <DialogHeader><DialogTitle>{request.name}</DialogTitle></DialogHeader>
        <div className="max-h-[55vh] space-y-4 overflow-y-auto">
          {request.groups.map(group => (
            <div key={group.id}>
              <p className="mb-2 text-sm font-semibold">
                {group.name}{limits(group).min > 0 && <span className="text-red-500"> · обов’язково</span>}
              </p>
              <div className="space-y-1.5">
                {group.options.map(o => (
                  <button key={o.id} type="button" onClick={() => toggle(group, o.id)}
                    data-testid={`modifier-${o.id}`} aria-pressed={chosen.includes(o.id)}
                    className={`flex w-full justify-between rounded-xl border-2 px-3 py-2.5 text-left text-sm ${chosen.includes(o.id) ? "border-blue-600 bg-blue-50 text-blue-800" : "border-gray-200"}`}>
                    <span>{o.name}</span>
                    {Number(o.price_delta) !== 0 && <span className="font-semibold">{Number(o.price_delta) > 0 ? "+" : ""}{Number(o.price_delta)} ₴</span>}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-3 flex gap-2">
          <button type="button" onClick={() => finish(null)} className="flex-1 rounded-xl border-2 border-gray-200 py-2.5 font-semibold text-gray-600">Скасувати</button>
          <button type="button" onClick={confirm} disabled={!ready} className="flex-1 rounded-xl bg-blue-600 py-2.5 font-semibold text-white disabled:opacity-40">Додати</button>
        </div>
      </DialogContent>
    </Dialog>
  ) : null;

  return { pick, dialog };
}
