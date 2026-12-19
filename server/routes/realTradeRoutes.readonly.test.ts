import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'http';
import { createRealTradeRouter } from './realTradeRoutes.ts';

async function withTestServer(router: express.Router, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('WEEX private reads with real orders disabled', () => {
  it('reads positions through the read-only client while real open remains HTTP 403', async () => {
    const readOnlyClient = {
      has: { fetchOpenOrders: false, fetchMyTrades: false, fetchClosedOrders: false },
      fetchPositions: vi.fn(async () => [])
    };
    const getReadOnlyCcxtClient = vi.fn(() => readOnlyClient);
    const getExecutionCcxtClient = vi.fn(() => {
      throw new Error('Execution client must not be used by the positions read route');
    });
    const executeRealOpenOnExchange = vi.fn();
    const config = {
      exchange: 'weex',
      apiKey: 'unit-key',
      apiSecret: 'unit-secret',
      password: 'unit-passphrase',
      isEnabled: true
    };

    const router = createRealTradeRouter({
      getGlobalSettings: () => ({ exchangeApiConfig: config }),
      getVirtualTrades: () => [],
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (error: any) => String(error),
      getCcxtClient: getExecutionCcxtClient,
      getReadOnlyCcxtClient,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => false,
      executeRealOpenOnExchange
    });

    await withTestServer(router, async baseUrl => {
      const positionsResponse = await fetch(`${baseUrl}/api/real-trade/positions`);
      const positionsBody: any = await positionsResponse.json();
      expect(positionsResponse.status).toBe(200);
      expect(positionsBody.success).toBe(true);
      expect(readOnlyClient.fetchPositions).toHaveBeenCalledTimes(1);
      expect(getReadOnlyCcxtClient).toHaveBeenCalledTimes(1);
      expect(getExecutionCcxtClient).not.toHaveBeenCalled();

      const openResponse = await fetch(`${baseUrl}/api/real-trade/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG', amount: 1, leverage: 1 })
      });
      const openBody: any = await openResponse.json();
      expect(openResponse.status).toBe(403);
      expect(openBody.success).toBe(false);
      expect(executeRealOpenOnExchange).not.toHaveBeenCalled();

      const serializedResponses = JSON.stringify(positionsBody) + JSON.stringify(openBody);
      expect(serializedResponses).not.toContain('unit-key');
      expect(serializedResponses).not.toContain('unit-secret');
      expect(serializedResponses).not.toContain('unit-passphrase');
    });
  });
});
