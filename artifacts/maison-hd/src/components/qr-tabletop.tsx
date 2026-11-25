import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ShoppingBag, Utensils } from "lucide-react";

type TabletopItem = {
  cartItemId: string;
  item: {
    name: string;
    imageUrl?: string;
  };
  quantity: number;
};

type QrTabletopProps = {
  items: TabletopItem[];
  totalItems: number;
  totalAmount: number;
  tableLabel?: string;
  onOpenOrder: () => void;
};

const formatMoney = (amount: number) =>
  `${amount.toLocaleString("uk-UA")} ₴`;

export function QrTabletop({
  items,
  totalItems,
  totalAmount,
  tableLabel,
  onOpenOrder,
}: QrTabletopProps) {
  const reduceMotion = useReducedMotion();

  return (
    <section
      aria-label="Вибрані страви на столі"
      className="sticky top-[88px] z-30 h-[190px] px-5 py-2"
      data-testid="qr-tabletop"
    >
      <div
        className="relative h-full overflow-hidden rounded-[24px] border border-[#795234] shadow-[0_10px_26px_rgba(49,31,17,0.2)]"
        style={{
          backgroundColor: "#805432",
          backgroundImage:
            "linear-gradient(115deg, rgba(255,232,191,.16), transparent 42%, rgba(43,24,12,.22)), repeating-linear-gradient(8deg, rgba(255,238,204,.055) 0 2px, transparent 2px 17px), repeating-linear-gradient(178deg, rgba(37,21,12,.08) 0 1px, transparent 1px 29px)",
        }}
      >
        <div className="pointer-events-none absolute -right-8 -top-12 h-32 w-32 rounded-full border border-white/10" />
        <div className="pointer-events-none absolute -right-2 -top-6 h-20 w-20 rounded-full border border-white/10" />

        <div className="relative flex h-full flex-col px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#F1D4B2]/80">
                Ваше замовлення
              </p>
              <h2 className="truncate font-serif text-lg leading-tight text-[#FFF9F0]">
                {tableLabel || "Ваш стіл"}
              </h2>
            </div>
            {totalItems > 0 && (
              <button
                type="button"
                onClick={onOpenOrder}
                className="flex shrink-0 items-center gap-2 rounded-full border border-white/20 bg-black/15 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-black/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                aria-label={`Відкрити замовлення на ${formatMoney(totalAmount)}`}
                data-testid="button-tabletop-order"
              >
                <ShoppingBag className="h-3.5 w-3.5" />
                <span>{totalItems} · {formatMoney(totalAmount)}</span>
              </button>
            )}
          </div>

          {items.length === 0 ? (
            <div className="flex flex-1 items-center justify-center gap-3 text-center">
              <div className="flex h-[68px] w-[68px] shrink-0 items-center justify-center rounded-full border-[5px] border-[#F5E8D7]/90 bg-[#EBDCC9]/80 shadow-[inset_0_0_0_3px_rgba(130,92,58,.14),0_4px_12px_rgba(38,22,12,.22)]">
                <Utensils className="h-6 w-6 text-[#805432]/65" />
              </div>
              <p className="max-w-[190px] text-xs leading-relaxed text-[#FFF6E9]/90">
                Оберіть страву в меню нижче — вона з’явиться на столі
              </p>
            </div>
          ) : (
            <div
              className="mt-2 flex min-h-0 flex-1 items-center gap-2 overflow-x-auto pb-1"
              style={{ scrollbarWidth: "none" }}
              aria-live="polite"
              data-testid="tabletop-items"
            >
              <AnimatePresence initial={false}>
                {items.map((entry, index) => (
                  <motion.button
                    key={entry.cartItemId}
                    type="button"
                    layout={!reduceMotion}
                    initial={reduceMotion ? false : { opacity: 0, y: -20, scale: 0.78, rotate: index % 2 ? 8 : -8 }}
                    animate={{ opacity: 1, y: 0, scale: 1, rotate: 0 }}
                    exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.82 }}
                    transition={{ type: "spring", stiffness: 280, damping: 24 }}
                    onClick={onOpenOrder}
                    className="group flex w-[76px] shrink-0 flex-col items-center gap-1 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded-xl"
                    aria-label={`Переглянути замовлення: ${entry.item.name}, ${entry.quantity} шт.`}
                    data-testid={`tabletop-item-${entry.cartItemId}`}
                  >
                    <span className="relative flex h-[58px] w-[58px] items-center justify-center rounded-full border-[5px] border-[#F8EBDD] bg-[#EAD9C3] shadow-[inset_0_0_0_2px_rgba(125,85,49,.16),0_4px_10px_rgba(35,20,11,.26)]">
                      <span className="absolute font-serif text-lg text-[#805432]" aria-hidden="true">
                        {entry.item.name.trim().charAt(0).toLocaleUpperCase("uk-UA")}
                      </span>
                      {entry.item.imageUrl ? (
                        <img
                          src={entry.item.imageUrl}
                          alt=""
                          className="relative h-[44px] w-[44px] rounded-full object-cover"
                          onError={(event) => {
                            event.currentTarget.style.display = "none";
                          }}
                        />
                      ) : (
                        null
                      )}
                      <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-[#805432] bg-[#A37346] px-1 text-[10px] font-bold text-white">
                        {entry.quantity}
                      </span>
                    </span>
                    <span className="w-full truncate text-[10px] font-medium leading-tight text-[#FFF8EE]">
                      {entry.item.name}
                    </span>
                  </motion.button>
                ))}
              </AnimatePresence>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
