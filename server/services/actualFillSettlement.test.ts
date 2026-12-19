import { describe, expect, it, vi } from 'vitest';
import {
  aggregateRealTradeClosePnl,
  buildActualExecutionEvidence,
  calculateActualCloseSettlement,
  CONFIRMED_NET_FROM_ACTUAL_FILLS,
  createActualOrEstimatedCloseEventPnl,
  ESTIMATED_NET_FROM_ACTUAL_FILL,
  MIXED_ACTUAL_AND_ESTIMATED_NET,
  sanitizeActualExecutionEvidence,
  sanitizeEntryExecutionForTrade,
  type SettlementFill
} from './actualFillSettlement.ts';

const NOW = 2_000_000;

function fill(overrides: Partial<SettlementFill> = {}): SettlementFill {
  return {
    orderId: 'entry-order',
    price: 101,
    contracts: 2,
    timestamp: NOW,
    cost: 202,
    fee: { currency: 'USDT', cost: 0.0202 },
    ...overrides
  };
}

function execution(overrides: Record<string, unknown> = {}) {
  return {
    orderId: 'entry-order',
    fillCount: 1,
    filledContracts: 2,
    averageFillPrice: 101,
    firstFillAt: NOW,
    lastFillAt: NOW,
    notionalUsd: 202,
    notionalStatus: 'CONFIRMED',
    feeUsd: 0.0202,
    feeStatus: 'CONFIRMED',
    ...overrides
  };
}

function closeExecution(overrides: Record<string, unknown> = {}) {
  return execution({
    orderId: 'close-order',
    averageFillPrice: 110,
    notionalUsd: 220,
    feeUsd: 0.022,
    ...overrides
  });
}

describe('actual fill execution evidence', () => {
  it('sums actual cost and fees across multiple fills and calculates weighted price', () => {
    const evidence = buildActualExecutionEvidence([
      fill({ contracts: 1, price: 100, cost: 100, fees: [{ currency: 'USDT', cost: 0.005 }, { currency: 'usdt', cost: 0.005 }] }),
      fill({ contracts: 1, price: 102, cost: 102, timestamp: NOW + 1000, fee: { currency: 'USDT', cost: 0.0102 } })
    ], 'entry-order', 2);

    expect(evidence).toMatchObject({
      orderId: 'entry-order',
      fillCount: 2,
      filledContracts: 2,
      averageFillPrice: 101,
      firstFillAt: NOW,
      lastFillAt: NOW + 1000,
      notionalUsd: 202,
      notionalStatus: 'CONFIRMED',
      feeStatus: 'CONFIRMED'
    });
    expect(evidence?.feeUsd).toBeCloseTo(0.0202, 10);
  });

  it('uses fees instead of fee and never double counts both', () => {
    const evidence = buildActualExecutionEvidence([
      fill({ fee: { currency: 'USDT', cost: 99 }, fees: [{ currency: 'USDT', cost: 0.0202 }] })
    ], 'entry-order');
    expect(evidence?.feeUsd).toBe(0.0202);
  });

  it('accepts an explicitly returned zero USDT fee as confirmed', () => {
    const evidence = buildActualExecutionEvidence([
      fill({ fee: { currency: 'USDT', cost: 0 } })
    ], 'entry-order');
    expect(evidence?.feeStatus).toBe('CONFIRMED');
    expect(evidence?.feeUsd).toBe(0);
  });

  it.each([
    ['missing fee', { fee: undefined }, 'MISSING_FILL_FEE'],
    ['non-USDT fee', { fee: { currency: 'BTC', cost: 0.0001 } }, 'NON_USDT_FILL_FEE'],
    ['negative fee', { fee: { currency: 'USDT', cost: -1 } }, 'MALFORMED_FILL_FEE'],
    ['string fee', { fee: { currency: 'USDT', cost: '0.1' } }, 'MALFORMED_FILL_FEE'],
    ['malformed primary fees', { fee: { currency: 'USDT', cost: 0.1 }, fees: 'bad' }, 'MISSING_OR_MALFORMED_FILL_FEES']
  ])('marks %s unavailable without conversion or fallback fabrication', (_name, patch, reason) => {
    const evidence = buildActualExecutionEvidence([fill(patch)], 'entry-order');
    expect(evidence?.feeStatus).toBe('UNAVAILABLE');
    expect(evidence?.feeReason).toBe(reason);
    expect(evidence?.feeUsd).toBeUndefined();
  });

  it.each([
    ['missing', undefined, 'MISSING_FILL_COST'],
    ['malformed', '202', 'MALFORMED_FILL_COST'],
    ['negative', -202, 'MALFORMED_FILL_COST']
  ])('marks %s cost unavailable', (_name, cost, reason) => {
    const evidence = buildActualExecutionEvidence([fill({ cost })], 'entry-order');
    expect(evidence?.notionalStatus).toBe('UNAVAILABLE');
    expect(evidence?.notionalReason).toBe(reason);
    expect(evidence?.notionalUsd).toBeUndefined();
  });

  it('rejects order/fill quantity mismatch and malformed base evidence', () => {
    expect(buildActualExecutionEvidence([fill({ contracts: 1, cost: 101 })], 'entry-order', 2)).toBeUndefined();
    expect(buildActualExecutionEvidence([fill({ contracts: '2' as any })], 'entry-order')).toBeUndefined();
    expect(buildActualExecutionEvidence([fill({ orderId: 'other-order' })], 'entry-order')).toBeUndefined();
  });

  it('sanitizes persisted evidence through a numeric whitelist without raw payload fields', () => {
    const sanitized = sanitizeActualExecutionEvidence({
      ...execution(),
      rawFills: [{ secret: 'must-not-survive' }],
      apiKey: 'must-not-survive',
      info: { credential: 'must-not-survive' }
    });
    expect(sanitized).toEqual(execution());
    expect(JSON.stringify(sanitized)).not.toContain('must-not-survive');
    expect(sanitizeActualExecutionEvidence(execution({ feeUsd: '0.0202' }))?.feeStatus).toBe('UNAVAILABLE');
  });

  it('revalidates persisted entry evidence against the trade entry order and strips raw fields', () => {
    const trade: any = {
      exchangeOrderId: 'entry-order',
      closeState: 'OPEN_UNKNOWN',
      entryExecution: { ...execution(), raw: { apiSecret: 'must-not-survive' } }
    };
    expect(sanitizeEntryExecutionForTrade(trade)).toEqual(execution());
    expect(trade.entryExecution).toEqual(execution());
    expect(trade.closeState).toBe('OPEN_UNKNOWN');
    expect(JSON.stringify(trade)).not.toContain('must-not-survive');

    trade.entryExecution = execution({ orderId: 'another-account-order' });
    expect(sanitizeEntryExecutionForTrade(trade)).toBeUndefined();
    expect(trade).not.toHaveProperty('entryExecution');
    expect(trade.closeState).toBe('OPEN_UNKNOWN');
  });
});

describe('actual close settlement', () => {
  it('calculates full LONG net PnL from actual entry/close notional and both USDT fees', () => {
    const result = calculateActualCloseSettlement('LONG', execution(), closeExecution(), 2);
    expect(result.status).toBe('CONFIRMED');
    if (result.status !== 'CONFIRMED') return;
    expect(result.settlement.allocatedEntryNotionalUsd).toBe(202);
    expect(result.settlement.closeNotionalUsd).toBe(220);
    expect(result.settlement.grossPnlUsd).toBeCloseTo(18, 10);
    expect(result.settlement.netPnlUsd).toBeCloseTo(17.9578, 10);
    expect(result.settlement.feeUsd).toBeCloseTo(0.0422, 10);
    expect(result.settlement.slippageUsd).toBe(0);
  });

  it('allocates entry notional and fee proportionally for a partial close', () => {
    const result = calculateActualCloseSettlement(
      'LONG', execution(), closeExecution({ filledContracts: 1, notionalUsd: 110, feeUsd: 0.011 }), 1
    );
    expect(result.status).toBe('CONFIRMED');
    if (result.status !== 'CONFIRMED') return;
    expect(result.settlement.allocationRatio).toBe(0.5);
    expect(result.settlement.allocatedEntryNotionalUsd).toBe(101);
    expect(result.settlement.allocatedEntryFeeUsd).toBeCloseTo(0.0101, 10);
    expect(result.settlement.grossPnlUsd).toBe(9);
    expect(result.settlement.netPnlUsd).toBeCloseTo(8.9789, 10);
  });

  it('reverses gross PnL correctly for SHORT', () => {
    const result = calculateActualCloseSettlement(
      'SHORT', execution(), closeExecution({ averageFillPrice: 90, notionalUsd: 180 }), 2
    );
    expect(result.status).toBe('CONFIRMED');
    if (result.status === 'CONFIRMED') expect(result.settlement.grossPnlUsd).toBe(22);
  });

  it.each([
    ['missing entry', undefined, closeExecution(), 2, 'ENTRY_EXECUTION_EVIDENCE_MISSING'],
    ['entry fee missing', execution({ feeStatus: 'UNAVAILABLE', feeUsd: undefined, feeReason: 'MISSING_FILL_FEE' }), closeExecution(), 2, 'MISSING_FILL_FEE'],
    ['close cost missing', execution(), closeExecution({ notionalStatus: 'UNAVAILABLE', notionalUsd: undefined, notionalReason: 'MISSING_FILL_COST' }), 2, 'MISSING_FILL_COST'],
    ['close quantity mismatch', execution(), closeExecution(), 1, 'CLOSE_FILL_QUANTITY_MISMATCH'],
    ['close above entry size', execution({ filledContracts: 1, notionalUsd: 101 }), closeExecution(), 2, 'CLOSE_EXCEEDS_PROVEN_ENTRY_SIZE']
  ])('does not claim actual settlement for %s', (_name, entry, close, contracts, reason) => {
    const result = calculateActualCloseSettlement('LONG', entry, close, contracts);
    expect(result).toEqual({ status: 'UNAVAILABLE', reason });
  });

  it('falls back to a labelled estimate only for the financial result', () => {
    const estimate = vi.fn(() => ({ pnlUsd: 3, grossPnlUsd: 4, feeUsd: 0.7, slippageUsd: 0.3 }));
    const fields = createActualOrEstimatedCloseEventPnl({
      side: 'LONG', entryPrice: 101, closePrice: 110, closedAmount: 10, leverage: 2,
      closedContracts: 2, entryExecution: execution(), closeExecution: closeExecution({ feeStatus: 'UNAVAILABLE', feeUsd: undefined }), estimate
    });
    expect(fields.pnlSource).toBe(ESTIMATED_NET_FROM_ACTUAL_FILL);
    expect(fields.realizedPnlUsd).toBe(3);
    expect(fields.actualSettlementUnavailableReason).toBe('MISSING_FILL_FEE');
    expect(estimate).toHaveBeenCalledOnce();
  });
});

describe('actual-aware close history aggregation', () => {
  it('preserves actual CLOSE events and labels a mixed actual/estimated total explicitly', () => {
    const actualFields = createActualOrEstimatedCloseEventPnl({
      side: 'LONG', entryPrice: 101, closePrice: 110, closedAmount: 5, leverage: 2,
      closedContracts: 1, entryExecution: execution(),
      closeExecution: closeExecution({ filledContracts: 1, notionalUsd: 110, feeUsd: 0.011 }),
      estimate: () => ({ pnlUsd: 999 })
    });
    const trade: any = {
      side: 'LONG', entryPrice: 101, leverage: 2, initialAmount: 10,
      history: [
        { type: 'CLOSE', price: 110, amount: 5, ...actualFields },
        { type: 'CLOSE', price: 111, amount: 5 }
      ]
    };
    const estimate = vi.fn(() => ({ pnlUsd: 2, grossPnlUsd: 2.5, feeUsd: 0.3, slippageUsd: 0.2 }));
    aggregateRealTradeClosePnl(trade, estimate);

    expect(estimate).toHaveBeenCalledOnce();
    expect(trade.history[0].realizedPnlUsd).toBeCloseTo(8.9789, 10);
    expect(trade.pnl).toBeCloseTo(10.9789, 6);
    expect(trade.pnlSource).toBe(MIXED_ACTUAL_AND_ESTIMATED_NET);
    expect(trade.feeUsd).toBeCloseTo(actualFields.feeUsd + 0.3, 6);
  });

  it('keeps an all-actual total confirmed and never calls the estimator', () => {
    const fields = createActualOrEstimatedCloseEventPnl({
      side: 'LONG', entryPrice: 101, closePrice: 110, closedAmount: 10, leverage: 2,
      closedContracts: 2, entryExecution: execution(), closeExecution: closeExecution(),
      estimate: () => ({ pnlUsd: 999 })
    });
    const trade: any = { initialAmount: 10, history: [{ type: 'CLOSE', ...fields }] };
    const estimate = vi.fn();
    aggregateRealTradeClosePnl(trade, estimate);
    expect(estimate).not.toHaveBeenCalled();
    expect(trade.pnl).toBeCloseTo(17.9578, 6);
    expect(trade.pnlSource).toBe(CONFIRMED_NET_FROM_ACTUAL_FILLS);
    expect(trade.slippageUsd).toBe(0);
  });

  it('re-estimates a malformed event that falsely claims actual provenance', () => {
    const trade: any = {
      initialAmount: 10,
      history: [{ type: 'CLOSE', pnlSource: CONFIRMED_NET_FROM_ACTUAL_FILLS, realizedPnlUsd: 1000000 }]
    };
    aggregateRealTradeClosePnl(trade, () => ({ pnlUsd: 1, grossPnlUsd: 1.2, feeUsd: 0.1, slippageUsd: 0.1 }));
    expect(trade.pnl).toBe(1);
    expect(trade.pnlSource).toBe(ESTIMATED_NET_FROM_ACTUAL_FILL);
  });
});
