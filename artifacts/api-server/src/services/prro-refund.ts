import { db } from "@workspace/db";
import { isSubmissionEligible, orchestrateFiscalization } from "./prro-orchestrator.js";
import { submitDocument } from "./prro-engine.js";

const DB = () => (db as any).$client;

/**
 * Fiscal refund (видатковий чек, DOCSUBTYPE 1) for every seller's fiscal sale
 * of a source (e.g. an F&B order). Each refund references the seller's own
 * sale through ORDERRETNUM and repeats its lines and payment forms, so the
 * multi-seller split of the sale is mirrored exactly.
 */
export async function refundFiscalSales(input: {
  organizationId: number;
  sourceType: string;
  sourceId: string;
  createdBy?: number;
  requestId?: string;
}) {
  const { rows: sales } = await DB().query(
    `SELECT * FROM fiscal_documents
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3
        AND document_type = 'sale' AND status IN ('fiscalized', 'completed')
      ORDER BY legal_entity_id, id`,
    [input.organizationId, input.sourceType, input.sourceId],
  );
  const documents: any[] = [];
  const errors: { saleId: number; error: string }[] = [];
  for (const sale of sales) {
    const snapshot = sale.payload_snapshot ?? {};
    try {
      const result = await orchestrateFiscalization({
        organizationId: input.organizationId,
        sourceType: input.sourceType as any,
        sourceId: `${input.sourceId}:return:${sale.id}`,
        items: snapshot.lines ?? [],
        defaultLegalEntityId: sale.legal_entity_id,
        totalAmount: Number(sale.total_amount),
        paymentChannel: sale.payment_channel,
        payments: snapshot.payments,
        itemKind: snapshot.policy?.itemKind ?? "goods",
        documentType: "refund",
        originalDocumentIds: { [sale.legal_entity_id]: sale.id },
        idempotencyKey: `refund:${input.organizationId}:${sale.id}`,
        createdBy: input.createdBy,
        requestId: input.requestId,
      });
      for (const document of result.documents) {
        documents.push(isSubmissionEligible(document.status)
          ? await submitDocument(input.organizationId, Number(document.id), input.requestId)
          : document);
      }
    } catch (error) {
      errors.push({ saleId: sale.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const fiscalized = documents.filter(document => ["fiscalized", "completed"].includes(document?.status)).length;
  return {
    sales: sales.length,
    documents,
    errors,
    status: sales.length === 0 ? "not_fiscalized" : fiscalized === sales.length && !errors.length ? "done" : "error",
  };
}
