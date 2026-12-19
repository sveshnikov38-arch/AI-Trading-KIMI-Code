import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import http from 'http';
import { EXIT_LOGIC_VERSION } from './exitPolicy.ts';
import { runCanonicalAutoEntry, type AutoEntryExecutionPort } from './autoEntryService.ts';
import { RealRiskGuard, computeOpenRealRiskUsd } from './realRiskGuard.ts';
import { TradeManagerService } from './tradeManagerService.ts';
import { createSystemRouter } from '../routes/systemRoutes.ts';
import { createRealTradeRouter } from '../routes/realTradeRoutes.ts';
import { createDefaultGlobalSettings } from './settingsManager.ts';
import { sanitizeAiSettingsUpdate } from '../routes/settingsRoutes.ts';
import { runAutopilotAndVirtualTradeEntry, type AutoPilotEngineDependencies } from './autoPilotEngine.ts';
import { runAiExpertTraderLoop, type ExpertAdvisorDependencies } from './expertAdvisorService.ts';
import { manageActiveTrades, resetLastAlivePersistMapForTest } from './virtualTradeEngine.ts';
import { evaluateEvidenceGate } from './evidenceGate.ts';
import { buildEvidenceReport } from './evidenceReport.ts';
import { isCleanLearningTrade } from './learningCells.ts';
import { trainQuantModel } from './quantModelTrainer.ts';
import { exportSanitizedState } from '../../scripts/exportSanitizedState.ts';
import { appendRecoveredToArchive } from '../../scripts/appendRecoveredToArchive.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHttpServer(router: express.Router): Promise<{ server: http.Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr: any = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function createNoopPort(): AutoEntryExecutionPort {
  return {
    saveTradeDB: async () => {},
    saveBalanceDB: async () => {},
    reservePaperMargin: async (_m, _id, _eid, _cid, _trade) => ({ success: true, newBalance: 450 }),
    executeRealOpenOnExchange: async (_sym, _side, _amt, _lev) => ({ success: true, entryPrice: 100, orderId: 'ORD-1' }),
    setRealTradeSlTpOnExchange: async () => true,
    getAtomicStoreRevision: () => 1,
    getAvailableVirtualBalance: () => 500
  };
}

function makePassingMarketInput(side: 'LONG' | 'SHORT' = 'SHORT') {
  return {
    symbol: 'TESTUSDT',
    price: 100,
    high: side === 'SHORT' ? 105 : 101,
    low: side === 'SHORT' ? 99 : 95,
    open: side === 'SHORT' ? 100 : 100,
    vwap: side === 'SHORT' ? 101 : 99,
    sar: side === 'SHORT' ? 102 : 98,
    rsi: side === 'SHORT' ? 75 : 25,
    change24h: side === 'SHORT' ? 12 : -12,
    volume24h: 2_000_000,
    avgVolume: 1_000_000,
    orderBookImbalance: side === 'SHORT' ? -0.4 : 0.4,
    marketType: 'FUTURES' as const,
    tradingMode: 'FUTURES' as const,
    allowedTradingDirections: 'BOTH' as const
  };
}

function makePassingSignal(side: 'LONG' | 'SHORT' = 'SHORT') {
  return {
    id: `sig_${Date.now()}`,
    symbol: 'TESTUSDT',
    signal: side,
    isSellSignal: side === 'SHORT',
    type: '1M SPIRE CLIMAX',
    aiScore: 88,
    price: 100,
    high: side === 'SHORT' ? 105 : 101,
    low: side === 'SHORT' ? 99 : 95,
    open: 100,
    vwap: side === 'SHORT' ? 101 : 99,
    sar: side === 'SHORT' ? 102 : 98,
    rsi: side === 'SHORT' ? 75 : 25,
    change24h: side === 'SHORT' ? 12 : -12,
    volume24h: 2_000_000,
    volume: 2_000_000,
    atr: 1.5,
    decisionTrace: {
      passedConsensus: true,
      consensusScore: 88,
      requiredScore: 75,
      factors: [{ name: 'LIQUIDITY_SWEEP', passed: true }]
    }
  };
}

describe('Round 12 Verification Suite (M0.3 & N1-N6)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
    vi.restoreAllMocks();
  });

  // =========================================================================
  // M0.3: exitLogicVersion
  // =========================================================================
  it('M0.3: stamps exitLogicVersion on virtual and real canonical entries and exposes it in system routes', async () => {
    expect(EXIT_LOGIC_VERSION).toBe(2);

    const vRes = await runCanonicalAutoEntry({
      symbol: 'TESTUSDT',
      isReal: false,
      marketInput: makePassingMarketInput('SHORT'),
      currentSig: makePassingSignal('SHORT'),
      calculatedAmount: 25,
      leverage: 5,
      virtualBalance: 500,
      exitLogicVersion: EXIT_LOGIC_VERSION,
      entryFlagsSnapshot: { btcFreshnessFastLoopEnabled: true }
    }, createNoopPort());
    expect(vRes.executed).toBe(true);
    expect(vRes.trade?.exitLogicVersion).toBe(EXIT_LOGIC_VERSION);

    const rRes = await runCanonicalAutoEntry({
      symbol: 'TESTUSDT',
      isReal: true,
      marketInput: makePassingMarketInput('SHORT'),
      currentSig: makePassingSignal('SHORT'),
      calculatedAmount: 10,
      leverage: 5,
      exitLogicVersion: EXIT_LOGIC_VERSION
    }, createNoopPort());
    expect(rRes.executed).toBe(true);
    expect(rRes.trade?.exitLogicVersion).toBe(EXIT_LOGIC_VERSION);

    const settings = createDefaultGlobalSettings();
    const router = createSystemRouter({
      getVirtualTrades: () => [],
      getKnowledgeBase: () => [],
      getGlobalSettings: () => settings,
      getCachedDB: () => ({}),
      requestDBSave: () => {},
      streamEmitter: { emit: () => true },
      queryStructuredLogs: () => [],
      getCurrentExchangePingMs: () => 10,
      getExchangePingHistory: () => [],
      getProlivPeaks: () => [],
      getAiCommitteeCache: () => ({}),
      getSignalsCache: () => ({}),
      getPendingFrontendAiTasks: () => [],
      setPendingFrontendAiTasks: () => {}
    });

    const { server, baseUrl } = await makeHttpServer(router);
    try {
      const cfgResp = await fetch(`${baseUrl}/api/system/effective-config`);
      const cfgJson: any = await cfgResp.json();
      expect(cfgJson.versions?.exitLogicVersion).toBe(EXIT_LOGIC_VERSION);

      const healthResp = await fetch(`${baseUrl}/api/system/health`);
      const healthJson: any = await healthResp.json();
      expect(healthJson.versions?.exitLogicVersion).toBe(EXIT_LOGIC_VERSION);
    } finally {
      server.close();
    }
  });

  // =========================================================================
  // N1: RealRiskGuard
  // =========================================================================
  it('N1(a): caps real sizing at 150 USDT / 0.75% per-trade risk (<= 1.125 USD risk) instead of forcing 100 USD notional', () => {
    const dir = makeTempDir('rrg-sizing-');
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'real_risk_state.json');
    const settings = createDefaultGlobalSettings();
    const now = 1_700_000_000_000;

    const guard = new RealRiskGuard({ stateFilePath: stateFile, getSettings: () => settings });
    guard.updateEquity(150, now);

    // Desire $100 notional ($20 margin * 5x) with 2% SL -> risk would be 2.2 USD > 1.125 USD cap
    const res = guard.sizeAndApproveRealTrade({
      marginUsd: 20,
      leverage: 5,
      slDistFrac: 0.02,
      openRealTrades: [],
      nowTs: now + 10_000
    });

    expect(res.approved).toBe(true);
    expect(res.cappedNotionalUsd).toBeLessThanOrEqual(51.14);
    expect(res.cappedNotionalUsd).toBeGreaterThanOrEqual(50);
    expect(res.cappedMarginUsd).toBeLessThanOrEqual(10.23);
    expect(res.estimatedRiskUsd).toBeLessThanOrEqual(1.1251);
  });

  it('N1(b): locks persistently when equity drops >= 3% (150 -> 145.40), survives restart & daily reset, blocks real only', async () => {
    const dir = makeTempDir('rrg-lock-');
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'real_risk_state.json');
    const settings = createDefaultGlobalSettings();
    const now = 1_700_000_000_000;

    const guard1 = new RealRiskGuard({ stateFilePath: stateFile, getSettings: () => settings });
    const s1 = guard1.updateEquity(150, now);
    expect(s1.tripped).toBe(false);
    expect(guard1.isLocked()).toBe(false);

    // Drop to 145.40 (-3.067%)
    const s2 = guard1.updateEquity(145.40, now + 60_000);
    expect(s2.tripped).toBe(true);
    expect(s2.drawdownPct).toBeGreaterThanOrEqual(3);
    expect(guard1.isLocked()).toBe(true);
    expect(fs.existsSync(stateFile)).toBe(true);

    // Simulate process restart by instantiating a new RealRiskGuard from disk
    const guard2 = new RealRiskGuard({ stateFilePath: stateFile, getSettings: () => settings });
    expect(guard2.isLocked()).toBe(true);
    expect(guard2.canOpenRealEntry(now + 70_000)).toEqual({ allowed: false, reason: 'real_guard_locked' });

    // Simulate UTC midnight daily reset: breaker must NOT unlock when guard is locked
    let cbActive = true;
    const tm = new TradeManagerService({
      getVirtualTrades: () => [],
      getGlobalSettings: () => settings,
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getCcxtClient: () => null,
      executeWithRetry: async (fn) => fn(),
      saveTradeDB: async () => {},
      saveBalanceDB: () => {},
      saveKnowledgeDB: () => {},
      sendTelegramMessage: () => {},
      emitSignalsUpdated: () => {},
      executeRealCloseOnExchange: async () => ({}),
      executeRealPartialCloseOnExchange: async () => ({}),
      executeRealOpenOnExchange: async () => ({}),
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({ text: '{}' }),
      getIsCircuitBreakerActive: () => cbActive,
      setIsCircuitBreakerActive: (v) => { cbActive = v; },
      isRealRiskGuardLocked: () => guard2.isLocked()
    });
    // Force date change inside TM and run checkDailyReset
    (tm as any).lastDayCheck = '1999-01-01';
    tm.checkDailyReset();
    expect(cbActive).toBe(true);
    expect(guard2.isLocked()).toBe(true);

    // Real route rejects while locked
    const realRouter = createRealTradeRouter({
      getGlobalSettings: () => settings,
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
      canOpenRealEntry: () => guard2.canOpenRealEntry(now + 75_000)
    });
    const { server, baseUrl } = await makeHttpServer(realRouter);
    try {
      const resp = await fetch(`${baseUrl}/api/real-trade/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'TESTUSDT', side: 'SHORT', amount: 10, leverage: 5 })
      });
      expect(resp.status).toBe(403);
      const body: any = await resp.json();
      expect(body.reason).toBe('real_guard_locked');
    } finally {
      server.close();
    }
  });

  it('N1(c): blocks real entries when equity snapshot is older than 90s or missing', () => {
    const dir = makeTempDir('rrg-stale-');
    tempDirs.push(dir);
    const guard = new RealRiskGuard({
      stateFilePath: path.join(dir, 'real_risk_state.json'),
      getSettings: () => createDefaultGlobalSettings()
    });
    const t0 = 1_700_000_000_000;

    expect(guard.canOpenRealEntry(t0)).toEqual({ allowed: false, reason: 'real_guard_stale_equity' });

    guard.updateEquity(150, t0);
    expect(guard.canOpenRealEntry(t0 + 60_000)).toEqual({ allowed: true });
    expect(guard.canOpenRealEntry(t0 + 91_000)).toEqual({ allowed: false, reason: 'real_guard_stale_equity' });
  });

  it('N1(d): tracks aggregate open real risk and rejects new trades when budget exhausted; protects settings from AI', () => {
    const dir = makeTempDir('rrg-agg-');
    tempDirs.push(dir);
    const settings = createDefaultGlobalSettings();
    const guard = new RealRiskGuard({
      stateFilePath: path.join(dir, 'real_risk_state.json'),
      getSettings: () => settings
    });
    const t0 = 1_700_000_000_000;
    guard.updateEquity(150, t0); // Max DD budget = $4.50

    // 4 existing real trades with $50 notional * (2% SL + 0.2% buffer) = $1.10 each -> $4.40 total
    const openRealTrades = [1, 2, 3, 4].map((i) => ({
      id: `RT-${i}`,
      status: 'OPEN',
      isReal: true,
      side: 'SHORT',
      margin: 10,
      leverage: 5,
      entryPrice: 100,
      stopLoss: 102
    }));
    const openRisk = computeOpenRealRiskUsd(openRealTrades);
    expect(openRisk).toBeCloseTo(4.40, 2);

    // Remaining budget is only $0.10 -> notional <= $4.54 < $5 minNotional -> rejected
    const sizing = guard.sizeAndApproveRealTrade({
      marginUsd: 10,
      leverage: 5,
      slDistFrac: 0.02,
      openRealTrades,
      nowTs: t0 + 10_000
    });
    expect(sizing.approved).toBe(false);
    expect(sizing.reason).toBe('real_guard_below_min_notional');

    // Moving SL of 1st trade to breakeven frees risk budget
    openRealTrades[0].stopLoss = 100;
    const openRiskAfterBe = computeOpenRealRiskUsd(openRealTrades);
    expect(openRiskAfterBe).toBeLessThan(3.5);

    // AI cannot override realRiskGuard settings or evidenceRequiredExitLogicVersion
    const sanitized = sanitizeAiSettingsUpdate({
      realRiskGuardEnabled: false,
      realMaxDrawdownPct: 50,
      realPerTradeRiskPct: 10,
      realStartingDepositUsd: 10000,
      evidenceRequiredExitLogicVersion: 1,
      btcShockThreshold: 2.0
    }, 'test');
    expect(sanitized.realRiskGuardEnabled).toBeUndefined();
    expect(sanitized.realMaxDrawdownPct).toBeUndefined();
    expect(sanitized.realPerTradeRiskPct).toBeUndefined();
    expect(sanitized.realStartingDepositUsd).toBeUndefined();
    expect(sanitized.evidenceRequiredExitLogicVersion).toBeUndefined();
    expect(sanitized.btcShockThreshold).toBe(2.0);
  });

  it('P0-2c: OPEN_UNKNOWN and recovered PENDING_OPEN real entries retain conservative aggregate risk', () => {
    const dir = makeTempDir('rrg-unknown-entry-');
    tempDirs.push(dir);
    const settings = createDefaultGlobalSettings();
    const guard = new RealRiskGuard({
      stateFilePath: path.join(dir, 'real_risk_state.json'),
      getSettings: () => settings
    });
    const t0 = 1_700_000_000_000;
    guard.updateEquity(150, t0);

    const unresolvedEntries = ['OPEN_UNKNOWN', 'PENDING_OPEN'].map((status, index) => ({
      id: `RT-UNRESOLVED-${index}`,
      status,
      isReal: true,
      side: 'LONG',
      margin: 10,
      leverage: 5,
      entryPrice: 100,
      stopLoss: 98,
      needsReconciliation: true
    }));

    // Each unresolved entry conservatively reserves 50 * (2% SL + 0.2% costs) = 1.10 USD.
    expect(computeOpenRealRiskUsd(unresolvedEntries)).toBeCloseTo(2.20, 2);
    expect(guard.getHealthSnapshot(unresolvedEntries, t0 + 1000).openRiskUsd).toBeCloseTo(2.20, 2);

    const sizing = guard.sizeAndApproveRealTrade({
      marginUsd: 10,
      leverage: 5,
      slDistFrac: 0.02,
      openRealTrades: unresolvedEntries,
      nowTs: t0 + 10_000
    });
    expect(sizing.openRiskUsd).toBeCloseTo(2.20, 2);
    expect(sizing.remainingAggregateBudgetUsd).toBeLessThan(2.31);
  });

  it('N1(e): POST /api/system/real-risk/rearm requires confirm=REARM and cleanly resets lock + HWM', async () => {
    const dir = makeTempDir('rrg-rearm-');
    tempDirs.push(dir);
    const settings = createDefaultGlobalSettings();
    const guard = new RealRiskGuard({
      stateFilePath: path.join(dir, 'real_risk_state.json'),
      getSettings: () => settings
    });
    const t0 = 1_700_000_000_000;
    guard.updateEquity(150, t0);
    guard.updateEquity(145.40, t0 + 60_000);
    expect(guard.isLocked()).toBe(true);

    const router = createSystemRouter({
      getVirtualTrades: () => [],
      getKnowledgeBase: () => [],
      getGlobalSettings: () => settings,
      getCachedDB: () => ({}),
      requestDBSave: () => {},
      streamEmitter: { emit: () => true },
      queryStructuredLogs: () => [],
      getCurrentExchangePingMs: () => 10,
      getExchangePingHistory: () => [],
      getProlivPeaks: () => [],
      getAiCommitteeCache: () => ({}),
      getSignalsCache: () => ({}),
      getPendingFrontendAiTasks: () => [],
      setPendingFrontendAiTasks: () => {},
      getRealRiskHealth: (open, ts) => guard.getHealthSnapshot(open, ts),
      rearmRealRiskGuard: (token, ts) => guard.rearm(token, ts)
    });

    const { server, baseUrl } = await makeHttpServer(router);
    try {
      const badResp = await fetch(`${baseUrl}/api/system/real-risk/rearm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'WRONG' })
      });
      expect(badResp.status).toBe(400);
      expect(guard.isLocked()).toBe(true);

      const okResp = await fetch(`${baseUrl}/api/system/real-risk/rearm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'REARM' })
      });
      expect(okResp.status).toBe(200);
      const json: any = await okResp.json();
      expect(json.success).toBe(true);
      expect(json.realRisk.locked).toBe(false);
      expect(json.realRisk.hwm).toBeCloseTo(145.40, 2);
      expect(guard.canOpenRealEntry().reason).not.toBe('real_guard_locked');
    } finally {
      server.close();
    }
  });

  // =========================================================================
  // N2: Virtual contour never blocked by drawdown, loss streaks, or real lock
  // =========================================================================
  it('N2: virtual autopilot opens trades at -30% and -60% daily DD, after 3 and 5 consecutive losses, and while RealRiskGuard is locked', async () => {
    const dir = makeTempDir('n2-virtual-');
    tempDirs.push(dir);
    const settings = {
      ...createDefaultGlobalSettings(),
      isAutopilotEnabled: true,
      tradingMode: 'virtual' as const,
      isOteEntryEnabled: false,
      isSessionFilterEnabled: false,
      isVolatilityBrakeEnabled: false,
      isCommitteeConsensusCheckEnabled: false,
      staleDataPauseSec: 0
    };
    const guard = new RealRiskGuard({
      stateFilePath: path.join(dir, 'real_risk_state.json'),
      getSettings: () => settings
    });
    guard.updateEquity(150, Date.now() - 60_000);
    guard.updateEquity(145.0, Date.now()); // Lock real guard
    expect(guard.isLocked()).toBe(true);

    const makeLossTrades = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `LOSS-${idx}`,
        symbol: `PREV${idx}USDT`,
        side: 'SHORT',
        status: 'CLOSED',
        isReal: false,
        isAutoLearning: false,
        pnl: -15,
        pnlPercent: -30,
        closeTime: Date.now() - (count - idx) * 60_000
      }));

    for (const [scenarioBal, losses] of [
      [350, makeLossTrades(3)], // -30% daily DD (350 vs 500) + 3 consecutive losses
      [200, makeLossTrades(5)]  // -60% daily DD (200 vs 500) + 5 consecutive losses
    ] as Array<[number, any[]]>) {
      const openedTrades: any[] = [];
      let vBal = scenarioBal;
      const sig = makePassingSignal('SHORT');
      const now = Date.now();

      const deps: AutoPilotEngineDependencies = {
        getGlobalSettings: () => settings,
        getCacheSignals: () => ({ data: [sig], marketRegime: 'NEUTRAL', btcTrend24h: 0 }),
        getVirtualTrades: () => [...losses, ...openedTrades],
        pushVirtualTrade: (t) => openedTrades.push(t),
        getVirtualBalance: () => vBal,
        setVirtualBalance: (v) => { vBal = v; },
        getStartOfDayBalance: () => 500,
        getGlobalCcxtTickers: () => ({ weex: { TESTUSDT: { last: 100, bid: 99.9, ask: 100.1, quoteVolume: 2_000_000, timestamp: now } } }),
        getGlobalTrueOhlcv: () => ({ TESTUSDT: { price: 100, high: 105, low: 99, open: 100, vwap: 101, sar: 102, rsi: 75, rsi15m: 75, adx15m: 28, atr: 1.5, pivotLow5m: 98, pivotHigh5m: 103, pivotLow1h: 92, pivotHigh1h: 105, timestamp: now } }),
        getGlobalAdx: () => ({ TESTUSDT: 28 }),
        getGlobalAtr: () => ({ TESTUSDT: 1.5 }),
        getGlobalOrderBookHistory: () => ({}),
        getOrderBookImbalance: () => ({ TESTUSDT: { imbalance: 40, bidVolume: 1000, askVolume: 1200 } }),
        getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
        getProlivPeaks: () => [],
        getAutopilotFailedSymbols: () => new Set(),
        getSymbolsUndergoingRealOpen: () => new Set(),
        isCircuitBreakerActive: () => true, // Simulate locked breaker on real side
        committeeVetoShadowStats: { totalRealEntriesChecked: 0, wouldHaveBlockedCount: 0 },
        acquireExecutionLock: () => true,
        isWeexApiSupported: () => true,
        getCcxtClient: () => null,
        fetchCachedRealBalance: async () => null,
        executeRealOpenOnExchange: async () => ({ success: false }),
        setRealTradeSlTpOnExchange: async () => false,
        saveTradeDB: async (t) => {
          if (!openedTrades.some(x => x.id === t.id)) openedTrades.push(t);
        },
        saveBalanceDB: async () => {},
        saveSettings: async () => {},
        sendTelegramMessage: () => {},
        getAtomicStoreRevision: () => 1,
        executeMainVirtualAutoEntry: async (params) => {
          const isolatedPort: AutoEntryExecutionPort = {
            ...createNoopPort(),
            getAvailableVirtualBalance: () => vBal,
            reservePaperMargin: async (marginUsd) => {
              vBal = Number(Math.max(0, vBal - marginUsd).toFixed(2));
              return { success: true, newBalance: vBal };
            }
          };
          return runCanonicalAutoEntry({ ...params, isReal: false }, isolatedPort);
        },
        executeMainRealAutoEntry: async () => ({ executed: false }),
        getLossStreakSizeDampening: () => 0.6,
        getWallAdjustedTp: (_s, _sell, _e, t) => t,
        getTickerTimestamp: () => now,
        getBtcOhlcvTimestamp: () => now,
        canOpenRealEntry: () => guard.canOpenRealEntry(now),
        sizeAndApproveRealTrade: (p) => guard.sizeAndApproveRealTrade(p)
      };

      await runAutopilotAndVirtualTradeEntry(deps);
      expect(openedTrades.length).toBeGreaterThanOrEqual(1);
      expect(openedTrades[0].isReal).toBe(false);
    }
  });

  // =========================================================================
  // N3: End-to-end operation without AI (429 / isFallback)
  // =========================================================================
  it('N3: operates virtual & mock-real trades end-to-end (open -> manage -> close) when AI returns 429 fallback and exposes tradingWithoutAi', async () => {
    resetLastAlivePersistMapForTest();
    const settings = createDefaultGlobalSettings();
    const trades: any[] = [
      {
        id: 'VT-NOAI-1',
        symbol: 'TESTUSDT',
        side: 'SHORT',
        entryPrice: 100,
        amount: 25,
        initialAmount: 25,
        margin: 25,
        leverage: 5,
        status: 'OPEN',
        openTime: Date.now() - 120_000,
        mode: 'AUTO',
        isReal: false,
        stopLoss: 103,
        takeProfit: 94,
        exitLogicVersion: EXIT_LOGIC_VERSION,
        aiAvailableAtEntry: false
      },
      {
        id: 'RT-NOAI-1',
        symbol: 'TESTUSDT',
        side: 'SHORT',
        entryPrice: 100,
        amount: 10,
        initialAmount: 10,
        margin: 10,
        leverage: 5,
        status: 'OPEN',
        openTime: Date.now() - 120_000,
        mode: 'AUTO',
        isReal: true,
        stopLoss: 103,
        takeProfit: 94,
        exitLogicVersion: EXIT_LOGIC_VERSION,
        aiAvailableAtEntry: false
      }
    ];

    let vBal = 475;
    let realClosedCount = 0;

    // 1. Run ExpertAdvisor with AI returning isFallback (simulating 429 quota exhaustion)
    const expertDeps: ExpertAdvisorDependencies = {
      getVirtualTrades: () => trades,
      getGlobalSettings: () => settings,
      getGlobalCcxtTickers: () => ({ weex: { TESTUSDT: { last: 93.5, bid: 93.4, ask: 93.6 } } }),
      getGlobalTrueOhlcv: () => ({ TESTUSDT: { rsi15m: 45 } }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => vBal,
      setVirtualBalance: (v) => { vBal = v; },
      saveBalanceDB: async () => {},
      readLocalDB: () => ({}),
      saveTradeDB: async () => {},
      emitSignalsUpdated: () => {},
      sendTelegramMessage: () => {},
      executeRealCloseOnExchange: async () => ({ success: true, closePrice: 93.5 }),
      executeRealPartialCloseOnExchange: async () => ({ success: true }),
      executeRealOpenOnExchange: async () => ({ success: true }),
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({
        text: JSON.stringify({ isFallback: true, fallbackReason: '429 RESOURCE_EXHAUSTED', action: 'HOLD' }),
        isFallback: true,
        fallbackReason: '429 RESOURCE_EXHAUSTED'
      } as any)
    };
    await runAiExpertTraderLoop(expertDeps);

    // ExpertAdvisor must route to deterministic [Квант-Режим] fallback when isFallback=true
    expect(String(trades[0].aiAdvice || '')).toContain('Квант-Режим');

    // 2. Manage & close both trades cleanly via deterministic exitPolicy
    await manageActiveTrades({
      getVirtualTrades: () => trades,
      getGlobalSettings: () => settings,
      getGlobalCcxtTickers: () => ({ weex: { TESTUSDT: { last: 93.5, bid: 93.4, ask: 93.6, timestamp: Date.now() } } }),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({ TESTUSDT: { price: 93.5, timestamp: Date.now() } }),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getVirtualBalance: () => vBal,
      setVirtualBalance: (v) => { vBal = v; },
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
      executeRealCloseOnExchange: async () => {
        realClosedCount++;
        return {
          success: true,
          executionState: 'CONFIRMED_FULL_CLOSE',
          orderId: 'ord_r12_close_1',
          closePrice: 93.5,
          filledContracts: 1,
          remainingContracts: 0,
          needsReconciliation: false
        };
      },
      executeRealPartialCloseOnExchange: async () => ({ success: true }),
      executeRealOpenOnExchange: async () => ({ success: true }),
      setRealTradeSlTpOnExchange: async () => true,
      runAiGeneration: async () => ({ isFallback: true } as any)
    });

    expect(trades[0].status).toBe('CLOSED');
    expect(trades[1].status).toBe('CLOSED');
    expect(realClosedCount).toBe(1);

    // 3. Check /api/system/health exposes tradingWithoutAi status clearly
    const router = createSystemRouter({
      getVirtualTrades: () => trades,
      getKnowledgeBase: () => [],
      getGlobalSettings: () => settings,
      getCachedDB: () => ({}),
      requestDBSave: () => {},
      streamEmitter: { emit: () => true },
      queryStructuredLogs: () => [],
      getCurrentExchangePingMs: () => 10,
      getExchangePingHistory: () => [],
      getProlivPeaks: () => [],
      getAiCommitteeCache: () => ({}),
      getSignalsCache: () => ({}),
      getPendingFrontendAiTasks: () => [],
      setPendingFrontendAiTasks: () => {},
      getAiGatewayHealth: () => ({
        serverKeyConfigured: true,
        geminiKeyConfigured: true,
        deepseekKeyConfigured: false,
        lastSuccessAt: null,
        aiFallbackCountTotal: 3,
        aiFallbackCountLastHour: 3,
        cooldownUntil: Date.now() + 60_000,
        cooldownActive: true,
        lastError: { status: 429, code: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', model: 'gemini-2.5-flash', at: Date.now() },
        dailyBudget: { enabled: false, utcDate: '2026-11-26', limit: 20, usedTotal: 0 }
      })
    });
    const { server, baseUrl } = await makeHttpServer(router);
    try {
      const resp = await fetch(`${baseUrl}/api/system/health`);
      const body: any = await resp.json();
      expect(body.tradingWithoutAi).toBeDefined();
      expect(body.tradingWithoutAi.active).toBe(true);
      expect(body.tradingWithoutAi.reason).toBe('QUOTA_429');
      expect(typeof body.tradingWithoutAi.nextResetUtc).toBe('string');
    } finally {
      server.close();
    }
  });

  // =========================================================================
  // N4: evidenceRequiredExitLogicVersion filtering
  // =========================================================================
  it('N4: enforces the current exit cohort and only permits a stricter future requirement', () => {
    const baseTime = 1_700_000_000_000;
    const makeClosedTrade = (i: number, exitLogicVersion?: number) => ({
      id: `EV-${i}`,
      symbol: 'BTCUSDT',
      side: 'SHORT',
      status: 'CLOSED',
      isReal: false,
      isPaper: true,
      mode: 'AUTO',
      dataOrigin: 'PAPER',
      closeReasonCode: 'TAKE_PROFIT',
      entryPrice: 100,
      closePrice: 97,
      initialAmount: 50,
      amount: 50,
      leverage: 5,
      pnl: 6.5,
      pnlPercent: 13,
      costModelVersion: 2,
      featuresVersion: 2,
      ...(exitLogicVersion !== undefined ? { exitLogicVersion } : {}),
      openTime: baseTime + i * 3600_000,
      closeTime: baseTime + i * 3600_000 + 1800_000
    });

    const mixedTrades = [
      ...Array.from({ length: 10 }, (_, i) => makeClosedTrade(i, 1)),
      ...Array.from({ length: 5 }, (_, i) => makeClosedTrade(100 + i, 2))
    ];

    const gateDefault = evaluateEvidenceGate(mixedTrades, { ...createDefaultGlobalSettings(), evidenceRequiredExitLogicVersion: null });
    expect(gateDefault.eligibleTradesCount).toBe(5);
    expect(gateDefault.requiredExitLogicVersion).toBe(2);

    const gateLegacy = evaluateEvidenceGate(mixedTrades, { ...createDefaultGlobalSettings(), evidenceRequiredExitLogicVersion: 1 });
    expect(gateLegacy.eligibleTradesCount).toBe(5);
    expect(gateLegacy.requiredExitLogicVersion).toBe(2);

    const gateFuture = evaluateEvidenceGate(mixedTrades, { ...createDefaultGlobalSettings(), evidenceRequiredExitLogicVersion: 3 });
    expect(gateFuture.eligibleTradesCount).toBe(0);
    expect(gateFuture.requiredExitLogicVersion).toBe(3);

    const reportDefault = buildEvidenceReport(mixedTrades, { ...createDefaultGlobalSettings(), evidenceRequiredExitLogicVersion: null }, undefined, { writeSnapshot: false });
    expect(reportDefault.cleanTrades).toBe(5);
    expect(reportDefault.byExitLogicVersion?.v1?.n).toBe(10);
    expect(reportDefault.byExitLogicVersion?.v2?.n).toBe(5);
  });

  // =========================================================================
  // N5: Sanitized state export strips secrets & PII
  // =========================================================================
  it('N5: exportSanitizedState strips API keys, bot tokens, webhooks, emails and userIds', () => {
    const dir = makeTempDir('n5-export-');
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'database.json');
    const settingsPath = path.join(dir, 'settings.json');
    const archivePath = path.join(dir, 'trades-archive.jsonl');
    const outDir = path.join(dir, 'export');

    fs.writeFileSync(dbPath, JSON.stringify({
      settings: { main: { virtualBalance: 420.5, startOfDayBalance: 500 } },
      trades: [{ id: 'TR-1', symbol: 'ETHUSDT', pnl: 10, userId: 'uid_secret', email: 'owner@example.com' }]
    }));
    fs.writeFileSync(settingsPath, JSON.stringify({
      tradingMode: 'virtual',
      exchangeApiConfig: { exchange: 'weex', apiKey: 'SECRET_API_KEY', apiSecret: 'SECRET_API_SECRET', password: 'SECRET_PASSWORD', isEnabled: true },
      telegramBots: [{ id: '1', botToken: '123456:SECRET_BOT_TOKEN', chatId: '-100999888', isEnabled: true }],
      discordWebhooks: [{ id: 'd1', webhookUrl: 'https://discord.com/api/webhooks/secret', isEnabled: true }]
    }));
    fs.writeFileSync(archivePath, JSON.stringify({ id: 'TR-OLD', symbol: 'BTCUSDT', userId: 'uid_old', ownerEmail: 'a@b.com' }) + '\n');

    const res = exportSanitizedState({ dbPath, settingsPath, archivePath, outDir });
    const tradesJson = fs.readFileSync(res.tradesOutPath, 'utf8');
    const settingsJson = fs.readFileSync(res.settingsOutPath, 'utf8');

    for (const secret of ['SECRET_API_KEY', 'SECRET_API_SECRET', 'SECRET_PASSWORD', 'SECRET_BOT_TOKEN', '-100999888', 'discord.com/api/webhooks', 'owner@example.com', 'a@b.com', 'uid_secret', 'uid_old']) {
      expect(tradesJson).not.toContain(secret);
      expect(settingsJson).not.toContain(secret);
    }
  });

  // =========================================================================
  // N6: appendRecoveredToArchive + exclusion from Evidence Gate & ML
  // =========================================================================
  it('N6: appendRecoveredToArchive deduplicates cleanly and excludes recovered trades from cleanTradesCount, Evidence Gate and ML', async () => {
    const dir = makeTempDir('n6-recovered-');
    tempDirs.push(dir);
    const archivePath = path.join(dir, 'trades-archive.jsonl');
    const recoveredPath = path.join(dir, 'recovered.jsonl');
    const backupDir = path.join(dir, 'backups');

    const cleanTrade = (id: string, closeTime: number) => ({
      id,
      symbol: 'BTCUSDT',
      side: 'SHORT',
      status: 'CLOSED',
      isReal: false,
      isPaper: true,
      mode: 'AUTO',
      dataOrigin: 'PAPER',
      closeReasonCode: 'TAKE_PROFIT',
      entryPrice: 100,
      closePrice: 97,
      initialAmount: 50,
      amount: 50,
      leverage: 5,
      pnl: 6.5,
      pnlPercent: 13,
      costModelVersion: 2,
      featuresVersion: 2,
      exitLogicVersion: EXIT_LOGIC_VERSION,
      features: Array(12).fill(0.5),
      openTime: closeTime - 600_000,
      closeTime
    });

    // Archive starts with duplicate id A-1 and A-2
    fs.writeFileSync(archivePath, [
      JSON.stringify(cleanTrade('A-1', 1000)),
      JSON.stringify(cleanTrade('A-1', 1000)),
      JSON.stringify(cleanTrade('A-2', 3000))
    ].join('\n') + '\n');

    // Recovered has A-2 (overlap) and R-1 (new)
    fs.writeFileSync(recoveredPath, [
      JSON.stringify(cleanTrade('A-2', 3000)),
      JSON.stringify(cleanTrade('R-1', 2000))
    ].join('\n') + '\n');

    const res = appendRecoveredToArchive({
      recoveredPath,
      archivePath,
      backupDir,
      write: true
    });

    expect(res.archiveLinesBefore).toBe(3);
    expect(res.archiveUniqueBefore).toBe(2);
    expect(res.addedCount).toBe(1);
    expect(res.alreadyPresentCount).toBe(1);
    expect(res.archiveLinesAfter).toBe(3);
    expect(res.backupPath).not.toBeNull();
    expect(fs.existsSync(res.backupPath!)).toBe(true);

    const written = fs.readFileSync(archivePath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(written.map(t => t.id)).toEqual(['A-1', 'R-1', 'A-2']);
    const rec = written.find(t => t.id === 'R-1');
    expect(rec.legacyCohort).toBe(true);
    expect(rec.source).toBe('recovered');
    expect(rec.pnl).toBe(6.5);

    // Exclusion checks
    expect(isCleanLearningTrade(rec)).toBe(false);
    expect(isCleanLearningTrade(written[0])).toBe(true);

    const gate = evaluateEvidenceGate(written, createDefaultGlobalSettings());
    expect(gate.cleanTradesCount).toBe(2);
    expect(gate.eligibleTradesCount).toBe(2);

    // ML trainer excludes recovered trades (2 clean + 29 recovered = 31 total, but < 30 non-recovered -> skips training!)
    const mlTrades = [
      cleanTrade('C-1', 1000),
      cleanTrade('C-2', 2000),
      ...Array.from({ length: 29 }, (_, idx) => ({ ...cleanTrade(`REC-${idx}`, 3000 + idx), legacyCohort: true, source: 'recovered' }))
    ];
    let updatedWeights = false;
    await trainQuantModel({
      getVirtualTrades: () => mlTrades,
      getGlobalSettings: () => createDefaultGlobalSettings(),
      getModelWeights: () => ({}),
      setModelWeights: () => { updatedWeights = true; },
      getModelStatus: () => ({ isTrainingActive: false, lastTrainedAt: 0 }),
      saveSettings: async () => {}
    } as any);
    expect(updatedWeights).toBe(false);
  });
});
