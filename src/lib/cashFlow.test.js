import { describe, expect, it } from 'vitest';
import { buildCashFlowForecast } from './cashFlow.js';

const makeTrade = (overrides = {}) => ({
  id: 'note', cusip: 'NOTE', type: 't-note', side: 'buy', status: 'active',
  tradeDate: '2026-02-01', maturityDate: '2030-01-15', faceValue: 10000,
  cleanPrice: 99, couponRate: 4, couponFrequency: 2, ...overrides,
});
const makeBill = (overrides = {}) => makeTrade({
  id: 'bill', cusip: 'BILL', type: 't-bill', couponRate: 0, couponFrequency: 0,
  maturityDate: '2027-03-04', faceValue: 50000, ...overrides,
});
const eventsOf = (forecast) => forecast.months.flatMap(({ events }) => events.map(({ dateStr, kind, amount }) => [dateStr, kind, amount]));

describe('rolling cash flow forecast', () => {
  it('keeps showing next year\'s coupons at the end of December', () => {
    const forecast = buildCashFlowForecast([makeTrade()], '2026-12-24');
    expect(eventsOf(forecast)).toEqual([['2027-01-15', 'coupon', 200], ['2027-07-15', 'coupon', 200]]);
  });

  it('adds principal at maturity and separates it from interest', () => {
    const maturing = makeTrade({ maturityDate: '2027-01-15' });
    const forecast = buildCashFlowForecast([makeBill(), maturing], '2026-12-24');
    expect(forecast).toMatchObject({ couponTotal: 200, principalTotal: 60000, total: 60200, count: 3 });
    expect(forecast.months.map(({ month, total }) => [month, total])).toEqual([['2027-01', 10200], ['2027-03', 50000]]);
  });

  it('lists every month in the window, with interest and principal kept apart', () => {
    const { calendar } = buildCashFlowForecast([makeBill(), makeTrade()], '2026-12-31');
    expect(calendar.map(({ month }) => month)).toEqual([
      '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06',
      '2027-07', '2027-08', '2027-09', '2027-10', '2027-11', '2027-12',
    ]);
    expect(calendar[0]).toEqual({ month: '2026-12', coupon: 0, principal: 0 });
    expect(calendar[1]).toEqual({ month: '2027-01', coupon: 200, principal: 0 });
    expect(calendar[3]).toEqual({ month: '2027-03', coupon: 0, principal: 50000 });
  });

  it('excludes today and includes the last day of the window', () => {
    const bill = (id, maturityDate) => makeBill({ id, maturityDate });
    const forecast = buildCashFlowForecast([
      bill('a', '2026-12-24'), bill('b', '2026-12-25'), bill('c', '2027-12-24'), bill('d', '2027-12-25'),
    ], '2026-12-24');
    expect(eventsOf(forecast).map(([date]) => date)).toEqual(['2026-12-25', '2027-12-24']);
  });

  it('treats payments on short positions as outflows', () => {
    const forecast = buildCashFlowForecast([makeTrade({ side: 'sell', maturityDate: '2027-01-15' })], '2026-12-24');
    expect(forecast).toMatchObject({ couponTotal: -200, principalTotal: -10000 });
  });

  it('ignores principal on closed positions and unsupported TIPS', () => {
    const closed = makeBill({ status: 'closed', closeDate: '2026-12-01', closePrice: 99 });
    expect(buildCashFlowForecast([closed, makeTrade({ type: 'tips' })], '2026-12-24')).toMatchObject({ count: 0, total: 0, months: [] });
  });
});
