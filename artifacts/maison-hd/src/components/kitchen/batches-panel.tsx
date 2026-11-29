import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CalendarClock, Loader2, Trash2 } from "lucide-react";
import { kFetch, qty } from "./kitchen-api";

const daysLeft = (d: string | null) => {
  if (!d) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return Math.round((new Date(d).getTime() - today.getTime()) / 86400000);
};

/** Batches in stock by expiry date (FIFO), with a one-click draft write-off of expired ones. */
export function BatchesPanel({ toast, onWriteoffCreated }: { toast: any; onWriteoffCreated?: () => void }) {
  const [days, setDays] = useState("3");
  const [rows, setRows] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await kFetch(`/fb/warehouse/batches?expiring_days=${days}`);
    setRows(r.ok ? r.data.batches || [] : []);
  }, [days]);
  useEffect(() => { load(); }, [load]);

  const expiredCount = (rows || []).filter(b => (daysLeft(b.expiry_date) ?? 1) < 0).length;

  const writeoffExpired = async () => {
    setBusy(true);
    const r = await kFetch("/fb/warehouse/batches/writeoff-expired", { method: "POST", body: "{}" });
    setBusy(false);
    if (!r.ok) return toast({ title: r.data?.error || "Помилка", variant: "destructive" });
    if (!r.data.writeoff) return toast({ title: "Прострочених партій немає" });
    toast({ title: `Створено чернетку списання на ${r.data.items} позицій`, description: "Перевірте її на вкладці «Списання» і проведіть." });
    onWriteoffCreated?.();
  };

  return (
    <Card className="shadow-none border">
      <CardHeader className="px-4 py-3 border-b bg-gray-50 flex-row items-center gap-2 space-y-0">
        <CalendarClock size={15} className="text-amber-600" />
        <CardTitle className="text-sm font-medium text-gray-700 flex-1">Партії і терміни придатності</CardTitle>
        <Select value={days} onValueChange={setDays}>
          <SelectTrigger className="h-8 w-40 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="0">Усі партії</SelectItem>
            <SelectItem value="1">Спливає за 1 день</SelectItem>
            <SelectItem value="3">Спливає за 3 дні</SelectItem>
            <SelectItem value="7">Спливає за 7 днів</SelectItem>
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" disabled={busy || !expiredCount} onClick={writeoffExpired} className="gap-1.5 h-8 text-red-600 border-red-200 hover:bg-red-50">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} Списати прострочене
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {rows === null ? <div className="py-6 text-center"><Loader2 className="animate-spin inline text-gray-400" size={18} /></div>
          : !rows.length ? <div className="py-6 text-center text-sm text-gray-400">Немає партій за цим фільтром</div> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b text-xs text-gray-600">
                <tr><th className="text-left px-4 py-2">Продукт</th><th className="text-left px-4 py-2">Партія</th><th className="text-right px-4 py-2">Залишок</th>
                  <th className="text-left px-4 py-2">Придатний до</th><th className="text-left px-4 py-2">Постачальник / накладна</th></tr>
              </thead>
              <tbody>
                {rows.map(b => {
                  const d = daysLeft(b.expiry_date);
                  return (
                    <tr key={b.id} className="border-b">
                      <td className="px-4 py-2 font-medium">{b.ingredient_name}</td>
                      <td className="px-4 py-2 text-gray-500">{b.batch_no || `#${b.id}`}</td>
                      <td className="px-4 py-2 text-right">{qty(b.quantity_left)} {b.unit}</td>
                      <td className="px-4 py-2">
                        {b.expiry_date ? new Date(b.expiry_date).toLocaleDateString("uk-UA") : "—"}{" "}
                        {d !== null && (d < 0 ? <Badge className="bg-red-100 text-red-700 border-red-200" variant="outline">прострочено</Badge>
                          : d <= 1 ? <Badge className="bg-amber-100 text-amber-700 border-amber-200" variant="outline">{d === 0 ? "сьогодні" : "завтра"}</Badge> : null)}
                      </td>
                      <td className="px-4 py-2 text-xs text-gray-500">{b.supplier_name || "—"}{b.receipt_no ? ` · №${b.receipt_no}` : ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
