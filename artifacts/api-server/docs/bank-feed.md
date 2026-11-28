# Bank feed: оплата через IBAN → рахунок сплачено → підтвердження гостю

## Як це працює
1. Гість отримує QR-код НБУ (формат 002, як у maisonhd-paynow): `GET /api/bank-feed/invoices/:id/qr` повертає посилання `https://qr.bank.gov.ua/...`, PNG і текст призначення «Оплата за рахунком № …». Сума дорівнює залишку до сплати, реквізити беруться з юрособи рахунку (або з юрособи за замовчуванням).
2. Зарахування надходять одним із двох шляхів:
   - синхронізація ПриватБанку «Автоклієнт» (провайдер `privatbank_autoclient`): HMS сам забирає виписку кожні `BANK_SYNC_INTERVAL_MIN` хвилин (типово 10, мінімум 5), з моменту останньої синхронізації мінус 1 день, максимум за 31 день. Ручний запуск: `POST /api/bank-feed/sources/:id/sync`;
   - підписаний вебхук `POST /api/bank-feed/events/:publicKey` для інших джерел.
3. HMS зберігає операцію один раз і шукає рівно один відкритий рахунок, номер якого є в призначенні платежу.
4. Точний збіг: оплата ставиться в рахунок (часткова або повна), бронювання стає `confirmed` при повній оплаті, гостю йде підтвердження в його останній чат (Telegram або Instagram).
5. Усе інше йде в чергу перевірки: `GET /api/bank-feed/transactions?status=needs_review`, далі `POST /transactions/:id/assign {invoiceId}` або `POST /transactions/:id/ignore`.

Позначку «сплачено» ставить лише цей код, а не AI. Текст підтвердження складається тільки з даних системи.

## Підключення джерела
`POST /api/bank-feed/sources` (owner/manager): `{ name, provider: "privatbank_autoclient"|"monobank"|"generic", legalEntityId?, accountIban?, apiToken?, notifyGuest? }`.
Для `privatbank_autoclient` обов'язкові IBAN рахунку і токен (Приват24 для бізнесу → «Облік та звіти» → «Інтеграція (Автоклієнт)»). Токен зберігається зашифрованим і назад не повертається.
Відповідь містить `webhookUrl` і `secret`. Секрет показується один раз, у базі він зашифрований.

## Контракт події
Заголовки:
- `X-Maison-Timestamp`: unix-секунди (допуск ±300 с).
- `X-Maison-Signature`: `sha256=` + hex HMAC-SHA256(secret, `"<timestamp>." + сире тіло запиту`).

Тіло (JSON). Підтримуються і назви полів виписки ПриватБанку:

| Поле | Альтернатива (ПриватБанк) | Обов'язкове |
|---|---|---|
| `id` | `ID` / `REF` | так, стабільний id операції в банку |
| `amount` | `SUM` | так, > 0 |
| `currency` | `CCY` | ні, типово `UAH` |
| `direction` (`credit`/`debit`) | `TRANTYPE` (`C`/`D`) | ні, типово `credit` |
| `purpose` | `OSND` | бажано: тут має бути номер рахунку |
| `accountIban` | `AUT_MY_ACC` | бажано |
| `payerName`, `payerIban`, `payerTaxId` | `AUT_CNTR_NAM`, `AUT_CNTR_ACC`, `AUT_CNTR_CRF` | ні |
| `bookedAt` | `DAT_OD` | ні |

Відповіді: `200 {outcome: matched|needs_review|ignored|duplicate}`, `401` підпис неправильний, `400` подія некоректна, `500` повторіть пізніше (повтор безпечний, дублікат не зарахується).

## Причини потрапляння в перевірку
`no_reference`, `no_reference_amount_match` (є підказка рахунку з такою ж сумою), `several_invoices`, `currency_mismatch`, `other_legal_entity`, `overpayment`, `already_paid`, `apply_conflict`.
Вихідні платежі й платежі на інший рахунок позначаються `ignored`, а дані платника в них стираються.

## Не входить у цей крок
- Фіскальний чек ПРРО для переказів на IBAN не формується: за рішенням власника він не потрібен.
- Вебхук monobank (формат `StatementItem`) ще не підключений як окремий провайдер.
- Підтвердження поки надсилається в Telegram та Instagram (там, де є автоматична відправка). WhatsApp, Viber і email додаються з єдиним Inbox.
- Інтерфейс черги перевірки в адмінці.
