import { useState } from "react";
import { Banknote, CreditCard, Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

const API = (import.meta.env.BASE_URL?.replace(/\/$/, "") || "").replace("/maison-hd", "") + "/api/fb";

/** Closing a bill always records how it was paid, so the cash drawer stays correct. */
export function CloseBillDialog({ orderId, total, onClose, onPaid }: {
  orderId: number; total: number; onClose: () => void; onPaid: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pay = async (paymentMethod: "cash" | "card") => {
    setBusy(true);
    setError("");
    try {
      const r = await fetch(`${API}/orders/${orderId}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("hms_token")}` },
        body: JSON.stringify({ paymentMethod }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || "Не вдалося провести оплату."); return; }
      onPaid();
    } catch {
      setError("Немає зв’язку. Перевірте стан рахунку перед повтором.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Оплата рахунку · {total.toLocaleString("uk-UA")} ₴</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">Як гість сплатив рахунок?</p>
        <div className="grid grid-cols-2 gap-3">
          <Button size="lg" disabled={busy} onClick={() => pay("cash")} data-testid="button-close-cash">
            <Banknote className="mr-2 h-4 w-4" />Готівка
          </Button>
          <Button size="lg" variant="outline" disabled={busy} onClick={() => pay("card")} data-testid="button-close-card">
            <CreditCard className="mr-2 h-4 w-4" />Картка
          </Button>
        </div>
        {busy && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Проводимо оплату...</p>}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
