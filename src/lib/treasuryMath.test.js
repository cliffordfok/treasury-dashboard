import { describe, expect, it } from 'vitest';
import {
  addMonthsClamped,
  calculateAccruedInterestPer100,
  calculateClosedTradePricePnl,
  calculateForwardDaysBetween,
  calculateHoldToMaturityQuote,
  calculateMaturedTradePricePnl,
  formatDateOnly,
  generateAllCoupons,
  getCouponDates,
  getPurchaseAccruedInterestPer100,
  getPurchaseYTM,
  getTBillInvestmentYield,
  getTBillPriceFromInvestmentYield,
  getTBillYearBasis,
  getMarketPriceAgeDays,
  getMarketPriceAsOf,
  getTradeYTM,
  isMarketPriceStale,
  isMatured,
  isSupportedTreasuryType,
  isValidISODate,
  normalizeTradeForStorage,
  solveYTMFromPrice,
  toDateAtMidnight,
  yieldToPrice,
  isValidAccruedInterestInput,
} from './treasuryMath.js';

const couponTrade = {
  id: 'note-1',
  type: 't-note',
  side: 'buy',
  tradeDate: '2026-01-15',
  maturityDate: '2030-07-15',
  faceValue: 1000,
  cleanPrice: 100,
  currentMarketPrice: 100,
  couponRate: 4,
  couponFrequency: 2,
  commission: 1,
  status: 'active',
};

describe('calendar-safe date handling', () => {
  it('parses ISO dates as the same local calendar date', () => {
    const parsed = toDateAtMidnight('2026-08-08');
    expect(formatDateOnly(parsed)).toBe('2026-08-08');
  });

  it('rejects impossible ISO dates', () => {
    expect(isValidISODate('2026-02-28')).toBe(true);
    expect(isValidISODate('2026-02-31')).toBe(false);
    expect(isValidISODate('2026-13-01')).toBe(false);
  });

  it('does not coerce missing dates to the Unix epoch', () => {
    expect(toDateAtMidnight(null)).toBeNull();
    expect(toDateAtMidnight(undefined)).toBeNull();
    expect(toDateAtMidnight('')).toBeNull();
  });

  it('counts calendar days without daylight-saving drift', () => {
    expect(calculateForwardDaysBetween('2026-03-08', '2026-03-09')).toBe(1);
  });

  it('settles a Treasury on its maturity date', () => {
    expect(isMatured('2026-07-15', '2026-07-14')).toBe(false);
    expect(isMatured('2026-07-15', '2026-07-15')).toBe(true);
  });

  it('clamps month-end dates instead of overflowing into March', () => {
    expect(formatDateOnly(addMonthsClamped('2026-08-31', -6))).toBe('2026-02-28');
  });

  it('preserves month-end coupon schedules from the maturity anchor', () => {
    const dates = getCouponDates({ ...couponTrade, maturityDate: '2026-08-31' }).map(formatDateOnly);
    expect(dates).toContain('2026-02-28');
    expect(dates).toContain('2025-08-31');
    expect(dates).not.toContain('2026-03-03');
  });
});

describe('accrued interest and PnL', () => {
  it('uses stored accrued interest only for the purchase settlement', () => {
    const trade = { ...couponTrade, accruedInterestPer100: 1.25 };
    expect(getPurchaseAccruedInterestPer100(trade)).toBe(1.25);
    expect(calculateAccruedInterestPer100(trade, '2026-04-15')).not.toBe(1.25);
  });

  it('treats legacy tradeDate and closeDate fields as settlement dates', () => {
    const trade = {
      ...couponTrade,
      tradeDate: '2026-03-02',
      cleanPrice: 100,
      commission: 0,
      status: 'closed',
      closeDate: '2026-03-03',
      closePrice: 100,
      closeCommission: 0,
    };
    const purchaseAccrued = calculateAccruedInterestPer100(trade, trade.tradeDate);
    const closeAccrued = calculateAccruedInterestPer100(trade, trade.closeDate);

    expect(getPurchaseAccruedInterestPer100(trade)).toBeCloseTo(purchaseAccrued, 10);
    expect(calculateClosedTradePricePnl(trade)).toBeCloseTo(
      ((closeAccrued - purchaseAccrued) * trade.faceValue) / 100,
      10,
    );
  });

  it('resets accrued interest to zero on a coupon date', () => {
    expect(calculateAccruedInterestPer100(couponTrade, '2026-07-15')).toBe(0);
  });

  it('includes purchase and close accrued interest in realized PnL', () => {
    const trade = {
      ...couponTrade,
      accruedInterestPer100: 1,
      status: 'closed',
      closeDate: '2026-05-15',
      closePrice: 101,
      closeAccruedInterestPer100: 2,
      closeCommission: 2,
    };
    expect(calculateClosedTradePricePnl(trade)).toBeCloseTo(17, 8);
  });

  it('deducts purchase accrued interest from maturity settlement PnL', () => {
    const trade = { ...couponTrade, cleanPrice: 99, accruedInterestPer100: 1 };
    expect(calculateMaturedTradePricePnl(trade)).toBeCloseTo(-1, 8);
  });

  it('uses scheduled coupon cashflows for hold-to-maturity profit and breakeven price', () => {
    const trade = {
      ...couponTrade,
      tradeDate: '2026-07-14',
      maturityDate: '2026-07-15',
      commission: 0,
    };
    const quote = calculateHoldToMaturityQuote(trade, trade.tradeDate);

    expect(quote.couponEstimate).toBe(20);
    expect(quote.maturityProfit).toBeCloseTo(0.1104972376, 8);
    expect(quote.breakevenPrice).toBeCloseTo(100.0110497238, 8);
  });
});

describe('Treasury Bill investment yield', () => {
  it('matches the Treasury 52-week bill quadratic example', () => {
    const valuationDate = '1990-06-07';
    const maturityDate = '1991-06-06';
    const officialYield = 8.2373244;

    expect(getTBillInvestmentYield(92.265, 364, valuationDate)).toBeCloseTo(officialYield, 7);
    expect(getTBillPriceFromInvestmentYield(officialYield, 364, valuationDate)).toBeCloseTo(92.265, 6);
    expect(yieldToPrice({ type: 't-bill', maturityDate }, officialYield, valuationDate)).toBeCloseTo(92.265, 6);
    expect(solveYTMFromPrice({ type: 't-bill', maturityDate }, 92.265, valuationDate)).toBeCloseTo(officialYield, 7);
  });

  it('uses the simple Treasury formula for bills of not more than half a year', () => {
    expect(getTBillInvestmentYield(99.559444, 20, '1990-06-01')).toBeCloseTo(8.076, 3);
  });

  it('uses a 366-day basis when the following year includes February 29', () => {
    expect(getTBillYearBasis('2023-06-01')).toBe(366);
    expect(getTBillYearBasis('2024-06-01')).toBe(365);
    expect(getTBillYearBasis('2028-02-28')).toBe(366);
    // The year after 29 February ends on 28 February and holds no leap day.
    expect(getTBillYearBasis('2028-02-29')).toBe(365);

    const expectedYield = ((100 - 98) / 98) * (366 / 90) * 100;
    const investmentYield = getTBillInvestmentYield(98, 90, '2023-06-01');
    expect(investmentYield).toBeCloseTo(expectedYield, 10);
    expect(getTBillPriceFromInvestmentYield(investmentYield, 90, '2023-06-01')).toBeCloseTo(98, 10);
  });
});

describe('street-convention coupon yields', () => {
  const note = (maturityDate, couponRate) => ({ type: 't-note', maturityDate, couponRate, couponFrequency: 2 });

  it('prices a note at par on a coupon date when the yield equals the coupon', () => {
    // Periods alternate between 181 and 184 days; a fixed 182.625-day period would miss par.
    expect(yieldToPrice(note('2028-11-15', 4.125), 4.125, '2026-11-15')).toBeCloseTo(100, 10);
  });

  it('discounts with the actual length of the current coupon period', () => {
    // Reference values from an independent street-convention implementation.
    expect(yieldToPrice(note('2027-02-28', 0.5), 4.3, '2026-08-28')).toBeCloseTo(98.3558716951, 9);
    expect(yieldToPrice(note('2036-08-15', 4.25), 4.1, '2026-10-11')).toBeCloseTo(101.8587697645, 9);
  });

  it('uses a simple money-market yield in the final coupon period', () => {
    const finalPeriodNote = note('2027-02-28', 4);
    expect(yieldToPrice(finalPeriodNote, 4.3, '2026-12-28')).toBeCloseTo(101.2542984539, 9);
    // y = ((redemption + coupon) / dirty - 1) * f * E / DSC with E = 181 and DSC = 62 days.
    const expectedYield = ((102 / 101.4) - 1) * 2 * (181 / 62) * 100;
    expect(solveYTMFromPrice(finalPeriodNote, 101.4, toDateAtMidnight('2026-12-28'))).toBeCloseTo(expectedYield, 8);
  });

  it('round-trips yields through prices across maturities', () => {
    for (const [maturityDate, couponRate, settlement] of [
      ['2026-11-30', 4.25, '2026-10-11'],
      ['2028-11-15', 4.125, '2026-10-11'],
      ['2045-05-15', 4.625, '2026-03-02'],
    ]) {
      const bond = note(maturityDate, couponRate);
      const price = yieldToPrice(bond, 4.4, settlement);
      expect(solveYTMFromPrice(bond, price, toDateAtMidnight(settlement))).toBeCloseTo(4.4, 8);
    }
  });
});

describe('purchase yield', () => {
  const bill = {
    type: 't-bill', tradeDate: '2026-07-09', maturityDate: '2027-01-07', cleanPrice: 98,
    currentMarketPrice: 99.5, priceUpdatedAt: '2026-10-01', couponRate: 0, couponFrequency: 0,
  };
  const note = {
    type: 't-note', tradeDate: '2026-08-15', maturityDate: '2031-08-15', cleanPrice: 100,
    currentMarketPrice: 95, priceUpdatedAt: '2026-10-01', couponRate: 4, couponFrequency: 2,
  };

  it('uses the purchase price and date, not the latest quote', () => {
    // (100 - 98) / 98 x 365 / 182
    expect(getPurchaseYTM(bill)).toBeCloseTo(4.09285, 4);
    expect(getPurchaseYTM(note)).toBeCloseTo(4, 6);
    expect(getTradeYTM(note, '2026-10-11')).toBeGreaterThan(5);
  });

  it('honours the accrued interest recorded at purchase', () => {
    expect(getPurchaseYTM({ ...note, accruedInterestPer100: 1 })).toBeLessThan(4);
  });

  it('returns nothing for unusable terms', () => {
    expect(getPurchaseYTM({ ...note, cleanPrice: 0 })).toBeNull();
    expect(getPurchaseYTM({ ...note, tradeDate: '2031-08-15' })).toBeNull();
    expect(getPurchaseYTM({ ...note, type: 'tips' })).toBeNull();
  });
});

describe('unsupported TIPS protection', () => {
  const tipsTrade = { ...couponTrade, type: 'tips' };

  it('does not claim TIPS calculation support', () => {
    expect(isSupportedTreasuryType(tipsTrade)).toBe(false);
    expect(generateAllCoupons(tipsTrade)).toEqual([]);
    expect(calculateClosedTradePricePnl({ ...tipsTrade, status: 'closed' })).toBeNull();
  });

  it('preserves valid legacy TIPS fields during routine active-trade writes', () => {
    const normalized = normalizeTradeForStorage({
      ...tipsTrade,
      cusip: '912810TIPS',
      accruedInterestPer100: 1.25,
      fredEstimatedPrice: 99.75,
      fredEstimatedAt: '2026-09-17',
      fredPricingSignature: 'tips|2030-07-15|4|2',
      priceUpdatedAt: '2026-09-18',
      deletedAt: '2026-09-20T01:02:03.000Z',
    });

    expect(normalized.accruedInterestPer100).toBe(1.25);
    expect(normalized.fredEstimatedPrice).toBe(99.75);
    expect(normalized.fredEstimatedAt).toBe('2026-09-17');
    expect(normalized.fredPricingSignature).toBe('tips|2030-07-15|4|2');
    expect(normalized.priceUpdatedAt).toBe('2026-09-18');
    expect(normalized.deletedAt).toBe('2026-09-20T01:02:03.000Z');
  });

  it('preserves valid legacy TIPS close and accrued-interest fields', () => {
    const normalized = normalizeTradeForStorage({
      ...tipsTrade,
      cusip: '912810TIPS',
      accruedInterestPer100: 1.25,
      status: 'closed',
      closeDate: '2026-09-18',
      closePrice: 101,
      closeCommission: 2,
      closeAccruedInterestPer100: 1.75,
    });

    expect(normalized).toMatchObject({
      accruedInterestPer100: 1.25,
      closeDate: '2026-09-18',
      closePrice: 101,
      closeCommission: 2,
      closeAccruedInterestPer100: 1.75,
    });
    expect(calculateClosedTradePricePnl(normalized)).toBeNull();
  });
});

describe('trade normalization', () => {
  it('stores T-Bills without coupon fields', () => {
    const trade = normalizeTradeForStorage({
      ...couponTrade,
      type: 't-bill',
      couponRate: 4,
      couponFrequency: 2,
      accruedInterestPer100: 1,
    });
    expect(trade.couponRate).toBe(0);
    expect(trade.couponFrequency).toBe(0);
    expect(trade).not.toHaveProperty('accruedInterestPer100');
  });

  it('keeps only the documented Firestore schema and valid optional values', () => {
    const trade = normalizeTradeForStorage({
      ...couponTrade,
      cusip: ' 91282ABC1 ',
      unexpected: 'must not reach Firestore',
      fredEstimatedPrice: '99.75',
      fredEstimatedAt: '2026-09-03',
      fredPricingSignature: 't-note|2030-07-15|4|2',
      deletedAt: '2026-09-06T04:00:00Z',
    });

    expect(trade.cusip).toBe('91282ABC1');
    expect(trade).not.toHaveProperty('unexpected');
    expect(trade.fredEstimatedPrice).toBe(99.75);
    expect(trade.fredEstimatedAt).toBe('2026-09-03');
    expect(trade.deletedAt).toBe('2026-09-06T04:00:00.000Z');
  });

  it('does not invent close terms for a closed trade', () => {
    const trade = normalizeTradeForStorage({ ...couponTrade, status: 'closed' });
    expect(trade.closeDate).toBe('');
    expect(trade.closePrice).toBeNaN();
    expect(trade.closeCommission).toBe(0);
  });
});

describe('market price quote date', () => {
  const bill = {
    id: 'bill-1',
    type: 't-bill',
    side: 'buy',
    tradeDate: '2026-01-08',
    maturityDate: '2027-01-07',
    faceValue: 100000,
    cleanPrice: 98,
    currentMarketPrice: 98,
    couponRate: 0,
    couponFrequency: 0,
    commission: 0,
    status: 'active',
  };

  it('keeps the yield of an unchanged quote stable instead of drifting towards maturity', () => {
    const atPurchase = getTradeYTM(bill, '2026-01-08');
    expect(atPurchase).toBeCloseTo(getTBillInvestmentYield(98, 364, '2026-01-08'), 10);
    expect(getTradeYTM(bill, '2026-12-20')).toBeCloseTo(atPurchase, 10);
  });

  it('values an updated quote on its own quote date', () => {
    const updated = { ...bill, currentMarketPrice: 99.5, priceUpdatedAt: '2026-10-01' };
    expect(getTradeYTM(updated, '2026-10-11')).toBeCloseTo(
      getTBillInvestmentYield(99.5, 98, '2026-10-01'),
      10,
    );
  });

  it('stops quoting a yield once the position has matured', () => {
    expect(getTradeYTM(bill, '2027-01-07')).toBeNull();
  });

  it('dates legacy quotes only when the price is still the purchase price', () => {
    expect(getMarketPriceAsOf(bill)).toBe('2026-01-08');
    expect(getMarketPriceAsOf({ ...bill, currentMarketPrice: 99 })).toBeNull();
    expect(getMarketPriceAsOf({ ...bill, currentMarketPrice: 99, priceUpdatedAt: '2026-09-30' })).toBe('2026-09-30');
  });

  it('flags quotes older than a week or without a known date', () => {
    const quoted = { ...bill, currentMarketPrice: 99, priceUpdatedAt: '2026-10-01' };
    expect(getMarketPriceAgeDays(quoted, '2026-10-08')).toBe(7);
    expect(isMarketPriceStale(quoted, '2026-10-08')).toBe(false);
    expect(isMarketPriceStale(quoted, '2026-10-09')).toBe(true);
    expect(isMarketPriceStale({ ...bill, currentMarketPrice: 99 }, '2026-10-09')).toBe(true);
  });
});

describe('coupon generation', () => {
  it('uses deterministic calendar-date identifiers', () => {
    const coupons = generateAllCoupons({
      ...couponTrade,
      tradeDate: '2026-01-15',
      maturityDate: '2027-01-15',
    });
    expect(coupons.map((coupon) => coupon.dateStr)).toEqual(['2026-07-15', '2027-01-15']);
    expect(coupons.map((coupon) => coupon.id)).toEqual(['note-1-2026-07-15', 'note-1-2027-01-15']);
  });
});

describe('accrued interest input', () => {
  it.each(['', '  ', null, undefined, 0, '0', '0.493215'])('accepts %j', (value) => {
    expect(isValidAccruedInterestInput(value)).toBe(true);
  });

  it.each([-1, '-0.5', 'abc', Number.NaN])('rejects %j', (value) => {
    expect(isValidAccruedInterestInput(value)).toBe(false);
  });
});
