import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createRealTradeRouter } from './realTradeRoutes.ts';

async function withTestServer(router: express.Router, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr: any = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('P0-2 Real Close Route & No-Bypass Audit', () => {
  it('25. POST /api/real-trade/close delegates to canonical close engine and returns HTTP 409 + needsReconciliation=true on UNKNOWN or malformed success', async () => {
    const closeSpy = vi.fn();
    const directClientSpy = { createOrder: vi.fn() };

    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: () => [],
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => directClientSpy,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      // UNKNOWN -> HTTP 409, success=false, needsReconciliation=true
      closeSpy.mockResolvedValueOnce({
        executionState: 'UNKNOWN',
        success: false,
        needsReconciliation: true,
        reason: 'ORDER_OUTCOME_UNKNOWN',
        error: 'ETIMEDOUT'
      });
      const rUnknown = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bUnknown: any = await rUnknown.json();
      expect(rUnknown.status).toBe(409);
      expect(bUnknown.success).toBe(false);
      expect(bUnknown.needsReconciliation).toBe(true);
      expect(directClientSpy.createOrder).not.toHaveBeenCalled();

      // Malformed success without proven fields -> also blocked with HTTP 409
      closeSpy.mockResolvedValueOnce({
        success: true,
        data: { id: 'raw-unconfirmed' }
      });
      const rMalformed = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bMalformed: any = await rMalformed.json();
      expect(rMalformed.status).toBe(409);
      expect(bMalformed.success).toBe(false);
      expect(bMalformed.needsReconciliation).toBe(true);

      // CONFIRMED_FULL_CLOSE -> HTTP 200, success=true
      closeSpy.mockResolvedValueOnce({
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'route-ord-1',
        closePrice: 64200,
        filledContracts: 1,
        remainingContracts: 0,
        needsReconciliation: false
      });
      const rConfirmed = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bConfirmed: any = await rConfirmed.json();
      expect(rConfirmed.status).toBe(200);
      expect(bConfirmed.success).toBe(true);
      expect(bConfirmed.executionState).toBe('CONFIRMED_FULL_CLOSE');
      expect(bConfirmed.orderId).toBe('route-ord-1');

      // Missing, non-finite or non-numeric remaining exposure is never proof of a full close.
      for (const remainingContracts of [undefined, null, Number.NaN, '0']) {
        closeSpy.mockResolvedValueOnce({
          executionState: 'CONFIRMED_FULL_CLOSE',
          success: true,
          orderId: 'route-unproven-remaining',
          closePrice: 64200,
          filledContracts: 1,
          remainingContracts,
          needsReconciliation: false
        });
        const response = await fetch(`${baseUrl}/api/real-trade/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
        });
        const body: any = await response.json();
        expect(response.status).toBe(409);
        expect(body.success).toBe(false);
        expect(body.needsReconciliation).toBe(true);
      }
    });
  });

  it('25b. Real open/close reject missing or invalid side with HTTP 400 before engine or client calls', async () => {
    const closeSpy = vi.fn();
    const openSpy = vi.fn();
    const directClientSpy = { createOrder: vi.fn() };
    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: vi.fn(() => []),
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => directClientSpy,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy,
      executeRealOpenOnExchange: openSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      for (const endpoint of ['open', 'close']) {
        for (const side of [undefined, 'BUY', '', null, 1]) {
          const response = await fetch(`${baseUrl}/api/real-trade/${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol: 'BTC/USDT', side, amount: 1, leverage: 1 })
          });
          const body: any = await response.json();
          expect(response.status).toBe(400);
          expect(body.success).toBe(false);
          expect(body.error).toMatch(/side/i);
        }
      }
      expect(closeSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(directClientSpy.createOrder).not.toHaveBeenCalled();
    });
  });

  it('25c. Real open counts unresolved exposure and blocks same-symbol, position and same-direction retries before execution', async () => {
    const openSpy = vi.fn();
    const sizingSpy = vi.fn();
    let trades: any[] = [{
      id: 'RT-UNKNOWN-BTC',
      symbol: 'BTC/USDT:USDT',
      status: 'OPEN_UNKNOWN',
      isReal: true,
      side: 'LONG',
      mode: 'AUTO',
      isAutoLearning: false,
      needsReconciliation: true
    }];
    const settings: any = {
      exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true },
      realTradingEvidenceGateEnabled: false,
      realRiskGuardEnabled: true,
      maxActivePositionsReal: 2,
      maxSameDirectionPositions: 1
    };
    const router = createRealTradeRouter({
      getGlobalSettings: () => settings,
      getVirtualTrades: () => trades,
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => null,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealOpenOnExchange: openSpy,
      sizeAndApproveRealTrade: sizingSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      const postOpen = (symbol: string) => fetch(`${baseUrl}/api/real-trade/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, side: 'LONG', amount: 10, leverage: 5, entryPrice: 100, stopLoss: 98 })
      });

      // Equivalent WEEX symbol spelling must not bypass same-symbol dedupe.
      const duplicate = await postOpen('BTCUSDT');
      expect(duplicate.status).toBe(409);
      expect((await duplicate.json()).reason).toBe('UNRESOLVED_REAL_EXPOSURE');

      // A different symbol still consumes a real position slot while entry outcome is unknown.
      trades = [
        ...trades,
        { id: 'RT-OPEN-ETH', symbol: 'ETH/USDT:USDT', status: 'OPEN', isReal: true, side: 'SHORT', mode: 'AUTO' }
      ];
      const maxPositions = await postOpen('SOL/USDT');
      expect(maxPositions.status).toBe(400);
      expect((await maxPositions.json()).error).toContain('2/2');

      // Unknown LONG exposure also counts toward the same-direction limit.
      trades = [trades[0]];
      const sameDirection = await postOpen('SOL/USDT');
      expect(sameDirection.status).toBe(400);
      expect((await sameDirection.json()).error).toContain('1/1');

      // Recovered durable intent is equally blocking until reconciliation.
      trades[0].status = 'PENDING_OPEN';
      const pendingDuplicate = await postOpen('BTC/USDT');
      expect(pendingDuplicate.status).toBe(409);
      expect((await pendingDuplicate.json()).reason).toBe('UNRESOLVED_REAL_EXPOSURE');

      expect(openSpy).not.toHaveBeenCalled();
      expect(sizingSpy).not.toHaveBeenCalled();
    });
  });

  it('27. P0-2b: close rejects invalid remainingContracts, data backfill and missing/unknown side without false confirmation', async () => {
    const closeSpy = vi.fn();
    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: () => [],
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => ({}),
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      for (const payload of [{ symbol: 'BTC/USDT' }, { symbol: 'BTC/USDT', side: 'HOLD' }]) {
        const response = await fetch(`${baseUrl}/api/real-trade/close`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
        expect(response.status).toBe(400);
      }
      expect(closeSpy).not.toHaveBeenCalled();

      const malformedResults = [
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-1', closePrice: 64000, filledContracts: 1, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-2', closePrice: 64000, filledContracts: 1, remainingContracts: null, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-3', closePrice: 64000, filledContracts: 1, remainingContracts: '0', needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-4', closePrice: 64000, filledContracts: 1, remainingContracts: Number.NaN, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-5', closePrice: 64000, filledContracts: 1, remainingContracts: Number.POSITIVE_INFINITY, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, remainingContracts: 0, needsReconciliation: false, data: { id: 'data-ord', average: 64000, filled: 1 } }
      ];

      for (const payload of malformedResults) {
        closeSpy.mockResolvedValueOnce(payload);
        const response = await fetch(`${baseUrl}/api/real-trade/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
        });
        const body: any = await response.json();
        expect(response.status).toBe(409);
        expect(body.success).toBe(false);
        expect(body.executionState).toBe('UNKNOWN');
        expect(body.needsReconciliation).toBe(true);
      }
      expect(closeSpy).toHaveBeenCalledTimes(malformedResults.length);
      expect(closeSpy).toHaveBeenCalledWith('BTC/USDT', 'LONG', expect.any(Object));
    });
  });

  it('25d. Confirmed manual close persists only sanitized execution evidence and replays it without a second engine call', async () => {
    const linkedTrade: any = {
      id: 'RT-ACTUAL-REPLAY', symbol: 'BTC/USDT', side: 'LONG', status: 'OPEN', isReal: true,
      entryPrice: 100, amount: 10, leverage: 2, history: []
    };
    const closeSpy = vi.fn(async () => ({
      executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'actual-close-order',
      closePrice: 110, filledContracts: 2, remainingContracts: 0, needsReconciliation: false,
      closeExecution: {
        orderId: 'actual-close-order', fillCount: 1, filledContracts: 2, averageFillPrice: 110,
        firstFillAt: 1000, lastFillAt: 1000, notionalUsd: 220, notionalStatus: 'CONFIRMED',
        feeUsd: 0, feeStatus: 'CONFIRMED', fills: [{ info: 'must-not-leak' }]
      }
    }));
    const saveTradeDB = vi.fn(async () => {});
    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: () => [linkedTrade],
      saveTradeDB,
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => null,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      const request = () => fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'BTC/USDT', side: 'LONG', tradeId: linkedTrade.id, closeAttemptId: 'actual-close-attempt'
        })
      });
      const first = await request();
      const firstBody: any = await first.json();
      expect(first.status).toBe(200);
      expect(firstBody.closeExecution).toMatchObject({
        orderId: 'actual-close-order', notionalUsd: 220, feeUsd: 0, feeStatus: 'CONFIRMED'
      });
      expect(firstBody.closeExecution.fills).toBeUndefined();
      expect(JSON.stringify(firstBody)).not.toContain('must-not-leak');
      expect(linkedTrade.closeExecution).toEqual(firstBody.closeExecution);
      expect(saveTradeDB).toHaveBeenCalled();

      const replay = await request();
      const replayBody: any = await replay.json();
      expect(replay.status).toBe(200);
      expect(replayBody.replayed).toBe(true);
      expect(replayBody.closeExecution).toEqual(firstBody.closeExecution);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('26. No direct client.createOrder close paths remain in tradeManagerService.ts or realTradeRoutes.ts', () => {
    const tmCode = fs.readFileSync(path.join(process.cwd(), 'server/services/tradeManagerService.ts'), 'utf-8');
    const routeCode = fs.readFileSync(path.join(process.cwd(), 'server/routes/realTradeRoutes.ts'), 'utf-8');

    expect(tmCode).not.toMatch(/\.createOrder\s*\(/);
    expect(routeCode).not.toMatch(/\.createOrder\s*\(/);
  });
});
