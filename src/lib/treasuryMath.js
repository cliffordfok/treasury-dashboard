export const MS_PER_DAY = 1000 * 60 * 60 * 24;

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SUPPORTED_TREASURY_TYPES = new Set(['t-bill', 't-note', 't-bond']);

const padDatePart = (value) => String(value).padStart(2, '0');

export const formatDateOnly = (value) => {
  const date = value instanceof Date ? value : toDateAtMidnight(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())}`;
};

export const toDateAtMidnight = (value) => {
  if (value === null || value === undefined || value === '') return null;

  if (typeof value === 'string') {
    const match = ISO_DATE_PATTERN.exec(value);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const date = new Date(year, month - 1, day);
      if (
        date.getFullYear() !== year
        || date.getMonth() !== month - 1
        || date.getDate() !== day
      ) return null;
      date.setHours(0, 0, 0, 0);
      return date;
    }
  }

  const date = value instanceof Date ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
};

export const isValidISODate = (value) => {
  if (!ISO_DATE_PATTERN.test(String(value || ''))) return false;
  const date = toDateAtMidnight(value);
  return Boolean(date && formatDateOnly(date) === value);
};

const getDayNumber = (value) => {
  const date = toDateAtMidnight(value);
  if (!date) return null;
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / MS_PER_DAY;
};

export const calculateForwardDaysBetween = (date1, date2) => {
  const start = getDayNumber(date1);
  const end = getDayNumber(date2);
  if (start == null || end == null) return null;
  return end - start;
};

export const calculateDaysBetween = (date1, date2) => {
  const days = calculateForwardDaysBetween(date1, date2);
  return days == null ? null : Math.abs(days);
};

export const isMatured = (maturityDate, valuationDate = new Date()) => {
  const maturity = toDateAtMidnight(maturityDate);
  const valuation = toDateAtMidnight(valuationDate);
  return Boolean(maturity && valuation && maturity <= valuation);
};

const getDaysInMonth = (year, month) => new Date(year, month + 1, 0).getDate();

export const addMonthsClamped = (value, months, anchorDay, preserveEndOfMonth) => {
  const date = toDateAtMidnight(value);
  if (!date || !Number.isInteger(months)) return null;

  const sourceLastDay = getDaysInMonth(date.getFullYear(), date.getMonth());
  const shouldPreserveEndOfMonth = preserveEndOfMonth ?? date.getDate() === sourceLastDay;
  const requestedDay = anchorDay ?? date.getDate();
  const monthIndex = date.getFullYear() * 12 + date.getMonth() + months;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const targetLastDay = getDaysInMonth(targetYear, targetMonth);
  const targetDay = shouldPreserveEndOfMonth
    ? targetLastDay
    : Math.min(requestedDay, targetLastDay);

  return new Date(targetYear, targetMonth, targetDay);
};

export const isSupportedTreasuryType = (tradeOrType) => {
  const type = typeof tradeOrType === 'string' ? tradeOrType : tradeOrType?.type;
  return SUPPORTED_TREASURY_TYPES.has(type);
};

export const isCouponTreasury = (trade) => trade?.type === 't-note' || trade?.type === 't-bond';

export const getCouponDates = (trade) => {
  if (!isCouponTreasury(trade)) return [];
  const maturityDate = toDateAtMidnight(trade.maturityDate);
  const frequency = Number(trade.couponFrequency);
  if (!maturityDate || !Number.isInteger(frequency) || frequency <= 0 || 12 % frequency !== 0) return [];

  const intervalMonths = 12 / frequency;
  const anchorDay = maturityDate.getDate();
  const preserveEndOfMonth = anchorDay === getDaysInMonth(maturityDate.getFullYear(), maturityDate.getMonth());
  const dates = [];

  for (let index = 0; index <= frequency * 50; index += 1) {
    dates.push(addMonthsClamped(maturityDate, -index * intervalMonths, anchorDay, preserveEndOfMonth));
  }

  return dates.filter(Boolean).sort((a, b) => a - b);
};

const isSameDate = (date1, date2) => formatDateOnly(date1) === formatDateOnly(date2);

export const getPreviousNextCouponDates = (trade, settlementDate) => {
  if (!isCouponTreasury(trade)) return null;
  const settlement = toDateAtMidnight(settlementDate);
  const maturityDate = toDateAtMidnight(trade.maturityDate);
  if (!settlement || !maturityDate || settlement >= maturityDate) return null;

  const schedule = getCouponDates(trade);
  for (let index = 0; index < schedule.length - 1; index += 1) {
    const previous = schedule[index];
    const next = schedule[index + 1];
    if (isSameDate(previous, settlement) || (previous < settlement && settlement < next)) {
      return { previous, next };
    }
  }
  return null;
};

export const calculateAccruedInterestPer100 = (trade, settlementDate) => {
  if (!isCouponTreasury(trade)) return 0;
  const couponRate = Number(trade.couponRate);
  const frequency = Number(trade.couponFrequency);
  if (!Number.isFinite(couponRate) || couponRate <= 0 || !Number.isFinite(frequency) || frequency <= 0) return 0;

  const couponWindow = getPreviousNextCouponDates(trade, settlementDate);
  if (!couponWindow) return 0;
  const daysAccrued = calculateForwardDaysBetween(couponWindow.previous, settlementDate);
  const daysInPeriod = calculateForwardDaysBetween(couponWindow.previous, couponWindow.next);
  if (daysAccrued == null || daysAccrued < 0 || !daysInPeriod || daysInPeriod <= 0) return 0;
  return (couponRate / frequency) * (daysAccrued / daysInPeriod);
};

// A close recorded ahead of its settlement date is agreed but not yet settled.
export const isClosePending = (trade, valuationDate) => (
  trade?.status === 'closed' && calculateForwardDaysBetween(valuationDate, trade.closeDate) > 0
);

// Blank means "calculate it"; anything else must be a non-negative number.
export const isValidAccruedInterestInput = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return true;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0;
};

const getStoredAccruedInterest = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

export const getPurchaseAccruedInterestPer100 = (trade) => {
  if (!isCouponTreasury(trade)) return 0;
  // Legacy storage calls this field tradeDate, but it represents settlement date.
  return getStoredAccruedInterest(trade.accruedInterestPer100)
    ?? calculateAccruedInterestPer100(trade, trade.tradeDate);
};

export const getCloseAccruedInterestPer100 = (trade) => {
  if (!isCouponTreasury(trade)) return 0;
  // Legacy storage calls this field closeDate, but it represents settlement date.
  return getStoredAccruedInterest(trade.closeAccruedInterestPer100)
    ?? calculateAccruedInterestPer100(trade, trade.closeDate);
};

// Accrued interest in a position's current full price. Until a purchase settles
// it is the amount payable at settlement; using today's would book a false gain
// or loss, close to a whole coupon when a payment date falls in between.
export const getCurrentAccruedInterestPer100 = (trade, valuationDate) => (
  calculateForwardDaysBetween(valuationDate, trade?.tradeDate) > 0
    ? getPurchaseAccruedInterestPer100(trade)
    : calculateAccruedInterestPer100(trade, valuationDate)
);

export const getQuotedAccruedInterestPer100 = (trade, settlementDate) => {
  if (!isCouponTreasury(trade)) return 0;
  return getStoredAccruedInterest(trade.accruedInterestPer100)
    ?? calculateAccruedInterestPer100(trade, settlementDate);
};

export const getDirtyPrice = (cleanPrice, accruedInterestPer100) => {
  const clean = Number(cleanPrice);
  const accrued = Number(accruedInterestPer100);
  if (!Number.isFinite(clean) || clean <= 0) return null;
  return clean + (Number.isFinite(accrued) ? accrued : 0);
};

export const calculateHoldToMaturityQuote = (trade, settlementDate) => {
  if (!isSupportedTreasuryType(trade)) return null;

  const faceValue = Number(trade.faceValue);
  const cleanPrice = Number(trade.cleanPrice);
  const commission = Number(trade.commission || 0);
  const settlement = toDateAtMidnight(settlementDate);
  const maturity = toDateAtMidnight(trade.maturityDate);
  if (
    !Number.isFinite(faceValue) || faceValue <= 0
    || !Number.isFinite(cleanPrice) || cleanPrice <= 0
    || !Number.isFinite(commission) || commission < 0
    || !settlement || !maturity || maturity <= settlement
  ) return null;

  const accruedInterestPer100 = getQuotedAccruedInterestPer100(trade, settlement);
  const dirtyPrice = getDirtyPrice(cleanPrice, accruedInterestPer100);
  if (dirtyPrice == null) return null;

  const couponIncome = generateAllCoupons({
    ...trade,
    id: trade.id || 'hold-to-maturity-quote',
    side: 'buy',
    status: 'active',
    tradeDate: formatDateOnly(settlement),
  }).reduce((total, coupon) => total + coupon.amount, 0);
  const cleanPrincipalCost = (cleanPrice * faceValue) / 100;
  const accruedInterestValue = (accruedInterestPer100 * faceValue) / 100;
  const principalCost = (dirtyPrice * faceValue) / 100;
  const totalCost = principalCost + commission;
  const redemptionValue = faceValue;
  const maturityProceeds = redemptionValue + couponIncome;

  return {
    accruedInterestPer100,
    accruedInterestValue,
    dirtyPrice,
    priceWithCommission: dirtyPrice + ((commission / faceValue) * 100),
    cleanPrincipalCost,
    principalCost,
    totalCost,
    redemptionValue,
    couponEstimate: couponIncome,
    maturityProfit: maturityProceeds - totalCost,
    breakevenPrice: (((maturityProceeds - commission) / faceValue) * 100) - accruedInterestPer100,
  };
};

export const getMarketYTMFromCurve = (curve, years) => {
  if (!curve?.points?.length || !Number.isFinite(years) || years <= 0) return null;
  const points = [...curve.points].sort((a, b) => a.years - b.years);
  if (years <= points[0].years) return points[0].yield;
  if (years >= points[points.length - 1].years) return points[points.length - 1].yield;
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index];
    const next = points[index + 1];
    if (years >= current.years && years <= next.years) {
      const ratio = (years - current.years) / (next.years - current.years);
      return current.yield + ratio * (next.yield - current.yield);
    }
  }
  return null;
};

// Treasury uses 366 days only when the year following the date contains
// 29 February; from 29 February itself that year ends on 28 February.
export const getTBillYearBasis = (valuationDate) => {
  const start = toDateAtMidnight(valuationDate);
  if (!start) return null;
  const oneYearLater = addMonthsClamped(start, 12, start.getDate(), false);
  return calculateForwardDaysBetween(start, oneYearLater);
};

export const getTBillInvestmentYield = (price, days, valuationDate = new Date()) => {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(days) || days <= 0) return null;
  const yearBasis = getTBillYearBasis(valuationDate);
  if (!yearBasis) return null;

  if (days <= yearBasis / 2) {
    return ((100 - price) / price) * (yearBasis / days) * 100;
  }

  const a = (days / (2 * yearBasis)) - 0.25;
  const b = days / yearBasis;
  const c = (price - 100) / price;
  const discriminant = (b * b) - (4 * a * c);
  if (a <= 0 || discriminant < 0) return null;
  const yieldDecimal = (-b + Math.sqrt(discriminant)) / (2 * a);
  return Number.isFinite(yieldDecimal) ? yieldDecimal * 100 : null;
};

export const getTBillPriceFromInvestmentYield = (investmentYieldPercent, days, valuationDate = new Date()) => {
  if (!Number.isFinite(investmentYieldPercent) || !Number.isFinite(days) || days <= 0) return null;
  const yearBasis = getTBillYearBasis(valuationDate);
  if (!yearBasis) return null;
  const investmentYield = investmentYieldPercent / 100;
  const denominator = days <= yearBasis / 2
    ? 1 + (investmentYield * days / yearBasis)
    : (1 + ((days - (yearBasis / 2)) * investmentYield / yearBasis))
      * (1 + (investmentYield / 2));
  return denominator > 0 ? 100 / denominator : null;
};

// Returns a function from yield (percent) to full price for one settlement date.
// The coupon schedule does not depend on the yield, so it is worked out once here
// rather than on every step of the yield search.
const createCouponPricer = (trade, valuation) => {
  const frequency = Number(trade.couponFrequency) || 2;
  const couponPerPeriod = (Number(trade.couponRate) || 0) / frequency;

  // Street convention: discount in whole coupon periods, with the first one
  // pro-rated by its actual length (DSC / E) rather than a fixed 365.25 / f days.
  const couponWindow = getPreviousNextCouponDates(trade, valuation);
  if (!couponWindow) return null;
  const remainingPayments = getCouponDates(trade).filter((date) => date > valuation).length;
  const daysInPeriod = calculateForwardDaysBetween(couponWindow.previous, couponWindow.next);
  const daysToNextCoupon = calculateForwardDaysBetween(valuation, couponWindow.next);
  if (remainingPayments === 0 || !daysInPeriod || daysInPeriod <= 0) return null;
  const firstPeriodFraction = daysToNextCoupon / daysInPeriod;

  return (marketYieldPercent) => {
    const yieldPerPeriod = marketYieldPercent / 100 / frequency;
    if (yieldPerPeriod <= -1) return null;

    // In the final coupon period the market quotes a simple (money-market) yield.
    if (remainingPayments === 1) {
      const discount = 1 + (yieldPerPeriod * firstPeriodFraction);
      return discount > 0 ? (100 + couponPerPeriod) / discount : null;
    }

    let price = 0;
    for (let period = 0; period < remainingPayments; period += 1) {
      price += couponPerPeriod / Math.pow(1 + yieldPerPeriod, firstPeriodFraction + period);
    }
    price += 100 / Math.pow(1 + yieldPerPeriod, firstPeriodFraction + remainingPayments - 1);
    return price;
  };
};

export const yieldToPrice = (trade, marketYieldPercent, valuationDate) => {
  if (!isSupportedTreasuryType(trade) || !Number.isFinite(marketYieldPercent)) return null;
  const valuation = toDateAtMidnight(valuationDate);
  const daysToMaturity = calculateForwardDaysBetween(valuation, trade.maturityDate);
  if (!valuation || !daysToMaturity || daysToMaturity <= 0) return null;
  if (trade.type === 't-bill') {
    return getTBillPriceFromInvestmentYield(marketYieldPercent, daysToMaturity, valuation);
  }
  return createCouponPricer(trade, valuation)?.(marketYieldPercent) ?? null;
};

export const solveYTMFromPrice = (trade, targetPrice, valuationDate) => {
  if (!isSupportedTreasuryType(trade) || !Number.isFinite(targetPrice) || targetPrice <= 0) return null;
  const valuation = toDateAtMidnight(valuationDate);
  const daysToMaturity = calculateForwardDaysBetween(valuation, trade.maturityDate);
  if (!daysToMaturity || daysToMaturity <= 0) return null;
  if (trade.type === 't-bill') {
    return getTBillInvestmentYield(targetPrice, daysToMaturity, valuation);
  }

  const priceAt = createCouponPricer(trade, valuation);
  if (!priceAt) return null;
  let low = -50;
  let high = 100;
  let lowPrice = priceAt(low);
  let highPrice = priceAt(high);
  if (lowPrice == null || highPrice == null) return null;

  while (lowPrice < targetPrice && low > -95) {
    low -= 25;
    lowPrice = priceAt(low);
    if (lowPrice == null) return null;
  }
  while (highPrice > targetPrice && high < 500) {
    high += 100;
    highPrice = priceAt(high);
    if (highPrice == null) return null;
  }
  if (targetPrice > lowPrice || targetPrice < highPrice) return null;

  for (let index = 0; index < 80; index += 1) {
    const mid = (low + high) / 2;
    const price = priceAt(mid);
    if (price == null) return null;
    if (price > targetPrice) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
};

export const STALE_MARKET_PRICE_DAYS = 7;

export const getMarketPriceAsOf = (trade) => {
  if (isValidISODate(trade?.priceUpdatedAt)) return trade.priceUpdatedAt;
  // Records saved before priceUpdatedAt existed still hold the purchase quote
  // when the market price was never edited; that quote is as of settlement.
  if (
    Number(trade?.currentMarketPrice) === Number(trade?.cleanPrice)
    && isValidISODate(trade?.tradeDate)
  ) return trade.tradeDate;
  return null;
};

export const getMarketPriceAgeDays = (trade, valuationDate) => {
  const asOf = getMarketPriceAsOf(trade);
  const days = asOf ? calculateForwardDaysBetween(asOf, valuationDate) : null;
  return days == null ? null : Math.max(0, days);
};

export const isMarketPriceStale = (trade, valuationDate) => {
  const ageDays = getMarketPriceAgeDays(trade, valuationDate);
  return ageDays == null || ageDays > STALE_MARKET_PRICE_DAYS;
};

export const getTradeYTM = (trade, valuationDate) => {
  if (!isSupportedTreasuryType(trade)) return null;
  const cleanPrice = Number(trade.currentMarketPrice);
  const daysToMaturity = calculateForwardDaysBetween(valuationDate, trade.maturityDate);
  if (!Number.isFinite(cleanPrice) || cleanPrice <= 0 || !daysToMaturity || daysToMaturity <= 0) return null;

  // A quote only implies a yield at its own date. Re-solving an old price with
  // fewer days left would make the yield drift upwards (a T-Bill bought at 98
  // would show 40%+ near maturity), so value the price on the day it was quoted.
  const priceAsOf = toDateAtMidnight(getMarketPriceAsOf(trade));
  const quoteDate = priceAsOf && priceAsOf < toDateAtMidnight(trade.maturityDate)
    ? priceAsOf
    : valuationDate;
  const quoteDaysToMaturity = calculateForwardDaysBetween(quoteDate, trade.maturityDate);
  if (trade.type === 't-bill') {
    return getTBillInvestmentYield(cleanPrice, quoteDaysToMaturity, quoteDate);
  }

  const accruedInterestPer100 = calculateAccruedInterestPer100(trade, quoteDate);
  const dirtyPrice = getDirtyPrice(cleanPrice, accruedInterestPer100);
  return solveYTMFromPrice(trade, dirtyPrice, quoteDate);
};

// Yield locked in when the position was opened, held to maturity and before fees.
export const getPurchaseYTM = (trade) => {
  if (!isSupportedTreasuryType(trade)) return null;
  const dirtyPrice = getDirtyPrice(trade.cleanPrice, getPurchaseAccruedInterestPer100(trade));
  return dirtyPrice == null ? null : solveYTMFromPrice(trade, dirtyPrice, trade.tradeDate);
};

export const generateAllCoupons = (trade) => {
  if (!isCouponTreasury(trade) || !trade.couponFrequency || !trade.couponRate) return [];
  const tradeDate = toDateAtMidnight(trade.tradeDate);
  const maturityDate = toDateAtMidnight(trade.maturityDate);
  const endDate = trade.status === 'closed' ? toDateAtMidnight(trade.closeDate) : maturityDate;
  if (!tradeDate || !endDate) return [];

  return getCouponDates(trade)
    .filter((date) => date > tradeDate && date <= endDate)
    .map((date) => ({
      id: `${trade.id}-${formatDateOnly(date)}`,
      tradeId: trade.id,
      cusip: trade.cusip || trade.type.toUpperCase(),
      date,
      dateStr: formatDateOnly(date),
      amount: ((Number(trade.faceValue) * (Number(trade.couponRate) / 100)) / Number(trade.couponFrequency))
        * (trade.side === 'sell' ? -1 : 1),
      isShort: trade.side === 'sell',
    }))
    .sort((a, b) => a.date - b.date);
};

export const makeTradeId = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

export const toFiniteNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

export const normalizeTradeForStorage = (trade) => {
  const cleanPrice = toFiniteNumber(trade.cleanPrice);
  const status = trade.status === 'closed' ? 'closed' : 'active';
  const isBill = trade.type === 't-bill';
  const normalized = {
    id: String(trade.id || makeTradeId()),
    cusip: String(trade.cusip || '').trim(),
    type: trade.type,
    side: trade.side,
    tradeDate: trade.tradeDate,
    maturityDate: trade.maturityDate,
    faceValue: toFiniteNumber(trade.faceValue),
    cleanPrice,
    couponRate: isBill ? 0 : toFiniteNumber(trade.couponRate),
    commission: toFiniteNumber(trade.commission),
    couponFrequency: isBill ? 0 : toFiniteNumber(trade.couponFrequency, 2),
    currentMarketPrice: toFiniteNumber(trade.currentMarketPrice, cleanPrice),
    status,
  };

  // Existing TIPS remain unsupported for calculations, but valid legacy ledger
  // fields must survive routine writes such as price updates and soft deletion.
  const preservesStoredAccruedInterest = isCouponTreasury(normalized) || normalized.type === 'tips';
  const purchaseAccrued = getStoredAccruedInterest(trade.accruedInterestPer100);
  if (preservesStoredAccruedInterest && purchaseAccrued != null) normalized.accruedInterestPer100 = purchaseAccrued;
  else delete normalized.accruedInterestPer100;

  if (status === 'closed') {
    // Never invent close terms: missing values must fail validation rather than
    // silently become a maturity-date close at the last market price.
    normalized.closeDate = isValidISODate(trade.closeDate) ? trade.closeDate : '';
    normalized.closePrice = toFiniteNumber(trade.closePrice, Number.NaN);
    normalized.closeCommission = toFiniteNumber(trade.closeCommission);
    const closeAccrued = getStoredAccruedInterest(trade.closeAccruedInterestPer100);
    if (preservesStoredAccruedInterest && closeAccrued != null) normalized.closeAccruedInterestPer100 = closeAccrued;
    else delete normalized.closeAccruedInterestPer100;
  }

  const fredEstimatedPrice = Number(trade.fredEstimatedPrice);
  if (
    Number.isFinite(fredEstimatedPrice)
    && fredEstimatedPrice > 0
    && isValidISODate(trade.fredEstimatedAt)
    && String(trade.fredPricingSignature || '').trim()
  ) {
    normalized.fredEstimatedPrice = fredEstimatedPrice;
    normalized.fredEstimatedAt = trade.fredEstimatedAt;
    normalized.fredPricingSignature = String(trade.fredPricingSignature).trim();
  }

  if (isValidISODate(trade.priceUpdatedAt)) {
    normalized.priceUpdatedAt = trade.priceUpdatedAt;
  }

  const deletedAt = String(trade.deletedAt || '');
  if (!Number.isNaN(Date.parse(deletedAt)) && deletedAt.endsWith('Z')) {
    normalized.deletedAt = new Date(deletedAt).toISOString();
  }

  return normalized;
};

const getPositionMultiplier = (trade) => trade.side === 'sell' ? -1 : 1;

const getPurchaseDirtyPrice = (trade) => getDirtyPrice(
  toFiniteNumber(trade.cleanPrice),
  getPurchaseAccruedInterestPer100(trade),
);

export const calculateActiveUnrealizedPnl = (trade, valuationDate) => {
  if (!isSupportedTreasuryType(trade)) return null;
  const purchaseDirtyPrice = getPurchaseDirtyPrice(trade);
  const currentDirtyPrice = getDirtyPrice(
    toFiniteNumber(trade.currentMarketPrice, trade.cleanPrice),
    getCurrentAccruedInterestPer100(trade, valuationDate),
  );
  if (purchaseDirtyPrice == null || currentDirtyPrice == null) return null;
  return (((currentDirtyPrice - purchaseDirtyPrice) * toFiniteNumber(trade.faceValue)) / 100)
    * getPositionMultiplier(trade) - toFiniteNumber(trade.commission);
};

export const calculateClosedTradePricePnl = (trade) => {
  if (!isSupportedTreasuryType(trade)) return null;
  const purchaseDirtyPrice = getPurchaseDirtyPrice(trade);
  const closeDirtyPrice = getDirtyPrice(
    toFiniteNumber(trade.closePrice, trade.currentMarketPrice),
    getCloseAccruedInterestPer100(trade),
  );
  if (purchaseDirtyPrice == null || closeDirtyPrice == null) return null;
  return (((closeDirtyPrice - purchaseDirtyPrice) * toFiniteNumber(trade.faceValue)) / 100)
    * getPositionMultiplier(trade)
    - toFiniteNumber(trade.commission)
    - toFiniteNumber(trade.closeCommission);
};

export const calculateMaturedTradePricePnl = (trade) => {
  if (!isSupportedTreasuryType(trade)) return null;
  const purchaseDirtyPrice = getPurchaseDirtyPrice(trade);
  if (purchaseDirtyPrice == null) return null;
  return (((100 - purchaseDirtyPrice) * toFiniteNumber(trade.faceValue)) / 100)
    * getPositionMultiplier(trade) - toFiniteNumber(trade.commission);
};

export const calculateTradePricePnl = (trade, valuationDate) => {
  if (trade.status === 'closed') return calculateClosedTradePricePnl(trade);
  if (isMatured(trade.maturityDate, valuationDate)) return calculateMaturedTradePricePnl(trade);
  return calculateActiveUnrealizedPnl(trade, valuationDate);
};
