import {
  addMonthsClamped,
  generateAllCoupons,
  isSupportedTreasuryType,
  toDateAtMidnight,
} from './treasuryMath.js';

export const CASH_FLOW_MONTHS = 12;

const getPrincipalRepayment = (trade) => {
  const date = toDateAtMidnight(trade.maturityDate);
  const faceValue = Number(trade.faceValue);
  if (trade.status === 'closed' || !date || !Number.isFinite(faceValue) || faceValue <= 0) return [];
  return [{
    id: `${trade.id}-principal`,
    kind: 'principal',
    cusip: trade.cusip || trade.type.toUpperCase(),
    date,
    dateStr: trade.maturityDate,
    amount: faceValue * (trade.side === 'sell' ? -1 : 1),
  }];
};

// Coupons and principal due after the valuation date, up to and including the
// same day `months` later. A rolling window keeps January visible in December.
// Short positions pay these amounts, so they count as negative.
export const buildCashFlowForecast = (trades, valuationDate, months = CASH_FLOW_MONTHS) => {
  const start = toDateAtMidnight(valuationDate);
  const end = addMonthsClamped(start, months);
  const events = !end ? [] : trades
    .filter(isSupportedTreasuryType)
    .flatMap((trade) => [
      ...generateAllCoupons(trade).map((coupon) => ({ ...coupon, kind: 'coupon' })),
      ...getPrincipalRepayment(trade),
    ])
    .filter(({ date }) => date > start && date <= end)
    .sort((a, b) => a.date - b.date || a.kind.localeCompare(b.kind) || a.cusip.localeCompare(b.cusip));

  const byMonth = new Map();
  let couponTotal = 0;
  let principalTotal = 0;
  events.forEach((event) => {
    if (event.kind === 'coupon') couponTotal += event.amount;
    else principalTotal += event.amount;
    const key = event.dateStr.slice(0, 7);
    if (!byMonth.has(key)) byMonth.set(key, { month: key, total: 0, events: [] });
    const group = byMonth.get(key);
    group.total += event.amount;
    group.events.push(event);
  });

  return {
    couponTotal,
    principalTotal,
    total: couponTotal + principalTotal,
    count: events.length,
    months: [...byMonth.values()],
  };
};
