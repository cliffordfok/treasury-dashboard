import { describe, expect, it } from 'vitest';
import { calculatePortfolioMetrics } from './portfolio.js';
import { generateAllCoupons, getTradeYTM } from './treasuryMath.js';

const makeBill = (overrides = {}) => ({
  id: 'bill-1',
  type: 't-bill',
  side: 'buy',
  tradeDate: '2026-07-09',
  maturityDate: '2027-01-07',
  faceValue: 100000,
  cleanPrice: 98,
  currentMarketPrice: 98,
  couponRate: 0,
  couponFrequency: 0,
  commission: 0,
  status: 'active',
  ...overrides,
});

describe('portfolio yield', () => {
  const valuationDate = '2026-10-11';

  it('matches the single-position yield for a long-only portfolio', () => {
    const bill = makeBill();
    const { totalWeightYTM } = calculatePortfolioMetrics({ activeTrades: [bill], valuationDate });
    expect(totalWeightYTM).toBeCloseTo(getTradeYTM(bill, valuationDate), 10);
  });

  it('subtracts the carry paid on short positions instead of adding it', () => {
    const long = makeBill({ id: 'long', cleanPrice: 98, currentMarketPrice: 98 });
    const short = makeBill({ id: 'short', side: 'sell', cleanPrice: 97.5, currentMarketPrice: 97.5 });
    const longYield = getTradeYTM(long, valuationDate);
    const shortYield = getTradeYTM(short, valuationDate);
    const { totalWeightYTM } = calculatePortfolioMetrics({ activeTrades: [long, short], valuationDate });

    expect(shortYield).toBeGreaterThan(longYield);
    expect(totalWeightYTM).toBeLessThan(0);
    expect(totalWeightYTM).toBeCloseTo((longYield * 98 - shortYield * 97.5) / (98 + 97.5), 10);
  });

  it('averages coupons and T-Bill discounts into monthly interest', () => {
    // 2,000 discount over 182 days: 2,000 x 365 / 182 / 12 a month.
    const bill = makeBill();
    const note = makeBill({
      id: 'note', type: 't-note', maturityDate: '2030-07-09', faceValue: 60000, couponRate: 4, couponFrequency: 2,
    });
    const monthly = (activeTrades) => calculatePortfolioMetrics({ activeTrades, valuationDate }).monthlyAvgIncome;

    expect(monthly([bill])).toBeCloseTo(334.2491, 4);
    expect(monthly([note])).toBeCloseTo(200, 10);
    expect(monthly([bill, note])).toBeCloseTo(534.2491, 4);
    expect(monthly([makeBill({ side: 'sell' })])).toBeCloseTo(-334.2491, 4);
  });

  it('keeps T-Bill interest independent of later market prices', () => {
    const { monthlyAvgIncome } = calculatePortfolioMetrics({ activeTrades: [makeBill({ currentMarketPrice: 99.6 })], valuationDate });
    expect(monthlyAvgIncome).toBeCloseTo(334.2491, 4);
  });

  it('returns no yield when there is no priced active position', () => {
    expect(calculatePortfolioMetrics({ activeTrades: [], valuationDate }).totalWeightYTM).toBeNull();
  });

  it('nets clean and accrued market value by position direction', () => {
    const long = makeBill({ id: 'long', faceValue: 2000, currentMarketPrice: 99 });
    const short = makeBill({ id: 'short', side: 'sell', faceValue: 1000, currentMarketPrice: 99 });
    const metrics = calculatePortfolioMetrics({
      activeTrades: [long, short],
      receivedCoupons: [{ amount: 20 }, { amount: -5 }],
      valuationDate,
    });
    expect(metrics.totalMarketValue).toBeCloseTo(990, 10);
    expect(metrics.totalFullMarketValue).toBeCloseTo(990, 10);
    expect(metrics.totalRealizedPnL).toBe(15);
  });
});

describe('closes awaiting settlement', () => {
  const closed = makeBill({ status: 'closed', closeDate: '2026-10-13', closePrice: 99, closeCommission: 5 });
  const metricsOn = (valuationDate) => calculatePortfolioMetrics({ closedTrades: [closed], valuationDate });

  it('keeps the locked-in result unrealized until the settlement date', () => {
    expect(metricsOn('2026-10-12')).toMatchObject({
      totalUnrealizedPnL: 995, totalRealizedPnL: 0, pendingCloseCount: 1, pendingClosePnL: 995,
    });
  });

  it('keeps total profit steady across a coupon paid before settlement', () => {
    const note = {
      id: 'note', type: 't-note', side: 'buy', status: 'closed', tradeDate: '2026-05-15', maturityDate: '2031-05-15',
      faceValue: 100000, cleanPrice: 100, couponRate: 4, couponFrequency: 2, commission: 0,
      closeDate: '2026-11-17', closePrice: 100, closeCommission: 0,
    };
    const totalOn = (valuationDate) => {
      const receivedCoupons = generateAllCoupons(note).filter((coupon) => coupon.dateStr <= valuationDate);
      const metrics = calculatePortfolioMetrics({ closedTrades: [note], receivedCoupons, valuationDate });
      return metrics.totalUnrealizedPnL + metrics.totalRealizedPnL;
    };
    expect(totalOn('2026-11-13')).toBeCloseTo(2022.1, 1);
    expect(totalOn('2026-11-15')).toBeCloseTo(totalOn('2026-11-13'), 8);
    expect(totalOn('2026-11-17')).toBeCloseTo(totalOn('2026-11-13'), 8);
  });

  it('realizes it on the settlement date', () => {
    expect(metricsOn('2026-10-13')).toMatchObject({
      totalUnrealizedPnL: 0, totalRealizedPnL: 995, pendingCloseCount: 0, pendingClosePnL: 0,
    });
  });
});

describe('purchases awaiting settlement', () => {
  // The coupon paid on settlement day belongs to the seller.
  const note = {
    id: 'note', type: 't-note', side: 'buy', status: 'active', tradeDate: '2026-12-31', maturityDate: '2030-12-31',
    faceValue: 10000, cleanPrice: 100, currentMarketPrice: 100, couponRate: 4, couponFrequency: 2, commission: 0,
  };
  const metricsOn = (trade, valuationDate) => calculatePortfolioMetrics({ activeTrades: [trade], valuationDate });

  it.each(['buy', 'sell'])('shows no profit before a %s settles while the price is unchanged', (side) => {
    for (const valuationDate of ['2026-12-28', '2026-12-30', '2026-12-31']) {
      expect(metricsOn({ ...note, side }, valuationDate).totalUnrealizedPnL).toBeCloseTo(0, 10);
    }
  });

  it('counts only the price move and values the bond with the interest due at settlement', () => {
    const midPeriod = { ...note, tradeDate: '2026-10-13', currentMarketPrice: 100.5, accruedInterestPer100: 1.15, commission: 3 };
    const metrics = metricsOn(midPeriod, '2026-10-09');
    expect(metrics.totalUnrealizedPnL).toBeCloseTo(47, 10);
    expect(metrics.totalAccruedInterest).toBeCloseTo(115, 10);
    expect(metrics.totalFullMarketValue).toBeCloseTo(10165, 10);
  });

  it('accrues from the valuation date once settled', () => {
    // 1 of 181 days into the period: 10,000 x 2% / 181.
    expect(metricsOn(note, '2027-01-01').totalUnrealizedPnL).toBeCloseTo(200 / 181, 10);
  });
});
