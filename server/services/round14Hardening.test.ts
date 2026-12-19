import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createExpressApp, setupStaticAndViteMiddleware } from '../expressAppFactory.ts';
import { manageActiveTrades, resetVirtualTradeEngineTimersForTest } from './virtualTradeEngine.ts';

function requestHttp(port: number, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Round 14 Hardening: P1 static block & P5 equity diagnostic', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r14-static-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html><body>SPA_INDEX</body></html>');
    fs.mkdirSync(path.join(tmpDir, 'assets', 'aistudio'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'assets', 'aistudio', 'secret_attachment.txt'), 'SENSITIVE_OWNER_PAYLOAD');
    resetVirtualTradeEngineTimersForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetVirtualTradeEngineTimersForTest();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('P1: blocks /assets/aistudio/* and /public/assets/aistudio/* with HTTP 404 even when files exist in dist', async () => {
    const noopRouterCtx: any = new Proxy({}, { get: () => () => {} });
    const app = createExpressApp({
      realTradeContext: noopRouterCtx,
      marketContext: noopRouterCtx,
      streamContext: noopRouterCtx,
      aiContext: noopRouterCtx,
      paperTradeContext: { ...noopRouterCtx, getVirtualTrades: () => [] },
      knowledgeContext: noopRouterCtx,
      settingsContext: { ...noopRouterCtx, getGlobalSettings: () => ({}) },
      systemContext: noopRouterCtx,
      debugContext: noopRouterCtx
    });
    await setupStaticAndViteMiddleware(app, true, undefined, tmpDir);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as any).port;

      const r1 = await requestHttp(port, '/assets/aistudio/secret_attachment.txt');
      expect(r1.status).toBe(404);
      expect(r1.body).not.toContain('SENSITIVE_OWNER_PAYLOAD');

      const r2 = await requestHttp(port, '/public/assets/aistudio/secret_attachment.txt');
      expect(r2.status).toBe(404);
      expect(r2.body).not.toContain('SENSITIVE_OWNER_PAYLOAD');

      const r3 = await requestHttp(port, '/assets/other/..%2faistudio/secret_attachment.txt');
      expect(r3.status).toBe(404);
      expect(r3.body).not.toContain('SENSITIVE_OWNER_PAYLOAD');

      // Direct standalone setupStaticAndViteMiddleware also returns 404
      const standaloneApp = express();
      await setupStaticAndViteMiddleware(standaloneApp, true, undefined, tmpDir);
      const standaloneServer = await new Promise<http.Server>((resolve) => {
        const s = standaloneApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const sPort = (standaloneServer.address() as any).port;
        const r4 = await requestHttp(sPort, '/assets/aistudio/secret_attachment.txt');
        expect(r4.status).toBe(404);
        const rRoot = await requestHttp(sPort, '/');
        expect(rRoot.status).toBe(200);
        expect(rRoot.body).toContain('SPA_INDEX');
      } finally {
        await new Promise<void>((resolve) => standaloneServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('P5: logs [REAL EQUITY DIAGNOSTIC] strictly once when an open real position exists and leaves equity math unchanged', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sampledEquities: number[] = [];
    const now = Date.now();

    const deps: any = {
      getVirtualTrades: () => ([{
        id: 'REAL-OPEN-1',
        symbol: 'BTC/USDT:USDT',
        side: 'LONG',
        status: 'OPEN',
        isReal: true,
        entryPrice: 100,
        amount: 10,
        leverage: 2,
        stopLoss: 95,
        takeProfit: 110,
        openTime: now - 60_000
      }]),
      getGlobalSettings: () => ({
        exchangeApiConfig: { isEnabled: true, exchange: 'weex', apiKey: 'test-key' },
        realIncludeUnrealizedPnlInEquity: true,
        costModel: { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 }
      }),
      getGlobalCcxtTickers: () => ({ weex: { 'BTC/USDT:USDT': { last: 101, bid: 100.9, ask: 101.1, timestamp: now } } }),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 100,
      setVirtualBalance: () => {},
      getStartOfDayRealBalance: () => 150,
      setStartOfDayRealBalance: () => {},
      getStartOfWeekBalance: () => 100,
      setStartOfWeekBalance: () => {},
      isCircuitBreakerActive: () => false,
      triggerCircuitBreaker: async () => {},
      onRealBalanceSample: (eq: number) => {
        sampledEquities.push(eq);
        return { tripped: false, drawdownPct: 0 };
      },
      getRealPositionsCache: () => ({
        data: [{ symbol: 'BTC/USDT:USDT', unrealizedPnl: -1.5, info: { unrealizePnl: '-1.5' } }],
        lastUpdated: now
      }),
      getCcxtClient: () => ({}),
      fetchCachedRealBalance: async () => ({
        USDT: { total: 150, free: 140, used: 10 },
        info: [{ asset: 'USDT', balance: '150', availableBalance: '140', frozen: '10', unrealizePnl: '-1.5' }]
      }),
      getLastRealBalanceFetchInfo: () => ({
        fetchedAt: now,
        isFresh: true,
        usedFallbackCache: false,
        fallbackReason: 'none'
      }),
      saveTradeDB: async () => {},
      saveBalanceDB: () => {},
      saveKnowledgeDB: () => {},
      sendTelegramMessage: () => {},
      emitSignalsUpdated: () => {},
      executeRealCloseOnExchange: async () => ({}),
      executeRealPartialCloseOnExchange: async () => ({}),
      executeRealOpenOnExchange: async () => ({}),
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({ text: '{}' })
    };

    // First poll triggers one-time diagnostic
    await manageActiveTrades(deps);
    // Advance > 60s via Date.now spy for second poll -> must NOT emit diagnostic again
    vi.spyOn(Date, 'now').mockReturnValue(now + 65_000);
    await manageActiveTrades(deps);

    const diagCalls = logSpy.mock.calls.filter(c => c[0] === '[REAL EQUITY DIAGNOSTIC]');
    expect(diagCalls.length).toBe(1);
    const payload = JSON.parse(String(diagCalls[0][1]));
    expect(payload.total).toBe(150);
    expect(payload.infoUnrealizePnl).toBe(-1.5);
    expect(payload.positionsCount).toBe(1);
    expect(payload.positionsUnrealizeSum).toBe(-1.5);
    expect(payload.openRealTradesCount).toBe(1);
    expect(payload.equityUsd).toBe(148.5);
    expect(sampledEquities[0]).toBe(148.5);
  });
});
