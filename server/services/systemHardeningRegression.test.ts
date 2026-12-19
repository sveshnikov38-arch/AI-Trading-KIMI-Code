import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { evaluateExitPolicy, type ExitTradeSnapshot, type ExitMarketSnapshot } from './exitPolicy.ts';
import { DecisionTraceService } from './decisionTraceService.ts';
import { recomputeLearningCells } from './learningCellService.ts';
import { trainQuantModelV2 } from './quantModelV2.ts';
import { createAiRoutes, type AiRoutesContext } from '../routes/aiRoutes.ts';
import { calculateStructuralStopLoss, calculateStructuralTpLadder, computeTp4FloorPct, buildSyncedTpStages } from './structuralExitLevels.ts';
import { getWallAdjustedTp, extractNearestStructuralPivots, type MarketDataCollectorContext } from './marketDataCollectorService.ts';

describe('System Hardening Regressions', () => {
  it('isolates learningCellService and quantModelV2 test writes away from production data/', () => {
    const prodCellsPath = path.resolve(process.cwd(), 'data/learning-cells.json');
    const prodModelPath = path.resolve(process.cwd(), 'data/quant-model-v2.json');
    const beforeCells = fs.existsSync(prodCellsPath) ? fs.readFileSync(prodCellsPath, 'utf-8') : null;
    const beforeModel = fs.existsSync(prodModelPath) ? fs.readFileSync(prodModelPath, 'utf-8') : null;

    recomputeLearningCells([{ id: 'iso_1', status: 'CLOSED', symbol: 'BTCUSDT', side: 'SHORT', entryPrice: 100, closePrice: 99, amount: 50, leverage: 10, pnl: 5, pnlPercent: 10, isReal: false, openTime: Date.now() - 60000, closeTime: Date.now() }]);
    trainQuantModelV2([]);

    const afterCells = fs.existsSync(prodCellsPath) ? fs.readFileSync(prodCellsPath, 'utf-8') : null;
    const afterModel = fs.existsSync(prodModelPath) ? fs.readFileSync(prodModelPath, 'utf-8') : null;
    expect(afterCells).toBe(beforeCells);
    expect(afterModel).toBe(beforeModel);
  });

  it('scales trailing stop distance by leverage and enforces positive breakeven floor in evaluateExitPolicy', () => {
    const trade: ExitTradeSnapshot = {
      id: 'trail_safe_1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      entryPrice: 60000,
      highestPrice: 60960, // +1.6% price move = +16% gross / +14.4% net @ 10x
      amount: 100,
      leverage: 10,
      stopLoss: 58500,
      createdAt: Date.now() - 3600_000
    };
    const market: ExitMarketSnapshot = {
      currentPrice: 60900,
      bid: 60895,
      ask: 60905,
      estimatedFeePct: 0.0006,
      estimatedSlippagePct: 0.0004
    };

    const disabledDecision = evaluateExitPolicy(trade, market, {
      enableTrailingStop: false,
      trailingStopTriggerPnlPct: 14.0,
      trailingStopDistancePct: 3.0
    });
    expect(disabledDecision.reasonCode).not.toBe('TRAILING_STOP');

    const moveDecision = evaluateExitPolicy(trade, market, {
      enableTrailingStop: true,
      trailingStopTriggerPnlPct: 14.0,
      trailingStopDistancePct: 3.0
    });
    expect(moveDecision.kind).toBe('MOVE_STOP');
    expect(moveDecision.reasonCode).toBe('TRAILING_STOP');
    // Must stay strictly above entryPrice * (1 + roundTripCostRatio) rather than dropping below entry!
    expect(moveDecision.newStopLoss!).toBeGreaterThan(60000 * (1 + 0.0016));
    expect(moveDecision.newStopLoss!).toBeLessThan(60960);

    // Even with a very wide configured trailingStopDistancePct (e.g. 20% PnL), breakeven floor protects profit
    const wideTrailTrade: ExitTradeSnapshot = {
      ...trade,
      highestPrice: 60480 // +0.8% price = +8% gross / +6.4% net @ 10x
    };
    const wideDecision = evaluateExitPolicy(wideTrailTrade, { ...market, currentPrice: 60450 }, {
      enableTrailingStop: true,
      trailingStopTriggerPnlPct: 5.0,
      trailingStopDistancePct: 20.0
    });
    expect(wideDecision.kind).toBe('MOVE_STOP');
    expect(wideDecision.newStopLoss!).toBeGreaterThanOrEqual(60000 * (1 + 0.0016));
  });

  it('keeps single non-critical HTF block (EMA200) as soft warning without hard consensus rejection', () => {
    const baseScores = {
      scout: { score: 85, reason: 'ok', vote: 'APPROVE_SHORT' as const },
      bull: { score: 70, reason: 'hold', vote: 'HOLD' as const },
      bear: { score: 88, reason: 'ok', vote: 'APPROVE_SHORT' as const },
      risk: { score: 80, reason: 'ok', vote: 'APPROVE_SHORT' as const },
      liquidity: { score: 82, reason: 'ok', vote: 'APPROVE_SHORT' as const }
    };

    const softTrace = DecisionTraceService.buildTrace({
      symbol: 'ETH/USDT',
      side: 'SHORT',
      marketRegime: 'TREND_UP',
      rawAgentScores: baseScores,
      requiredScore: 70,
      blockLocks: ['EMA200']
    });
    expect(softTrace.passedConsensus).toBe(true);

    const lateTrace = DecisionTraceService.buildTrace({
      symbol: 'ETH/USDT',
      side: 'SHORT',
      marketRegime: 'TREND_UP',
      rawAgentScores: baseScores,
      requiredScore: 70,
      blockLocks: ['Late']
    });
    expect(lateTrace.passedConsensus).toBe(false);
  });

  it('POST /paper-trade/ai-analyze keeps closed status after executePaperTradeCloseTransaction and avoids reverting to OPEN', async () => {
    const trade: any = {
      id: 't_ai_close_1',
      symbol: 'BTC/USDT',
      side: 'SHORT',
      entryPrice: 60000,
      currentPrice: 59000,
      amount: 100,
      leverage: 10,
      status: 'OPEN',
      openTime: Date.now() - 10000
    };
    const saveTradeDB = vi.fn();
    let balance = 900;

    const router = createAiRoutes({
      getGlobalSettings: () => ({}),
      getVirtualTrades: () => [trade],
      getKnowledgeBase: () => [],
      getSocialSentiment: () => ({}),
      getSignalsCache: () => ({ data: [] }),
      runAiGeneration: vi.fn(),
      getSentinelShieldPrompt: () => '',
      getCommitteePrompt: () => '',
      getPositionManagerPrompt: () => '',
      getSignalAnalysisPrompt: () => '',
      getTradeEvaluationPrompt: () => '',
      getRuleTesterPrompt: () => '',
      safeJsonParse: (_s, fb) => fb,
      runDeterministicQuantCommitteeFallback: () => [],
      getBlacklistedPatterns: () => ({}),
      evaluateExitPolicy: () => ({
        kind: 'FULL_CLOSE',
        reasonCode: 'TAKE_PROFIT',
        reasonText: 'TP hit'
      }),
      executePaperTradeCloseTransaction: vi.fn().mockResolvedValue({ success: true, newBalance: 1015 }),
      dbAtomicStore: {},
      saveTradeDB,
      saveBalanceDB: vi.fn(),
      sendTelegramMessage: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
      logStructured: vi.fn(),
      streamEmitter: { emit: () => true },
      getVirtualBalance: () => balance,
      setVirtualBalance: (v) => { balance = v; },
      DEFAULT_BASELINE_EXPERT_INSTRUCTIONS: '',
      getPendingAiTasks: () => new Map(),
      getCachedMarketNews: () => null,
      setCachedMarketNews: () => {},
      getOhlcvCache: () => ({}),
      getPendingChartRequests: () => ({}),
      getCcxtExchanges: () => ({}),
      getRestBlockedExchanges: () => new Set(),
      formatFuturesSymbol: (s) => s
    } as unknown as AiRoutesContext);

    const layer = router.stack.find((s: any) => s.route?.path === '/paper-trade/ai-analyze');
    expect(layer).toBeDefined();
    const handler = layer!.route!.stack[0].handle;

    let responseJson: any = null;
    await handler(
      { body: { id: 't_ai_close_1', currentPrice: 59000, pnlPct: 16.5, pnlUsd: 16.5 } } as any,
      { json: (d: any) => { responseJson = d; }, status: () => ({ json: (d: any) => { responseJson = d; } }) } as any,
      () => {}
    );

    expect(responseJson.success).toBe(true);
    expect(responseJson.tradeClosed).toBe(true);
    expect(trade.status).toBe('CLOSED');
    expect(balance).toBe(1015);
    expect(saveTradeDB).not.toHaveBeenCalled();
  });

  it('computes counter-trend TP4 floor with leverage net PnL coverage and keeps tpStages synced with targetPrice & walls', () => {
    // Counter-trend LONG @ 2x leverage: 3.60% covers 6% net PnL + fees while staying tighter than with-trend 5.50%
    const counterFloor2x = computeTp4FloorPct({
      volSqueezeFactor: 1.0,
      isCounterTrend: true,
      leverage: 2,
      minNetPnlPct: 6.0
    });
    const trendFloor2x = computeTp4FloorPct({
      volSqueezeFactor: 1.0,
      isCounterTrend: false,
      leverage: 2,
      minNetPnlPct: 6.0
    });
    expect(counterFloor2x).toBe(3.6);
    expect(trendFloor2x).toBe(5.5);

    // Build ladder and simulate ask-wall tightening on LONG
    const entry = 0.000688;
    const ladder = calculateStructuralTpLadder({
      isSellSignal: false,
      referencePrice: entry,
      swingHigh1h: entry * 1.01,
      swingLow1h: entry * 0.98,
      dAutoTp4OrDRealTp4Floor: counterFloor2x
    });
    const fakeCtx = {
      getOrderBookImbalance: () => ({
        XPINUSDT: {
          imbalance: 40,
          walls: [{ type: 'ask', price: 0.000705, size: 15000 }]
        }
      })
    } as unknown as MarketDataCollectorContext;

    const wallTpLong = getWallAdjustedTp('XPIN/USDT:USDT', false, entry, ladder.stage4, fakeCtx);
    expect(wallTpLong).toBeLessThan(ladder.stage4);
    expect(wallTpLong).toBeGreaterThan(entry);

    const synced = buildSyncedTpStages({
      isSellSignal: false,
      entryPrice: entry,
      tpLadder: ladder,
      wallAdjustedTp: wallTpLong,
      closeRatios: [0.55, 0.25, 0.12, 0.08]
    });

    expect(synced.takeProfit).toBe(wallTpLong);
    expect(synced.tpStages[3].targetPrice).toBe(wallTpLong);
    // All intermediate stages remain strictly ordered inside takeProfit and targetPercent matches targetPrice
    expect(synced.tpStages[0].targetPrice).toBeLessThan(synced.tpStages[1].targetPrice);
    expect(synced.tpStages[1].targetPrice).toBeLessThan(synced.tpStages[2].targetPrice);
    expect(synced.tpStages[2].targetPrice).toBeLessThan(synced.tpStages[3].targetPrice);
    for (const st of synced.tpStages) {
      const expectedPct = Number((((st.targetPrice - entry) / entry) * 100).toFixed(2));
      expect(st.targetPercent).toBe(expectedPct);
    }
  });

  it('extracts nearest confirmed structural pivots while ignoring stale outliers and catching recent 5m sweeps', () => {
    const pivots = extractNearestStructuralPivots({
      price: 100,
      // 1h highs: distant outlier 120 at bar 1, confirmed pivot 106 at bar 4, forming bar 6 = 100.5
      highs1h: [110, 120, 105, 103, 106, 102, 100.5],
      // 1h lows: distant outlier 82 at bar 1, confirmed pivot 94 at bar 4, forming bar 6 = 99.5
      lows1h: [90, 82, 95, 96, 94, 98, 99.5],
      // 5m lows: stale flash-crash outlier 88 at bar 1, recent confirmed pivot 98.5 at bar 6, forming bar 8 = 100
      lows5m: [95, 88, 96, 97, 98, 99, 98.5, 99.2, 99.4, 99.6],
      // 5m highs: recent sweep wick 101.8 on last closed/forming window
      highs5m: [101, 112, 100.5, 100.4, 100.8, 100.3, 101.2, 100.9, 101.8, 100.2]
    });

    expect(pivots.pivotHigh1h).toBe(106);
    expect(pivots.pivotLow1h).toBe(94);
    expect(pivots.pivotLow5m).toBe(98.5);
    expect(pivots.pivotHigh5m).toBe(101.8);
  });

  it('applies volatility-adaptive SL floor, 1h liquidity front-run TP buffer, and caps TP1 closeRatio at low leverage', () => {
    // High volatility coin (8.1%) with tight 5m swing & ATR=2.0 on price=100 -> floor raises from 1.0% to 1.3% (0.65 * 2%)
    const highVolSl = calculateStructuralStopLoss({
      isSellSignal: false,
      referencePrice: 100,
      localLow5m: 99.6,
      localHigh5m: 102,
      atr: 2.0,
      dAutoTp1OrDRealTp1: 1.6,
      volatilityPct: 8.1
    });
    expect(highVolSl.slPct).toBeCloseTo(0.013, 5);
    expect(highVolSl.stopLoss).toBe(98.7);

    // TP4 front-runs 1h resistance 106 by 0.25% -> 105.75 instead of sitting directly on 106.0
    const frontRunLadder = calculateStructuralTpLadder({
      isSellSignal: false,
      referencePrice: 100,
      swingHigh1h: 106,
      swingLow1h: 92,
      dAutoTp4OrDRealTp4Floor: 4.5,
      frontRunPct: 0.25
    });
    expect(frontRunLadder.stage4).toBe(105.75);
    expect(frontRunLadder.tp4DistancePct).toBeCloseTo(5.75, 4);

    // At 2x leverage, TP1 stage1 = 101.73 (+1.73% -> 3.46% gross PnL < 4%): caps 0.55 TP1 closeRatio down to 0.35
    const syncedLowLev = buildSyncedTpStages({
      isSellSignal: false,
      entryPrice: 100,
      tpLadder: frontRunLadder,
      closeRatios: [0.55, 0.25, 0.12, 0.08],
      leverage: 2
    });
    expect(syncedLowLev.tpStages[0].closeRatio).toBe(0.35);
    expect(syncedLowLev.tpStages[1].closeRatio).toBeCloseTo(0.37, 4);
    expect(syncedLowLev.tpStages[2].closeRatio).toBeCloseTo(0.20, 4);
  });
});

