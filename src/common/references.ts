import { Prisma } from '@prisma/client';

/**
 * Human-readable references for trade documents ("ORD-00042").
 *
 * Backed by Postgres sequences rather than `max(reference) + 1`: two orders placed
 * in the same millisecond would both read the same maximum and both claim the same
 * number, and the unique constraint would turn that race into a user-visible 500.
 * `nextval` is atomic and never hands out the same value twice.
 *
 * Sequences are gap-tolerant by design — a rolled-back transaction consumes a number
 * and does not give it back. That is the correct trade-off here: references identify
 * a document, they are not a legal audit count, and refusing to leave gaps would mean
 * serializing every insert behind one lock.
 */
export type DocumentKind =
  | 'rfq'
  | 'quotation'
  | 'quote'
  | 'order'
  | 'purchaseOrder'
  | 'invoice'
  | 'payable'
  | 'catalogSku';

// Prefix + sequence for each document kind. The sequence name is interpolated into
// SQL (identifiers cannot be bound as parameters), so it MUST come from this frozen
// map and never from caller input.
//
// `quotation` is a supplier's price to Propanet; `quote` is Propanet's price to a
// buyer. Different documents, different prefixes, so neither side ever sees the
// other's numbering.
const DOCUMENTS: Record<
  DocumentKind,
  { prefix: string; sequence: string; padTo?: number }
> = {
  rfq: { prefix: 'RFQ', sequence: 'rfq_reference_seq' },
  quotation: { prefix: 'QUO', sequence: 'quotation_reference_seq' },
  quote: { prefix: 'QT', sequence: 'buyer_quote_reference_seq' },
  order: { prefix: 'ORD', sequence: 'order_reference_seq' },
  purchaseOrder: { prefix: 'PO', sequence: 'purchase_order_reference_seq' },
  invoice: { prefix: 'INV', sequence: 'invoice_number_seq' },
  payable: { prefix: 'PAY', sequence: 'payable_reference_seq' },
  // Propanet's own product code, shown to buyers in place of any supplier SKU.
  catalogSku: { prefix: 'PN', sequence: 'catalog_sku_seq', padTo: 6 },
};

const PAD_TO = 5;

/**
 * Claim the next reference for a document kind, inside the caller's transaction.
 * Returns e.g. "ORD-00042".
 */
export async function nextReference(
  tx: Prisma.TransactionClient,
  kind: DocumentKind,
): Promise<string> {
  const { prefix, sequence, padTo = PAD_TO } = DOCUMENTS[kind];

  const rows = await tx.$queryRaw<{ value: bigint }[]>`
    SELECT nextval(${Prisma.raw(`'${sequence}'`)}) AS value
  `;

  const value = rows[0]?.value;
  if (value === undefined) {
    throw new Error(`Could not obtain a reference from ${sequence}`);
  }

  // padStart pads to a minimum width and never truncates a longer number.
  return `${prefix}-${value.toString().padStart(padTo, '0')}`;
}
