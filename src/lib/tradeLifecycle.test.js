import { describe, expect, it } from 'vitest';
import {
  REMOVED_FIELD,
  applyTradeFormEdit,
  buildTradeBackup,
  buildTradePatch,
  markTradeDeleted,
  normalizeTradeBackupEntry,
  partitionTradesByLifecycle,
  restoreDeletedTrade,
  assertTradeWithinLimits,
  pickEditedFields,
  withTreasuryType,
} from './tradeLifecycle.js';

describe('recoverable trade deletion', () => {
  it('marks a trade as deleted without discarding its ledger data', () => {
    const trade = { id: 'trade-1', cusip: '91282ABC1', faceValue: 1000 };
    expect(markTradeDeleted(trade, '2026-09-06T04:00:00Z')).toEqual({
      ...trade,
      deletedAt: '2026-09-06T04:00:00.000Z',
    });
  });

  it('restores the same trade by removing only the deletion marker', () => {
    const deletedTrade = {
      id: 'trade-1',
      cusip: '91282ABC1',
      faceValue: 1000,
      deletedAt: '2026-09-06T04:00:00.000Z',
    };
    expect(restoreDeletedTrade(deletedTrade)).toEqual({
      id: 'trade-1',
      cusip: '91282ABC1',
      faceValue: 1000,
    });
  });

  it('includes active and recycled trades in a backup', () => {
    const activeTrade = { id: 'active-1' };
    const deletedTrade = { id: 'deleted-1', deletedAt: '2026-09-06T04:00:00.000Z' };
    expect(buildTradeBackup([activeTrade], [deletedTrade])).toEqual([activeTrade, deletedTrade]);
    expect(buildTradeBackup([], [deletedTrade])).toEqual([deletedTrade]);
  });

  it('round-trips recycled trades and legacy TIPS without changing their lifecycle state', () => {
    const tipsTrade = normalizeTradeBackupEntry({
      id: 'tips-1',
      cusip: '912810TIPS',
      type: 'tips',
      side: 'buy',
      tradeDate: '2024-01-15',
      maturityDate: '2034-01-15',
      faceValue: 1000,
      cleanPrice: 99,
      couponRate: 1.5,
      commission: 0,
      couponFrequency: 2,
      currentMarketPrice: 100,
      status: 'active',
      accruedInterestPer100: 0.5,
    });
    const deletedTrade = normalizeTradeBackupEntry({
      id: 'deleted-1',
      cusip: '91282ABC1',
      type: 't-note',
      side: 'buy',
      tradeDate: '2026-01-15',
      maturityDate: '2031-01-15',
      faceValue: 1000,
      cleanPrice: 99,
      couponRate: 4,
      commission: 0,
      couponFrequency: 2,
      currentMarketPrice: 100,
      status: 'active',
      deletedAt: '2026-09-06T04:00:00.000Z',
    });

    const serializedBackup = JSON.stringify(buildTradeBackup([tipsTrade], [deletedTrade]));
    const restoredTrades = JSON.parse(serializedBackup).map(normalizeTradeBackupEntry);

    expect(restoredTrades).toEqual([tipsTrade, deletedTrade]);
    expect(restoredTrades[1].deletedAt).toBe('2026-09-06T04:00:00.000Z');
  });

  it('rejects closed trades whose backup omits the close terms', () => {
    const closedWithoutTerms = {
      id: 'closed-1',
      cusip: '91282ABC1',
      type: 't-note',
      side: 'buy',
      tradeDate: '2025-01-15',
      maturityDate: '2027-01-15',
      faceValue: 1000,
      cleanPrice: 99,
      couponRate: 4,
      commission: 0,
      couponFrequency: 2,
      currentMarketPrice: 101,
      status: 'closed',
    };
    expect(() => normalizeTradeBackupEntry(closedWithoutTerms)).toThrow('closeDate');
    expect(() => normalizeTradeBackupEntry({ ...closedWithoutTerms, closeDate: '2026-01-15' })).toThrow('closePrice');
    expect(normalizeTradeBackupEntry({
      ...closedWithoutTerms,
      closeDate: '2026-01-15',
      closePrice: 100.5,
    })).toMatchObject({ closeDate: '2026-01-15', closePrice: 100.5, closeCommission: 0 });
  });

  it.each(['.', '..', '__reserved__', 'x'.repeat(1501), '債'.repeat(501)])(
    'rejects document id %s that Firestore cannot store',
    (id) => {
      expect(() => normalizeTradeBackupEntry({
        id,
        cusip: '91282ABC1',
        type: 't-bill',
        side: 'buy',
        tradeDate: '2026-01-15',
        maturityDate: '2026-07-15',
        faceValue: 1000,
        cleanPrice: 99,
        commission: 0,
        currentMarketPrice: 99,
        status: 'active',
      })).toThrow('id');
    },
  );

  it('rejects an invalid deletion marker instead of restoring it as an active trade', () => {
    expect(() => normalizeTradeBackupEntry({
      id: 'deleted-1',
      cusip: '91282ABC1',
      type: 't-note',
      side: 'buy',
      tradeDate: '2026-01-15',
      maturityDate: '2031-01-15',
      faceValue: 1000,
      cleanPrice: 99,
      couponRate: 4,
      commission: 0,
      couponFrequency: 2,
      currentMarketPrice: 100,
      status: 'active',
      deletedAt: 'not-a-timestamp',
    })).toThrow('deletedAt');
  });

  it('moves an open trade to matured when the valuation date reaches maturity', () => {
    const openTrade = { id: 'open-1', status: 'active', maturityDate: '2026-09-21' };
    const closedTrade = { id: 'closed-1', status: 'closed', maturityDate: '2026-09-20' };

    expect(partitionTradesByLifecycle([openTrade, closedTrade], '2026-09-20')).toEqual({
      active: [openTrade],
      matured: [],
      closed: [closedTrade],
    });
    expect(partitionTradesByLifecycle([openTrade, closedTrade], '2026-09-21')).toEqual({
      active: [],
      matured: [openTrade],
      closed: [closedTrade],
    });
  });
});

describe('partial trade updates', () => {
  const stored = {
    id: 'trade-1',
    cusip: '91282ABC1',
    type: 't-note',
    side: 'buy',
    tradeDate: '2026-01-15',
    maturityDate: '2031-01-15',
    faceValue: 1000,
    cleanPrice: 99,
    couponRate: 4,
    commission: 0,
    couponFrequency: 2,
    currentMarketPrice: 100,
    status: 'active',
    fredEstimatedPrice: 98.5,
    fredEstimatedAt: '2026-09-03',
    fredPricingSignature: 'zero-curve-v1|t-note|2031-01-15|4|2',
  };

  it('writes only the fields an action changes', () => {
    expect(buildTradePatch(stored, { ...stored, currentMarketPrice: 100.25, priceUpdatedAt: '2026-10-11' }))
      .toEqual({ currentMarketPrice: 100.25, priceUpdatedAt: '2026-10-11' });
    expect(buildTradePatch(stored, markTradeDeleted(stored, '2026-10-11T01:00:00Z')))
      .toEqual({ deletedAt: '2026-10-11T01:00:00.000Z' });
  });

  it('marks removed fields instead of rewriting the whole document', () => {
    const deleted = { ...stored, deletedAt: '2026-10-11T01:00:00.000Z' };
    expect(buildTradePatch(deleted, restoreDeletedTrade(deleted))).toEqual({ deletedAt: REMOVED_FIELD });
    expect(buildTradePatch({ ...stored, accruedInterestPer100: 0.5 }, { ...stored, accruedInterestPer100: '' }))
      .toEqual({ accruedInterestPer100: REMOVED_FIELD });
  });

  it('returns an empty patch when nothing changed and refuses to switch documents', () => {
    expect(buildTradePatch(stored, { ...stored })).toEqual({});
    expect(() => buildTradePatch(stored, { ...stored, id: 'trade-2' })).toThrow();
  });
});

describe('editing the purchase quote', () => {
  const trade = {
    id: 'a', type: 't-note', status: 'active', tradeDate: '2026-12-01', cleanPrice: 89.5,
    currentMarketPrice: 89.5, priceUpdatedAt: '2026-12-01',
  };
  const edit = { cleanPrice: '98.5', tradeDate: '2026-12-02' };

  it('corrects a market price that is still the purchase quote', () => {
    expect(applyTradeFormEdit(trade, edit)).toMatchObject({ currentMarketPrice: '98.5', priceUpdatedAt: '2026-12-02' });
    expect(applyTradeFormEdit({ ...trade, priceUpdatedAt: undefined }, edit)).toMatchObject({ currentMarketPrice: '98.5' });
  });

  it.each([
    ['a different market price', { currentMarketPrice: 97 }],
    ['the same price quoted on a later date', { priceUpdatedAt: '2026-12-10' }],
    ['a closed trade', { status: 'closed' }],
  ])('keeps %s', (_label, overrides) => {
    const stored = { ...trade, ...overrides };
    const result = applyTradeFormEdit(stored, edit);
    expect(result.currentMarketPrice).toBe(stored.currentMarketPrice);
    expect(result.priceUpdatedAt).toBe(stored.priceUpdatedAt);
    expect(result.cleanPrice).toBe('98.5');
  });

  it('leaves the quote alone when only other fields change', () => {
    const stored = { ...trade, priceUpdatedAt: undefined };
    expect(applyTradeFormEdit(stored, { commission: 5 })).toEqual({ ...stored, commission: 5 });
  });
});

describe('assertTradeWithinLimits', () => {
  const trade = { cusip: '91282NOTE', faceValue: 1000, cleanPrice: 99.265625, currentMarketPrice: 99, couponRate: 4, commission: 0 };

  it('accepts a normal trade', () => {
    expect(assertTradeWithinLimits(trade)).toBe(trade);
  });

  it.each([
    ['CUSIP', { cusip: 'x'.repeat(121) }],
    ['CUSIP', { cusip: '' }],
    ['淨價', { cleanPrice: 0.0005 }],
    ['市場淨價', { currentMarketPrice: 2_000_000 }],
    ['應計利息', { accruedInterestPer100: 1001 }],
    ['平倉淨價', { closePrice: Number.NaN }],
  ])('names the field out of range: %s', (label, overrides) => {
    expect(() => assertTradeWithinLimits({ ...trade, ...overrides })).toThrow(label);
  });
});

describe('importing invalid numbers', () => {
  const backup = {
    id: 'note-1', cusip: '91282ABC1', type: 't-note', side: 'buy', tradeDate: '2026-01-15', maturityDate: '2031-01-15',
    faceValue: 1000, cleanPrice: 99, couponRate: 4, commission: 0, couponFrequency: 2, currentMarketPrice: 100, status: 'active',
  };
  const closed = { ...backup, status: 'closed', closeDate: '2026-06-15', closePrice: 100 };

  it.each([
    ['couponRate', '4%'],
    ['couponRate', undefined],
    ['couponRate', ''],
    ['commission', 'US$5'],
    ['couponFrequency', 'semiannual'],
    ['currentMarketPrice', 'n/a'],
    ['accruedInterestPer100', -1],
    ['accruedInterestPer100', 'n/a'],
    ['faceValue', true],
    ['cleanPrice', [99]],
  ])('rejects %s = %j instead of replacing it with a default', (field, value) => {
    expect(() => normalizeTradeBackupEntry({ ...backup, [field]: value })).toThrow(field);
  });

  it.each(['closePrice', 'closeCommission', 'closeAccruedInterestPer100'])('rejects an unreadable %s', (field) => {
    expect(() => normalizeTradeBackupEntry({ ...closed, [field]: 'n/a' })).toThrow(field);
  });

  it('still accepts numeric text, a zero coupon and omitted optional fields', () => {
    const omitted = { commission: undefined, currentMarketPrice: undefined, couponFrequency: undefined };
    expect(normalizeTradeBackupEntry({ ...backup, ...omitted, couponRate: '4.25', accruedInterestPer100: '' }))
      .toMatchObject({ couponRate: 4.25, commission: 0, currentMarketPrice: 99, couponFrequency: 2 });
    expect(normalizeTradeBackupEntry({ ...backup, couponRate: 0 }).couponRate).toBe(0);
  });

  it('ignores coupon fields on a T-Bill, which has none', () => {
    const bill = { ...backup, type: 't-bill', maturityDate: '2026-07-15', couponRate: 'n/a', couponFrequency: null, accruedInterestPer100: 'n/a' };
    expect(normalizeTradeBackupEntry(bill)).toMatchObject({ couponRate: 0, couponFrequency: 0 });
  });
});

describe('fields changed in the edit form', () => {
  const opened = {
    id: 'a', cusip: '91282ABC1', type: 't-note', side: 'buy', status: 'active', tradeDate: '2026-12-01', maturityDate: '2031-01-15',
    faceValue: 1000, cleanPrice: 100, couponRate: 4, commission: 0, couponFrequency: 2, currentMarketPrice: 100, priceUpdatedAt: '2026-12-01',
  };

  it('keeps a price corrected on another device while the form was open', () => {
    const current = { ...opened, cleanPrice: 99, currentMarketPrice: 99 };
    const edited = pickEditedFields(opened, { ...opened, commission: '5' });
    expect(edited).toEqual({ commission: '5' });
    expect(buildTradePatch(current, applyTradeFormEdit(current, edited))).toEqual({ commission: 5 });
  });

  it('ignores values typed back to what they were, and never picks fields outside the form', () => {
    expect(pickEditedFields(opened, { ...opened, cleanPrice: '100', accruedInterestPer100: '', currentMarketPrice: 50 })).toEqual({});
  });

  it('picks up a cleared accrued interest', () => {
    expect(pickEditedFields({ ...opened, accruedInterestPer100: 1.2 }, { ...opened, accruedInterestPer100: '' }))
      .toEqual({ accruedInterestPer100: '' });
  });
});

describe('changing the security type in a form', () => {
  it('restores semiannual coupons after a T-Bill and removes them for one', () => {
    const bill = { type: 't-bill', couponRate: 0, couponFrequency: 0, cleanPrice: 98 };
    expect(withTreasuryType(bill, 't-note')).toEqual({ ...bill, type: 't-note', couponFrequency: 2 });
    expect(withTreasuryType({ ...bill, type: 't-bond', couponFrequency: 2 }, 't-bill')).toEqual(bill);
  });
});
