import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { getCostModel } from './costModel.ts';
import { resetEntryGateForTest } from './entryGate.ts';
import {
  PRODUCTION_PATH_BACKTEST_VERSION,
  replayProductionTrade,
  runProductionPathBacktest,
  validateBacktestCandles,
  type ProductionPathBacktestInput
} from './productionPathBacktest.ts';

const T0 = 1_700_000_000_000;
const TF = 60_000;

function candle(openTime: number, open: number, high: number, low: number, close: number): number[][] {
  return [[openTime, open, high, low, close]];
}

function flatCandles(count = 3, price = 100): number[][] {
  return Array.from({ length: count }, (_, index) => [
    T0 + (index + 1) * TF,
    price,
    price + 0.2,
    price - 0.2,
    price
  ]);
}

const baseTrade = {
  id: 'replay-trade',
  symbol: 'BTC/USDT',
  side: 'LONG',
  entryPrice: 100,
  signalPrice: 100,
  amount: 100,
  initialAmount: 100,
  leverage: 1,
  stopLoss: 80,
  takeProfit: 130,
  tpStages: [],
  gridOrders: [],
  createdAt: T0
};

const replaySettings = {
  maxLifetimeHours: 48,
  enableMultiTp: true,
  minNormalAutoCloseNetPnlPct: 6,
  minPttpActivationNetPnlPct: 12,
  minPttpPeakNetPnlPct: 18,
  pttpTrailingDropPct: 35,
  emergencyHardStopNetPnlPct: -18
};

function replay(trade: any = {}, candles = flatCandles(), options: any = {}) {
  return replayProductionTrade({ ...baseTrade, ...trade }, candles, replaySettings, {
    decisionTime: T0,
    defaultLatencyMs: 1000,
    defaultFillRatio: 1,
    ...options
  });
}

function hashFile(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function productionSignal(id: string, score = 98): any {
  return {
    id,
    rawSymbol: 'BTC/USDT',
    signal: 'LONG',
    side: 'LONG',
    aiScore: score,
    price: 100,
    high: 101,
    low: 99,
    open: 100,
    type: 'SAR REVERSAL',
    volumeSpike: 2,
    volume24h: 500_000,
    volume: 500_000,
    rsi: 50,
    vwap: 99,
    sar: 98,
    change24h: 1,
    dataQuality: 'REAL'
  };
}

function backtestInput(): ProductionPathBacktestInput {
  return {
    settings: {
      isAutopilotEnabled: true,
      tradingMode: 'virtual',
      tradingExecutionMode: 'auto',
      tradingMarketMode: 'FUTURES',
      autopilotAggressiveness: 'aggressive',
      allowedTradingDirections: 'BOTH',
      maxActivePositionsVirtual: 6,
      maxSameDirectionPositions: 3,
      isCommitteeConsensusCheckEnabled: true,
      isOteEntryEnabled: true,
      maxLifetimeHours: 24,
      ...replaySettings,
      exchangeApiConfig: {
        isEnabled: true,
        apiKey: 'must-not-be-used',
        secret: 'must-not-be-used',
        passphrase: 'must-not-be-used'
      }
    },
    decisions: [
      {
        id: 'early-low-score',
        decisionTime: T0,
        signal: productionSignal('low-score', 10),
        candles: flatCandles()
      },
      {
        id: 'canonical-decision',
        decisionTime: T0 + 20 * TF,
        signal: productionSignal('canonical'),
        candles: flatCandles().map((row, index) => [
          T0 + 20 * TF + (index + 1) * TF,
          row[1], row[2], row[3], row[4]
        ])
      },
      {
        id: 'canonical-decision-eth',
        decisionTime: T0 + 40 * TF,
        signal: { ...productionSignal('canonical-eth'), rawSymbol: 'ETH/USDT' },
        candles: flatCandles().map((row, index) => [
          T0 + 40 * TF + (index + 1) * TF,
          row[1], row[2], row[3], row[4]
        ])
      }
    ],
    options: {
      initialBalance: 1000,
      bootstrapIterations: 20,
      randomBaselineIterations: 20,
      minTrainTrades: 2,
      minTestTrades: 2
    }
  };
}

beforeEach(() => {
  resetEntryGateForTest();
});

describe('production path deterministic trade replay', () => {
  it('uses canonical NET once and adds funding exactly once', () => {
    const candles = [
      ...candle(T0 + TF, 100, 100.2, 99.8, 100),
      ...candle(T0 + 2 * TF, 100, 110, 99.8, 110)
    ];
    const result = replay({ takeProfit: 110, tpStages: [] }, candles, {
      fundingEvents: [{ time: T0 + TF + 1000, rate: 0.001 }]
    });
    expect(result.status).toBe('CLOSED');
    expect(result.partialCloseCount).toBe(0);
    expect(result.closePrice).toBe(110);
    const canonical = getUnifiedTradeClosePnl('LONG', 100, 110, 100, 1, getCostModel(replaySettings));
    expect(result.grossPnlUsd).toBeCloseTo(canonical.grossPnlUsd, 7);
    expect(result.feeUsd).toBeCloseTo(canonical.feeUsd, 7);
    expect(result.slippageUsd).toBeCloseTo(canonical.slippageUsd, 7);
    expect(result.fundingUsd).toBeCloseTo(-0.1, 7);
    expect(result.netPnlUsd).toBeCloseTo(canonical.pnlUsd - 0.1, 7);
  });

  it('applies positive funding with opposite signs to LONG and SHORT', () => {
    const options = { fundingEvents: [{ time: T0 + TF + 1000, rate: 0.001 }] };
    const long = replay({ side: 'LONG' }, flatCandles(), options);
    const short = replay({ side: 'SHORT', stopLoss: 120, takeProfit: 70 }, flatCandles(), options);
    expect(long.fundingUsd).toBeLessThan(0);
    expect(short.fundingUsd).toBeGreaterThan(0);
    expect(short.fundingUsd).toBeCloseTo(-long.fundingUsd, 7);
  });

  it('models partial fills, limit no-fill and latency without inventing positions', () => {
    const partial = replay({}, flatCandles(), { execution: { fillRatio: 0.5 } });
    expect(partial.initialMarginUsd).toBe(50);
    expect(partial.filledRatio).toBe(0.5);

    const noLimitFill = replay({}, flatCandles(), {
      execution: { orderType: 'LIMIT', limitPrice: 95 }
    });
    expect(noLimitFill.status).toBe('NO_FILL');
    expect(noLimitFill.netPnlUsd).toBe(0);

    const limitFill = replay({}, flatCandles(), {
      execution: { orderType: 'LIMIT', limitPrice: 99.9 }
    });
    expect(limitFill.status).toBe('CLOSED');
    expect(limitFill.entryPrice).toBe(99.9);

    const tooLate = replay({}, flatCandles(), { execution: { latencyMs: 10 * TF } });
    expect(tooLate.status).toBe('NO_FILL');
  });

  it('uses weighted DCA entry and enforces the margin cap', () => {
    const dcaCandles = [
      ...candle(T0 + TF, 100, 101, 89, 100),
      ...flatCandles(2).map((row, index) => [T0 + (index + 2) * TF, row[1], row[2], row[3], row[4]])
    ];
    const gridOrders = [{ price: 90, amount: 50, executed: false }];
    const filled = replay({ leverage: 2, gridOrders }, dcaCandles);
    expect(filled.dcaFillCount).toBe(1);
    expect(filled.totalMarginUsd).toBe(150);
    const close = filled.events.find(event => event.type === 'FULL_CLOSE');
    const expectedEntry = (200 + 100) / ((200 / 100) + (100 / 90));
    const canonical = getUnifiedTradeClosePnl('LONG', expectedEntry, close!.price!, 150, 2, getCostModel(replaySettings));
    expect(filled.grossPnlUsd).toBeCloseTo(canonical.grossPnlUsd, 6);

    const capped = replay({ leverage: 2, gridOrders }, dcaCandles, { availableBalance: 120 });
    expect(capped.dcaFillCount).toBe(0);
    expect(capped.totalMarginUsd).toBe(100);
    expect(capped.events.some(event => event.type === 'DCA_SKIPPED' && event.reasonCode === 'MARGIN_CAP')).toBe(true);
  });

  it('processes stop loss before take profit in an ambiguous candle', () => {
    const ambiguous = [
      ...candle(T0 + TF, 100, 106, 94, 100),
      ...candle(T0 + 2 * TF, 100, 100.2, 99.8, 100)
    ];
    const result = replay({ stopLoss: 95, takeProfit: 105 }, ambiguous);
    const close = result.events.find(event => event.type === 'FULL_CLOSE');
    expect(close?.reasonCode).toBe('STOP_LOSS');
    expect(close?.price).toBe(95);
    expect(result.netPnlUsd).toBeLessThan(0);
  });

  it('marks missing, gapped and pre-decision candles as incomplete', () => {
    expect(validateBacktestCandles([], T0).complete).toBe(false);
    expect(validateBacktestCandles(candle(T0, 100, 101, 99, 100), T0).complete).toBe(false);
    expect(validateBacktestCandles([
      [T0 + TF, 100, 101, 99, 100],
      [T0 + 2 * TF, 100, 101, 99, 100],
      [T0 + 4 * TF, 100, 101, 99, 100]
    ], T0).reason).toBe('GAPPED_OR_NON_UNIFORM_CANDLES');
  });
});

describe('production path orchestrator isolation and reproducibility', () => {
  it('records early and canonical decisions, isolates storage and repeats statistics', async () => {
    const input = backtestInput();
    const dbPath = path.join(process.cwd(), 'database.json');
    const settingsPath = path.join(process.cwd(), 'settings.json');
    const before = { db: hashFile(dbPath), settings: hashFile(settingsPath) };

    const first = await runProductionPathBacktest(input);
    const second = await runProductionPathBacktest(input);

    expect(hashFile(dbPath)).toBe(before.db);
    expect(hashFile(settingsPath)).toBe(before.settings);
    expect(first.methodology).toBe(PRODUCTION_PATH_BACKTEST_VERSION);
    expect(first.evidenceClass).toBe('HISTORICAL_MODELLED_BACKTEST_NOT_NATURAL_FORWARD_OOS');
    expect(first.coverage.evaluatedDecisions).toBe(3);
    expect(first.coverage.accepted).toBe(2);
    expect(first.coverage.rejected).toBe(1);
    expect(first.coverage.complete).toBe(2);
    expect(first.coverage.completeAblation).toBe(2);
    expect(first.ledger[0]).toMatchObject({
      id: 'early-low-score', agentEvaluationEligible: false, executed: false
    });
    expect(first.ledger[0].ablation).toBeUndefined();
    expect(first.ledger[1].agentEvaluationEligible).toBe(true);
    expect(first.agentAblation.status).toBe('COMPUTED');
    expect(first.agentAblation.coveragePct).toBe(100);
    expect(first.statisticalControls.randomBaseline.policies.FULL_COMMITTEE.status).toBe('COMPUTED');
    expect(first.statisticalControls.calendarDayClusterCI95.expectancyUsdCI95).toBeNull();
    expect(first.configurationDeviations).toContain('OTE_PENDING_QUEUE_NOT_REPLAYED_EFFECTIVE_SETTING_FORCED_FALSE');
    expect(JSON.stringify(first)).not.toContain('must-not-be-used');

    expect(second.inputFingerprint).toBe(first.inputFingerprint);
    expect(second.coverage).toEqual(first.coverage);
    expect(second.equity).toEqual(first.equity);
    expect(second.agentAblation).toEqual(first.agentAblation);
    expect(second.statisticalControls).toEqual(first.statisticalControls);
    expect(second.ledger.map(record => record.outcome)).toEqual(first.ledger.map(record => record.outcome));
  }, 30_000);
});


describe('production path as-of state', () => {
  it('does not use a future close to release an existing-position gate', async () => {
    const makeInput = (secondDecisionTime: number): ProductionPathBacktestInput => ({
      settings: {
        ...backtestInput().settings,
        isOteEntryEnabled: false
      },
      decisions: [
        {
          id: 'first-position',
          decisionTime: T0,
          signal: productionSignal('first-position'),
          candles: flatCandles()
        },
        {
          id: 'second-position',
          decisionTime: secondDecisionTime,
          signal: productionSignal('second-position'),
          candles: flatCandles().map((row, index) => [
            secondDecisionTime + (index + 1) * TF,
            row[1], row[2], row[3], row[4]
          ])
        }
      ],
      options: { bootstrapIterations: 10, randomBaselineIterations: 10 }
    });

    const beforeClose = await runProductionPathBacktest(makeInput(T0 + 2 * TF));
    expect(beforeClose.ledger[0].executed).toBe(true);
    expect(beforeClose.ledger[0].outcome?.closeTime).toBe(T0 + 4 * TF);
    expect(beforeClose.ledger[1]).toMatchObject({
      executed: false,
      rejectionReasonCode: 'VIRTUAL_EXISTING_POSITION',
      agentEvaluationEligible: false
    });

    const afterClose = await runProductionPathBacktest(makeInput(T0 + 10 * TF));
    expect(afterClose.ledger[1].executed).toBe(true);
    expect(afterClose.coverage.accepted).toBe(2);
  }, 30_000);
});
