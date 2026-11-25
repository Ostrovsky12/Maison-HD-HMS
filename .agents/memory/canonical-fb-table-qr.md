---
name: Canonical F&B table QR
description: Canonical destination and tenant-resolution rule for F&B table QR codes.
---

F&B table QR codes must open the Maison HD public QR menu and must use the organization record’s real slug. Never substitute a demo or default tenant slug when organization loading fails.

**Why:** Two guest-menu implementations previously coexisted, and the authenticated user profile endpoint did not provide the organization slug. A default tenant silently produced valid-looking QR codes that opened another organization’s seeded menu.

**How to apply:** Generate table QR values only after the authenticated organization endpoint returns a slug. Keep QR rendering local so availability of a third-party image service cannot prevent scanning. Outlet-wide QR behavior may remain separate until outlet filtering is supported by the canonical menu.

The guest QR menu should keep the menu below a live tabletop area; adding a dish or drink should immediately show it on the table and in the existing cart/order.

**Why:** The user approved adapting a menu concept where the guest sees selected items visually on the table while browsing the menu.

**How to apply:** Bind the tabletop only to the existing cart and checkout flow. Do not create a second order state or send an order merely because a guest adds a visual item to the table. Preserve quantity, modifier, bill-change, and checkout behavior.

The user likes the tabletop concept, but the floating «Переглянути замовлення» bar must not cover menu items. Show item photos in the order sheet, and use a winter-forest background for DOGODA's full-screen QR experience.

**Why:** The user approved the direction and supplied screenshots showing the overlap and photo-less cart, then requested a winter forest as the background.

**How to apply:** Use the existing tabletop order summary instead of a second fixed cart bar. Reuse each menu item's actual image URL in the cart; keep a clear fallback when no photo exists. Scope the winter treatment to DOGODA so other organizations retain their own presentation.

The user chose a more visible winter background over the initial muted treatment.

**Why:** The first mobile preview looked too washed out to show the forest clearly.

**How to apply:** Keep the trees visibly textured across the menu and order sheet, while retaining enough contrast for labels and controls.

## Grouped service points and shared QR use

The user will create QR codes by groups in this system: «Будинки» for 14 houses («Будинок 1», «Будинок 2», etc.), «Готель» for 18 rooms (examples «Готель 21», «22», «23»), a restaurant hall with 10 tables (example labels «Зал ресторану 5, 7, 9, 13»), and a restaurant terrace with its own numbering.

The user proposes that a waiter scan the same QR sticker from Mobile Waiter to open the service point and begin taking an order. A guest scanning it should be able to add to the corresponding order and later pay through that code.

**Why:** The user described this grouping and shared-QR workflow to clarify the intended product behavior, rather than authorizing a new implementation or a production test.

**How to apply:** Keep service-point identity scoped to the organization and group; repeated numbers in different groups must not collide. Treat the same sticker as a guest menu entry and an authenticated staff scanner target, never as staff authorization. Resolve the current service/order session rather than permanently embedding a receipt ID in a reusable sticker. This requirement does not remove cashier-station acceptance of guest QR submissions or add cashier acceptance to Mobile Waiter staff dispatch.

For shared-QR payment, configured gateway keys are not sufficient readiness: settlement must be tied to an immutable order/session and the actual receipt-closing lifecycle.

**Why:** A permanent sticker serves successive guests, while an asynchronous payment result may arrive after the table has moved to a different bill. Charging without reliable settlement/closure can leave an unpaid-looking open account and permit duplicate collection.

**How to apply:** Keep payment unavailable until the integration can verify and idempotently settle that exact order and amount. Never apply callbacks to whichever account happens to be latest at the table, and never independently fiscalize a bill already owned by Poster.