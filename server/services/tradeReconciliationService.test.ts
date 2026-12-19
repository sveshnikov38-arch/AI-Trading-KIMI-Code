import { describe, expect, it, vi } from 'vitest';
import { getCostModel } from './costModel.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import {
  applyConfirmedReconciliation,
  inspectTradeForReconciliation,
  type TradeReconciliationContext
} from './tradeReconciliationService.ts';

const NOW = 2_000_000;
const INTENT = NOW - 60_000;
const SYMBOL = 'BTC/USDT:USDT';

function config(multi = false) {
  return {
    exchange: 'weex',
    apiKey: 'unit-key',
    apiSecret: 'unit-secret',
    password: 'unit-passphrase',
    isEnabled: true,
    ...(multi ? {
      multiAccounts: [{
        id: 'second', exchange: 'weex', apiKey: 'second-key', apiSecret: 'second-secret', password: 'second-pass', isEnabled: true
      }]
    } : {})
  };
}

function entryTrade() {
  return {
    id: 'entry-trade', isReal: true, status: 'OPEN_UNKNOWN', symbol: 'BTC/USDT', side: 'LONG',
    amount: 10, margin: 10, leverage: 2, entryPrice: 0, openTime: INTENT,
    exchangeOrderId: 'entry-order', entryIntentId: 'intent-1', intentTimestamp: INTENT,
    needsReconciliation: true, history: [{ time: INTENT, type: 'OPEN_UNKNOWN', price: 0, amount: 10 }]
  };
}

function closeTrade(kind: 'FULL' | 'PARTIAL' = 'FULL') {
  return {
    ...entryTrade(), id: 'close-trade', status: 'OPEN', entryPrice: 100, openTime: INTENT - 100_000,
    exchangeOrderId: 'entry-order', needsReconciliation: true,
    closeAttemptId: 'attempt-1', closeOrderId: 'close-order', closeKind: kind,
    closeRequestedAt: INTENT, closeState: 'OPEN_UNKNOWN', closeNeedsReconciliation: true,
    ...(kind === 'PARTIAL' ? {
      closeStageIndex: 0,
      tpStages: [{ executed: false, closeState: 'OPEN_UNKNOWN', closeNeedsReconciliation: true }]
    } : {})
  };
}

function client(options: {
  order?: any;
  entryOrder?: any;
  positions?: any[];
  fills?: any[];
  entryFills?: any[];
  orderError?: Error;
  entryOrderError?: Error;
}) {
  return {
    fetchOrder: vi.fn(async (orderId: string) => {
      if (orderId === 'entry-order' && options.entryOrderError) throw options.entryOrderError;
      if (orderId === 'entry-order' && options.entryOrder !== undefined) return options.entryOrder;
      if (options.orderError) throw options.orderError;
      return options.order;
    }),
    fetchPositions: vi.fn(async () => options.positions || []),
    fetchMyTrades: vi.fn(async () => [...(options.fills || []), ...(options.entryFills || [])]),
    createOrder: vi.fn(() => { throw new Error('createOrder must never be called'); })
  };
}

function context(readOnlyClient: any, multi = false): TradeReconciliationContext {
  return {
    now: () => NOW,
    getGlobalSettings: () => ({ exchangeApiConfig: config(multi) }),
    getReadOnlyCcxtClient: () => readOnlyClient,
    formatFuturesSymbol: () => SYMBOL
  };
}

function order(kind: 'ENTRY' | 'CLOSE', status = 'closed', filled = 2) {
  return {
    id: kind === 'ENTRY' ? 'entry-order' : 'close-order', symbol: SYMBOL,
    side: kind === 'ENTRY' ? 'buy' : 'sell', status, filled
  };
}

function fill(
  kind: 'ENTRY' | 'CLOSE',
  amount = 2,
  price = 101,
  timestamp = INTENT + 1000,
  financial: { cost?: unknown; fee?: unknown; fees?: unknown; info?: unknown } = {}
) {
  return {
    orderId: kind === 'ENTRY' ? 'entry-order' : 'close-order', symbol: SYMBOL,
    side: kind === 'ENTRY' ? 'buy' : 'sell', amount, price, timestamp,
    ...financial
  };
}

const longPosition = { symbol: SYMBOL, side: 'long', contracts: 2 };
const applyContext = {
  now: NOW,
  costModel: getCostModel({}),
  getUnifiedTradeClosePnl
};

describe('evidence-based trade reconciliation', () => {
  it('confirms an unknown entry only from matching order, fills and same-side position', async () => {
    const trade = entryTrade();
    const original = JSON.stringify(trade);
    const readOnly = client({ order: order('ENTRY'), positions: [longPosition], fills: [fill('ENTRY')] });
    const checked = await inspectTradeForReconciliation(trade, context(readOnly));

    expect(checked.status).toBe('CONFIRMED_OPEN');
    expect(checked.canConfirm).toBe(true);
    expect(checked.ordersSubmitted).toBe(0);
    expect(JSON.stringify(trade)).toBe(original);
    expect(readOnly.createOrder).not.toHaveBeenCalled();
    expect(JSON.stringify(checked)).not.toContain('unit-secret');
    expect(JSON.stringify(checked)).not.toContain('unit-passphrase');

    const recovered = applyConfirmedReconciliation(trade, checked, applyContext);
    expect(recovered.status).toBe('OPEN');
    expect(recovered.needsReconciliation).toBe(false);
    expect(recovered.entryPrice).toBe(101);
    expect(recovered.openTime).toBe(INTENT + 1000);
    expect(recovered.history.at(-1).type).toBe('OPEN');
  });

  it('uses weighted actual fills for a recovered entry price', async () => {
    const readOnly = client({
      order: order('ENTRY'), positions: [longPosition],
      fills: [fill('ENTRY', 1, 100), fill('ENTRY', 1, 102, INTENT + 2000)]
    });
    const checked = await inspectTradeForReconciliation(entryTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_OPEN');
    expect(checked.evidence.averageFillPrice).toBe(101);
    expect(checked.evidence.fillCount).toBe(2);
  });

  it('cancels an entry only for a terminal zero-fill order and no target position', async () => {
    const readOnly = client({ order: order('ENTRY', 'canceled', 0), positions: [], fills: [] });
    const checked = await inspectTradeForReconciliation(entryTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_NON_FILL');
    const recovered = applyConfirmedReconciliation(entryTrade(), checked, applyContext);
    expect(recovered.status).toBe('CANCELLED');
    expect(recovered.closePrice).toBeUndefined();
    expect(recovered.pnl).toBeUndefined();
  });

  it('keeps an unresolved entry unknown when execution is not proven', async () => {
    const trade = entryTrade();
    const original = JSON.stringify(trade);
    const readOnly = client({ order: order('ENTRY', 'open', 0), positions: [], fills: [] });
    const checked = await inspectTradeForReconciliation(trade, context(readOnly));
    expect(checked.status).toBe('UNKNOWN');
    expect(checked.canConfirm).toBe(false);
    expect(JSON.stringify(trade)).toBe(original);
    expect(() => applyConfirmedReconciliation(trade, checked, applyContext)).toThrow('RECONCILIATION_NOT_CONFIRMABLE');
  });

  it('confirms full close only with actual closing fills and zero target-side remainder', async () => {
    const trade = closeTrade();
    const readOnly = client({ order: order('CLOSE'), positions: [], fills: [fill('CLOSE', 2, 110)] });
    const checked = await inspectTradeForReconciliation(trade, context(readOnly));
    expect(checked.status).toBe('CONFIRMED_FULL_CLOSE');
    const recovered = applyConfirmedReconciliation(trade, checked, applyContext);
    expect(recovered.status).toBe('CLOSED');
    expect(recovered.closeState).toBe('CONFIRMED_FULL_CLOSE');
    expect(recovered.closePrice).toBe(110);
    expect(recovered.closePriceSource).toBe('ACTUAL_FILL');
    expect(recovered.closeTime).toBe(INTENT + 1000);
    expect(recovered.remainingContracts).toBe(0);
    expect(recovered.history.at(-1).realizedPnlUsd).toBeTypeOf('number');
    expect(recovered.pnl).toBeTypeOf('number');
  });

  it('recovers a partial close as OPEN and never as a full close', async () => {
    const trade = closeTrade('PARTIAL');
    const readOnly = client({
      order: order('CLOSE', 'closed', 1),
      positions: [{ ...longPosition, contracts: 1 }],
      fills: [fill('CLOSE', 1, 110)]
    });
    const checked = await inspectTradeForReconciliation(trade, context(readOnly));
    expect(checked.status).toBe('CONFIRMED_PARTIAL_CLOSE');
    const recovered = applyConfirmedReconciliation(trade, checked, applyContext);
    expect(recovered.status).toBe('OPEN');
    expect(recovered.closeState).toBe('CONFIRMED_PARTIAL_CLOSE');
    expect(recovered.closeTime).toBeUndefined();
    expect(recovered.amount).toBe(5);
    expect(recovered.tpStages[0].executed).toBe(true);
    expect(recovered.remainingContracts).toBe(1);
  });

  it('does not turn a filled full-close attempt with remaining exposure into CLOSED', async () => {
    const readOnly = client({
      order: order('CLOSE', 'closed', 1),
      positions: [{ ...longPosition, contracts: 1 }],
      fills: [fill('CLOSE', 1, 110)]
    });
    const checked = await inspectTradeForReconciliation(closeTrade('FULL'), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_PARTIAL_CLOSE');
    expect(checked.reason).toBe('FULL_CLOSE_LEFT_REMAINING_EXPOSURE');
    const recovered = applyConfirmedReconciliation(closeTrade('FULL'), checked, applyContext);
    expect(recovered.status).toBe('OPEN');
    expect(recovered.closeState).toBe('CONFIRMED_PARTIAL_CLOSE');
  });

  it('recovers a zero-fill cancelled close as NOT_EXECUTED without a financial result', async () => {
    const readOnly = client({ order: order('CLOSE', 'canceled', 0), positions: [longPosition], fills: [] });
    const checked = await inspectTradeForReconciliation(closeTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_NOT_EXECUTED');
    const recovered = applyConfirmedReconciliation(closeTrade(), checked, applyContext);
    expect(recovered.status).toBe('OPEN');
    expect(recovered.closeState).toBe('NOT_EXECUTED');
    expect(recovered.pnl).toBeUndefined();
    expect(recovered.closePrice).toBeUndefined();
  });

  it('fails closed for multiple accounts without reading or mutating through the first account', async () => {
    const readOnly = client({ order: order('ENTRY'), positions: [longPosition], fills: [fill('ENTRY')] });
    const trade = entryTrade();
    const original = JSON.stringify(trade);
    const checked = await inspectTradeForReconciliation(trade, context(readOnly, true));
    expect(checked.status).toBe('AMBIGUOUS');
    expect(checked.reason).toBe('MULTI_ACCOUNT_REVIEW_REQUIRED');
    expect(readOnly.fetchOrder).not.toHaveBeenCalled();
    expect(JSON.stringify(trade)).toBe(original);
  });

  it('rejects conflicting order/fill quantities and mismatched position side', async () => {
    const mismatch = client({
      order: order('ENTRY', 'closed', 2), positions: [longPosition], fills: [fill('ENTRY', 1, 101)]
    });
    const quantityResult = await inspectTradeForReconciliation(entryTrade(), context(mismatch));
    expect(quantityResult.status).toBe('AMBIGUOUS');
    expect(quantityResult.reason).toBe('ORDER_AND_FILL_QUANTITY_MISMATCH');

    const opposite = client({
      order: order('ENTRY'), positions: [{ ...longPosition, side: 'short' }], fills: [fill('ENTRY')]
    });
    const sideResult = await inspectTradeForReconciliation(entryTrade(), context(opposite));
    expect(sideResult.status).toBe('AMBIGUOUS');
    expect(sideResult.canConfirm).toBe(false);
  });

  it('recovers close order lineage from a unique finalized journal result without replaying an order', async () => {
    const trade = closeTrade();
    delete (trade as any).closeOrderId;
    const readOnly = client({ order: order('CLOSE'), positions: [], fills: [fill('CLOSE', 2, 110)] });
    const ctx = context(readOnly);
    ctx.getFinalizedCloseResults = vi.fn(() => [{ orderId: 'close-order' }]);
    const checked = await inspectTradeForReconciliation(trade, ctx);
    expect(checked.status).toBe('CONFIRMED_FULL_CLOSE');
    expect(ctx.getFinalizedCloseResults).toHaveBeenCalledWith('attempt-1', 'BTC/USDT', 'LONG');
    expect(readOnly.createOrder).not.toHaveBeenCalled();

    const conflict = context(readOnly);
    conflict.getFinalizedCloseResults = () => [{ orderId: 'close-order' }, { orderId: 'other-order' }];
    const ambiguous = await inspectTradeForReconciliation(trade, conflict);
    expect(ambiguous.status).toBe('AMBIGUOUS');
    expect(ambiguous.reason).toBe('CLOSE_JOURNAL_ORDER_CONFLICT');
  });

  it('keeps state unknown on exchange read failures and missing order lineage', async () => {
    const readFailure = client({ orderError: new Error('network unavailable') });
    const failed = await inspectTradeForReconciliation(entryTrade(), context(readFailure));
    expect(failed.status).toBe('UNKNOWN');
    expect(failed.canConfirm).toBe(false);

    const noOrder = entryTrade();
    delete (noOrder as any).exchangeOrderId;
    const noOrderClient = client({});
    const missing = await inspectTradeForReconciliation(noOrder, context(noOrderClient));
    expect(missing.status).toBe('UNKNOWN');
    expect(missing.reason).toBe('MISSING_EXCHANGE_ORDER_ID');
    expect(noOrderClient.fetchOrder).not.toHaveBeenCalled();
  });

  it('persists sanitized entry notional and USDT fees from actual fills', async () => {
    const readOnly = client({
      order: order('ENTRY'),
      positions: [longPosition],
      fills: [fill('ENTRY', 2, 101, INTENT + 1000, {
        cost: 202,
        fee: { currency: 'USDT', cost: 0.0202 },
        info: { apiSecret: 'must-not-leak' }
      })]
    });
    const checked = await inspectTradeForReconciliation(entryTrade(), context(readOnly));

    expect(checked.status).toBe('CONFIRMED_OPEN');
    expect(checked.evidence.entryExecution).toMatchObject({
      orderId: 'entry-order',
      notionalUsd: 202,
      notionalStatus: 'CONFIRMED',
      feeUsd: 0.0202,
      feeStatus: 'CONFIRMED'
    });
    expect(JSON.stringify(checked)).not.toContain('must-not-leak');

    const recovered = applyConfirmedReconciliation(entryTrade(), checked, applyContext);
    expect(recovered.entryExecution).toEqual(checked.evidence.entryExecution);
    expect(recovered.entryExecution.info).toBeUndefined();
    expect(readOnly.createOrder).not.toHaveBeenCalled();
  });

  it('recovers confirmed net from complete entry and close fills without estimating costs', async () => {
    const readOnly = client({
      order: order('CLOSE'),
      entryOrder: order('ENTRY'),
      positions: [],
      fills: [fill('CLOSE', 2, 110, INTENT + 1000, {
        cost: 220,
        fee: { currency: 'USDT', cost: 0.022 }
      })],
      entryFills: [fill('ENTRY', 2, 100, INTENT - 99_000, {
        cost: 200,
        fee: { currency: 'USDT', cost: 0.02 }
      })]
    });
    const checked = await inspectTradeForReconciliation(closeTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_FULL_CLOSE');
    expect(checked.evidence.entryExecution?.feeStatus).toBe('CONFIRMED');
    expect(checked.evidence.closeExecution?.notionalUsd).toBe(220);

    const recovered = applyConfirmedReconciliation(closeTrade(), checked, applyContext);
    const closeEvent = recovered.history.at(-1);
    expect(recovered.status).toBe('CLOSED');
    expect(closeEvent.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(closeEvent.grossPnlUsd).toBeCloseTo(20, 10);
    expect(closeEvent.feeUsd).toBeCloseTo(0.042, 10);
    expect(closeEvent.realizedPnlUsd).toBeCloseTo(19.958, 10);
    expect(closeEvent.slippageUsd).toBe(0);
    expect(recovered.pnl).toBeCloseTo(19.958, 6);
    expect(recovered.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(recovered.entryExecution.orderId).toBe('entry-order');
    expect(recovered.closeExecution.orderId).toBe('close-order');
    expect(readOnly.createOrder).not.toHaveBeenCalled();
  });

  it('keeps a non-USDT close fee explicitly estimated while confirming the lifecycle', async () => {
    const readOnly = client({
      order: order('CLOSE'),
      entryOrder: order('ENTRY'),
      positions: [],
      fills: [fill('CLOSE', 2, 110, INTENT + 1000, {
        cost: 220,
        fee: { currency: 'BTC', cost: 0.00001 }
      })],
      entryFills: [fill('ENTRY', 2, 100, INTENT - 99_000, {
        cost: 200,
        fee: { currency: 'USDT', cost: 0.02 }
      })]
    });
    const checked = await inspectTradeForReconciliation(closeTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_FULL_CLOSE');
    expect(checked.evidence.closeExecution?.feeStatus).toBe('UNAVAILABLE');
    expect(checked.evidence.closeExecution?.feeReason).toBe('NON_USDT_FILL_FEE');

    const recovered = applyConfirmedReconciliation(closeTrade(), checked, applyContext);
    expect(recovered.status).toBe('CLOSED');
    expect(recovered.pnlSource).toBe('ESTIMATED_NET_FROM_ACTUAL_FILL');
    expect(recovered.history.at(-1).pnlSource).toBe('ESTIMATED_NET_FROM_ACTUAL_FILL');
    expect(recovered.history.at(-1).actualSettlementUnavailableReason).toBe('NON_USDT_FILL_FEE');
    expect(recovered.history.at(-1).actualCloseFeeUsd).toBeUndefined();
  });

  it('does not block close confirmation when optional entry financial recovery fails', async () => {
    const readOnly = client({
      order: order('CLOSE'),
      entryOrderError: new Error('entry history unavailable'),
      positions: [],
      fills: [fill('CLOSE', 2, 110, INTENT + 1000, {
        cost: 220,
        fee: { currency: 'USDT', cost: 0.022 }
      })]
    });
    const checked = await inspectTradeForReconciliation(closeTrade(), context(readOnly));
    expect(checked.status).toBe('CONFIRMED_FULL_CLOSE');
    expect(checked.canConfirm).toBe(true);
    expect(checked.evidence.entryExecution).toBeUndefined();

    const recovered = applyConfirmedReconciliation(closeTrade(), checked, applyContext);
    expect(recovered.status).toBe('CLOSED');
    expect(recovered.history.at(-1).pnlSource).toBe('ESTIMATED_NET_FROM_ACTUAL_FILL');
    expect(recovered.history.at(-1).actualSettlementUnavailableReason).toBe('ENTRY_EXECUTION_EVIDENCE_MISSING');
    expect(readOnly.createOrder).not.toHaveBeenCalled();
  });
});
