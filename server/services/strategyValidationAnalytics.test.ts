import { describe, expect, it } from 'vitest';
import express from 'express';
import { createPaperTradeRouter } from '../routes/paperTradeRoutes.ts';
import {
  bootstrapMeanCI95,
  buildStrategyValidationReport,
  calculateValidationMetrics
} from './strategyValidationAnalytics.ts';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);

function makeTrade(id: string, pnl: number, index: number, overrides: Record<string, any> = {}): any {
  return {
    id,
    symbol: 'BTC/USDT',
    side: 'LONG',
    status: 'CLOSED',
    isPaper: true,
    isReal: false,
    mode: 'AUTO',
    initialAmount: 100,
    amount: 100,
    leverage: 2,
    pnl,
    openTime: BASE + index * DAY,
    closeTime: BASE + (index + 1) * DAY,
    configVersion: 'config-a',
    costModelVersion: 2,
    exitLogicVersion: 3,
    ...overrides
  };
}

function reportWith(trades: any[]) {
  return buildStrategyValidationReport(trades, { nowTs: BASE + 100 * DAY, bootstrapIterations: 300 });
}

describe('strategyValidationAnalytics', () => {
  it('uses only recorded closed NET, never invents zero PnL, and isolates paper/real and versions', () => {
    const validPaper = makeTrade('paper', 5, 0);
    const validReal = makeTrade('real', 7, 1, {
      isPaper: false,
      isReal: true,
      pnlSource: 'CONFIRMED_NET_FROM_ACTUAL_FILLS'
    });
    const otherVersion = makeTrade('other-version', 9, 2, { configVersion: 'config-b' });
    const missingPnl = makeTrade('missing-pnl', 0, 3);
    delete missingPnl.pnl;
    missingPnl.pnlPercent = 500;

    const report = reportWith([
      { ...validPaper, pnl: 999 },
      validPaper,
      validReal,
      otherVersion,
      missingPnl,
      makeTrade('open', 100, 4, { status: 'OPEN' }),
      makeTrade('seed_1', 1000, 5),
      makeTrade('no-margin', 1, 6, { initialAmount: 0, amount: 0 }),
      { status: 'CLOSED', isPaper: true, pnl: 1, amount: 100, closeTime: BASE }
    ]);

    expect(report.exclusions).toMatchObject({
      inputTrades: 9,
      duplicateTradeIds: 1,
      missingTradeId: 1,
      nonOperational: 1,
      notClosed: 1,
      missingNetPnl: 1,
      missingMargin: 1,
      eligibleTrades: 3
    });
    expect(report.cohorts).toHaveLength(3);
    expect(report.cohorts.filter(cohort => cohort.market === 'PAPER')).toHaveLength(2);
    expect(report.cohorts.filter(cohort => cohort.market === 'REAL')).toHaveLength(1);
    expect(report.cohorts.reduce((sum, cohort) => sum + cohort.all.netPnlUsd, 0)).toBe(21);
    expect(report.methodology.missingPnlTreatedAsZero).toBe(false);
    expect(report.methodology.paperAndRealMixed).toBe(false);
    expect(report.methodology.configurationVersionsMixed).toBe(false);
  });

  it('calculates expectancy, breakeven count, profit factor and closed-PnL drawdown without a fictitious percent basis', () => {
    const trades = [10, -4, 6, -2, 0].map((pnl, index) => makeTrade(`m-${index}`, pnl, index));
    const metrics = reportWith(trades).cohorts[0].all;

    expect(metrics.sampleSize).toBe(5);
    expect(metrics.wins).toBe(2);
    expect(metrics.losses).toBe(2);
    expect(metrics.breakeven).toBe(1);
    expect(metrics.netPnlUsd).toBe(10);
    expect(metrics.expectancyUsd).toBe(2);
    expect(metrics.expectancyReturnOnMarginPct).toBe(2);
    expect(metrics.profitFactor).toBeCloseTo(16 / 6, 6);
    expect(metrics.maxDrawdownUsd).toBe(4);
    expect(metrics.maxDrawdownPct).toBeNull();
    expect(metrics.drawdownBasis).toBe('CLOSED_TRADE_NET_PNL_USD');
  });

  it('does not subtract recorded fees twice and keeps actual, estimated and mixed real NET visible', () => {
    const trades = [
      makeTrade('actual', 9, 0, { isPaper: false, isReal: true, grossPnlUsd: 10, feeUsd: 1, pnlSource: 'CONFIRMED_NET_FROM_ACTUAL_FILLS' }),
      makeTrade('estimated', 8, 1, { isPaper: false, isReal: true, grossPnlUsd: 9, feeUsd: 1, pnlSource: 'ESTIMATED_NET_FROM_ACTUAL_FILL' }),
      makeTrade('mixed', 7, 2, { isPaper: false, isReal: true, grossPnlUsd: 8, feeUsd: 1, pnlSource: 'MIXED_ACTUAL_AND_ESTIMATED_NET' }),
      makeTrade('legacy', 6, 3, { isPaper: false, isReal: true })
    ];
    const cohort = reportWith(trades).cohorts[0];

    expect(cohort.all.netPnlUsd).toBe(30);
    expect(cohort.all.expectancyUsd).toBe(7.5);
    expect(cohort.pnlSources).toEqual({
      CONFIRMED_NET_FROM_ACTUAL_FILLS: 1,
      ESTIMATED_NET_FROM_ACTUAL_FILL: 1,
      MIXED_ACTUAL_AND_ESTIMATED_NET: 1,
      LEGACY_OR_UNSPECIFIED_NET: 1
    });
  });

  it('sorts by close time before the chronological 70/30 holdout and labels it as a proxy, not strict OOS', () => {
    const trades = Array.from({ length: 10 }, (_, index) => makeTrade(`h-${index}`, index + 1, index)).reverse();
    const cohort = reportWith(trades).cohorts[0];

    expect(cohort.chronologicalHoldout.train.sampleSize).toBe(7);
    expect(cohort.chronologicalHoldout.outOfSample.sampleSize).toBe(3);
    expect(cohort.chronologicalHoldout.train.netPnlUsd).toBe(28);
    expect(cohort.chronologicalHoldout.outOfSample.netPnlUsd).toBe(27);
    expect(cohort.chronologicalHoldout.isStrictIndependentOos).toBe(false);
    expect(cohort.verdictBasis).toBe('CHRONOLOGICAL_HOLDOUT');
  });

  it('builds contiguous non-overlapping anchored walk-forward folds and stitches only test windows', () => {
    const trades = Array.from({ length: 65 }, (_, index) => makeTrade(`wf-${index}`, index % 3 === 0 ? -1 : 2, index));
    const cohort = reportWith(trades).cohorts[0];
    const walk = cohort.walkForward;

    expect(walk.status).toBe('COMPUTED');
    expect(walk.performsOptimization).toBe(false);
    expect(walk.folds.map(fold => [fold.trainEndIndex, fold.testStartIndex, fold.testEndIndex])).toEqual([
      [32, 32, 42],
      [42, 42, 52],
      [52, 52, 65]
    ]);
    expect(walk.folds.every(fold => fold.trainStartIndex === 0)).toBe(true);
    expect(walk.stitchedOutOfSample?.sampleSize).toBe(33);
    expect(cohort.verdictBasis).toBe('WALK_FORWARD_STITCHED_OOS');
  });

  it('does not claim an edge for small samples or unstable walk-forward outcomes', () => {
    const small = reportWith(Array.from({ length: 29 }, (_, index) => makeTrade(`small-${index}`, 1, index))).cohorts[0];
    expect(small.verdict).toBe('INSUFFICIENT_DATA');
    expect(small.walkForward.status).toBe('INSUFFICIENT_DATA');

    const unstableTrades = Array.from({ length: 80 }, (_, index) => {
      const foldPosition = Math.floor(Math.max(0, index - 40) / 10);
      const positiveFold = index < 40 || foldPosition === 0 || foldPosition === 3;
      return makeTrade(`unstable-${index}`, positiveFold ? 2 : -1, index);
    });
    const unstable = reportWith(unstableTrades).cohorts[0];
    expect(unstable.walkForward.folds).toHaveLength(4);
    expect(unstable.walkForward.positiveTestFolds).toBe(2);
    expect(unstable.walkForward.stitchedOutOfSample?.expectancyUsd).toBeGreaterThan(0);
    expect(unstable.verdict).toBe('UNSTABLE_ACROSS_FOLDS');
  });

  it('supports positive or negative expectancy only when the relevant CI and robustness conditions agree', () => {
    const negative = reportWith(Array.from({ length: 60 }, (_, index) => makeTrade(`negative-${index}`, -1, index))).cohorts[0];
    expect(negative.verdict).toBe('NEGATIVE_EXPECTANCY_SUPPORTED');
    expect(negative.walkForward.stitchedOutOfSample?.expectancyCI95?.high).toBe(-1);

    const positive = reportWith(Array.from({ length: 80 }, (_, index) => makeTrade(`positive-${index}`, 1, index))).cohorts[0];
    expect(positive.verdict).toBe('POSITIVE_EXPECTANCY_SUPPORTED');
    expect(positive.walkForward.stitchedOutOfSample?.expectancyCI95?.low).toBe(1);
  });

  it('serves the validation report through a read-only analytics endpoint', async () => {
    const app = express();
    app.use('/api', createPaperTradeRouter({
      getVirtualTrades: () => [makeTrade('route-paper', 4, 0)],
      getGlobalSettings: () => ({ evidenceUsesArchive: false })
    } as any));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server port');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/analytics/strategy-validation`);
      const body: any = await response.json();
      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.report.exclusions.eligibleTrades).toBe(1);
      expect(body.report.cohorts[0].all.expectancyUsd).toBe(4);
      expect(body.report.methodology.additionalCostDeduction).toBe(false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('returns deterministic intervals and honest empty metrics', () => {
    const values = [2, -1, 3, -2, 4];
    expect(bootstrapMeanCI95(values, 'fixed', 300)).toEqual(bootstrapMeanCI95(values, 'fixed', 300));
    expect(bootstrapMeanCI95([1], 'single', 300)).toBeNull();

    const emptyReport = reportWith([]);
    expect(emptyReport.cohorts).toEqual([]);
    expect(emptyReport.exclusions.eligibleTrades).toBe(0);

    const emptyMetrics = calculateValidationMetrics([], 'empty', 300);
    expect(emptyMetrics).toMatchObject({
      sampleSize: 0,
      expectancyUsd: 0,
      expectancyReturnOnMarginPct: null,
      expectancyCI95: null,
      profitFactor: null,
      maxDrawdownUsd: 0,
      maxDrawdownPct: null
    });
  });
});
