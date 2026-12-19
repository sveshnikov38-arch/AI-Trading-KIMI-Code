import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import {
  RealRiskGuard,
  computeRealEquityUsd,
  computeSymbolMinNotionalUsd
} from './realRiskGuard.ts';
import { executeRealOpenOnExchange, resetCcxtClientPool } from './realTradeEngine.ts';
import { TradeManagerService, resetEstimatedRestartGapForTest } from './tradeManagerService.ts';
import { manageActiveTrades, resetVirtualTradeEngineTimersForTest } from './virtualTradeEngine.ts';
import {
  executeRuleBasedTradeFallback,
  runAiExpertTraderLoop,
  type ExpertAdvisorDependencies
} from './expertAdvisorService.ts';
import { runCanonicalAutoEntry, type AutoEntryExecutionPort } from './autoEntryService.ts';
import { createRealTradeRouter } from '../routes/realTradeRoutes.ts';
import { createPaperTradeRouter } from '../routes/paperTradeRoutes.ts';
import { getNextGeminiQuotaResetUtc } from '../routes/systemRoutes.ts';
import { createDefaultGlobalSettings } from './settingsManager.ts';
import { evaluateEvidenceGate } from './evidenceGate.ts';
import { resolveEvidenceTrades } from './tradeArchive.ts';
import { trainQuantModel } from './quantModelTrainer.ts';
import { appendRecoveredToArchive } from '../../scripts/appendRecoveredToArchive.ts';
import { getFunnelData, resetFunnelForTest } from './funnelCounters.ts';

async function withServer(router: express.Router, mountPath: string, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}${mountPath}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('Round 13 Real-Account Safety, Forensics & M0.4/M0.5 Verification', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'round13-test-'));
    resetVirtualTradeEngineTimersForTest();
    resetEstimatedRestartGapForTest();
    resetCcxtClientPool();
    resetFunnelForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('R1: 3-minute stale cache (from error / 429) blocks real entry with real_guard_stale_equity, fresh sample re-enables', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-11-26T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);

      const stateFile = path.join(tmpDir, 'real_risk_state.json');
      const guard = new RealRiskGuard({
        stateFilePath: stateFile,
        getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
      });

      let failMode: 'none' | 'error' = 'none';
      const mockClient = {
        fetchBalance: vi.fn(async () => {
          if (failMode === 'error') throw new Error('network error');
          return { USDT: { total: 150, free: 150 }, info: [{ asset: 'USDT', balance: '150', unrealizePnl: '0' }] };
        })
      };

      const tm = new TradeManagerService({
        getVirtualTrades: () => [],
        getGlobalSettings: () => ({
          ...createDefaultGlobalSettings(),
          exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
        }),
        getGlobalCcxtTickers: () => ({}),
        getWsTickers: () => ({}),
        getGlobalTrueOhlcv: () => ({}),
        getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
        getAiKnowledgeBase: () => [],
        getCcxtClient: () => mockClient,
        executeWithRetry: async (fn) => fn(),
        saveTradeDB: async () => {},
        saveBalanceDB: () => {},
        saveKnowledgeDB: () => {},
        sendTelegramMessage: () => {},
        emitSignalsUpdated: () => {},
        executeRealCloseOnExchange: async () => ({ success: true }),
        executeRealPartialCloseOnExchange: async () => ({ success: true }),
        executeRealOpenOnExchange: async () => ({ success: true }),
        setRealTradeSlTpOnExchange: async () => true,
        runAiGeneration: async () => ({}),
        isRealRiskGuardLocked: () => guard.isLocked(),
        onRealBalanceSample: (eq, ts) => {
          const res = guard.updateEquity(eq, ts);
          return { tripped: res.tripped, drawdownPct: res.drawdownPct, reason: res.state.reason || undefined };
        },
        canOpenRealEntry: (ts) => guard.canOpenRealEntry(ts),
        sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade(p),
        getRealPositionsCache: () => ({ data: [], lastUpdated: 0 })
      });

      // 1. Fresh seed at baseTime
      await tm.manageTradesServerSide();
      const seedInfo = tm.getLastRealBalanceFetchInfo();
      expect(seedInfo.isFresh).toBe(true);
      expect(seedInfo.fetchedAt).toBe(baseTime);
      expect(guard.canOpenRealEntry(Date.now())).toEqual({ allowed: true });

      // 2. Advance 185s (> 10s force_throttle and > 90s stale threshold) with fetch failing -> error cache hit must NOT refresh guard
      vi.advanceTimersByTime(185_000);
      failMode = 'error';
      await tm.manageTradesServerSide();
      const errInfo = tm.getLastRealBalanceFetchInfo();
      expect(errInfo.isFresh).toBe(false);
      expect(errInfo.fallbackReason).toBe('error');
      expect(guard.canOpenRealEntry(Date.now())).toEqual({ allowed: false, reason: 'real_guard_stale_equity' });

      // 3. Recover live fetch after 65s -> manageTradesServerSide polls force=true, gets live equity & unblocks
      failMode = 'none';
      vi.advanceTimersByTime(65_000);
      await tm.manageTradesServerSide();
      const liveInfo = tm.getLastRealBalanceFetchInfo();
      expect(liveInfo.isFresh).toBe(true);
      expect(liveInfo.fallbackReason).toBe('none');
      expect(guard.canOpenRealEntry(Date.now())).toEqual({ allowed: true });

      // 4. Trigger 429 cooldown, advance 185s (< 300s 429 pause, > 90s stale threshold) -> 429 cache hit must block entry
      tm.recordRateLimitHit();
      vi.advanceTimersByTime(185_000);
      await tm.manageTradesServerSide();
      const info429 = tm.getLastRealBalanceFetchInfo();
      expect(info429.isFresh).toBe(false);
      expect(info429.fallbackReason).toBe('rate_limit_429');
      expect(guard.canOpenRealEntry(Date.now())).toEqual({ allowed: false, reason: 'real_guard_stale_equity' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('R2: computes symbol exchange min notional and aborts BEFORE createOrder if exchange min exceeds maxNotionalUsd cap', async () => {
    const btcMarket = { symbol: 'BTC/USDT:USDT', contractSize: 1, limits: { amount: { min: 0.001 } } };
    const computedMin = computeSymbolMinNotionalUsd(btcMarket, 100_000, 'weex');
    expect(computedMin).toBe(100); // 0.001 BTC @ $100,000 = $100 notional

    const guard = new RealRiskGuard({
      stateFilePath: path.join(tmpDir, 'r2_risk.json'),
      getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
    });
    guard.updateEquity(150, Date.now());

    // Risk budget = $1.125; with SL 2% + 0.2% cost = 2.2%, maxNotional = 1.125 / 0.022 = $51.14
    const sizing = guard.sizeAndApproveRealTrade({
      marginUsd: 10,
      leverage: 5,
      slDistFrac: 0.02,
      openRealTrades: [],
      minNotionalUsd: computedMin
    });
    expect(sizing.approved).toBe(false);
    expect(sizing.reason).toBe('real_guard_exchange_min_exceeds_cap');
    expect(sizing.maxNotionalUsd).toBeLessThan(100);

    // Direct engine check: even if executeRealOpenOnExchange is called with maxNotionalUsd=51.14,
    // clamping contracts to 0.001 @ $100,000 ($100) aborts BEFORE createOrder!
    const createOrderSpy = vi.fn();
    const fakeClient: any = {
      markets: { 'BTC/USDT:USDT': btcMarket },
      market: () => btcMarket,
      has: { setMarginMode: false, setLeverage: false },
      fetchTicker: async () => ({ last: 100_000 }),
      amountToPrecision: (_s: string, a: number) => String(a),
      createOrder: createOrderSpy
    };
    const prevOffline = process.env.OFFLINE_MODE;
    const prevTest = process.env.TEST_MODE;
    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;
    try {
      // Inject pool via ccxt mock? Instead test realTradeEngine directly by spying ccxt.weex via global/deps:
      // Since getCcxtClient constructs ccxt[exchange], let's stub ccxt.weex temporarily cleanly via module import
      const ccxtMod: any = (await import('ccxt')).default;
      const origWeex = ccxtMod.weex;
      ccxtMod.weex = function MockWeex() { return fakeClient; };
      try {
        resetCcxtClientPool();
        const res = await executeRealOpenOnExchange(
          'BTC/USDT',
          'LONG',
          10,
          5,
          undefined,
          undefined,
          {
            isRealTradingAllowed: () => true,
            getGlobalSettings: () => ({
              exchangeApiConfig: { exchange: 'weex', apiKey: 'test_k', apiSecret: 'test_s', password: 'p', isEnabled: true }
            }),
            isWeexApiSupported: () => true,
            formatFuturesSymbol: (s) => s.includes(':') ? s : `${s}:USDT`,
            enrichExchangeError: (e) => String(e?.message || e)
          },
          undefined,
          { maxNotionalUsd: 51.14 }
        );
        expect(res.success).toBe(false);
        expect(res.reason).toBe('real_guard_exchange_min_exceeds_cap');
        expect(createOrderSpy).not.toHaveBeenCalled();
      } finally {
        ccxtMod.weex = origWeex;
        resetCcxtClientPool();
      }
    } finally {
      if (prevOffline !== undefined) process.env.OFFLINE_MODE = prevOffline;
      if (prevTest !== undefined) process.env.TEST_MODE = prevTest;
    }
  });

  it('R3: guards fallback DCA, AI expert DCA, watchdog grid DCA, and manual routes against locked/oversized real orders', async () => {
    const stateFile = path.join(tmpDir, 'r3_risk.json');
    const guard = new RealRiskGuard({
      stateFilePath: stateFile,
      getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
    });
    const now = Date.now();
    guard.updateEquity(150, now);

    // Existing open real trade already consumes full per-trade budget ($10 * 5 = $50, slFrac=0.02 -> ~$1.10 risk)
    const openRealTrade: any = {
      id: 'RT-DCA-1',
      symbol: 'XRPUSDT',
      side: 'SHORT',
      entryPrice: 1.0,
      amount: 10,
      initialAmount: 10,
      margin: 10,
      leverage: 5,
      stopLoss: 1.02,
      status: 'OPEN',
      mode: 'AUTO',
      isReal: true,
      openTime: now - 300_000,
      gridOrders: [{ price: 1.015, amount: 5, executed: false }],
      history: [{ time: now - 300_000, type: 'OPEN', price: 1.0, amount: 10 }]
    };

    const execSpy = vi.fn<(...args: any[]) => Promise<any>>(async () => ({ success: true, entryPrice: 1.018 }));
    const expertDeps: ExpertAdvisorDependencies = {
      getVirtualTrades: () => [openRealTrade],
      getGlobalSettings: () => ({ ...createDefaultGlobalSettings(), realRiskGuardEnabled: true, isDcaEnabled: true }),
      getGlobalCcxtTickers: () => ({ weex: { XRPUSDT: { last: 1.018, bid: 1.017, ask: 1.019 } } }),
      getGlobalTrueOhlcv: () => ({ XRPUSDT: { rsi15m: 72, isSarBearishFlipped1m: true } }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 500,
      readLocalDB: () => ({}),
      saveTradeDB: async () => {},
      emitSignalsUpdated: () => {},
      sendTelegramMessage: () => {},
      executeRealCloseOnExchange: async () => ({ success: true }),
      executeRealPartialCloseOnExchange: async () => ({ success: true }),
      executeRealOpenOnExchange: execSpy,
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({
        text: JSON.stringify({ action: 'DCA', dcaMultiplier: 0.5, advice: 'add dca' })
      }),
      canOpenRealEntry: () => guard.canOpenRealEntry(now),
      sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade({ ...p, nowTs: now })
    };

    // 1. Rule-based fallback DCA blocked because existing trade + new DCA would exceed single-trade budget ($1.125)
    await executeRuleBasedTradeFallback(openRealTrade, 1.018, -9.0, -0.9, 500, true, expertDeps);
    expect(execSpy).not.toHaveBeenCalled();

    // 2. AI Expert Advisor DCA also blocked for same reason
    openRealTrade.lastAiCheck = 0;
    await runAiExpertTraderLoop(expertDeps);
    expect(execSpy).not.toHaveBeenCalled();

    // 3. Watchdog Grid DCA also blocked when single-trade or locked
    await manageActiveTrades({
      getVirtualTrades: () => [openRealTrade],
      getGlobalSettings: () => ({ ...createDefaultGlobalSettings(), realRiskGuardEnabled: true, isDcaEnabled: true }),
      getGlobalCcxtTickers: () => ({ weex: { XRPUSDT: { last: 1.018, bid: 1.017, ask: 1.019, timestamp: now } } }),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({ XRPUSDT: { price: 1.018, timestamp: now } }),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => 500,
      setVirtualBalance: () => {},
      getStartOfDayRealBalance: () => 150,
      setStartOfDayRealBalance: () => {},
      getStartOfWeekBalance: () => 500,
      setStartOfWeekBalance: () => {},
      isCircuitBreakerActive: () => false,
      triggerCircuitBreaker: async () => {},
      getCcxtClient: () => null,
      fetchCachedRealBalance: async () => null,
      saveTradeDB: async () => {},
      saveBalanceDB: () => {},
      saveKnowledgeDB: () => {},
      sendTelegramMessage: () => {},
      emitSignalsUpdated: () => {},
      executeRealCloseOnExchange: async () => ({ success: true }),
      executeRealPartialCloseOnExchange: async () => ({ success: true }),
      executeRealOpenOnExchange: execSpy,
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({}),
      canOpenRealEntry: () => guard.canOpenRealEntry(now),
      sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade({ ...p, nowTs: now })
    });
    expect(execSpy).not.toHaveBeenCalled();

    // 4. Manual routes (/api/real-trade/open and /api/paper-trade/open with isReal=true) must REJECT (403) oversized order, NEVER silently clamp
    const prevRealFlag = process.env.ENABLE_REAL_TRADING;
    const prevDurableStorageConfirmed = process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED;
    process.env.ENABLE_REAL_TRADING = 'true';
    process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED = '1';
    try {
      const settingsPassEvidence = {
        ...createDefaultGlobalSettings(),
        realRiskGuardEnabled: true,
        realTradingEvidenceGateEnabled: false,
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      };

      const realRouter = createRealTradeRouter({
        getGlobalSettings: () => settingsPassEvidence,
        getVirtualTrades: () => [],
        saveTradeDB: () => {},
        sendTelegramMessage: async () => {},
        sendTelegramTestMessage: async () => ({ success: true }),
        enrichExchangeError: (e) => String(e),
        getCcxtClient: () => null,
        getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
        findTickerInMap: () => null,
        getWsTickers: () => ({}),
        getGlobalCcxtTickers: () => ({}),
        getTradeSyncAttempts: () => new Map(),
        getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
        setRealPositionsCache: () => {},
        isRealTradingAllowed: () => true,
        executeRealOpenOnExchange: execSpy,
        canOpenRealEntry: () => guard.canOpenRealEntry(Date.now()),
        sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade({ ...p, nowTs: Date.now() })
      });

      await withServer(realRouter, '/api', async (baseUrl) => {
        const resp = await fetch(`${baseUrl}/real-trade/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'ETH/USDT', side: 'LONG', amount: 30, leverage: 5 })
        });
        const data: any = await resp.json();
        expect(resp.status).toBe(403);
        expect(data.reason).toBe('real_guard_manual_size_exceeds_limit');
        expect(execSpy).not.toHaveBeenCalled();
      });

      const paperRouter = createPaperTradeRouter({
        getVirtualTrades: () => [],
        getVirtualBalance: () => 500,
        setVirtualBalance: () => {},
        getStartOfDayBalance: () => 500,
        setStartOfDayBalance: () => {},
        getStartOfDayRealBalance: () => 150,
        setStartOfDayRealBalance: () => {},
        getStartOfWeekBalance: () => 500,
        setStartOfWeekBalance: () => {},
        getIsCircuitBreakerActive: () => false,
        setIsCircuitBreakerActive: () => {},
        getLastBtcShockTime: () => 0,
        getGlobalSettings: () => settingsPassEvidence,
        getWsTickers: () => ({}),
        getGlobalCcxtTickers: () => ({}),
        getSignalsData: () => [],
        getModelWeights: () => ({}),
        getAtomicStoreRevision: () => 1,
        saveTradeDB: async () => {},
        saveBalanceDB: () => {},
        normalizeSymbol: (s) => s.replace(/[/:]/g, '').toUpperCase(),
        findTickerInMap: () => null,
        validatePaperTradeInput: (i) => ({ valid: true, value: i }),
        acquireExecutionLock: () => true,
        releaseExecutionLock: () => {},
        executeRealOpenOnExchange: execSpy,
        getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
        getExchangeLink: () => '',
        getTradingAdvice: () => '',
        getChartImageHtml: () => '',
        sendTelegramMessage: async () => {},
        streamEmitter: { emit: () => true },
        log400: () => {},
        canOpenRealEntry: () => guard.canOpenRealEntry(Date.now()),
        sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade({ ...p, nowTs: Date.now() })
      });

      await withServer(paperRouter, '/api', async (baseUrl) => {
        const resp = await fetch(`${baseUrl}/paper-trade/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbol: 'ETH/USDT',
            exchange: 'weex',
            entryPrice: 2000,
            amount: 25,
            leverage: 5,
            side: 'LONG',
            isReal: true
          })
        });
        const data: any = await resp.json();
        expect(resp.status).toBe(403);
        expect(data.reason).toBe('real_guard_manual_size_exceeds_limit');
        expect(execSpy).not.toHaveBeenCalled();

        // Small valid manual order (margin $4 @ 5x = $20 notional) MUST NOT be floored up to 20 USDT
        const okResp = await fetch(`${baseUrl}/paper-trade/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbol: 'ETH/USDT',
            exchange: 'weex',
            entryPrice: 2000,
            amount: 4,
            leverage: 5,
            side: 'LONG',
            isReal: true
          })
        });
        expect(okResp.status).toBe(200);
        expect(execSpy).toHaveBeenCalledTimes(1);
        expect(execSpy.mock.calls[0][2]).toBe(4);
      });
    } finally {
      if (prevRealFlag === undefined) delete process.env.ENABLE_REAL_TRADING;
      else process.env.ENABLE_REAL_TRADING = prevRealFlag;
      if (prevDurableStorageConfirmed === undefined) delete process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED;
      else process.env.REAL_RISK_DURABLE_STORAGE_CONFIRMED = prevDurableStorageConfirmed;
    }
  });

  it('R4: includes WEEX unrealized PnL in equity so balance.USDT.total=150 with -5.00 unrealizedPnl computes 145 and locks', () => {
    const eqRes = computeRealEquityUsd({
      balance: {
        USDT: { total: 150, free: 130 },
        info: [{ asset: 'USDT', balance: '150', unrealizePnl: '-5.00' }]
      },
      openRealTrades: [{ id: 'RT-1', status: 'OPEN', isReal: true, symbol: 'BTC/USDT', entryPrice: 100, margin: 20, leverage: 5 }]
    });
    expect(eqRes.walletBalanceUsd).toBe(150);
    expect(eqRes.unrealizedPnlUsd).toBe(-5);
    expect(eqRes.equityUsd).toBe(145);
    expect(eqRes.source).toBe('exchange_balance_info');

    const guard = new RealRiskGuard({
      stateFilePath: path.join(tmpDir, 'r4_risk.json'),
      getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
    });
    const upd = guard.updateEquity(eqRes.equityUsd, Date.now());
    expect(upd.tripped).toBe(true);
    expect(upd.state.locked).toBe(true);
    expect(guard.canOpenRealEntry().allowed).toBe(false);
  });

  it('R5: tracks rearmCount, rearmHistory, and cumulativeDrawdownFromDepositPct across REARM cycles', () => {
    const guard = new RealRiskGuard({
      stateFilePath: path.join(tmpDir, 'r5_risk.json'),
      getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
    });
    const t0 = 1_795_000_000_000;
    guard.updateEquity(150, t0);
    guard.updateEquity(145, t0 + 10_000); // -3.33% -> locked
    expect(guard.isLocked()).toBe(true);

    const r1 = guard.rearm('REARM', t0 + 20_000);
    expect(r1.ok).toBe(true);
    expect(r1.state.rearmCount).toBe(1);
    expect(r1.state.rearmHistory).toHaveLength(1);
    expect(r1.state.hwm).toBe(145);

    guard.updateEquity(140, t0 + 30_000); // -3.448% from 145 -> locked again
    expect(guard.isLocked()).toBe(true);
    const snap = guard.getHealthSnapshot([], t0 + 35_000);
    expect(snap.rearmCount).toBe(1);
    expect(snap.cumulativeDrawdownFromDepositPct).toBeCloseTo(6.6667, 2);

    const r2 = guard.rearm('REARM', t0 + 40_000);
    expect(r2.state.rearmCount).toBe(2);
    expect(r2.state.rearmHistory).toHaveLength(2);
  });

  it('R7.4: getNextGeminiQuotaResetUtc uses midnight America/Los_Angeles (08:00Z PST / 07:00Z PDT)', () => {
    const pstTime = Date.parse('2026-11-26T13:30:00.000Z'); // PST (UTC-8)
    expect(getNextGeminiQuotaResetUtc(pstTime)).toBe('2026-11-27T08:00:00.000Z');

    const pdtTime = Date.parse('2026-07-15T13:30:00.000Z'); // PDT (UTC-7)
    expect(getNextGeminiQuotaResetUtc(pdtTime)).toBe('2026-07-16T07:00:00.000Z');
  });

  it('R8: recovered legacy archive records never pollute Evidence Gate or ML retraining', async () => {
    const recPath = path.join(tmpDir, 'recovered.jsonl');
    const archPath = path.join(tmpDir, 'archive.jsonl');
    const backupDir = path.join(tmpDir, 'backups');

    const sampleTrades = Array.from({ length: 35 }, (_, i) => ({
      id: `OCT-${i + 1}`,
      symbol: 'BTC/USDT',
      side: i % 2 === 0 ? 'SHORT' : 'LONG',
      status: 'CLOSED',
      openTime: 1759900000000 + i * 3600_000,
      closeTime: 1759903600000 + i * 3600_000,
      entryPrice: 100,
      closePrice: i % 2 === 0 ? 95 : 96,
      amount: 20,
      leverage: 5,
      pnl: i % 2 === 0 ? 5 : -4,
      pnlPercent: i % 2 === 0 ? 25 : -20,
      costModelVersion: 2
    }));
    fs.writeFileSync(recPath, sampleTrades.map(t => JSON.stringify(t)).join('\n') + '\n');

    const res = appendRecoveredToArchive({ recoveredPath: recPath, archivePath: archPath, backupDir, write: true });
    expect(res.addedCount).toBe(35);

    const evidenceTrades = resolveEvidenceTrades([], { evidenceUsesArchive: true }, archPath);
    expect(evidenceTrades).toHaveLength(35);
    expect(evidenceTrades[0].legacyCohort).toBe(true);
    expect(evidenceTrades[0].source).toBe('recovered');

    const gate = evaluateEvidenceGate(evidenceTrades, { realTradingEvidenceGateEnabled: true });
    expect(gate.cleanTradesCount).toBe(0);
    expect(gate.eligibleTradesCount).toBe(0);

    const modelStatus = { isTrainingActive: false, lastRetrained: 0, totalLearnedTrades: 0 };
    let weights = { beta0: 0, beta1: 0, beta2: 0, beta3: 0, beta4: 0, beta5: 0, beta6: 0, beta7: 0, beta8: 0, beta9: 0, beta10: 0, beta11: 0 };
    await trainQuantModel({
      getModelStatus: () => modelStatus,
      getModelWeights: () => weights,
      setModelWeights: (w) => { weights = w; },
      getVirtualTrades: () => evidenceTrades,
      getAiKnowledgeBase: () => [],
      saveKnowledgeDB: async () => {},
      saveSettings: () => {}
    });
    expect(modelStatus.totalLearnedTrades).toBe(0);
    expect(modelStatus.lastRetrained).toBe(0);
  });

  it('M0.4: SL placement failure emits real_sl_placement_failed, Telegram warning, and sets retry flags', async () => {
    const tgSpy = vi.fn();
    const logSpy = vi.fn();
    const saveSpy = vi.fn(async () => {});

    const port: AutoEntryExecutionPort = {
      executeRealOpenOnExchange: async () => ({ success: true, entryPrice: 100, orderId: 'ORD-M04' }),
      setRealTradeSlTpOnExchange: async () => false,
      saveTradeDB: saveSpy,
      saveBalanceDB: async () => {},
      logStructured: logSpy,
      sendTelegramMessage: tgSpy
    };

    const res = await runCanonicalAutoEntry({
      symbol: 'SOL/USDT:USDT',
      isReal: true,
      marketInput: {
        symbol: 'SOL/USDT:USDT',
        marketType: 'FUTURES',
        tradingMode: 'FUTURES',
        price: 100,
        high: 102,
        low: 99,
        open: 100,
        vwap: 101,
        sar: 103,
        rsi: 72,
        change24h: 8,
        volume24h: 1000000,
        avgVolume: 200000,
        isCommitteeConsensusEnabled: false
      },
      calculatedAmount: 5,
      leverage: 5,
      stopLoss: 103,
      takeProfit: 95
    }, port);

    expect(res.executed).toBe(true);
    expect(res.trade.slTpStatus).toBe('FAILED_RETRY_NEEDED');
    expect(res.trade.needsSlTpSync).toBe(true);
    expect(res.trade.isExchangeSlTpSynced).toBe(false);
    expect(tgSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('error', 'REAL_SL_TP', expect.stringContaining('real_sl_placement_failed'), 'SOL/USDT:USDT', expect.any(Object));
    const funnel = getFunnelData(24);
    expect(funnel.aggregated['real_sl|real_sl_placement_failed'] || 0).toBeGreaterThanOrEqual(1);
  });

  it('M0.5: verifies nominal vs risk sizing math (real branch respects 0.75% risk cap without 20 USDT floor)', () => {
    const guard = new RealRiskGuard({
      stateFilePath: path.join(tmpDir, 'm05_risk.json'),
      getSettings: () => ({ realRiskGuardEnabled: true, realStartingDepositUsd: 150, realMaxDrawdownPct: 3, realPerTradeRiskPct: 0.75 })
    });
    guard.updateEquity(150, Date.now());
    // Desired nominal = 20 USDT * 5x = $100 notional (~$2.20 risk at 2% SL), must cap to $51.14 notional ($10.23 margin)
    const s1 = guard.sizeAndApproveRealTrade({ marginUsd: 20, leverage: 5, slDistFrac: 0.02, openRealTrades: [] });
    expect(s1.approved).toBe(true);
    expect(s1.cappedNotionalUsd).toBeCloseTo(51.14, 1);
    expect(s1.cappedMarginUsd).toBeCloseTo(10.23, 1);
    expect(s1.estimatedRiskUsd).toBeLessThanOrEqual(s1.perTradeRiskBudgetUsd + 0.001);
  });
});
