import { OrderStatus, PaymentStatus } from '@prisma/client';
import { buyerLineCode, toBuyerOrder } from './orders.serializer';

const order = {
  id: 'o1',
  reference: 'ORD-00042',
  buyerBusinessId: 'buyer-1',
  rfqId: null,
  quotationId: 'legacy-quotation',
  buyerQuoteId: null,
  status: OrderStatus.ASSIGNED,
  paymentStatus: PaymentStatus.UNPAID,
  currency: 'AED',
  subtotal: 100,
  taxRate: 0.05,
  taxTotal: 5,
  total: 105,
  shippingAddress: null,
  deliveryInstructions: null,
  expectedDeliveryAt: null,
  placedAt: new Date(),
  assignedAt: new Date(),
  confirmedAt: null,
  deliveredAt: null,
  cancelledAt: null,
  cancellationReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const line = (sku: string, catalogProductId: string | null = 'cp-1') => ({
  id: `l-${sku}`,
  catalogProductId,
  name: 'Basmati Rice 5kg',
  sku,
  unit: 'bag',
  unitPrice: 50,
  quantity: 2,
  lineTotal: 100,
  priceBreakdown: null,
});

describe('buyerLineCode', () => {
  it("passes Propanet's own codes through", () => {
    for (const code of ['PN-000123', 'QT-00001', 'RFQ-00009', 'ORD-00042']) {
      expect(buyerLineCode(code)).toBe(code);
    }
  });

  it("never passes a supplier's code or quotation reference", () => {
    for (const code of [
      'RICE-BAS-5',
      'ACME-001',
      'QUO-00001',
      'SKU-123',
      'PN-abc',
    ]) {
      expect(buyerLineCode(code)).toBeNull();
    }
  });
});

describe('toBuyerOrder', () => {
  it('shows Propanet as the seller and drops the legacy supplier quotation link', () => {
    const view = toBuyerOrder({ order, lines: [line('PN-000003')] });
    expect(view.seller).toBe('Propanet');
    expect(view).not.toHaveProperty('quotationId');
    expect(view).not.toHaveProperty('supplierBusinessId');
    expect(view.lines?.[0]).toMatchObject({
      sku: 'PN-000003',
      productId: 'cp-1',
    });
    expect(view.lines?.[0]).not.toHaveProperty('catalogProductId');
  });

  it("hides a legacy line's supplier code", () => {
    const view = toBuyerOrder({ order, lines: [line('RICE-BAS-5', null)] });
    expect(view.lines?.[0].sku).toBeNull();
  });

  it('offers the buyer only the moves its lifecycle allows the buyer', () => {
    expect(toBuyerOrder({ order }).availableActions).toEqual([
      OrderStatus.CANCELLED,
    ]);
  });
});
