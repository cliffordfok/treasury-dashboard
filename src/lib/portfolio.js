import {
  calculateActiveUnrealizedPnl,
  calculateClosedTradePricePnl,
  calculateForwardDaysBetween,
  calculateMaturedTradePricePnl,
  generateAllCoupons,
  getCurrentAccruedInterestPer100,
  getDirtyPrice,
  getTradeYTM,
  isClosePending,
  isCouponTreasury,
  toDateAtMidnight,
} from './treasuryMath.js';

const getPositionSign = (trade) => (trade.side === 'sell' ? -1 : 1);

// Interest a position earns in a year at its current rate. A T-Bill has no coupon:
// its interest is the discount to face value, spread over the days it is held.
const getAnnualInterest = (trade) => {
  const faceValue = Number(trade.faceValue) || 0;
  if (isCouponTreasury(trade)) return faceValue * ((Number(trade.couponRate) || 0) / 100);
  const purchasePrice = Number(trade.cleanPrice);
  const days = calculateForwardDaysBetween(trade.tradeDate, trade.maturityDate);
  if (trade.type !== 't-bill' || !(purchasePrice > 0) || !(days > 0)) return 0;
  return faceValue * ((100 - purchasePrice) / 100) * (365 / days);
};

export const calculatePortfolioMetrics = ({
  activeTrades = [],
  maturedTrades = [],
  closedTrades = [],
  receivedCoupons = [],
  valuationDate,
}) => {
  let totalMarketValue = 0;
  let totalAccruedInterest = 0;
  let totalUnrealizedPnL = 0;
  let annualInterest = 0;
  let signedYieldExposure = 0;
  let grossYieldExposure = 0;

  let totalRealizedPnL = receivedCoupons.reduce((total, coupon) => total + coupon.amount, 0);
  // A close is realized on its settlement date; until then its locked-in result
  // stays unrealized. Coupons still due before then belong to that result too, or
  // the overall profit would dip until they are paid.
  const valuation = toDateAtMidnight(valuationDate);
  let pendingCloseCount = 0;
  let pendingClosePnL = 0;
  closedTrades.forEach((trade) => {
    const pnl = calculateClosedTradePricePnl(trade) ?? 0;
    if (isClosePending(trade, valuationDate)) {
      pendingCloseCount += 1;
      pendingClosePnL += generateAllCoupons(trade)
        .filter((coupon) => coupon.date > valuation)
        .reduce((total, coupon) => total + coupon.amount, pnl);
    } else {
      totalRealizedPnL += pnl;
    }
  });
  totalUnrealizedPnL += pendingClosePnL;
  maturedTrades.forEach((trade) => { totalRealizedPnL += calculateMaturedTradePricePnl(trade) ?? 0; });

  activeTrades.forEach((trade) => {
    const cleanPrice = Number(trade.currentMarketPrice);
    if (!Number.isFinite(cleanPrice) || cleanPrice <= 0) return;
    const faceValue = Number(trade.faceValue) || 0;
    const sign = getPositionSign(trade);
    const accruedInterestPer100 = getCurrentAccruedInterestPer100(trade, valuationDate);

    totalMarketValue += ((cleanPrice * faceValue) / 100) * sign;
    totalAccruedInterest += ((accruedInterestPer100 * faceValue) / 100) * sign;
    totalUnrealizedPnL += calculateActiveUnrealizedPnl(trade, valuationDate) ?? 0;
    annualInterest += getAnnualInterest(trade) * sign;

    const ytm = getTradeYTM(trade, valuationDate);
    const dirtyPrice = getDirtyPrice(cleanPrice, accruedInterestPer100);
    if (ytm == null || dirtyPrice == null) return;
    const exposure = (dirtyPrice * faceValue) / 100;
    // A short position pays its yield, so it subtracts carry. Weighting by gross
    // exposure keeps the figure bounded when long and short positions offset.
    signedYieldExposure += ytm * exposure * sign;
    grossYieldExposure += exposure;
  });

  return {
    totalMarketValue,
    totalAccruedInterest,
    totalFullMarketValue: totalMarketValue + totalAccruedInterest,
    totalUnrealizedPnL,
    totalRealizedPnL,
    pendingCloseCount,
    pendingClosePnL,
    totalWeightYTM: grossYieldExposure > 0 ? signedYieldExposure / grossYieldExposure : null,
    monthlyAvgIncome: annualInterest / 12,
  };
};
