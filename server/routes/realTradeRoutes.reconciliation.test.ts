import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'http';
import { createRealTradeRouter, type RealTradeRouterContext } from './realTradeRoutes.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';

const NOW = 2_000_000;
const SYMBOL = 'BTC/USDT:USDT';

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

function unknownEntry() {
  return {
    id: 'route-entry', isReal: true, status: 'OPEN_UNKNOWN', symbol: 'BTC/USDT', side: 'LONG',
    amount: 10, margin: 10, leverage: 2, entryPrice: 0, openTime: NOW - 60_000,
    exchangeOrderId: 'entry-order', entryIntentId: 'intent-route', intentTimestamp: NOW - 60_000,
    needsReconciliation: true, history: []
  };
}

function exchangeConfig() {
  return {
    exchange: 'weex', apiKey: 'unit-key', apiSecret: 'unit-secret', password: 'unit-passphrase', isEnabled: true
  };
}

function provenEntryClient() {
  return {
    has: { fetchMyTrades: true, fetchOpenOrders: false, fetchClosedOrders: false },
    fetchOrder: vi.fn(async () => ({ id: 'entry-order', symbol: SYMBOL, side: 'buy', status: 'closed', filled: 2 })),
    fetchPositions: vi.fn(async () => [{ symbol: SYMBOL, side: 'long', contracts: 2 }]),
    fetchMyTrades: vi.fn(async () => [{
      orderId: 'entry-order', symbol: SYMBOL, side: 'buy', amount: 2, price: 101, timestamp: NOW - 59_000
    }]),
    createOrder: vi.fn()
  };
}

function makeContext(trades: any[], readOnlyClient: any, saveTradeDB = vi.fn(async () => {})) {
  const executionClient = vi.fn(() => { throw new Error('execution client forbidden'); });
  const context: RealTradeRouterContext = {
    getGlobalSettings: () => ({ exchangeApiConfig: exchangeConfig() }),
    getVirtualTrades: () => trades,
    saveTradeDB,
    sendTelegramMessage: vi.fn(async () => {}),
    sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
    enrichExchangeError: (error: any) => String(error?.message || error),
    getCcxtClient: executionClient,
    getReadOnlyCcxtClient: vi.fn(() => readOnlyClient),
    getUnifiedTradeClosePnl,
    findTickerInMap: () => null,
    getWsTickers: () => ({}),
    getGlobalCcxtTickers: () => ({}),
    getTradeSyncAttempts: () => new Map(),
    getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
    setRealPositionsCache: vi.fn(),
    isRealTradingAllowed: () => false,
    formatFuturesSymbol: () => SYMBOL
  };
  return { context, saveTradeDB, executionClient };
}

async function post(baseUrl: string, path: string, body: any) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { response, body: await response.json() as any };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('explicit reconciliation routes', () => {
  it('checks without writes and confirms only after a fresh identical server-side check', async () => {
    const trade = unknownEntry();
    const client = provenEntryClient();
    const { context, saveTradeDB, executionClient } = makeContext([trade], client);
    const router = createRealTradeRouter(context);

    await withTestServer(router, async baseUrl => {
      const withoutCheck = await post(baseUrl, '/real-trade/reconcile/confirm', { tradeId: trade.id, checkId: 'forged' });
      expect(withoutCheck.response.status).toBe(409);
      expect(trade.status).toBe('OPEN_UNKNOWN');
      expect(saveTradeDB).not.toHaveBeenCalled();

      const checked = await post(baseUrl, '/real-trade/reconcile/check', { tradeId: trade.id });
      expect(checked.response.status).toBe(200);
      expect(checked.body.reconciliation.status).toBe('CONFIRMED_OPEN');
      expect(checked.body.reconciliation.ordersSubmitted).toBe(0);
      expect(saveTradeDB).not.toHaveBeenCalled();
      expect(client.createOrder).not.toHaveBeenCalled();

      const confirmed = await post(baseUrl, '/real-trade/reconcile/confirm', {
        tradeId: trade.id, checkId: checked.body.checkId, status: 'CLOSED', closePrice: 1
      });
      expect(confirmed.response.status).toBe(200);
      expect(confirmed.body.trade.status).toBe('OPEN');
      expect(confirmed.body.trade.entryPrice).toBe(101);
      expect(trade.status).toBe('OPEN');
      expect(saveTradeDB).toHaveBeenCalledTimes(1);
      expect(saveTradeDB).toHaveBeenCalledWith(trade, true);
      expect(client.fetchOrder).toHaveBeenCalledTimes(2);
      expect(client.createOrder).not.toHaveBeenCalled();
      expect(executionClient).not.toHaveBeenCalled();

      const replay = await post(baseUrl, '/real-trade/reconcile/confirm', { tradeId: trade.id, checkId: checked.body.checkId });
      expect(replay.response.status).toBe(409);
      expect(saveTradeDB).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(checked.body) + JSON.stringify(confirmed.body);
      expect(serialized).not.toContain('unit-key');
      expect(serialized).not.toContain('unit-secret');
      expect(serialized).not.toContain('unit-passphrase');
    });
  });

  it('rejects confirmation after the trade fingerprint changes', async () => {
    const trade = unknownEntry();
    const client = provenEntryClient();
    const { context, saveTradeDB } = makeContext([trade], client);
    await withTestServer(createRealTradeRouter(context), async baseUrl => {
      const checked = await post(baseUrl, '/real-trade/reconcile/check', { tradeId: trade.id });
      trade.amount = 20;
      const confirmed = await post(baseUrl, '/real-trade/reconcile/confirm', { tradeId: trade.id, checkId: checked.body.checkId });
      expect(confirmed.response.status).toBe(409);
      expect(confirmed.body.code).toBe('RECONCILIATION_TRADE_CHANGED');
      expect(trade.status).toBe('OPEN_UNKNOWN');
      expect(saveTradeDB).not.toHaveBeenCalled();
      expect(client.fetchOrder).toHaveBeenCalledTimes(1);
    });
  });

  it('expires checkId and refuses a non-confirmable result without mutation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const trade = unknownEntry();
    const client = provenEntryClient();
    const { context, saveTradeDB } = makeContext([trade], client);
    await withTestServer(createRealTradeRouter(context), async baseUrl => {
      const checked = await post(baseUrl, '/real-trade/reconcile/check', { tradeId: trade.id });
      vi.setSystemTime(NOW + 61_000);
      const expired = await post(baseUrl, '/real-trade/reconcile/confirm', { tradeId: trade.id, checkId: checked.body.checkId });
      expect(expired.response.status).toBe(410);
      expect(expired.body.code).toBe('RECONCILIATION_CHECK_EXPIRED');
      expect(saveTradeDB).not.toHaveBeenCalled();
    });
    vi.useRealTimers();

    const pendingClient = provenEntryClient();
    pendingClient.fetchOrder.mockResolvedValue({ id: 'entry-order', symbol: SYMBOL, side: 'buy', status: 'open', filled: 0 });
    pendingClient.fetchPositions.mockResolvedValue([]);
    pendingClient.fetchMyTrades.mockResolvedValue([]);
    const pendingTrade = unknownEntry();
    const pending = makeContext([pendingTrade], pendingClient);
    await withTestServer(createRealTradeRouter(pending.context), async baseUrl => {
      const checked = await post(baseUrl, '/real-trade/reconcile/check', { tradeId: pendingTrade.id });
      expect(checked.body.reconciliation.status).toBe('UNKNOWN');
      const confirmed = await post(baseUrl, '/real-trade/reconcile/confirm', { tradeId: pendingTrade.id, checkId: checked.body.checkId });
      expect(confirmed.response.status).toBe(409);
      expect(confirmed.body.code).toBe('RECONCILIATION_NOT_CONFIRMABLE');
      expect(pendingTrade.status).toBe('OPEN_UNKNOWN');
      expect(pending.saveTradeDB).not.toHaveBeenCalled();
    });
  });

  it('does not let legacy positions sync close an unresolved trade from a ticker', async () => {
    const trade: any = {
      ...unknownEntry(), status: 'OPEN', entryPrice: 100, closeState: 'OPEN_UNKNOWN',
      closeNeedsReconciliation: true, closeAttemptId: 'attempt-1', closeOrderId: 'close-order'
    };
    const client = {
      has: { fetchOpenOrders: false, fetchMyTrades: true, fetchClosedOrders: true },
      fetchPositions: vi.fn(async () => []),
      fetchMyTrades: vi.fn(async () => []),
      fetchClosedOrders: vi.fn(async () => []),
      fetchTicker: vi.fn(async () => ({ last: 123 }))
    };
    const { context, saveTradeDB } = makeContext([trade], client);
    await withTestServer(createRealTradeRouter(context), async baseUrl => {
      const response = await fetch(`${baseUrl}/api/real-trade/positions`);
      expect(response.status).toBe(200);
      expect(trade.status).toBe('OPEN');
      expect(trade.closeState).toBe('OPEN_UNKNOWN');
      expect(trade.closePrice).toBeUndefined();
      expect(saveTradeDB).not.toHaveBeenCalled();
      expect(client.fetchMyTrades).not.toHaveBeenCalled();
      expect(client.fetchClosedOrders).not.toHaveBeenCalled();
      expect(client.fetchTicker).not.toHaveBeenCalled();
    });
  });

  it('persists manual close unknown lineage and blocks a repeated order before reconciliation', async () => {
    const trade: any = { ...unknownEntry(), status: 'OPEN', entryPrice: 100 };
    const client = provenEntryClient();
    const execute = vi.fn(async () => ({
      success: false, executionState: 'UNKNOWN', needsReconciliation: true, orderId: 'close-order', reason: 'ORDER_OUTCOME_UNKNOWN'
    }));
    const { context, saveTradeDB } = makeContext([trade], client);
    context.isRealTradingAllowed = () => true;
    context.executeRealCloseOnExchange = execute;
    await withTestServer(createRealTradeRouter(context), async baseUrl => {
      const first = await post(baseUrl, '/real-trade/close', {
        tradeId: trade.id, symbol: trade.symbol, side: trade.side, closeAttemptId: 'manual-attempt'
      });
      expect(first.response.status).toBe(409);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(trade.closeState).toBe('OPEN_UNKNOWN');
      expect(trade.closeAttemptId).toBe('manual-attempt');
      expect(trade.closeOrderId).toBe('close-order');
      expect(saveTradeDB).toHaveBeenCalled();

      const second = await post(baseUrl, '/real-trade/close', {
        tradeId: trade.id, symbol: trade.symbol, side: trade.side, closeAttemptId: 'manual-attempt'
      });
      expect(second.response.status).toBe(409);
      expect(second.body.reason).toBe('CLOSE_RECONCILIATION_REQUIRED');
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  it('replays an already confirmed manual close without sending another exchange order', async () => {
    const trade: any = { ...unknownEntry(), status: 'OPEN', entryPrice: 100 };
    const client = provenEntryClient();
    const execute = vi.fn(async () => ({
      success: true, executionState: 'CONFIRMED_FULL_CLOSE', needsReconciliation: false,
      orderId: 'close-order', closePrice: 110, filledContracts: 2, remainingContracts: 0
    }));
    const { context } = makeContext([trade], client);
    context.isRealTradingAllowed = () => true;
    context.executeRealCloseOnExchange = execute;
    await withTestServer(createRealTradeRouter(context), async baseUrl => {
      const first = await post(baseUrl, '/real-trade/close', {
        tradeId: trade.id, symbol: trade.symbol, side: trade.side, closeAttemptId: 'manual-confirmed'
      });
      expect(first.response.status).toBe(200);
      expect(first.body.closePrice).toBe(110);
      expect(trade.closeState).toBe('CONFIRMED_FULL_CLOSE');
      expect(execute).toHaveBeenCalledTimes(1);

      const replay = await post(baseUrl, '/real-trade/close', {
        tradeId: trade.id, symbol: trade.symbol, side: trade.side, closeAttemptId: 'new-local-request'
      });
      expect(replay.response.status).toBe(200);
      expect(replay.body.replayed).toBe(true);
      expect(replay.body.closeAttemptId).toBe('manual-confirmed');
      expect(replay.body.closePrice).toBe(110);
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });
});
