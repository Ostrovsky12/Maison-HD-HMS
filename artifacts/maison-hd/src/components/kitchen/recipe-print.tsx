import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Printer } from "lucide-react";
import { money, qty, portionsOf } from "./kitchen-api";

/**
 * Технологічна карта (brutto / netto / output per portion) and калькуляційна карта (cost from brutto in stock units,
 * per 100 portions). `costing` is the server costing (current prices) or an issued snapshot (`snapshot.lines`).
 */
export function RecipePrintDialog({ open, onClose, recipe, items, costing, snapshot, orgName, vatPayer }: {
  open: boolean; onClose: () => void; recipe: any; items: any[]; costing: any; snapshot?: any; orgName: string; vatPayer: boolean;
}) {
  const [tab, setTab] = useState<"tech" | "calc">(snapshot ? "calc" : "tech");
  const portions = portionsOf(recipe);
  const lines: any[] = snapshot?.lines || costing?.lines || [];
  const costPerPortion = Number(snapshot?.cost_per_portion ?? costing?.cost_per_portion ?? 0);
  const markupPct = Number(snapshot?.markup_pct ?? recipe?.markup_pct ?? 200);
  const sellingPrice = Number(snapshot?.selling_price) || (recipe?.menu_item_price ? Number(recipe.menu_item_price) : costPerPortion * (1 + markupPct / 100));
  const cardVat = snapshot ? !!snapshot.vat_payer : vatPayer;
  const today = new Date().toLocaleDateString("uk-UA");
  const cardDate = snapshot?.valid_from ? new Date(snapshot.valid_from).toLocaleDateString("uk-UA") : today;

  const handlePrint = () => {
    const style = document.createElement("style");
    style.textContent = `@media print { body > * { display: none !important; } body > #print-recipe-root { display: block !important; }
      #print-recipe-root { position: fixed; inset: 0; background: white; z-index: 99999; overflow: auto; } }`;
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.id = "print-recipe-root";
    root.innerHTML = document.getElementById("print-recipe-content")?.innerHTML || "";
    document.body.appendChild(root);
    window.print();
    document.body.removeChild(root);
    document.head.removeChild(style);
  };

  const cell = "border border-gray-400 px-2 py-1.5";
  const Signatures = ({ roles }: { roles: string[] }) => (
    <div className="mt-6 pt-4 border-t border-gray-300 grid grid-cols-3 gap-6 text-xs">
      {roles.map(r => (
        <div key={r}><div className="font-semibold mb-4">{r}:</div><div className="border-b border-gray-400 mb-0.5" /><div className="text-gray-500">(підпис, прізвище)</div></div>
      ))}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-4xl max-h-[92vh] flex flex-col p-0">
        <DialogHeader className="px-5 pt-4 pb-3 border-b flex-row items-center justify-between">
          <DialogTitle className="flex items-center gap-2"><Printer size={16} /> Друкована форма</DialogTitle>
          <Button onClick={handlePrint} size="sm" className="bg-gray-900 hover:bg-gray-700 text-white gap-1.5"><Printer size={14} /> Друкувати</Button>
        </DialogHeader>
        <Tabs value={tab} onValueChange={v => setTab(v as any)} className="flex-1 flex flex-col overflow-hidden">
          <TabsList className="mx-5 mt-3 w-fit">
            <TabsTrigger value="tech">Технологічна карта</TabsTrigger>
            <TabsTrigger value="calc">Калькуляційна карта</TabsTrigger>
          </TabsList>
          <div className="flex-1 overflow-y-auto px-5 pb-5">
            <div id="print-recipe-content">
              {tab === "tech" && (
                <div className="mt-4 font-serif text-[13px] text-gray-900 bg-white">
                  <div className="text-center mb-4">
                    <div className="font-semibold text-base uppercase tracking-wide">{orgName}</div>
                    <div className="text-xs text-gray-500 mt-0.5">Технологічна карта № {recipe?.card_number || recipe?.id} · {today}</div>
                  </div>
                  <div className="border-t-2 border-b-2 border-gray-800 py-2 text-center mb-4">
                    <div className="text-base font-bold uppercase tracking-wider">ТЕХНОЛОГІЧНА КАРТА{recipe?.is_semi_finished ? " НАПІВФАБРИКАТУ" : ""}</div>
                    <div className="text-sm font-semibold mt-0.5">«{recipe?.name}»</div>
                  </div>
                  <div className="text-xs mb-2">
                    Розраховано на {recipe?.yield_quantity} {recipe?.yield_unit}
                    {recipe?.output_weight ? ` · вихід 1 порції ${recipe.output_weight} г` : ""}
                  </div>
                  <table className="w-full border-collapse mb-4 text-xs">
                    <thead>
                      <tr className="bg-gray-100">
                        <th className={`${cell} text-left`} rowSpan={2}>Найменування сировини</th>
                        <th className={`${cell} text-center`} colSpan={3}>На 1 {portions > 1 || ["пор", "шт"].includes(recipe?.yield_unit) ? "порцію" : `${recipe?.yield_unit}`}</th>
                        <th className={`${cell} text-center`} rowSpan={2}>Од.</th>
                        <th className={`${cell} text-center`} colSpan={2}>Втрати, %</th>
                      </tr>
                      <tr className="bg-gray-100">
                        <th className={`${cell} text-center`}>Брутто</th>
                        <th className={`${cell} text-center`}>Нетто</th>
                        <th className={`${cell} text-center`}>Вихід</th>
                        <th className={`${cell} text-center`}>хол.</th>
                        <th className={`${cell} text-center`}>тепл.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((it: any, idx: number) => (
                        <tr key={idx}>
                          <td className={cell}>{it.ingredient_name}</td>
                          <td className={`${cell} text-center`}>{qty(Number(it.gross_quantity) / portions)}</td>
                          <td className={`${cell} text-center`}>{qty(Number(it.net_quantity) / portions)}</td>
                          <td className={`${cell} text-center font-medium`}>{qty(Number(it.output_quantity ?? it.net_quantity) / portions)}</td>
                          <td className={`${cell} text-center`}>{it.unit}</td>
                          <td className={`${cell} text-center`}>{Number(it.cold_loss_pct ?? it.loss_pct ?? 0)}</td>
                          <td className={`${cell} text-center`}>{Number(it.hot_loss_pct ?? 0)}</td>
                        </tr>
                      ))}
                      <tr className="bg-gray-100 font-semibold">
                        <td className={cell}>Вихід готової страви</td>
                        <td className={`${cell} text-center`} colSpan={6}>
                          {recipe?.output_weight ? `${recipe.output_weight} г` : `${recipe?.yield_quantity} ${recipe?.yield_unit}`}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  {recipe?.technology && (
                    <div className="mb-4">
                      <div className="font-semibold text-xs mb-1 uppercase tracking-wide border-b border-gray-300 pb-1">Технологія приготування</div>
                      <div className="text-xs leading-relaxed whitespace-pre-wrap pl-2">{recipe.technology}</div>
                    </div>
                  )}
                  {(recipe?.haccp_core_temp_c || recipe?.haccp_cool_to_c || recipe?.haccp_hazards) && (
                    <div className="mb-4 text-xs">
                      <div className="font-semibold uppercase tracking-wide text-[10px] mb-0.5">Критичні контрольні точки (HACCP)</div>
                      {recipe.haccp_core_temp_c && <div>Температура в товщі продукту не нижче {recipe.haccp_core_temp_c} °C{recipe.haccp_hold_minutes ? `, витримка ${recipe.haccp_hold_minutes} хв` : ""}</div>}
                      {recipe.haccp_cool_to_c && <div>Охолодження до {recipe.haccp_cool_to_c} °C за {recipe.haccp_cool_minutes || "—"} хв</div>}
                      {recipe.haccp_hazards && <div>Небезпечні чинники: {recipe.haccp_hazards}</div>}
                    </div>
                  )}
                  {(recipe?.storage_temp || recipe?.storage_days || recipe?.allergens) && (
                    <div className="mb-4 text-xs grid grid-cols-2 gap-3">
                      <div>
                        {recipe.storage_temp && <div>Зберігання: {recipe.storage_temp}</div>}
                        {recipe.storage_days && <div>Термін придатності: {recipe.storage_days} діб</div>}
                      </div>
                      {recipe.allergens && <div>Алергени: {recipe.allergens}</div>}
                    </div>
                  )}
                  <Signatures roles={["Розробив", "Завідувач виробництва", "Затвердив"]} />
                </div>
              )}

              {tab === "calc" && (
                <div className="mt-4 font-serif text-[13px] text-gray-900 bg-white">
                  <div className="text-center mb-4">
                    <div className="font-semibold text-base uppercase tracking-wide">{orgName}</div>
                    <div className="text-xs text-gray-500 mt-0.5">Калькуляційна картка № {snapshot?.card_number || recipe?.card_number || recipe?.id}</div>
                  </div>
                  <div className="border-t-2 border-b-2 border-gray-800 py-2 text-center mb-4">
                    <div className="text-base font-bold uppercase tracking-wider">КАЛЬКУЛЯЦІЙНА КАРТКА</div>
                    <div className="text-sm font-semibold mt-0.5">«{recipe?.name}»</div>
                  </div>
                  <div className="text-xs mb-3 flex justify-between">
                    <span>Діє з: {cardDate}</span>
                    <span>{cardVat ? "Ціни сировини без ПДВ (платник ПДВ)" : "Ціни сировини з ПДВ (неплатник ПДВ)"}</span>
                  </div>
                  <table className="w-full border-collapse mb-4 text-xs">
                    <thead>
                      <tr className="bg-gray-100">
                        <th className={`${cell} w-8`}>№</th>
                        <th className={`${cell} text-left`}>Найменування сировини</th>
                        <th className={`${cell} text-center`}>Од.</th>
                        <th className={`${cell} text-center`}>Брутто на 100 {recipe?.yield_unit || "пор"}</th>
                        <th className={`${cell} text-center`}>Ціна, грн</th>
                        <th className={`${cell} text-center`}>Сума, грн</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((l: any, idx: number) => {
                        const yieldQ = Number(snapshot?.yield_quantity ?? recipe?.yield_quantity) || 1;
                        const per100 = (Number(l.stock_qty) / yieldQ) * 100;
                        const amount100 = (Number(l.amount) / yieldQ) * 100;
                        return (
                          <tr key={idx}>
                            <td className={`${cell} text-center`}>{idx + 1}</td>
                            <td className={cell}>{l.name}</td>
                            <td className={`${cell} text-center`}>{l.stock_unit}</td>
                            <td className={`${cell} text-center`}>{qty(per100)}</td>
                            <td className={`${cell} text-right`}>{money(l.cost_per_unit)}</td>
                            <td className={`${cell} text-right font-medium`}>{money(amount100)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-gray-100 font-semibold">
                        <td className={cell} colSpan={5} align="right">Вартість сировинного набору на 100 порцій:</td>
                        <td className={`${cell} text-right`}>{money(costPerPortion * 100)}</td>
                      </tr>
                    </tfoot>
                  </table>
                  <div className="border border-gray-400 text-xs">
                    {[
                      ["Вартість сировини на 1 порцію", `${money(costPerPortion)} грн`],
                      ["Націнка, %", `${qty(markupPct, 0)} %`],
                      ["Сума націнки", `${money(Math.max(0, sellingPrice - costPerPortion))} грн`],
                    ].map(([k, v]) => (
                      <div key={k} className="grid grid-cols-2 border-b border-gray-400">
                        <div className="px-3 py-1.5 border-r border-gray-400">{k}</div><div className="px-3 py-1.5 text-right">{v}</div>
                      </div>
                    ))}
                    <div className="grid grid-cols-2 bg-gray-100">
                      <div className="px-3 py-2 border-r border-gray-400 font-bold uppercase tracking-wide">Продажна ціна 1 порції</div>
                      <div className="px-3 py-2 text-right font-bold text-base">{money(sellingPrice)} грн</div>
                    </div>
                  </div>
                  <div className="text-xs mt-2 mb-4 text-gray-500">
                    Собівартість рахується від брутто за середньозваженою ціною складу · вихід {recipe?.output_weight ? `${recipe.output_weight} г` : `${recipe?.yield_quantity} ${recipe?.yield_unit}`}
                  </div>
                  <Signatures roles={["Завідувач виробництва", "Бухгалтер-калькулятор", "Керівник"]} />
                </div>
              )}
            </div>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
