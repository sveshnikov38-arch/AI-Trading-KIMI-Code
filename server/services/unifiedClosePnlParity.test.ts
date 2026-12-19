import { describe, it, expect, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { createRealTradeRouter } from '../routes/realTradeRoutes.ts';
import { createPaperTradeRouter } from '../routes/paperTradeRoutes.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { getCostModel } from './costModel.ts';
import { createDefaultGlobalSettings } from './settingsManager.ts';

async function withServer(router: express.Router, mountPath: string, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}${mountPath}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('D2 — Unified costModel parity across ALL trade close paths', () => {
  const settings = createDefaultGlobalSettings();
  const costModel = getCostModel(settings);
  const entryPrice = 2000;
  const closePrice = 2100;
  const amount = 200;
  const leverage = 5;
  const side = 'LONG';

  it('produces identical pnlUsd and v2 cost breakdown across paper close, balance update close, real sync close, and direct engine calculation', async () => {
    const directRes = getUnifiedTradeClosePnl(side, entryPrice, closePrice, amount, leverage, costModel);

    // 1. Paper trade manual close (/api/paper-trade/close)
    const manualTrade: any = {
      id: 'PARITY-PAPER-CLOSE',
      symbol: 'ETH/USDT',
      side,
      entryPrice,
      amount,
      leverage,
      status: 'OPEN',
      isReal: false,
      openTime: Date.now() - 60_000,
      history: [{ time: Date.now() - 60_000, type: 'OPEN', price: entryPrice, amount }]
    };

    // 2. Paper trade balance update close (/api/paper-trade/balance/update with closeActiveTrades: true)
    const balanceResetTrade: any = {
      id: 'PARITY-BAL-RESET',
      symbol: 'ETH/USDT',
      side,
      entryPrice,
      amount,
      leverage,
      status: 'OPEN',
      isReal: false,
      openTime: Date.now() - 60_000,
      history: [{ time: Date.now() - 60_000, type: 'OPEN', price: entryPrice, amount }]
    };

    let virtualBalance = 1000;
    const makePaperRouter = (tradesList: any[], options?: { openResult?: any; settings?: any }) =>
      createPaperTradeRouter({
        getVirtualTrades: () => tradesList,
        getVirtualBalance: () => virtualBalance,
        setVirtualBalance: (b: number) => {
          virtualBalance = b;
        },
        getStartOfDayBalance: () => 1000,
        setStartOfDayBalance: vi.fn(),
        getStartOfDayRealBalance: () => 0,
        setStartOfDayRealBalance: vi.fn(),
        getStartOfWeekBalance: () => 1000,
        setStartOfWeekBalance: vi.fn(),
        getIsCircuitBreakerActive: () => false,
        setIsCircuitBreakerActive: vi.fn(),
        getLastBtcShockTime: () => 0,
        getGlobalSettings: () => options?.settings ?? settings,
        getWsTickers: () => ({}),
        getGlobalCcxtTickers: () => ({ weex: { 'ETH/USDT': { last: closePrice } } }),
        getSignalsData: () => [],
        getModelWeights: () => ({}),
        getAtomicStoreRevision: () => 1,
        saveTradeDB: vi.fn(async () => {}),
        saveBalanceDB: vi.fn(),
        normalizeSymbol: (s: string) => s.replace(/[/:]/g, '').toUpperCase(),
        findTickerInMap: (sym: string, map: any) => map?.[sym] || null,
        validatePaperTradeInput: (i: any) => ({ valid: true, value: i }),
        acquireExecutionLock: () => true,
        releaseExecutionLock: vi.fn(),
        executeRealOpenOnExchange: vi.fn(async () => options?.openResult ?? { success: false, error: 'Open result not configured' }),
        getUnifiedTradeClosePnl: (s, ep, cp, a, l, cm) => getUnifiedTradeClosePnl(s, ep, cp, a, l, cm),
        getExchangeLink: () => '',
        getTradingAdvice: () => '',
        getChartImageHtml: () => '',
        sendTelegramMessage: vi.fn(async () => {}),
        streamEmitter: { emit: vi.fn(() => true) },
        log400: vi.fn()
      });

    await withServer(makePaperRouter([manualTrade]), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'PARITY-PAPER-CLOSE', closePrice })
      });
      expect(resp.status).toBe(200);
    });

    await withServer(makePaperRouter([balanceResetTrade]), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/balance/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 500, closeActiveTrades: true })
      });
      expect(resp.status).toBe(200);
    });

    // 3. Real trade external sync close (/api/real-trade/positions)
    const syncedRealTrade: any = {
      id: 'PARITY-REAL-SYNC',
      symbol: 'ETH/USDT',
      side,
      entryPrice,
      amount,
      initialAmount: amount,
      leverage,
      status: 'OPEN',
      isReal: true,
      openTime: Date.now() - 120_000, // > 20s eligibility threshold
      history: [{ time: Date.now() - 120_000, type: 'OPEN', price: entryPrice, amount }]
    };

    const confirmedSyncedRealTrade: any = {
      ...syncedRealTrade,
      id: 'PARITY-REAL-CONFIRMED-SYNC',
      closeState: 'CONFIRMED_FULL_CLOSE',
      closeOrderId: 'confirmed-close-order',
      closePrice,
      closePriceSource: 'ACTUAL_FILL',
      filledContracts: 2,
      remainingContracts: 0,
      closeNeedsReconciliation: false,
      closeConfirmedAt: Date.now(),
      history: [...syncedRealTrade.history]
    };
    const syncedTrades = [syncedRealTrade, confirmedSyncedRealTrade];

    const settingsWithExchange = {
      ...settings,
      exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
    };

    const manualOpenTrades: any[] = [];
    const manualOpenResult = {
      success: true,
      orderId: 'manual-entry-order',
      entryPrice,
      entryExecution: {
        orderId: 'manual-entry-order', fillCount: 1, filledContracts: 0.5,
        averageFillPrice: entryPrice, firstFillAt: 1000, lastFillAt: 1000,
        notionalUsd: 1000, notionalStatus: 'CONFIRMED', feeUsd: 0.01, feeStatus: 'CONFIRMED',
        raw: { apiSecret: 'must-not-leak' }
      }
    };
    await withServer(makePaperRouter(manualOpenTrades, {
      openResult: manualOpenResult,
      settings: { ...settingsWithExchange, realTradingEvidenceGateEnabled: false }
    }), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/open`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'ETH/USDT', exchange: 'weex', entryPrice: 1990, amount, leverage, side,
          isReal: true, mode: 'MANUAL', stopLoss: 1960, takeProfit: closePrice
        })
      });
      expect(resp.status).toBe(200);
    });
    expect(manualOpenTrades).toHaveLength(1);
    expect(manualOpenTrades[0].exchangeOrderId).toBe('manual-entry-order');
    expect(manualOpenTrades[0].entryExecution).toMatchObject({
      orderId: 'manual-entry-order', notionalUsd: 1000, feeUsd: 0.01, feeStatus: 'CONFIRMED'
    });
    expect(manualOpenTrades[0].entryExecution.raw).toBeUndefined();
    expect(JSON.stringify(manualOpenTrades[0])).not.toContain('must-not-leak');

    const mockCcxtClient = {
      has: { fetchOpenOrders: false, fetchMyTrades: true, fetchClosedOrders: false },
      fetchPositions: vi.fn(async () => []), // position closed externally
      fetchMyTrades: vi.fn(async () => [{ timestamp: Date.now(), side: 'sell', price: closePrice }])
    };

    const realRouter = createRealTradeRouter({
      getGlobalSettings: () => settingsWithExchange,
      getVirtualTrades: () => syncedTrades,
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => { throw new Error('execution client forbidden for private reads'); },
      getReadOnlyCcxtClient: () => mockCcxtClient,
      getUnifiedTradeClosePnl: (s, ep, cp, a, l, cm) => getUnifiedTradeClosePnl(s, ep, cp, a, l, cm),
      findTickerInMap: (sym: string, map: any) => map?.[sym] || null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({ weex: { 'ETH/USDT': { last: closePrice } } }),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn()
    });

    await withServer(realRouter, '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/real-trade/positions`);
      expect(resp.status).toBe(200);
    });
    expect(syncedRealTrade.status).toBe('OPEN');
    expect(syncedRealTrade.pnl).toBeUndefined();
    expect(syncedRealTrade.history.filter((event: any) => event.type === 'CLOSE')).toHaveLength(0);
    expect(mockCcxtClient.fetchMyTrades).not.toHaveBeenCalled();
    expect(confirmedSyncedRealTrade.status).toBe('CLOSED');
    expect(confirmedSyncedRealTrade.closeOrderId).toBe('confirmed-close-order');
    expect(confirmedSyncedRealTrade.pnlSource).toBe('ESTIMATED_NET_FROM_ACTUAL_FILL');

    const confirmedRealClose: any = {
      ...syncedRealTrade,
      id: 'PARITY-REAL-MANUAL-CONFIRMED', status: 'OPEN', closeState: 'CONFIRMED_FULL_CLOSE',
      closeOrderId: 'close-order', closePrice, closePriceSource: 'ACTUAL_FILL',
      filledContracts: 2, remainingContracts: 0, closeNeedsReconciliation: false,
      closeConfirmedAt: Date.now(), history: [{ time: Date.now() - 120_000, type: 'OPEN', price: entryPrice, amount }]
    };
    await withServer(makePaperRouter([confirmedRealClose]), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: confirmedRealClose.id, closePrice: 9999, feedback: 'SUCCESS' })
      });
      expect(resp.status).toBe(200);
    });
    expect(confirmedRealClose.closePrice).toBe(closePrice);
    expect(confirmedRealClose.closePriceSource).toBe('ACTUAL_FILL');
    expect(confirmedRealClose.pnl).toBe(directRes.pnlUsd);

    const actualGenericRealClose: any = {
      ...confirmedRealClose,
      id: 'PARITY-REAL-GENERIC-ACTUAL',
      status: 'OPEN',
      closeOrderId: 'actual-generic-close-order',
      exchangeOrderId: 'actual-generic-entry-order',
      filledContracts: 0.5,
      history: [{ time: Date.now() - 120_000, type: 'OPEN', price: entryPrice, amount }],
      entryExecution: {
        orderId: 'actual-generic-entry-order', fillCount: 1, filledContracts: 0.5,
        averageFillPrice: entryPrice, firstFillAt: 1000, lastFillAt: 1000,
        notionalUsd: 1000, notionalStatus: 'CONFIRMED', feeUsd: 0.01, feeStatus: 'CONFIRMED'
      },
      closeExecution: {
        orderId: 'actual-generic-close-order', fillCount: 1, filledContracts: 0.5,
        averageFillPrice: closePrice, firstFillAt: 2000, lastFillAt: 2000,
        notionalUsd: 1050, notionalStatus: 'CONFIRMED', feeUsd: 0.0105, feeStatus: 'CONFIRMED'
      }
    };
    await withServer(makePaperRouter([actualGenericRealClose]), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: actualGenericRealClose.id, closePrice: 9999 })
      });
      expect(resp.status).toBe(200);
    });
    expect(actualGenericRealClose.closePrice).toBe(closePrice);
    expect(actualGenericRealClose.pnl).toBeCloseTo(49.9795, 8);
    expect(actualGenericRealClose.grossPnlUsd).toBeCloseTo(50, 8);
    expect(actualGenericRealClose.feeUsd).toBeCloseTo(0.0205, 8);
    expect(actualGenericRealClose.slippageUsd).toBe(0);
    expect(actualGenericRealClose.pnlSource).toBe('CONFIRMED_NET_FROM_ACTUAL_FILLS');
    expect(actualGenericRealClose.history.at(-1).actualSettlementUnavailableReason).toBeUndefined();

    const unresolvedRealClose: any = {
      ...syncedRealTrade, id: 'PARITY-REAL-UNKNOWN', status: 'OPEN', closeState: 'OPEN_UNKNOWN', closeNeedsReconciliation: true,
      history: [{ time: Date.now() - 120_000, type: 'OPEN', price: entryPrice, amount }]
    };
    await withServer(makePaperRouter([unresolvedRealClose]), '/api', async (baseUrl) => {
      const resp = await fetch(`${baseUrl}/paper-trade/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: unresolvedRealClose.id, closePrice })
      });
      expect(resp.status).toBe(409);
    });
    expect(unresolvedRealClose.status).toBe('OPEN');
    expect(unresolvedRealClose.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);

    // All paths must use costModelVersion=2 (0.16% notional cost = $1.60 on $1000 notional) and match exactly
    for (const closed of [manualTrade, balanceResetTrade, confirmedSyncedRealTrade]) {
      expect(closed.status).toBe('CLOSED');
      expect(closed.costModelVersion).toBe(2);
      expect(closed.pnl).toBeCloseTo(directRes.pnlUsd, 8);
      expect(closed.grossPnlUsd).toBeCloseTo(directRes.grossPnlUsd, 8);
      expect(closed.feeUsd).toBeCloseTo(directRes.feeUsd, 8);
      expect(closed.slippageUsd).toBeCloseTo(directRes.slippageUsd, 8);
      expect(closed.pnlPercent).toBeCloseTo((directRes.pnlUsd / amount) * 100, 8);
    }
  });
});
