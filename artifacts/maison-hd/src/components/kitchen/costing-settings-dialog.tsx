import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Loader2, Settings2 } from "lucide-react";
import { kFetch, type CostingSettings } from "./kitchen-api";

/** VAT payer status of the legal entity (with the date it starts) and the automatic stop list. */
export function CostingSettingsDialog({ open, onClose, toast, onSaved }: { open: boolean; onClose: () => void; toast: any; onSaved?: (s: CostingSettings, vatToday: boolean) => void }) {
  const [s, setS] = useState<CostingSettings | null>(null);
  const [vatToday, setVatToday] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    kFetch("/fb/warehouse/costing-settings").then(r => {
      if (r.ok) { setS(r.data.settings); setVatToday(!!r.data.vat_payer_today); }
    });
  }, [open]);

  const save = async () => {
    if (!s) return;
    setSaving(true);
    const r = await kFetch("/fb/warehouse/costing-settings", { method: "PUT", body: JSON.stringify(s) });
    setSaving(false);
    if (!r.ok) return toast({ title: r.data?.error || "Не вдалося зберегти", variant: "destructive" });
    setVatToday(!!r.data.vat_payer_today);
    onSaved?.(r.data.settings, !!r.data.vat_payer_today);
    const stopped = r.data.stop_list?.stopped?.length;
    toast({ title: "Налаштування збережено", description: stopped ? `На стоп-лист автоматично поставлено: ${stopped}` : undefined });
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={v => { if (!v) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Settings2 size={16} /> Облік собівартості</DialogTitle></DialogHeader>
        {!s ? <div className="py-8 text-center"><Loader2 className="animate-spin inline text-gray-400" /></div> : (
          <div className="space-y-4">
            <div className="rounded-lg border p-3 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-medium">Платник ПДВ</div>
                  <div className="text-xs text-gray-500">Платник: ПДВ з накладних не входить у собівартість, а йде в податковий кредит (Дт 644). Неплатник: ціна з ПДВ повністю йде в собівартість.</div>
                </div>
                <Switch checked={s.vat_payer} onCheckedChange={v => setS({ ...s, vat_payer: v })} />
              </div>
              {s.vat_payer && (
                <div>
                  <Label className="text-xs">Платник ПДВ з дати</Label>
                  <Input type="date" value={s.vat_payer_from || ""} onChange={e => setS({ ...s, vat_payer_from: e.target.value || null })} className="h-8 w-44" />
                  <p className="text-[11px] text-gray-500 mt-1">Накладні з датою до цього дня рахуються як у неплатника. Порожньо = з будь-якої дати.</p>
                </div>
              )}
              <div className={`text-xs rounded px-2 py-1 ${vatToday ? "bg-blue-50 text-blue-700" : "bg-gray-50 text-gray-600"}`}>
                Сьогодні: {vatToday ? "платник ПДВ" : "неплатник ПДВ"}
              </div>
            </div>
            <div className="rounded-lg border p-3 flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">Автоматичний стоп-лист</div>
                <div className="text-xs text-gray-500">Страва стає на стоп, коли на складі не вистачає продуктів на одну порцію, і знімається після приходу. Ручні стопи не чіпає.</div>
              </div>
              <Switch checked={s.auto_stop_list} onCheckedChange={v => setS({ ...s, auto_stop_list: v })} />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Скасувати</Button>
          <Button onClick={save} disabled={saving || !s} className="bg-violet-600 hover:bg-violet-700 text-white">
            {saving ? <Loader2 size={16} className="animate-spin" /> : "Зберегти"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
