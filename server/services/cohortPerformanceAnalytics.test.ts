import { describe, expect, it } from 'vitest';
import {
  buildCohortMetrics,
  buildCohortPerformanceReport,
  compareChampionChallenger,
  type CohortTradeSample
} from './cohortPerformanceAnalytics.ts';

function sample(index: number, pnl: number): CohortTradeSample {
  return {
    correlationId: `corr-${index}`,
    status: 'CLOSED',
    dataOrigin: 'PAPER',
    isReal: false,
    isPaper: true,
    symbol: 'BTC/USDT',
    side: 'LONG',
    signalFamily: 'SAR REVERSAL',
    marketRegime: 'RANGING',
    configVersion: 'config-a',
    costModelVersion: 2,
    exitLogicVersion: 2,
    closeTime: index,
    pnl,
    grossPnlUsd: pnl + 0.16,
    feeUsd: 0.12,
    slippageUsd: 0.04
  };
}

describe('cohortPerformanceAnalytics', () => {
  it('computes NET, drawdown, losing streak and cost sensitivity without inferred values', () => {
    const metrics = buildCohortMetrics([sample(1, 5), sample(2, -2), sample(3, 1)]);
    expect(metrics.sampleSize).toBe(3);
    expect(metrics.status).toBe('INSUFFICIENT_DATA');
    expect(metrics.netPnlUsd).toBe(4);
    expect(metrics.expectancyUsd).toBeCloseTo(4 / 3, 8);
    expect(metrics.maxDrawdownUsd).toBe(2);
    expect(metrics.maxLosingStreak).toBe(1);
    expect(metrics.profitFactor).toBe(3);
    expect(metrics.costSensitivity['2x']?.netPnlUsd).toBeCloseTo(3.52, 8);

    const report = buildCohortPerformanceReport([
      sample(1, 5),
      { correlationId: 'missing', status: 'CLOSED', dataOrigin: 'PAPER', pnl: undefined }
    ]);
    expect(report.schemaVersion).toBe(2);
    expect(report.excludedNotClosed).toBe(0);
    expect(report.excludedMissingNet).toBe(1);
    expect(report.groups).toHaveLength(1);
  });

  it('supports or rejects a challenger only on 30 paired samples with CI95 excluding zero', () => {
    const champion = Array.from({ length: 30 }, (_, index) => sample(index, 0));
    const challenger = Array.from({ length: 30 }, (_, index) => sample(index, 1));
    const supported = compareChampionChallenger(champion, challenger);
    expect(supported.status).toBe('CHALLENGER_SUPPORTED');
    expect(supported.pairedSamples).toBe(30);
    expect(supported.deltaExpectancyUsd).toBe(1);
    expect(supported.deltaCI95?.low).toBeGreaterThan(0);

    const rejected = compareChampionChallenger(challenger, champion);
    expect(rejected.status).toBe('CHALLENGER_REJECTED');
    expect(rejected.deltaCI95?.high).toBeLessThan(0);

    const insufficient = compareChampionChallenger(champion.slice(0, 10), challenger.slice(0, 10));
    expect(insufficient.status).toBe('INSUFFICIENT_DATA');
    expect(insufficient.pairedSamples).toBe(10);
  });

  it('does not fabricate paired evidence for missing correlation IDs', () => {
    const champion = [sample(1, 0), { ...sample(2, 0), correlationId: undefined }];
    const challenger = [sample(1, 2), { ...sample(2, 2), correlationId: undefined }];
    const comparison = compareChampionChallenger(champion, challenger);
    expect(comparison.pairedSamples).toBe(1);
    expect(comparison.status).toBe('INSUFFICIENT_DATA');
  });

  it('excludes unresolved trades and separates PAPER from REAL even with numeric PnL', () => {
    const report = buildCohortPerformanceReport([
      sample(1, 5),
      { ...sample(2, 100), status: 'OPEN' },
      { ...sample(3, -100), status: 'OPEN_UNKNOWN' },
      { ...sample(4, 7), isReal: true, isPaper: false, dataOrigin: 'LIVE' }
    ]);

    expect(report.excludedNotClosed).toBe(2);
    expect(report.excludedMissingNet).toBe(0);
    expect(report.groups).toHaveLength(2);
    expect(report.groups.find(group => group.market === 'PAPER')).toMatchObject({ sampleSize: 1, netPnlUsd: 5 });
    expect(report.groups.find(group => group.market === 'REAL')).toMatchObject({ sampleSize: 1, netPnlUsd: 7 });
    expect(report.groups.every(group => group.key.startsWith(`${group.market}|`))).toBe(true);
  });
});
