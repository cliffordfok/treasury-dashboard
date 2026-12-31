import {
  isMatured,
  isValidISODate,
  normalizeTradeForStorage,
  toDateAtMidnight,
} from './treasuryMath.js';

const VALID_TRADE_TYPES = new Set(['t-bill', 't-note', 't-bond', 'tips']);
const VALID_TRADE_SIDES = new Set(['buy', 'sell']);
const VALID_TRADE_STATUSES = new Set(['active', 'closed', undefined, null, '']);
const VALID_TIPS_FREQUENCIES = new Set([1, 2, 4, 12]);

const hasOwnValue = (value, key) => (
  Object.prototype.hasOwnProperty.call(value, key)
  && value[key] !== undefined
  && value[key] !== null
  && String(value[key]).trim() !== ''
);

// The same limits as firestore.rules, so an entry the server would refuse is
// caught while the form is still open.
const FIELD_LIMITS = {
  faceValue: ['面值', 0.01, 1_000_000_000_000],
  cleanPrice: ['淨價', 0.001, 1_000_000],
  currentMarketPrice: ['市場淨價', 0.001, 1_000_000],
  couponRate: ['票息率', 0, 100],
  commission: ['手續費', 0, 1_000_000_000],
  accruedInterestPer100: ['應計利息', 0, 1000],
  closePrice: ['平倉淨價', 0.001, 1_000_000],
  closeCommission: ['平倉手續費', 0, 1_000_000_000],
  closeAccruedInterestPer100: ['平倉應計利息', 0, 1000],
};
const MAX_NAME_LENGTH = 120;

// Expects a trade already normalized for storage; throws a message for the user.
export const assertTradeWithinLimits = (trade) => {
  const fail = (message) => { throw Object.assign(new Error(message), { code: 'trade-out-of-range' }); };
  if (!trade.cusip || trade.cusip.length > MAX_NAME_LENGTH) fail(`CUSIP／名稱必須為 1 至 ${MAX_NAME_LENGTH} 個字元。`);
  for (const [field, [label, minimum, maximum]] of Object.entries(FIELD_LIMITS)) {
    if (field in trade && !(trade[field] >= minimum && trade[field] <= maximum)) {
      fail(`${label}必須介乎 ${minimum} 至 ${maximum.toLocaleString('en-US')}。`);
    }
  }
  return trade;
};

export const markTradeDeleted = (trade, deletedAt = new Date()) => {
  if (!trade?.id) throw new Error('交易缺少識別碼');
  const timestamp = deletedAt instanceof Date ? deletedAt : new Date(deletedAt);
  if (Number.isNaN(timestamp.getTime())) throw new Error('刪除時間無效');
  return { ...trade, deletedAt: timestamp.toISOString() };
};

export const restoreDeletedTrade = (trade) => {
  if (!trade?.id) throw new Error('交易缺少識別碼');
  const restoredTrade = { ...trade };
  delete restoredTrade.deletedAt;
  return restoredTrade;
};

export const REMOVED_FIELD = Symbol('removed-field');

// Fields the add/edit form owns; an edit never writes anything else.
export const TRADE_FORM_FIELDS = [
  'cusip', 'type', 'side', 'tradeDate', 'maturityDate', 'faceValue', 'cleanPrice',
  'couponRate', 'commission', 'couponFrequency', 'accruedInterestPer100',
];

// Form fields the user changed since the form was opened. Inputs hold text, so
// 100 and '100' are the same value. Saving only these keeps an edit that arrived
// from another device while the form was open.
export const pickEditedFields = (openedForm, form) => Object.fromEntries(
  TRADE_FORM_FIELDS
    .filter((field) => field in form && String(form[field] ?? '') !== String(openedForm[field] ?? ''))
    .map((field) => [field, form[field]]),
);

// The payment frequency follows the security type: none for a T-Bill, otherwise semiannual.
export const withTreasuryType = (form, type) => ({ ...form, type, couponFrequency: type === 't-bill' ? 0 : 2 });

// Applies the edit form to a stored trade. Until the user or FRED reprices a
// position its market price is just a copy of the purchase quote, so correcting
// the purchase price or date must correct that copy too.
export const applyTradeFormEdit = (trade, formFields) => {
  const next = { ...trade, ...formFields };
  const holdsPurchaseQuote = trade.status !== 'closed'
    && Number(trade.currentMarketPrice) === Number(trade.cleanPrice)
    && (!trade.priceUpdatedAt || trade.priceUpdatedAt === trade.tradeDate);
  const quoteChanged = Number(next.cleanPrice) !== Number(trade.cleanPrice) || next.tradeDate !== trade.tradeDate;
  return holdsPurchaseQuote && quoteChanged
    ? { ...next, currentMarketPrice: next.cleanPrice, priceUpdatedAt: next.tradeDate }
    : next;
};

// Diff two versions of a stored trade so an update only writes the fields the
// action changed; concurrent edits to other fields (e.g. from another device) survive.
export const buildTradePatch = (currentTrade, nextTrade) => {
  const before = normalizeTradeForStorage(currentTrade);
  const after = normalizeTradeForStorage(nextTrade);
  if (before.id !== after.id) throw new Error('交易識別碼不一致');
  const patch = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(key in after)) patch[key] = REMOVED_FIELD;
    else if (!Object.is(before[key], after[key])) patch[key] = after[key];
  }
  return patch;
};

export const buildTradeBackup = (activeTrades, deletedTrades) => {
  if (!Array.isArray(activeTrades) || !Array.isArray(deletedTrades)) {
    throw new Error('備份交易集合無效');
  }
  return [...activeTrades, ...deletedTrades];
};

export const partitionTradesByLifecycle = (trades, valuationDate) => {
  if (!Array.isArray(trades)) throw new Error('交易集合無效');
  return trades.reduce((groups, trade) => {
    if (trade.status === 'closed') groups.closed.push(trade);
    else if (isMatured(trade.maturityDate, valuationDate)) groups.matured.push(trade);
    else groups.active.push(trade);
    return groups;
  }, { active: [], matured: [], closed: [] });
};

// Normalizing replaces unreadable numbers with defaults, which would import a 4%
// note as a 0% one without a word. Check the raw values first; only fields that
// have a safe default may be left out.
const assertReadableNumbers = (rawTrade) => {
  const fields = ['faceValue', 'cleanPrice', 'commission', 'currentMarketPrice'];
  const hasCoupon = rawTrade.type !== 't-bill';
  if (hasCoupon) fields.push('couponRate', 'couponFrequency', 'accruedInterestPer100');
  if (rawTrade.status === 'closed') {
    fields.push('closePrice', 'closeCommission');
    if (hasCoupon) fields.push('closeAccruedInterestPer100');
  }
  for (const field of fields) {
    if (!hasOwnValue(rawTrade, field)) continue;
    const value = rawTrade[field];
    if (!['number', 'string'].includes(typeof value) || !Number.isFinite(Number(value))) {
      throw new Error(`數值無效（${field}）`);
    }
  }
  if (!hasCoupon) return;
  if (!hasOwnValue(rawTrade, 'couponRate')) throw new Error('缺少票息率（couponRate）');
  for (const field of ['accruedInterestPer100', 'closeAccruedInterestPer100']) {
    if (fields.includes(field) && Number(rawTrade[field] ?? 0) < 0) throw new Error(`應計利息不可為負數（${field}）`);
  }
};

export const normalizeTradeBackupEntry = (rawTrade) => {
  if (!rawTrade || typeof rawTrade !== 'object' || Array.isArray(rawTrade)) {
    throw new Error('格式不是物件');
  }

  const rawId = String(rawTrade.id || '');
  if (
    !rawId
    || new TextEncoder().encode(rawId).length > 1500
    || rawId.includes('/')
    || rawId === '.'
    || rawId === '..'
    || /^__.*__$/.test(rawId)
  ) {
    throw new Error('交易識別碼（id）無效');
  }

  const trade = normalizeTradeForStorage(rawTrade);
  if (!VALID_TRADE_TYPES.has(trade.type)) throw new Error('債券類型（type）無效');
  if (!VALID_TRADE_SIDES.has(trade.side)) throw new Error('交易方向（side）無效');
  if (!VALID_TRADE_STATUSES.has(rawTrade.status)) throw new Error('狀態（status）無效');
  assertReadableNumbers(rawTrade);
  if (!trade.cusip || trade.cusip.length > 120) throw new Error('CUSIP／名稱無效');
  if (!isValidISODate(trade.tradeDate) || !isValidISODate(trade.maturityDate)) {
    throw new Error('日期格式或日期值無效');
  }
  if (toDateAtMidnight(trade.maturityDate) <= toDateAtMidnight(trade.tradeDate)) {
    throw new Error('到期日（maturityDate）必須晚於交收日（legacy tradeDate）');
  }
  if (!Number.isFinite(trade.faceValue) || trade.faceValue <= 0 || trade.faceValue > 1_000_000_000_000) {
    throw new Error('面值（faceValue）無效');
  }
  if (!Number.isFinite(trade.cleanPrice) || trade.cleanPrice <= 0 || trade.cleanPrice > 1_000_000) {
    throw new Error('淨價（cleanPrice）無效');
  }
  if (!Number.isFinite(trade.currentMarketPrice) || trade.currentMarketPrice <= 0 || trade.currentMarketPrice > 1_000_000) {
    throw new Error('目前市場價格（currentMarketPrice）無效');
  }
  if (!Number.isFinite(trade.commission) || trade.commission < 0 || trade.commission > 1_000_000_000) {
    throw new Error('手續費（commission）無效');
  }
  if (trade.type !== 't-bill' && (!Number.isFinite(trade.couponRate) || trade.couponRate < 0 || trade.couponRate > 100)) {
    throw new Error('票息率（couponRate）無效');
  }
  if (
    (trade.type === 'tips' && !VALID_TIPS_FREQUENCIES.has(trade.couponFrequency))
    || (trade.type !== 'tips' && trade.type !== 't-bill' && trade.couponFrequency !== 2)
  ) {
    throw new Error('派息頻率（couponFrequency）無效');
  }
  if (
    trade.status === 'closed'
    && (
      !isValidISODate(trade.closeDate)
      || toDateAtMidnight(trade.closeDate) < toDateAtMidnight(trade.tradeDate)
      || toDateAtMidnight(trade.closeDate) > toDateAtMidnight(trade.maturityDate)
      || !Number.isFinite(trade.closePrice)
      || trade.closePrice <= 0
      || trade.closePrice > 1_000_000
      || !Number.isFinite(trade.closeCommission)
      || trade.closeCommission < 0
      || trade.closeCommission > 1_000_000_000
    )
  ) {
    throw new Error('已平倉交易缺少有效 closeDate／closePrice');
  }
  if (hasOwnValue(rawTrade, 'deletedAt') && !trade.deletedAt) {
    throw new Error('回收桶時間（deletedAt）無效');
  }
  if (hasOwnValue(rawTrade, 'priceUpdatedAt') && !trade.priceUpdatedAt) {
    throw new Error('價格更新日期（priceUpdatedAt）無效');
  }

  const hasFredFields = ['fredEstimatedPrice', 'fredEstimatedAt', 'fredPricingSignature']
    .some((key) => hasOwnValue(rawTrade, key));
  if (hasFredFields && !trade.fredEstimatedAt) {
    throw new Error('FRED 理論估值資料不完整或無效');
  }

  return assertTradeWithinLimits(trade);
};
