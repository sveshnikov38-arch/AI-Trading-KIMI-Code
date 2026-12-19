import { bootstrapMeanCI95, type MeanConfidenceInterval } from './strategyValidationAnalytics.ts';

export interface CohortTradeSample {
  correlationId?: string;
  symbol?: string;
  side?: string;
  signalFamily?: string;
  matchedPattern?: string;
  marketRegime?: string;
  configVersion?: string;
  costModelVersion?: number;
  exitLogicVersion?: number;
  decisionTime?: number;
  closeTime?: number;
  pnl?: number;
  grossPnlUsd?: number;
  feeUsd?: number;
  slippageUsd?: number;
}

export interface CohortMetrics {
  sampleSize: number;
  status: 'INSUFFICIENT_DATA' | 'COMPUTED';
  netPnlUsd: number;
  expectancyUsd: number;
  expectancyCI95: MeanConfidenceInterval | null;
  medianNetPnlUsd: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  maxLosingStreak: number;
  tailLoss95Usd: number;
  costSensitivity: Record<string, { netPnlUsd: number; expectancyUsd: number } | null>;
}

export interface CohortPerformanceGroup extends CohortMetrics {
  key: string;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function drawdown(samples: CohortTradeSample[]): number {
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const sample of [...samples].sort((a, b) => (a.closeTime || a.decisionTime || 0) - (b.closeTime || b.decisionTime || 0))) {
    equity += sample.pnl!;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  return maxDrawdown;
}

function losingStreak(samples: CohortTradeSample[]): number {
  let current = 0;
  let maximum = 0;
  for (const sample of [...samples].sort((a, b) => (a.closeTime || a.decisionTime || 0) - (b.closeTime || b.decisionTime || 0))) {
    current = sample.pnl! < 0 ? current + 1 : 0;
    maximum = Math.max(maximum, current);
  }
  return maximum;
}

export function buildCohortMetrics(samples: CohortTradeSample[]): CohortMetrics {
  const valid = samples.filter(sample => finite(sample?.pnl));
  const count = valid.length;
  if (count === 0) {
    return {
      sampleSize: 0,
      status: 'INSUFFICIENT_DATA',
      netPnlUsd: 0,
      expectancyUsd: 0,
      expectancyCI95: null,
      medianNetPnlUsd: 0,
      winRatePct: 0,
      profitFactor: null,
      maxDrawdownUsd: 0,
      maxLosingStreak: 0,
      tailLoss95Usd: 0,
      costSensitivity: {}
    };
  }

  const values = valid.map(sample => sample.pnl!);
  const net = values.reduce((sum, value) => sum + value, 0);
  const grossProfit = values.filter(value => value > 0).reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(values.filter(value => value < 0).reduce((sum, value) => sum + value, 0));
  const sortedPnl = [...values].sort((a, b) => a - b);
  const tailIndex = Math.max(0, Math.floor(sortedPnl.length * 0.05));
  const costSensitivity: CohortMetrics['costSensitivity'] = {};
  for (const multiplier of [1.25, 1.5, 2]) {
    const key = `${multiplier}x`;
    const completeCosts = valid.every(sample => finite(sample.grossPnlUsd) && finite(sample.feeUsd) && finite(sample.slippageUsd));
    costSensitivity[key] = completeCosts
      ? {
          netPnlUsd: round(valid.reduce((sum, sample) => sum + sample.grossPnlUsd! - (sample.feeUsd! + sample.slippageUsd!) * multiplier, 0)),
          expectancyUsd: round(valid.reduce((sum, sample) => sum + sample.grossPnlUsd! - (sample.feeUsd! + sample.slippageUsd!) * multiplier, 0) / count)
        }
      : null;
  }

  return {
    sampleSize: count,
    status: count >= 30 ? 'COMPUTED' : 'INSUFFICIENT_DATA',
    netPnlUsd: round(net),
    expectancyUsd: round(net / count),
    expectancyCI95: bootstrapMeanCI95(values, `cohort|${values.join('|')}`, 1000),
    medianNetPnlUsd: round(median(values)),
    winRatePct: round((values.filter(value => value > 0).length / count) * 100),
    profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss) : (grossProfit > 0 ? null : 0),
    maxDrawdownUsd: round(drawdown(valid)),
    maxLosingStreak: losingStreak(valid),
    tailLoss95Usd: round(sortedPnl[tailIndex]),
    costSensitivity
  };
}

export function buildCohortPerformanceReport(trades: CohortTradeSample[]): {
  schemaVersion: 1;
  groups: CohortPerformanceGroup[];
  excludedMissingNet: number;
} {
  const groups = new Map<string, CohortTradeSample[]>();
  let excludedMissingNet = 0;
  for (const trade of Array.isArray(trades) ? trades : []) {
    if (!finite(trade?.pnl)) {
      excludedMissingNet++;
      continue;
    }
    const key = [
      trade.configVersion || 'UNVERSIONED',
      `cost:${trade.costModelVersion ?? 'UNKNOWN'}`,
      `exit:${trade.exitLogicVersion ?? 'UNKNOWN'}`,
      trade.symbol || 'UNKNOWN',
      trade.side || 'UNKNOWN',
      trade.signalFamily || trade.matchedPattern || 'UNKNOWN',
      trade.marketRegime || 'UNKNOWN'
    ].join('|');
    const group = groups.get(key) || [];
    group.push(trade);
    groups.set(key, group);
  }
  return {
    schemaVersion: 1,
    groups: [...groups.entries()]
      .map(([key, samples]) => ({ key, ...buildCohortMetrics(samples) }))
      .sort((a, b) => a.expectancyUsd - b.expectancyUsd || a.key.localeCompare(b.key)),
    excludedMissingNet
  };
}

export interface ChampionChallengerComparison {
  status: 'INSUFFICIENT_DATA' | 'CHALLENGER_SUPPORTED' | 'CHALLENGER_REJECTED' | 'NO_SIGNIFICANT_DIFFERENCE';
  pairedSamples: number;
  deltaExpectancyUsd: number | null;
  deltaCI95: MeanConfidenceInterval | null;
  champion: CohortMetrics;
  challenger: CohortMetrics;
}

export function compareChampionChallenger(
  championSamples: CohortTradeSample[],
  challengerSamples: CohortTradeSample[]
): ChampionChallengerComparison {
  const championById = new Map(championSamples.filter(sample => sample.correlationId && finite(sample.pnl)).map(sample => [sample.correlationId, sample]));
  const challengerById = new Map(challengerSamples.filter(sample => sample.correlationId && finite(sample.pnl)).map(sample => [sample.correlationId, sample]));
  const pairedIds = [...championById.keys()].filter(id => challengerById.has(id)).sort();
  const deltas = pairedIds.map(id => challengerById.get(id)!.pnl! - championById.get(id)!.pnl!);
  const deltaCI95 = deltas.length > 0 ? bootstrapMeanCI95(deltas, 'champion-challenger-delta', 1000) : null;
  const delta = deltas.length > 0 ? deltas.reduce((sum, value) => sum + value, 0) / deltas.length : null;
  let status: ChampionChallengerComparison['status'] = 'INSUFFICIENT_DATA';
  if (pairedIds.length >= 30 && deltaCI95) {
    if (deltaCI95.low > 0) status = 'CHALLENGER_SUPPORTED';
    else if (deltaCI95.high < 0) status = 'CHALLENGER_REJECTED';
    else status = 'NO_SIGNIFICANT_DIFFERENCE';
  }
  return {
    status,
    pairedSamples: pairedIds.length,
    deltaExpectancyUsd: delta === null ? null : round(delta),
    deltaCI95,
    champion: buildCohortMetrics(championSamples),
    challenger: buildCohortMetrics(challengerSamples)
  };
}
