import { isOperationalTrade } from './tradeMetrics.ts';

export type ValidationMarket = 'PAPER' | 'REAL';
export type ValidationVerdict =
  | 'INSUFFICIENT_DATA'
  | 'NEGATIVE_EXPECTANCY_SUPPORTED'
  | 'NO_POSITIVE_EDGE_OBSERVED'
  | 'UNSTABLE_ACROSS_FOLDS'
  | 'POSITIVE_EXPECTANCY_NOT_CONFIRMED'
  | 'POSITIVE_EXPECTANCY_SUPPORTED';

export interface MeanConfidenceInterval {
  low: number;
  high: number;
  method: 'DETERMINISTIC_BOOTSTRAP_PERCENTILE';
  iterations: number;
}

export interface ValidationMetrics {
  sampleSize: number;
  wins: number;
  losses: number;
  breakeven: number;
  netPnlUsd: number;
  expectancyUsd: number;
  expectancyReturnOnMarginPct: number | null;
  expectancyCI95: MeanConfidenceInterval | null;
  returnOnMarginCI95: MeanConfidenceInterval | null;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  maxDrawdownPct: null;
  drawdownBasis: 'CLOSED_TRADE_NET_PNL_USD';
}

export interface WalkForwardFold {
  fold: number;
  trainStartIndex: number;
  trainEndIndex: number;
  testStartIndex: number;
  testEndIndex: number;
  trainFromCloseTime: number;
  trainToCloseTime: number;
  testFromCloseTime: number;
  testToCloseTime: number;
  train: ValidationMetrics;
  test: ValidationMetrics;
}

export interface ValidationCohort {
  key: string;
  market: ValidationMarket;
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
  firstCloseTime: number;
  lastCloseTime: number;
  pnlSources: Record<string, number>;
  all: ValidationMetrics;
  chronologicalHoldout: {
    method: 'CHRONOLOGICAL_70_30_PROXY';
    isStrictIndependentOos: false;
    train: ValidationMetrics;
    outOfSample: ValidationMetrics;
  };
  walkForward: {
    method: 'ANCHORED_EXPANDING_WINDOW';
    performsOptimization: false;
    minTrainTrades: number;
    minTestTrades: number;
    status: 'INSUFFICIENT_DATA' | 'COMPUTED';
    folds: WalkForwardFold[];
    stitchedOutOfSample: ValidationMetrics | null;
    positiveTestFolds: number;
    negativeTestFolds: number;
  };
  verdict: ValidationVerdict;
  verdictBasis: 'CHRONOLOGICAL_HOLDOUT' | 'WALK_FORWARD_STITCHED_OOS';
  drawdownRiskLimitAssessment: 'NOT_ASSESSED_WITHOUT_ACCOUNT_EQUITY';
}

export interface StrategyValidationReport {
  schemaVersion: 1;
  generatedAt: string;
  methodology: {
    netPnlAlreadyIncludesRecordedCosts: true;
    additionalCostDeduction: false;
    missingPnlTreatedAsZero: false;
    paperAndRealMixed: false;
    configurationVersionsMixed: false;
    holdout: 'CHRONOLOGICAL_PROXY_NOT_STRICT_OOS';
    walkForward: 'ANCHORED_EXPANDING_WINDOW_WITHOUT_OPTIMIZATION';
    drawdownPercentRequiresAccountEquity: true;
  };
  exclusions: {
    inputTrades: number;
    duplicateTradeIds: number;
    missingTradeId: number;
    nonOperational: number;
    notClosed: number;
    missingCloseTime: number;
    missingNetPnl: number;
    missingMargin: number;
    eligibleTrades: number;
  };
  cohorts: ValidationCohort[];
}

interface ValidationSample {
  id: string;
  closeTime: number;
  pnlUsd: number;
  returnOnMarginPct: number;
  pnlSource: string;
  market: ValidationMarket;
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
}

export interface StrategyValidationOptions {
  nowTs?: number;
  minTrainTrades?: number;
  minTestTrades?: number;
  bootstrapIterations?: number;
}

const round = (value: number): number => Number(value.toFixed(6));

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function closeTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function positiveVersion(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 1 ? Math.floor(parsed) : null;
}

function seededRng(seedKey: string): () => number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seedKey.length; i++) {
    hash ^= seedKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  let state = hash >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], probability: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

export function bootstrapMeanCI95(
  values: number[],
  seedKey: string,
  iterations = 1000
): MeanConfidenceInterval | null {
  const clean = values.filter(value => Number.isFinite(value));
  const n = clean.length;
  if (n < 2) return null;
  const runs = Math.max(200, Math.min(5000, Math.floor(iterations)));
  const rng = seededRng(seedKey);
  const means = new Array<number>(runs);

  for (let iteration = 0; iteration < runs; iteration++) {
    let sum = 0;
    for (let index = 0; index < n; index++) {
      sum += clean[Math.min(n - 1, Math.floor(rng() * n))];
    }
    means[iteration] = sum / n;
  }

  means.sort((a, b) => a - b);
  return {
    low: round(quantile(means, 0.025)),
    high: round(quantile(means, 0.975)),
    method: 'DETERMINISTIC_BOOTSTRAP_PERCENTILE',
    iterations: runs
  };
}

function compareSamples(a: ValidationSample, b: ValidationSample): number {
  return a.closeTime - b.closeTime || a.id.localeCompare(b.id);
}

export function calculateValidationMetrics(
  input: ValidationSample[],
  seedKey: string,
  bootstrapIterations = 1000
): ValidationMetrics {
  const samples = [...input].sort(compareSamples);
  const n = samples.length;
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let netPnlUsd = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let equity = 0;
  let peakEquity = 0;
  let maxDrawdownUsd = 0;

  for (const sample of samples) {
    const pnl = sample.pnlUsd;
    netPnlUsd += pnl;
    if (pnl > 0) {
      wins++;
      grossProfit += pnl;
    } else if (pnl < 0) {
      losses++;
      grossLoss += Math.abs(pnl);
    } else {
      breakeven++;
    }

    equity += pnl;
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peakEquity - equity);
  }

  const expectancyUsd = n > 0 ? netPnlUsd / n : 0;
  const expectancyReturn = n > 0
    ? samples.reduce((sum, sample) => sum + sample.returnOnMarginPct, 0) / n
    : null;

  return {
    sampleSize: n,
    wins,
    losses,
    breakeven,
    netPnlUsd: round(netPnlUsd),
    expectancyUsd: round(expectancyUsd),
    expectancyReturnOnMarginPct: expectancyReturn === null ? null : round(expectancyReturn),
    expectancyCI95: bootstrapMeanCI95(samples.map(sample => sample.pnlUsd), `${seedKey}:usd`, bootstrapIterations),
    returnOnMarginCI95: bootstrapMeanCI95(samples.map(sample => sample.returnOnMarginPct), `${seedKey}:return`, bootstrapIterations),
    profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss) : null,
    maxDrawdownUsd: round(maxDrawdownUsd),
    maxDrawdownPct: null,
    drawdownBasis: 'CLOSED_TRADE_NET_PNL_USD'
  };
}

function emptyExclusions(inputTrades: number): StrategyValidationReport['exclusions'] {
  return {
    inputTrades,
    duplicateTradeIds: 0,
    missingTradeId: 0,
    nonOperational: 0,
    notClosed: 0,
    missingCloseTime: 0,
    missingNetPnl: 0,
    missingMargin: 0,
    eligibleTrades: 0
  };
}

function selectSamples(trades: any[], exclusions: StrategyValidationReport['exclusions']): ValidationSample[] {
  const deduplicated = new Map<string, any>();
  for (const trade of Array.isArray(trades) ? trades : []) {
    if (!trade || typeof trade.id !== 'string' || !trade.id.trim()) {
      exclusions.missingTradeId++;
      continue;
    }
    const id = trade.id.trim();
    if (deduplicated.has(id)) exclusions.duplicateTradeIds++;
    deduplicated.set(id, trade);
  }

  const samples: ValidationSample[] = [];
  for (const trade of deduplicated.values()) {
    if (!isOperationalTrade(trade, { includePaper: true })) {
      exclusions.nonOperational++;
      continue;
    }
    if (String(trade.status || '').toUpperCase() !== 'CLOSED') {
      exclusions.notClosed++;
      continue;
    }
    const closeTime = closeTimestamp(trade.closeTime ?? trade.closedAt);
    if (closeTime === null) {
      exclusions.missingCloseTime++;
      continue;
    }
    const pnlUsd = finiteNumber(trade.pnl);
    if (pnlUsd === null) {
      exclusions.missingNetPnl++;
      continue;
    }
    const margin = finiteNumber(trade.initialAmount) ?? finiteNumber(trade.amount);
    if (margin === null || margin <= 0) {
      exclusions.missingMargin++;
      continue;
    }

    const market: ValidationMarket = trade.isReal === true ? 'REAL' : 'PAPER';
    const configVersion = typeof trade.configVersion === 'string' && trade.configVersion.trim()
      ? trade.configVersion.trim()
      : 'UNVERSIONED';
    const pnlSource = market === 'REAL'
      ? (typeof trade.pnlSource === 'string' && trade.pnlSource ? trade.pnlSource : 'LEGACY_OR_UNSPECIFIED_NET')
      : 'RECORDED_MODELED_NET';

    samples.push({
      id: String(trade.id),
      closeTime,
      pnlUsd,
      returnOnMarginPct: (pnlUsd / margin) * 100,
      pnlSource,
      market,
      configVersion,
      costModelVersion: positiveVersion(trade.costModelVersion),
      exitLogicVersion: positiveVersion(trade.exitLogicVersion)
    });
  }

  exclusions.eligibleTrades = samples.length;
  return samples.sort(compareSamples);
}

function buildWalkForward(
  samples: ValidationSample[],
  cohortKey: string,
  minTrainTrades: number,
  minTestTrades: number,
  bootstrapIterations: number
): ValidationCohort['walkForward'] {
  const folds: WalkForwardFold[] = [];
  let trainEnd = Math.max(minTrainTrades, Math.floor(samples.length * 0.5));
  if (samples.length - trainEnd < minTestTrades) trainEnd = samples.length - minTestTrades;

  if (trainEnd >= minTrainTrades) {
    while (samples.length - trainEnd >= minTestTrades) {
      let testEnd = Math.min(samples.length, trainEnd + minTestTrades);
      if (samples.length - testEnd > 0 && samples.length - testEnd < minTestTrades) {
        testEnd = samples.length;
      }
      const train = samples.slice(0, trainEnd);
      const test = samples.slice(trainEnd, testEnd);
      folds.push({
        fold: folds.length + 1,
        trainStartIndex: 0,
        trainEndIndex: trainEnd,
        testStartIndex: trainEnd,
        testEndIndex: testEnd,
        trainFromCloseTime: train[0].closeTime,
        trainToCloseTime: train[train.length - 1].closeTime,
        testFromCloseTime: test[0].closeTime,
        testToCloseTime: test[test.length - 1].closeTime,
        train: calculateValidationMetrics(train, `${cohortKey}:wf:${folds.length + 1}:train`, bootstrapIterations),
        test: calculateValidationMetrics(test, `${cohortKey}:wf:${folds.length + 1}:test`, bootstrapIterations)
      });
      trainEnd = testEnd;
    }
  }

  const stitchedSamples = folds.flatMap(fold => samples.slice(fold.testStartIndex, fold.testEndIndex));
  const stitched = folds.length > 0
    ? calculateValidationMetrics(stitchedSamples, `${cohortKey}:wf:stitched`, bootstrapIterations)
    : null;

  return {
    method: 'ANCHORED_EXPANDING_WINDOW',
    performsOptimization: false,
    minTrainTrades,
    minTestTrades,
    status: folds.length >= 2 ? 'COMPUTED' : 'INSUFFICIENT_DATA',
    folds,
    stitchedOutOfSample: stitched,
    positiveTestFolds: folds.filter(fold => fold.test.expectancyUsd > 0).length,
    negativeTestFolds: folds.filter(fold => fold.test.expectancyUsd < 0).length
  };
}

function resolveVerdict(
  metrics: ValidationMetrics,
  walkForward: ValidationCohort['walkForward']
): ValidationVerdict {
  if (metrics.sampleSize < 30) return 'INSUFFICIENT_DATA';
  const ci = metrics.expectancyCI95;
  if (ci && ci.high < 0) return 'NEGATIVE_EXPECTANCY_SUPPORTED';
  if (metrics.expectancyUsd <= 0) return 'NO_POSITIVE_EDGE_OBSERVED';

  if (walkForward.status === 'COMPUTED') {
    const majorityThreshold = Math.floor(walkForward.folds.length / 2) + 1;
    if (walkForward.positiveTestFolds < majorityThreshold) return 'UNSTABLE_ACROSS_FOLDS';
    if (ci && ci.low > 0) return 'POSITIVE_EXPECTANCY_SUPPORTED';
  }
  return 'POSITIVE_EXPECTANCY_NOT_CONFIRMED';
}

function buildCohort(
  samples: ValidationSample[],
  minTrainTrades: number,
  minTestTrades: number,
  bootstrapIterations: number
): ValidationCohort {
  const first = samples[0];
  const versionLabel = `cost:${first.costModelVersion ?? 'UNVERSIONED'}|exit:${first.exitLogicVersion ?? 'UNVERSIONED'}`;
  const key = `${first.market}|${first.configVersion}|${versionLabel}`;
  const trainSize = samples.length >= 2
    ? Math.max(1, Math.min(samples.length - 1, Math.floor(samples.length * 0.7)))
    : samples.length;
  const trainSamples = samples.slice(0, trainSize);
  const oosSamples = samples.slice(trainSize);
  const walkForward = buildWalkForward(samples, key, minTrainTrades, minTestTrades, bootstrapIterations);
  const holdoutOos = calculateValidationMetrics(oosSamples, `${key}:holdout:oos`, bootstrapIterations);
  const verdictBasis = walkForward.status === 'COMPUTED' && walkForward.stitchedOutOfSample
    ? 'WALK_FORWARD_STITCHED_OOS'
    : 'CHRONOLOGICAL_HOLDOUT';
  const verdictMetrics = verdictBasis === 'WALK_FORWARD_STITCHED_OOS'
    ? walkForward.stitchedOutOfSample!
    : holdoutOos;
  const pnlSources: Record<string, number> = {};
  for (const sample of samples) pnlSources[sample.pnlSource] = (pnlSources[sample.pnlSource] || 0) + 1;

  return {
    key,
    market: first.market,
    configVersion: first.configVersion,
    costModelVersion: first.costModelVersion,
    exitLogicVersion: first.exitLogicVersion,
    firstCloseTime: first.closeTime,
    lastCloseTime: samples[samples.length - 1].closeTime,
    pnlSources,
    all: calculateValidationMetrics(samples, `${key}:all`, bootstrapIterations),
    chronologicalHoldout: {
      method: 'CHRONOLOGICAL_70_30_PROXY',
      isStrictIndependentOos: false,
      train: calculateValidationMetrics(trainSamples, `${key}:holdout:train`, bootstrapIterations),
      outOfSample: holdoutOos
    },
    walkForward,
    verdict: resolveVerdict(verdictMetrics, walkForward),
    verdictBasis,
    drawdownRiskLimitAssessment: 'NOT_ASSESSED_WITHOUT_ACCOUNT_EQUITY'
  };
}

export function buildStrategyValidationReport(
  trades: any[],
  options: StrategyValidationOptions = {}
): StrategyValidationReport {
  const input = Array.isArray(trades) ? trades : [];
  const exclusions = emptyExclusions(input.length);
  const samples = selectSamples(input, exclusions);
  const minTrainTrades = Math.max(2, Math.floor(options.minTrainTrades ?? 20));
  const minTestTrades = Math.max(2, Math.floor(options.minTestTrades ?? 10));
  const bootstrapIterations = options.bootstrapIterations ?? 1000;
  const buckets = new Map<string, ValidationSample[]>();

  for (const sample of samples) {
    const key = `${sample.market}|${sample.configVersion}|${sample.costModelVersion ?? 'UNVERSIONED'}|${sample.exitLogicVersion ?? 'UNVERSIONED'}`;
    const bucket = buckets.get(key) || [];
    bucket.push(sample);
    buckets.set(key, bucket);
  }

  const cohorts = [...buckets.values()]
    .map(bucket => buildCohort(bucket, minTrainTrades, minTestTrades, bootstrapIterations))
    .sort((a, b) => b.lastCloseTime - a.lastCloseTime || b.all.sampleSize - a.all.sampleSize || a.key.localeCompare(b.key));

  return {
    schemaVersion: 1,
    generatedAt: new Date(options.nowTs ?? Date.now()).toISOString(),
    methodology: {
      netPnlAlreadyIncludesRecordedCosts: true,
      additionalCostDeduction: false,
      missingPnlTreatedAsZero: false,
      paperAndRealMixed: false,
      configurationVersionsMixed: false,
      holdout: 'CHRONOLOGICAL_PROXY_NOT_STRICT_OOS',
      walkForward: 'ANCHORED_EXPANDING_WINDOW_WITHOUT_OPTIMIZATION',
      drawdownPercentRequiresAccountEquity: true
    },
    exclusions,
    cohorts
  };
}
