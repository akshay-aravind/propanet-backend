import { BadRequestException } from '@nestjs/common';
import { PricingMethod } from '@prisma/client';
import { marginFigures, sellPrice } from './pricing';

describe('sellPrice', () => {
  it('uses a manual price as given, whatever the cost', () => {
    expect(sellPrice(10, { method: PricingMethod.MANUAL, value: 14 })).toBe(14);
    expect(sellPrice(null, { method: PricingMethod.MANUAL, value: 14 })).toBe(
      14,
    );
  });

  it('applies a markup on cost', () => {
    // The brief's example: bought at 10, sold at 14 is a 40% markup.
    expect(
      sellPrice(10, { method: PricingMethod.MARKUP_PERCENT, value: 40 }),
    ).toBe(14);
    expect(
      sellPrice(9.5, { method: PricingMethod.MARKUP_PERCENT, value: 20 }),
    ).toBe(11.4);
  });

  it('applies a margin on price, which is not the same as a markup', () => {
    // 20% margin on a cost of 10 is 12.50, not 12.00.
    expect(
      sellPrice(10, { method: PricingMethod.MARGIN_PERCENT, value: 20 }),
    ).toBe(12.5);
  });

  it('adds a fixed amount, and may sell below cost if told to', () => {
    expect(
      sellPrice(10, { method: PricingMethod.FIXED_MARKUP, value: 4 }),
    ).toBe(14);
    expect(
      sellPrice(10, { method: PricingMethod.FIXED_MARKUP, value: -1.5 }),
    ).toBe(8.5);
  });

  it('rounds to the fils, half away from zero', () => {
    expect(
      sellPrice(8.165, { method: PricingMethod.MARKUP_PERCENT, value: 0 }),
    ).toBe(8.17);
    expect(
      sellPrice(3, { method: PricingMethod.MARKUP_PERCENT, value: 33.333 }),
    ).toBe(4);
  });

  it('refuses a derived price with no cost to derive it from', () => {
    expect(() =>
      sellPrice(null, { method: PricingMethod.MARKUP_PERCENT, value: 10 }),
    ).toThrow(BadRequestException);
  });

  it('refuses impossible margins and negative prices', () => {
    expect(() =>
      sellPrice(10, { method: PricingMethod.MARGIN_PERCENT, value: 100 }),
    ).toThrow(BadRequestException);
    expect(() =>
      sellPrice(10, { method: PricingMethod.FIXED_MARKUP, value: -11 }),
    ).toThrow(BadRequestException);
    expect(() =>
      sellPrice(10, { method: PricingMethod.MANUAL, value: Number.NaN }),
    ).toThrow(BadRequestException);
  });
});

describe('marginFigures', () => {
  it('reports markup on cost and margin on price separately', () => {
    expect(marginFigures(14, 10)).toEqual({
      markup: 4,
      markupPercent: 40,
      marginPercent: 28.57,
    });
  });

  it('does not divide by zero', () => {
    expect(marginFigures(5, 0)).toEqual({
      markup: 5,
      markupPercent: null,
      marginPercent: 100,
    });
    expect(marginFigures(0, 0).marginPercent).toBeNull();
  });
});
