import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';
import { formatPricePrecision, formatPriceStr } from '../utils/pricePrecision.ts';
import {
  executePaperTradeOpenTransaction,
  executePaperTradeDcaTransaction,
  executePaperTradeCloseTransaction
} from './paperTradeTransaction.ts';
import { createPaperTradeRouter } from '../routes/paperTradeRoutes.ts';
import { getCostModel } from './costModel.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { createStreamRouter } from '../routes/streamRoutes.ts';
import { createMarketRouter } from '../routes/marketRoutes.ts';

function requestJson(server: http.Server, method: string, urlPath: string, body?: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as any;
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {}
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, body: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode || 0, body: raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createInMemoryAtomicStore(initialBalance = 1000) {
  let revision = 1;
  const state: any = {
    stateRevision: 1,
    settings: { main: { virtualBalance: initialBalance } },
    trades: [],
    paperLedger: [],
    paperIntentLog: [],
    paperCloseLog: [],
    decisionBundles: []
  };

  const store: any = {
    getRevision: () => revision,
    getState: () => state,
    runTransaction: async <T>(mutator: (draft: any) => any) => {
      const outcome = await mutator(state);
      if (outcome?.kind === 'ABORT') {
        return { outcome, commitResult: undefined };
      }
      revision += 1;
      state.stateRevision = revision;
      return {
        outcome,
        commitResult: {
          success: true,
          stateRevision: revision,
          filePath: ':memory:',
          timestamp: Date.now()
        } as unknown as T
      };
    }
  };

  return { store, state };
}

describe('Phase 0 Regression: Price Precision & Paper Ledger Collateral Margin Parity', () => {
  it('preserves micro-cap (<0.0001), sub-dollar (<1), and >=1 price precision without zero truncation', () => {
    expect(formatPricePrecision(0.0000123456)).toBe(0.0000123456);
    expect(formatPriceStr(0.0000123456)).toBe('0.0000123456');

    expect(formatPricePrecision(0.00000456)).toBe(0.00000456);
    expect(formatPriceStr(0.00000456)).toBe('0.00000456000');

    expect(formatPricePrecision(0.45678912)).toBe(0.456789);
    expect(formatPriceStr(0.45678912)).toBe('0.456789');

    expect(formatPricePrecision(65432.123456)).toBe(65432.12346);
    expect(formatPriceStr(65432.123456)).toBe('65432.12346');
  });

  it('executes open -> DCA -> close ledger transactions using trade.amount === collateral margin (no / leverage bug)', async () => {
    const { store, state } = createInMemoryAtomicStore(1000);

    // 1. Open trade with 100 USDT collateral margin @ 10x leverage
    const openTrade = {
      id: 'T-MEME-1',
      symbol: 'PEPE/USDT',
      side: 'LONG',
      entryPrice: 0.000012,
      amount: 100,
      margin: 100,
      initialAmount: 100,
      initialMargin: 100,
      leverage: 10,
      status: 'OPEN',
      openTime: Date.now(),
      history: []
    };

    const openTx = await executePaperTradeOpenTransaction(store, {
      tradeId: 'T-MEME-1',
      entryIntentId: 'intent-open-1',
      correlationId: 'corr-1',
      margin: 100,
      trade: openTrade
    });
    expect(openTx.success).toBe(true);
    expect(openTx.newBalance).toBe(900);
    expect(state.settings.main.virtualBalance).toBe(900);

    // 2. DCA add 50 USDT collateral margin -> balance must become 850
    const dcaTx = await executePaperTradeDcaTransaction(store, {
      tradeId: 'T-MEME-1',
      dcaAmount: 50,
      updatedTradeFields: {
        entryPrice: 0.0000116,
        amount: 150,
        margin: 150
      },
      historyEntry: { time: Date.now(), type: 'AVERAGE', price: 0.000011, amount: 50, margin: 50 }
    });
    expect(dcaTx.success).toBe(true);
    expect(dcaTx.newBalance).toBe(850);
    expect(state.settings.main.virtualBalance).toBe(850);
    expect(state.paperLedger.some((l: any) => l.type === 'DCA_ADD' && l.margin === 50)).toBe(true);

    // 3. Full close with +15 USDT PnL -> releases 150 margin + 15 PnL => balance 1015
    const closeTx = await executePaperTradeCloseTransaction(store, {
      tradeId: 'T-MEME-1',
      closeEventId: 'close-1',
      closeRatio: 1,
      pnl: 15,
      isFullClose: true,
      tradeUpdates: { closePrice: 0.0000117, status: 'CLOSED', pnl: 15 }
    });
    expect(closeTx.success).toBe(true);
    expect(closeTx.newBalance).toBe(1015);
    expect(state.settings.main.virtualBalance).toBe(1015);
  });
});

describe('PaperTradeRoutes open -> partial-close-aware full close balance parity', () => {
  let virtualBalance = 1000;
  let mockAtomic = createInMemoryAtomicStore(1000);

  beforeEach(() => {
    virtualBalance = 1000;
    mockAtomic = createInMemoryAtomicStore(1000);
  });

  it('prevents double-crediting creditedOnPartial slices on full close via router endpoints', async () => {
    const virtualTrades = mockAtomic.state.trades;
    const app = express();
    app.use(express.json());
    app.use('/api', createPaperTradeRouter({
      getGlobalSettings: () => ({ defaultLeverage: 10 }),
      getVirtualTrades: () => virtualTrades,
      getVirtualBalance: () => virtualBalance,
      setVirtualBalance: (v) => { virtualBalance = v; },
      getStartOfDayBalance: () => 1000,
      setStartOfDayBalance: () => {},
      getStartOfDayRealBalance: () => 1000,
      setStartOfDayRealBalance: () => {},
      getStartOfWeekBalance: () => 1000,
      setStartOfWeekBalance: () => {},
      getIsCircuitBreakerActive: () => false,
      setIsCircuitBreakerActive: () => {},
      getLastBtcShockTime: () => 0,
      saveBalanceDB: () => {},
      saveTradeDB: async () => {},
      getGlobalCcxtTickers: () => ({ weex: { 'ETH/USDT': { last: 2000 } } }),
      getWsTickers: () => ({}),
      getSignalsData: () => [],
      getModelWeights: () => ({}),
      getAtomicStoreRevision: () => mockAtomic.store.getRevision(),
      normalizeSymbol: (s) => s.replace(/[\/:]/g, '').toUpperCase(),
      findTickerInMap: (_s, m) => m?.['ETH/USDT'],
      validatePaperTradeInput: (input) => ({ valid: true, value: input }),
      acquireExecutionLock: () => true,
      releaseExecutionLock: () => {},
      executeRealOpenOnExchange: async () => ({ success: false }),
      getAiKnowledgeBase: () => [],
      getExchangeLink: () => '',
      getTradingAdvice: () => '',
      getChartImageHtml: () => '',
      sendTelegramMessage: async () => {},
      streamEmitter: { emit: () => true },
      log400: () => {},
      getUnifiedTradeClosePnl: (side, entryPrice, closePrice, amount, leverage, costModel) =>
        getUnifiedTradeClosePnl(side, entryPrice, closePrice, amount, leverage, costModel),
      commitPaperOpenTx: (p) => executePaperTradeOpenTransaction(mockAtomic.store, p),
      commitPaperDcaTx: (p) => executePaperTradeDcaTransaction(mockAtomic.store, p),
      commitPaperCloseTx: (p) => executePaperTradeCloseTransaction(mockAtomic.store, p)
    }));

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const openRes = await requestJson(server, 'POST', '/api/paper-trade/open', {
        symbol: 'ETH/USDT',
        side: 'LONG',
        entryPrice: 2000,
        amount: 200,
        leverage: 10
      });
      expect(openRes.status).toBe(200);
      expect(virtualBalance).toBe(800);
      expect(mockAtomic.state.settings.main.virtualBalance).toBe(800);
      const tradeId = openRes.body.data.id;

      // Simulate an already credited 50% partial close (+10 USDT PnL, 100 margin returned)
      const tradeObj = virtualTrades.find((t: any) => t.id === tradeId);
      tradeObj.amount = 100;
      tradeObj.margin = 100;
      tradeObj.partialClosed = true;
      tradeObj.history = tradeObj.history || [];
      tradeObj.history.push({
        time: Date.now(),
        type: 'CLOSE',
        price: 2100,
        amount: 100,
        pnlUsd: 10,
        creditedOnPartial: true
      });
      virtualBalance = 910;
      mockAtomic.state.settings.main.virtualBalance = 910;

      // Now close the remaining 100 USDT margin at exit price 2100
      const closeRes = await requestJson(server, 'POST', '/api/paper-trade/close', {
        id: tradeId,
        closePrice: 2100
      });
      expect(closeRes.status).toBe(200);
      expect(closeRes.body.data.status).toBe('CLOSED');

      const remainingRes = getUnifiedTradeClosePnl(
        'LONG',
        tradeObj.entryPrice,
        2100,
        100,
        10,
        getCostModel({})
      );
      const expectedBalance = Number((910 + 100 + remainingRes.pnlUsd).toFixed(2));
      expect(virtualBalance).toBeCloseTo(expectedBalance, 2);
      expect(mockAtomic.state.settings.main.virtualBalance).toBeCloseTo(expectedBalance, 2);
    } finally {
      server.close();
    }
  });
});

describe('Funding Arbitrage live WEEX pricing & solvency/ledger execution', () => {
  it('uses real WEEX ticker prices, positive abs APY for negative funding, enforces solvency, and reserves margin atomically', async () => {
    const mockAtomic = createInMemoryAtomicStore(500);
    let virtualBalance = 500;
    const app = express();
    app.use(express.json());

    const sharedCtx: any = {
      getSignalsCache: () => ({ data: [] }),
      getMarketPulse: () => ({}),
      getSocialSentiment: () => ({}),
      getVirtualTrades: () => mockAtomic.state.trades,
      getVirtualBalance: () => virtualBalance,
      setVirtualBalance: (v: number) => { virtualBalance = v; },
      saveBalanceDB: () => {},
      saveTradeDB: async () => {},
      commitPaperOpenTx: (p: any) => executePaperTradeOpenTransaction(mockAtomic.store, p),
      getProlivPeaks: () => [],
      getAgentExchangeLogs: () => [],
      getCachedDB: () => ({}),
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({
        weex: {
          'DOGE/USDT:USDT': { last: 0.12345, quoteVolume: 2500000 }
        }
      }),
      findTickerInMap: (sym: string, map: any) => map?.['DOGE/USDT:USDT'] || map?.[sym],
      streamEmitter: { on: () => {}, off: () => {}, emit: () => true },
      getFundingRates: () => ({ 'DOGE/USDT:USDT': -0.0012, 'BADCOIN/USDT:USDT': 0.002 }),
      getIsCircuitBreakerActive: () => false,
      getLastBtcShockTime: () => 0,
      getCcxtExchanges: () => ({}),
      getOhlcvCache: () => ({}),
      getGlobalSettings: () => ({}),
      getRestBlockedExchanges: () => new Set()
    };

    app.use('/api', createMarketRouter(sharedCtx));
    app.use('/api', createStreamRouter(sharedCtx));

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const listRes = await requestJson(server, 'GET', '/api/funding-arbitrage');
      expect(listRes.status).toBe(200);
      // BADCOIN has no WEEX ticker price -> skipped instead of fake price=1.0
      expect(listRes.body.opportunities).toHaveLength(1);
      expect(listRes.body.opportunities[0].symbol).toBe('DOGEUSDT');
      expect(listRes.body.opportunities[0].price).toBe(0.12345);
      expect(listRes.body.opportunities[0].fundingRateApy).toBeGreaterThan(0);
      expect(listRes.body.opportunities[0].executionModel).toBe('DIRECTIONAL_SINGLE_LEG_VIRTUAL');
      expect(listRes.body.opportunities[0].deltaNeutral).toBe(false);
      expect(listRes.body.opportunities[0].riskLevel).toBe('HIGH');

      const oppRes = await requestJson(server, 'GET', '/api/funding-arbitrage/opportunities');
      expect(oppRes.status).toBe(200);
      expect(oppRes.body.opportunities[0].fundingRateApy).toBeGreaterThan(0);

      // Solvency rejection when capital > balance (800 > 500)
      const failExec = await requestJson(server, 'POST', '/api/funding-arbitrage/execute', {
        symbol: 'DOGEUSDT',
        capital: 800,
        leverage: 1,
        strategyType: 'FUNDING_SQUEEZE_LONG'
      });
      expect(failExec.status).toBe(400);
      expect(virtualBalance).toBe(500);

      // Valid execution reserves 200 margin atomically
      const okExec = await requestJson(server, 'POST', '/api/funding-arbitrage/execute', {
        symbol: 'DOGEUSDT',
        capital: 200,
        leverage: 2,
        strategyType: 'FUNDING_SQUEEZE_LONG'
      });
      expect(okExec.status).toBe(200);
      expect(okExec.body.success).toBe(true);
      expect(okExec.body.trade.entryPrice).toBe(0.12345);
      expect(okExec.body.trade.margin).toBe(200);
      expect(okExec.body.trade.side).toBe('LONG');
      expect(okExec.body.trade.fundingExecutionModel).toBe('DIRECTIONAL_SINGLE_LEG_VIRTUAL');
      expect(okExec.body.trade.deltaNeutral).toBe(false);
      expect(okExec.body.deltaNeutral).toBe(false);
      expect(virtualBalance).toBe(300);
      expect(mockAtomic.state.settings.main.virtualBalance).toBe(300);
    } finally {
      server.close();
    }
  });
});
