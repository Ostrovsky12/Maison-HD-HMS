/**
 * Shared definitions for F&B money reports.
 * A refund is a separate row with negative amounts, dated when the money went back,
 * so summing sales and refunds gives the net figure for any period or shift.
 */
const prefix = (alias: string) => (alias ? `${alias}.` : "");

/** Paid bills together with their refund rows. */
export const salesRows = (alias = "") => {
  const p = prefix(alias);
  return `(${p}status = 'billed' OR (${p}status = 'cancelled' AND ${p}receipt_number LIKE 'RET-%'))`;
};

/** Sales after discounts, without tips. */
export const netAmount = (alias = "") => {
  const p = prefix(alias);
  return `(${p}total_amount - COALESCE(${p}discount_amount, 0))`;
};

/** Money actually received, tips included. */
export const receivedAmount = (alias = "") => {
  const p = prefix(alias);
  return `(${netAmount(alias)} + COALESCE(${p}tip_amount, 0))`;
};

/** Bills only; refund rows do not count as checks. */
export const checkCount = (alias = "") => `COUNT(*) FILTER (WHERE ${prefix(alias)}status = 'billed')::int`;

/**
 * Money by payment method, with mixed bills split into their cash and card parts.
 * `where` restricts fb_orders rows aliased as `o`.
 */
export const paymentBreakdown = (where: string) => `
  SELECT part->>'method' AS method,
         COUNT(*) FILTER (WHERE o.status = 'billed')::int AS cnt,
         COALESCE(SUM((part->>'amount')::numeric), 0)::numeric AS amount
    FROM fb_orders o
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN o.payment_method = 'mixed' AND jsonb_typeof(o.payment_details::jsonb) = 'array'
          THEN o.payment_details::jsonb
          ELSE jsonb_build_array(jsonb_build_object('method', o.payment_method, 'amount', ${receivedAmount("o")}))
     END) AS part
   WHERE ${where} AND ${salesRows("o")}
   GROUP BY part->>'method'
   ORDER BY amount DESC`;
