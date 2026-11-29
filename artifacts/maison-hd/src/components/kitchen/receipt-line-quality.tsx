import { useState } from "react";
import { Input } from "@/components/ui/input";
import { ShieldCheck } from "lucide-react";

/**
 * HACCP incoming control for one receipt line: batch, production/expiry date, temperature at receipt, organoleptic check.
 * Checked on confirm: expired goods are refused, a deviation needs the manager's decision and goes to the journal.
 */
export function ReceiptLineQuality({ line, onChange }: { line: any; onChange: (patch: any) => void }) {
  const filled = !!(line.batch_no || line.expiry_date || line.received_temp_c != null && line.received_temp_c !== "" || line.quality_ok === false);
  const [open, setOpen] = useState(filled);
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="mt-1 ml-2 text-[10px] text-emerald-700 hover:underline inline-flex items-center gap-0.5">
        <ShieldCheck size={10} /> Партія, термін, t°
      </button>
    );
  }
  const bad = line.quality_ok === false;
  return (
    <div className="mt-1.5 rounded border border-emerald-100 bg-emerald-50/50 p-1.5 space-y-1">
      <div className="grid grid-cols-2 gap-1">
        <Input value={line.batch_no || ""} onChange={e => onChange({ batch_no: e.target.value })} placeholder="№ партії" className="h-6 text-[11px]" />
        <Input type="number" step="0.1" value={line.received_temp_c ?? ""} onChange={e => onChange({ received_temp_c: e.target.value === "" ? null : Number(e.target.value) })} placeholder="t° при прийманні" className="h-6 text-[11px]" />
        <label className="text-[10px] text-gray-500">Виготовлено<Input type="date" value={line.production_date || ""} onChange={e => onChange({ production_date: e.target.value || null })} className="h-6 text-[11px]" /></label>
        <label className="text-[10px] text-gray-500">Придатний до<Input type="date" value={line.expiry_date || ""} onChange={e => onChange({ expiry_date: e.target.value || null })} className="h-6 text-[11px]" /></label>
      </div>
      <label className="flex items-center gap-1.5 text-[11px]">
        <input type="checkbox" checked={!bad} onChange={e => onChange({ quality_ok: e.target.checked })} />
        Органолептика й упаковка в нормі
      </label>
      {bad && <Input value={line.quality_notes || ""} onChange={e => onChange({ quality_notes: e.target.value })} placeholder="Що не так (запах, пошкоджена упаковка…)" className="h-6 text-[11px]" />}
    </div>
  );
}
