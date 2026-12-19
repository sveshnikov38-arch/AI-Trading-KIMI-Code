import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { formatPricePrecision } from '../utils/pricePrecision.ts';
import { runAutopilotAndVirtualTradeEntry, type AutoPilotEngineDependencies } from './autoPilotEngine.ts';
import { getLossStreakSizeDampening, normalizeSymbol } from '../quant.ts';
import { executeMainVirtualAutoEntry } from './productionAutoEntryHandlers.ts';
import { executePaperTradeOpenTransaction } from './paperTradeTransaction.ts';
import { getCostModel, type CostModel } from './costModel.ts';
import { evaluateExitPolicy, EXIT_LOGIC_VERSION, type ExitPolicySettings } from './exitPolicy.ts';
import {
  bootstrapMeanCI95,
  buildStrategyValidationReport,
  type MeanConfidenceInterval,
  type StrategyValidationReport
} from './strategyValidationAnalytics.ts';
import {
  isValidForwardEvaluationSeed,
  resolveForwardVariantApproval,
  type AgentForwardEvaluationSeed
} from './agentForwardEvaluationService.ts';

export const PRODUCTION_PATH_BACKTEST_VERSION = 'WEEX_PRODUCTION_PATH_BACKTEST_V1' as const;
export const PRODUCTION_PATH_COST_SCOPE = 'MODELLED_FEES_SLIPPAGE_LATENCY_PARTIAL_FILLS_FUNDING_AND_DCA' as const;

export interface BacktestFundingEvent {
  time: number;
  rate: number;
}

export interface BacktestEntryExecution {
  orderType?: 'MARKET' | 'LIMIT';
  limitPrice?: number;
  fillRatio?: number;
  latencyMs?: number;
}

export interface ProductionPathBacktestDecision {
  id?: string;
  decisionTime: number;
  signal: any;
  candles: number[][];
  fundingEvents?: BacktestFundingEvent[];
  market?: {
    trueOhlcv?: any;
    ticker?: any;
    adx?: number;
    atr?: number;
    orderBook?: any;
    marketPulse?: any;
    marketRegime?: string;
    btcTrend24h?: number;
  };
  execution?: BacktestEntryExecution;
}

export interface ProductionPathBacktestOptions {
  initialBalance?: number;
  latencyMs?: number;
  defaultFillRatio?: number;
  bootstrapIterations?: number;
  randomBaselineIterations?: number;
  minTrainTrades?: number;
  minTestTrades?: number;
  maxDecisions?: number;
}

export interface ProductionPathBacktestInput {
  settings: any;
  decisions: ProductionPathBacktestDecision[];
  knowledgeBase?: any[];
  options?: ProductionPathBacktestOptions;
}

interface CostComponents {
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  netPnlUsd: number;
}

interface ReplayEvent {
  time: number;
  type: 'ENTRY' | 'DCA' | 'DCA_SKIPPED' | 'FUNDING' | 'PARTIAL_CLOSE' | 'MOVE_STOP' | 'FULL_CLOSE';
  price?: number;
  amount?: number;
  reasonCode?: string;
  value?: number;
  marginReleased?: number;
}

export interface ProductionPathReplayResult extends CostComponents {
  status: 'CLOSED' | 'NO_FILL';
  entryTime: number | null;
  closeTime: number | null;
  entryPrice: number | null;
  closePrice: number | null;
  initialMarginUsd: number;
  totalMarginUsd: number;
  filledRatio: number;
  dcaFillCount: number;
  partialCloseCount: number;
  returnOnMarginPct: number | null;
  events: ReplayEvent[];
  approximations: string[];
}

export type ProductionPathAblationPolicy = 'FULL_COMMITTEE' | 'WITHOUT_HUNTER' | 'WITHOUT_BEAR' | 'WITHOUT_AGENTS';
export type ProductionPathNoTrade = {
  status: 'NO_TRADE_BY_VARIANT' | 'NO_POSITION_IN_PRODUCTION_PATH';
  netPnlUsd: 0;
  reasonCode?: string;
};
export type ProductionPathPolicyOutcome = ProductionPathReplayResult | ProductionPathNoTrade;

export interface ProductionPathDecisionRecord {
  id: string;
  decisionTime: number;
  symbol: string;
  side: string;
  decisionStage: string;
  rejectionReasonCode?: string;
  correlationId?: string;
  agentEvaluationEligible: boolean;
  executed: boolean;
  coverage: 'COMPLETE' | 'INCOMPLETE_CANDLES' | 'NO_POSITION';
  outcome: ProductionPathReplayResult | null;
  ablation?: Record<ProductionPathAblationPolicy, ProductionPathPolicyOutcome>;
}

interface HistoricalPosition {
  replayId: string;
  trade: any;
  outcome: ProductionPathReplayResult | null;
}

interface CapturedEntry {
  params: any;
  result: any;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function emptyCosts(): CostComponents {
  return { grossPnlUsd: 0, feeUsd: 0, slippageUsd: 0, fundingUsd: 0, netPnlUsd: 0 };
}

function noFill(fillRatio: number, approximations: string[]): ProductionPathReplayResult {
  return {
    ...emptyCosts(), status: 'NO_FILL', entryTime: null, closeTime: null,
    entryPrice: null, closePrice: null, initialMarginUsd: 0, totalMarginUsd: 0,
    filledRatio: 0, dcaFillCount: 0, partialCloseCount: 0, returnOnMarginPct: null,
    events: [], approximations
  };
}

function inferTimeframeMs(candles: number[][]): number | null {
  const times = candles.map(c => Number(c?.[0])).filter(positive).sort((a, b) => a - b);
  if (times.length < 2) return 60_000;
  const diffs = times.slice(1).map((time, index) => time - times[index]);
  const first = diffs[0];
  return diffs.every(diff => diff === first && diff > 0) ? first : null;
}

export function validateBacktestCandles(candles: number[][], decisionTime: number): {
  complete: boolean;
  timeframeMs: number | null;
  reason?: string;
} {
  if (!Array.isArray(candles) || candles.length < 2) return { complete: false, timeframeMs: null, reason: 'AT_LEAST_TWO_CANDLES_REQUIRED' };
  let previous = -1;
  for (const candle of candles) {
    if (!Array.isArray(candle) || candle.length < 5) return { complete: false, timeframeMs: null, reason: 'MALFORMED_CANDLE' };
    const [time, open, high, low, close] = candle.slice(0, 5).map(Number);
    if (!positive(time) || ![open, high, low, close].every(positive)) {
      return { complete: false, timeframeMs: null, reason: 'NON_POSITIVE_CANDLE_VALUE' };
    }
    if (time <= decisionTime || time <= previous || high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
      return { complete: false, timeframeMs: null, reason: 'NON_CHRONOLOGICAL_OR_INVALID_CANDLE' };
    }
    previous = time;
  }
  const timeframeMs = inferTimeframeMs(candles);
  if (!timeframeMs) return { complete: false, timeframeMs: null, reason: 'GAPPED_OR_NON_UNIFORM_CANDLES' };
  return { complete: true, timeframeMs };
}

function normalizeRatio(value: unknown, fallback = 1): number {
  return finite(value) && value > 0 && value <= 1 ? value : fallback;
}

function signedFunding(side: string, notional: number, rate: number): number {
  // Positive funding: LONG pays SHORT. Negative funding reverses the payment.
  return (side === 'LONG' ? -1 : 1) * notional * rate;
}

function exitSettings(settings: any, costModel: CostModel): ExitPolicySettings {
  return {
    ...clone(settings || {}),
    enableMultiTp: true,
    estimatedFeePct: costModel.feeRatePerSide,
    estimatedSlippagePct: costModel.slippageRoundTrip,
    costModel
  };
}

/**
 * Deterministic closed-candle execution replay. The canonical production exit
 * policy and NET function are used for every slice; funding is added exactly once.
 */
export function replayProductionTrade(
  inputTrade: any,
  candles: number[][],
  settings: any,
  options: {
    decisionTime: number;
    execution?: BacktestEntryExecution;
    defaultLatencyMs?: number;
    defaultFillRatio?: number;
    fundingEvents?: BacktestFundingEvent[];
    availableBalance?: number;
  }
): ProductionPathReplayResult {
  const approximations = [
    'Closed OHLCV only; adverse extreme precedes favorable extreme, then close',
    'Limit fills use range crossing and the configured fill ratio; queue priority is not observable',
    'Same-candle post-fill path is conservative and may include pre-fill extremes',
    'Funding cashflow uses supplied fixed-rate events and current modelled notional',
    'If no production exit triggers, the final closed candle marks a TIME_HORIZON liquidation for comparability',
    'Exchange liquidation, ADL, maintenance-margin tiers and limit-queue priority are not reconstructed from OHLCV'
  ];
  const costModel = getCostModel(settings);
  const side = inputTrade?.side === 'SHORT' ? 'SHORT' : 'LONG';
  const latencyMs = Math.max(0, Math.floor(options.execution?.latencyMs ?? options.defaultLatencyMs ?? 1000));
  const fillRatio = normalizeRatio(options.execution?.fillRatio, normalizeRatio(options.defaultFillRatio, 1));
  const orderType = options.execution?.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET';
  const decisionTime = options.decisionTime;
  const timeframeMs = inferTimeframeMs(candles);
  if (!timeframeMs) return noFill(fillRatio, approximations);
  const eligible = candles.map((candle, index) => ({ candle, index }))
    .filter(({ candle }) => Number(candle[0]) + timeframeMs > decisionTime + latencyMs);
  if (eligible.length === 0) return noFill(fillRatio, approximations);

  let fillIndex = eligible[0].index;
  let entryPrice = Number(inputTrade.entryPrice);
  if (orderType === 'LIMIT') {
    const limitPrice = Number(options.execution?.limitPrice ?? inputTrade.entryPrice);
    if (!positive(limitPrice)) return noFill(fillRatio, approximations);
    const found = eligible.find(({ candle }) => Number(candle[3]) <= limitPrice && Number(candle[2]) >= limitPrice);
    if (!found) return noFill(fillRatio, approximations);
    fillIndex = found.index;
    entryPrice = limitPrice;
  } else {
    const firstOpen = Number(eligible[0].candle[1]);
    const signalPrice = Number(inputTrade?.signalPrice ?? inputTrade?.marketSnapshot?.price ?? inputTrade.entryPrice);
    if (positive(firstOpen) && positive(signalPrice)) entryPrice += firstOpen - signalPrice;
  }
  if (!positive(entryPrice)) return noFill(fillRatio, approximations);
  entryPrice = formatPricePrecision(entryPrice);

  const originalAmount = Number(inputTrade.amount ?? inputTrade.initialAmount);
  if (!positive(originalAmount)) return noFill(fillRatio, approximations);
  const initialAmount = originalAmount * fillRatio;
  const leverage = positive(inputTrade.leverage) ? Number(inputTrade.leverage) : 1;
  const trade: any = {
    ...clone(inputTrade),
    side,
    entryPrice,
    amount: initialAmount,
    initialAmount,
    leverage,
    highestPrice: entryPrice,
    lowestPrice: entryPrice,
    tpStages: Array.isArray(inputTrade.tpStages) ? clone(inputTrade.tpStages) : [],
    partialTpStepsDone: []
  };
  let currentAmount = initialAmount;
  let currentEntry = entryPrice;
  let currentStop = inputTrade.stopLoss;
  let dcaFillCount = 0;
  let partialCloseCount = 0;
  let totalMargin = initialAmount;
  let currentMargin = initialAmount;
  const costs = emptyCosts();
  const entryTime = Math.max(Number(candles[fillIndex][0]), decisionTime + latencyMs);
  const events: ReplayEvent[] = [{
    time: entryTime, type: 'ENTRY', price: entryPrice,
    amount: initialAmount, value: fillRatio, reasonCode: orderType
  }];
  trade.openTime = entryTime;
  trade.createdAt = entryTime;
  const gridOrders = Array.isArray(inputTrade.gridOrders) ? clone(inputTrade.gridOrders) : [];
  const fundingEvents = (options.fundingEvents || []).filter(event => positive(event.time) && finite(event.rate)).sort((a, b) => a.time - b.time);
  let fundingIndex = 0;
  let lastEventTime = entryTime;
  const balanceCap = positive(options.availableBalance) ? options.availableBalance! * 0.95 : Number.POSITIVE_INFINITY;

  const applyFunding = (until: number) => {
    while (fundingIndex < fundingEvents.length && fundingEvents[fundingIndex].time <= until) {
      const event = fundingEvents[fundingIndex++];
      if (event.time <= lastEventTime) continue;
      const value = signedFunding(side, currentAmount * leverage, event.rate);
      costs.fundingUsd += value;
      events.push({ time: event.time, type: 'FUNDING', value });
      lastEventTime = event.time;
    }
  };

  const closeSlice = (amount: number, price: number, time: number, reasonCode: string, partial: boolean): void => {
    if (!positive(amount) || !positive(price)) return;
    applyFunding(time);
    const result = getUnifiedTradeClosePnl(side, currentEntry, price, amount, leverage, costModel);
    const marginReleased = currentAmount > 0 ? currentMargin * Math.min(1, amount / currentAmount) : 0;
    costs.grossPnlUsd += result.grossPnlUsd;
    costs.feeUsd += result.feeUsd;
    costs.slippageUsd += result.slippageUsd;
    currentAmount = Math.max(0, currentAmount - amount);
    currentMargin = Math.max(0, currentMargin - marginReleased);
    if (partial) partialCloseCount++;
    events.push({
      time, type: partial ? 'PARTIAL_CLOSE' : 'FULL_CLOSE', price, amount,
      reasonCode, value: result.pnlUsd, marginReleased
    });
    lastEventTime = Math.max(lastEventTime, time);
  };

  let closeTime: number | null = null;
  let closePrice: number | null = null;
  const cfg = exitSettings(settings, costModel);
  for (let index = fillIndex; index < candles.length && currentAmount > 0; index++) {
    const candle = candles[index];
    const openTime = Number(candle[0]);
    const high = Number(candle[2]);
    const low = Number(candle[3]);
    const close = Number(candle[4]);
    const adverseTime = index === fillIndex ? Math.max(openTime, entryTime) : openTime;
    const favorableTime = openTime + timeframeMs / 2;
    const candleCloseTime = openTime + timeframeMs;
    const ticks = side === 'LONG'
      ? [{ price: low, time: adverseTime }, { price: high, time: favorableTime }, { price: close, time: candleCloseTime }]
      : [{ price: high, time: adverseTime }, { price: low, time: favorableTime }, { price: close, time: candleCloseTime }];
    for (const { price: tick, time } of ticks) {
      if (currentAmount <= 0 || closeTime !== null) break;
      applyFunding(time);
      trade.highestPrice = Math.max(Number(trade.highestPrice || currentEntry), tick);
      trade.lowestPrice = Math.min(Number(trade.lowestPrice || currentEntry), tick);
      trade.currentPrice = tick;
      trade.amount = currentAmount;
      trade.entryPrice = currentEntry;
      trade.stopLoss = currentStop;

      const isAdverseTick = (side === 'LONG' && tick === low) || (side === 'SHORT' && tick === high);
      if (isAdverseTick) {
        for (const order of gridOrders) {
          const price = Number(order?.price);
          const amount = Number(order?.amount);
          if (order?.executed || !positive(price) || !positive(amount)) continue;
          const crossed = side === 'LONG' ? tick <= price : tick >= price;
          if (!crossed) continue;
          if (totalMargin + amount > balanceCap) {
            events.push({ time, type: 'DCA_SKIPPED', price, amount, reasonCode: 'MARGIN_CAP' });
            order.executed = true;
            continue;
          }
          const oldNotional = currentAmount * leverage;
          const addedNotional = amount * leverage;
          currentEntry = (oldNotional + addedNotional) / ((oldNotional / currentEntry) + (addedNotional / price));
          currentAmount += amount;
          totalMargin += amount;
          currentMargin += amount;
          dcaFillCount++;
          order.executed = true;
          trade.entryPrice = currentEntry;
          trade.amount = currentAmount;
          events.push({ time, type: 'DCA', price, amount });
        }
      }

      const decision = evaluateExitPolicy(trade, {
        currentPrice: tick, bid: tick * 0.9995, ask: tick * 1.0005, currentTime: time
      }, cfg);
      if (decision.kind === 'MOVE_STOP' && positive(decision.newStopLoss)) {
        currentStop = decision.newStopLoss;
        events.push({ time, type: 'MOVE_STOP', price: tick, value: currentStop, reasonCode: decision.reasonCode });
        continue;
      }
      if (decision.kind === 'PARTIAL_CLOSE') {
        const ratio = normalizeRatio(decision.closeRatio, 0.25);
        const stage = Number.isInteger(decision.stageIndex) ? trade.tpStages[decision.stageIndex!] : undefined;
        const price = positive(stage?.targetPrice) ? stage.targetPrice : tick;
        if (stage) stage.executed = true;
        closeSlice(Math.min(currentAmount, currentAmount * ratio), price, time, decision.reasonCode, true);
        if (positive(decision.newStopLoss)) currentStop = decision.newStopLoss;
        continue;
      }
      if (decision.kind === 'FULL_CLOSE' || decision.kind === 'EMERGENCY_FULL_CLOSE') {
        const price = decision.reasonCode === 'STOP_LOSS' && positive(currentStop) ? currentStop : tick;
        closeSlice(currentAmount, price, time, decision.reasonCode, false);
        closeTime = time;
        closePrice = price;
      }
    }
  }

  if (currentAmount > 0) {
    const finalCandle = candles[candles.length - 1];
    closeTime = Number(finalCandle[0]) + timeframeMs;
    closePrice = Number(finalCandle[4]);
    closeSlice(currentAmount, closePrice, closeTime, 'TIME_HORIZON', false);
  } else if (closeTime === null && events.length > 0) {
    closeTime = events[events.length - 1].time;
    closePrice = events[events.length - 1].price ?? null;
  }
  applyFunding(closeTime ?? (Number(candles[candles.length - 1][0]) + timeframeMs));
  costs.netPnlUsd = costs.grossPnlUsd - costs.feeUsd - costs.slippageUsd + costs.fundingUsd;
  return {
    grossPnlUsd: round(costs.grossPnlUsd), feeUsd: round(costs.feeUsd),
    slippageUsd: round(costs.slippageUsd), fundingUsd: round(costs.fundingUsd),
    netPnlUsd: round(costs.netPnlUsd), status: 'CLOSED', entryTime, closeTime,
    entryPrice, closePrice, initialMarginUsd: round(initialAmount), totalMarginUsd: round(totalMargin),
    filledRatio: fillRatio, dcaFillCount, partialCloseCount,
    returnOnMarginPct: totalMargin > 0 ? round((costs.netPnlUsd / totalMargin) * 100) : null,
    events, approximations
  };
}


export interface ProductionPathBacktestReport {
  schemaVersion: 1;
  methodology: typeof PRODUCTION_PATH_BACKTEST_VERSION;
  costScope: typeof PRODUCTION_PATH_COST_SCOPE;
  generatedAt: string;
  inputFingerprint: string;
  status: 'COMPLETED' | 'INSUFFICIENT_DATA';
  evidenceClass: 'HISTORICAL_MODELLED_BACKTEST_NOT_NATURAL_FORWARD_OOS';
  executionEffects: 'ISOLATED_TEMPORARY_PAPER_STORE_NO_EXCHANGE_OR_PRODUCTION_DB_MUTATIONS';
  configurationDeviations: string[];
  approximations: string[];
  coverage: {
    inputDecisions: number;
    evaluatedDecisions: number;
    truncatedDecisions: number;
    accepted: number;
    rejected: number;
    noDecisionBundle: number;
    preArbiter: number;
    agentEligible: number;
    agentSeedMissing: number;
    complete: number;
    incompleteCandles: number;
    noPosition: number;
    noFill: number;
    completeAblation: number;
    incompleteAblation: number;
  };
  ledger: ProductionPathDecisionRecord[];
  validation: StrategyValidationReport;
  equity: {
    initialBalanceUsd: number;
    finalClosedEquityUsd: number;
    maxDrawdownUsd: number;
    maxDrawdownPct: number;
    basis: 'INITIAL_BALANCE_PLUS_CHRONOLOGICAL_MODELLED_CLOSED_NET';
  };
  agentAblation: {
    status: 'COMPUTED' | 'INSUFFICIENT_DATA' | 'PARTIAL_COVERAGE';
    candidateCount: number;
    evaluatedCandidateCount: number;
    coveragePct: number;
    causalClaim: 'NOT_ESTABLISHED_BY_HISTORICAL_COUNTERFACTUAL_ABLATION';
    policies: Record<string, {
      netPnlUsd: number | null;
      expectancyPerCandidateUsd: number | null;
      expectancyCI95: MeanConfidenceInterval | null;
      participationCount: number | null;
      deltaExpectancyVsFullUsd: number | null;
      deltaExpectancyCI95: MeanConfidenceInterval | null;
    }>;
  };
  statisticalControls: {
    calendarDayClusterCI95: {
      method: 'DETERMINISTIC_CALENDAR_DAY_CLUSTER_BOOTSTRAP_PERCENTILE';
      iterations: number;
      sampleSize: number;
      dayCount: number;
      expectancyUsdCI95: { low: number; high: number } | null;
    };
    randomBaseline: {
      method: 'SEEDED_RANDOM_MASK_AND_WITH_REPLACEMENT_WITHOUT_AGENTS_OUTCOME_POOL';
      iterations: number;
      interpretation: 'MODELLED_RANDOM_ENTRY_COMPARISON_NOT_MARKET_ALPHA_PROOF';
      policies: Record<string, {
        status: 'COMPUTED' | 'INSUFFICIENT_DATA';
        observedExpectancyUsd: number | null;
        randomExpectancyCI95: { low: number; high: number } | null;
        pTwoSided: number | null;
        bonferroniAdjustedP: number | null;
      }>;
    };
    multipleTesting: {
      method: 'BONFERRONI';
      familySize: number;
      familyWiseAlpha: number;
      perComparisonAlpha: number;
    };
  };
}

const ABLATION_POLICIES: ProductionPathAblationPolicy[] = [
  'FULL_COMMITTEE', 'WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'
];

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  return finite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}

function normalizedOptions(options: ProductionPathBacktestOptions = {}) {
  return {
    initialBalance: positive(options.initialBalance) ? options.initialBalance : 1000,
    latencyMs: clampInteger(options.latencyMs, 1000, 0, 60_000),
    defaultFillRatio: normalizeRatio(options.defaultFillRatio, 1),
    bootstrapIterations: clampInteger(options.bootstrapIterations, 1000, 10, 10_000),
    randomBaselineIterations: clampInteger(options.randomBaselineIterations, 500, 10, 10_000),
    minTrainTrades: clampInteger(options.minTrainTrades, 20, 2, 10_000),
    minTestTrades: clampInteger(options.minTestTrades, 10, 2, 10_000),
    maxDecisions: clampInteger(options.maxDecisions, 500, 1, 2000)
  };
}

const SECRET_KEY = /(api.?key|secret|passphrase|password|credential|authorization|private.?key|access.?token)/i;

function sanitizeForFingerprint(value: any, seen = new WeakSet<object>()): any {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (Array.isArray(value)) return value.map(item => sanitizeForFingerprint(item, seen) ?? null);
  if (typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    const output: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      if (SECRET_KEY.test(key) || ['exchangeApiConfig', 'ccxtClient', 'headers'].includes(key)) continue;
      const sanitized = sanitizeForFingerprint(value[key], seen);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    seen.delete(value);
    return output;
  }
  return String(value);
}

function fingerprintInput(value: any): string {
  return crypto.createHash('sha256').update(JSON.stringify(sanitizeForFingerprint(value))).digest('hex');
}

function seededRandom(seedKey: string): () => number {
  const digest = crypto.createHash('sha256').update(seedKey).digest();
  let state = digest.readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], probability: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

function policyNet(outcome: ProductionPathPolicyOutcome | undefined): number | null {
  return outcome && finite(outcome.netPnlUsd) ? outcome.netPnlUsd : null;
}

function policyHasPosition(outcome: ProductionPathPolicyOutcome | undefined): boolean {
  return outcome?.status === 'CLOSED' && outcome.entryTime !== null;
}

function candleCoverage(decision: ProductionPathBacktestDecision): ReturnType<typeof validateBacktestCandles> {
  return validateBacktestCandles(decision.candles, decision.decisionTime);
}

function eventCashAndMargin(position: HistoricalPosition, asOf: number): { cash: number; reservedMargin: number } {
  const outcome = position.outcome;
  if (!outcome || outcome.status !== 'CLOSED') {
    const margin = positive(position.trade?.initialAmount)
      ? position.trade.initialAmount
      : (positive(position.trade?.amount) ? position.trade.amount : 0);
    return { cash: 0, reservedMargin: margin };
  }
  let cash = 0;
  let reservedMargin = 0;
  for (const event of outcome.events) {
    if (event.time > asOf) continue;
    if (event.type === 'ENTRY' || event.type === 'DCA') reservedMargin += Number(event.amount) || 0;
    if (event.type === 'PARTIAL_CLOSE' || event.type === 'FULL_CLOSE') {
      reservedMargin = Math.max(0, reservedMargin - (Number(event.marginReleased) || 0));
      cash += Number(event.value) || 0;
    }
    if (event.type === 'FUNDING') cash += Number(event.value) || 0;
  }
  return { cash, reservedMargin };
}

function balanceAsOf(initialBalance: number, positions: HistoricalPosition[], asOf: number): number {
  let balance = initialBalance;
  for (const position of positions) {
    const { cash, reservedMargin } = eventCashAndMargin(position, asOf);
    balance += cash - reservedMargin;
  }
  return Number(balance.toFixed(8));
}

function tradesAsOf(positions: HistoricalPosition[], asOf: number, deterministicIds = false): any[] {
  const output: any[] = [];
  for (const position of positions) {
    const outcome = position.outcome;
    if (!outcome || outcome.status !== 'CLOSED' || outcome.closeTime === null || outcome.closeTime > asOf) {
      output.push({
        ...clone(position.trade),
        ...(deterministicIds ? { id: position.replayId } : {}),
        status: 'OPEN', closeTime: undefined, pnl: undefined
      });
      continue;
    }
    output.push({
      ...clone(position.trade),
      ...(deterministicIds ? { id: position.replayId } : {}),
      status: 'CLOSED',
      closeTime: outcome.closeTime,
      closedAt: outcome.closeTime,
      closePrice: outcome.closePrice,
      pnl: outcome.netPnlUsd,
      pnlUsd: outcome.netPnlUsd,
      pnlPercent: outcome.returnOnMarginPct ?? 0,
      grossPnlUsd: outcome.grossPnlUsd,
      feeUsd: outcome.feeUsd,
      slippageUsd: outcome.slippageUsd,
      fundingUsd: outcome.fundingUsd,
      initialAmount: outcome.totalMarginUsd,
      totalMarginUsd: outcome.totalMarginUsd,
      dataOrigin: 'PAPER',
      isReal: false,
      configVersion: PRODUCTION_PATH_BACKTEST_VERSION,
      costModelVersion: positive(position.trade?.costModelVersion)
        ? position.trade.costModelVersion
        : getCostModel(position.trade?.settings || {}).version,
      exitLogicVersion: EXIT_LOGIC_VERSION
    });
  }
  return output;
}


function capturedSourceTrade(captured: CapturedEntry | undefined, executedTrade: any): any | null {
  if (executedTrade) return clone(executedTrade);
  if (!captured?.params) return null;
  const params = captured.params;
  return {
    ...clone(params.tradeIntent || {}),
    id: params.tradeIntent?.proposedTradeId || params.customCorrelationContext?.proposedTradeId,
    symbol: params.symbol,
    side: params.tradeIntent?.side || params.currentSig?.side,
    entryPrice: params.marketInput?.price,
    signalPrice: params.currentSig?.price,
    amount: params.calculatedAmount,
    initialAmount: params.calculatedAmount,
    leverage: params.leverage,
    stopLoss: params.stopLoss,
    takeProfit: params.takeProfit,
    tpStages: clone(params.tpStages || []),
    gridOrders: clone(params.gridOrders || []),
    isReal: false,
    dataOrigin: 'PAPER',
    exitLogicVersion: params.exitLogicVersion || EXIT_LOGIC_VERSION
  };
}

function buildAblation(
  bundle: any,
  captured: CapturedEntry | undefined,
  decision: ProductionPathBacktestDecision,
  settings: any,
  availableBalance: number,
  options: ReturnType<typeof normalizedOptions>,
  observedOutcome: ProductionPathReplayResult | null
): Record<ProductionPathAblationPolicy, ProductionPathPolicyOutcome> | undefined {
  const seed = bundle?.forwardEvaluationSeed;
  if (bundle?.agentEvaluationEligible !== true || !isValidForwardEvaluationSeed(seed)) return undefined;
  const sourceTrade = capturedSourceTrade(captured, observedOutcome ? captured?.result?.trade : null);
  if (!sourceTrade) return undefined;

  const replayVariant = (): ProductionPathReplayResult => replayProductionTrade(
    sourceTrade,
    decision.candles,
    settings,
    {
      decisionTime: decision.decisionTime,
      execution: decision.execution,
      defaultLatencyMs: options.latencyMs,
      defaultFillRatio: options.defaultFillRatio,
      fundingEvents: decision.fundingEvents,
      availableBalance
    }
  );

  const executed = captured?.result?.executed === true && Boolean(captured?.result?.trade);
  let full: ProductionPathPolicyOutcome;
  if (executed && observedOutcome) {
    full = observedOutcome;
  } else if (bundle?.verdict === 'APPROVE') {
    full = {
      status: 'NO_POSITION_IN_PRODUCTION_PATH', netPnlUsd: 0,
      reasonCode: captured?.result?.reason || bundle?.executionResult?.reasonCode || 'EXECUTION_DID_NOT_OPEN_POSITION'
    };
  } else {
    full = {
      status: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0,
      reasonCode: bundle?.rejectionReasonCode || bundle?.reason || 'FULL_COMMITTEE_REJECTED'
    };
  }

  const output: Record<ProductionPathAblationPolicy, ProductionPathPolicyOutcome> = {
    FULL_COMMITTEE: full,
    WITHOUT_HUNTER: { status: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0 },
    WITHOUT_BEAR: { status: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0 },
    WITHOUT_AGENTS: { status: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0 }
  };
  for (const policy of ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'] as const) {
    if (resolveForwardVariantApproval(seed, bundle, policy)) {
      output[policy] = replayVariant();
    } else {
      output[policy] = {
        status: 'NO_TRADE_BY_VARIANT', netPnlUsd: 0,
        reasonCode: `${policy}_REJECTED_OR_NON_AGENT_GATE_BLOCKED`
      };
    }
  }
  return output;
}

function emptyPolicyMetric() {
  return {
    netPnlUsd: null as number | null,
    expectancyPerCandidateUsd: null as number | null,
    expectancyCI95: null as MeanConfidenceInterval | null,
    participationCount: null as number | null,
    deltaExpectancyVsFullUsd: null as number | null,
    deltaExpectancyCI95: null as MeanConfidenceInterval | null
  };
}

function buildAgentAblation(records: ProductionPathDecisionRecord[], bootstrapIterations: number) {
  const eligible = records.filter(record => record.agentEvaluationEligible);
  const complete = eligible.filter(record => {
    const ablation = record.ablation;
    return ablation && ABLATION_POLICIES.every(policy => policyNet(ablation[policy]) !== null);
  });
  const policies: Record<string, ReturnType<typeof emptyPolicyMetric>> = {};
  for (const policy of ABLATION_POLICIES) policies[policy] = emptyPolicyMetric();
  if (complete.length > 0) {
    const fullValues = complete.map(record => policyNet(record.ablation!.FULL_COMMITTEE)!);
    const fullMean = fullValues.reduce((sum, value) => sum + value, 0) / fullValues.length;
    for (const policy of ABLATION_POLICIES) {
      const values = complete.map(record => policyNet(record.ablation![policy])!);
      const differences = values.map((value, index) => value - fullValues[index]);
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      policies[policy] = {
        netPnlUsd: round(values.reduce((sum, value) => sum + value, 0)),
        expectancyPerCandidateUsd: round(mean),
        expectancyCI95: bootstrapMeanCI95(values, `${PRODUCTION_PATH_BACKTEST_VERSION}:${policy}`, bootstrapIterations),
        participationCount: complete.filter(record => policyHasPosition(record.ablation![policy])).length,
        deltaExpectancyVsFullUsd: policy === 'FULL_COMMITTEE' ? 0 : round(mean - fullMean),
        deltaExpectancyCI95: policy === 'FULL_COMMITTEE'
          ? null
          : bootstrapMeanCI95(differences, `${PRODUCTION_PATH_BACKTEST_VERSION}:${policy}:delta`, bootstrapIterations)
      };
    }
  }
  const coveragePct = eligible.length > 0 ? round((complete.length / eligible.length) * 100) : 0;
  return {
    status: (eligible.length === 0
      ? 'INSUFFICIENT_DATA'
      : complete.length === eligible.length ? 'COMPUTED' : 'PARTIAL_COVERAGE') as 'COMPUTED' | 'INSUFFICIENT_DATA' | 'PARTIAL_COVERAGE',
    candidateCount: eligible.length,
    evaluatedCandidateCount: complete.length,
    coveragePct,
    causalClaim: 'NOT_ESTABLISHED_BY_HISTORICAL_COUNTERFACTUAL_ABLATION' as const,
    policies
  };
}

function calendarDayClusterCI95(
  trades: any[],
  iterations: number,
  fingerprint: string
): { low: number; high: number } | null {
  const eligible = trades
    .filter(trade => trade.status === 'CLOSED' && finite(trade.pnl) && positive(trade.closeTime))
    .sort((a, b) => a.closeTime - b.closeTime || String(a.id).localeCompare(String(b.id)));
  const days = new Map<string, number[]>();
  for (const trade of eligible) {
    const day = new Date(trade.closeTime).toISOString().slice(0, 10);
    const bucket = days.get(day) || [];
    bucket.push(trade.pnl);
    days.set(day, bucket);
  }
  const clusters = [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, values]) => values);
  if (clusters.length < 2) return null;
  const rng = seededRandom(`${fingerprint}:calendar-day-cluster`);
  const means: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const sample: number[] = [];
    for (let index = 0; index < clusters.length; index++) {
      sample.push(...clusters[Math.floor(rng() * clusters.length)]);
    }
    means.push(sample.reduce((sum, value) => sum + value, 0) / sample.length);
  }
  means.sort((a, b) => a - b);
  return { low: round(percentile(means, 0.025)), high: round(percentile(means, 0.975)) };
}

function buildRandomBaseline(
  records: ProductionPathDecisionRecord[],
  iterations: number,
  fingerprint: string
) {
  const complete = records.filter(record => record.agentEvaluationEligible && record.ablation
    && ABLATION_POLICIES.every(policy => policyNet(record.ablation![policy]) !== null));
  const policies: Record<string, {
    status: 'COMPUTED' | 'INSUFFICIENT_DATA';
    observedExpectancyUsd: number | null;
    randomExpectancyCI95: { low: number; high: number } | null;
    pTwoSided: number | null;
    bonferroniAdjustedP: number | null;
  }> = {};
  const pool = complete
    .map(record => record.ablation!.WITHOUT_AGENTS)
    .filter(policyHasPosition)
    .map(outcome => policyNet(outcome)!)
    .filter(finite);
  for (const policy of ABLATION_POLICIES) {
    if (complete.length < 2 || pool.length === 0) {
      policies[policy] = {
        status: 'INSUFFICIENT_DATA', observedExpectancyUsd: null,
        randomExpectancyCI95: null, pTwoSided: null, bonferroniAdjustedP: null
      };
      continue;
    }
    const outcomes = complete.map(record => record.ablation![policy]);
    const observedValues = outcomes.map(outcome => policyNet(outcome)!);
    const observed = observedValues.reduce((sum, value) => sum + value, 0) / observedValues.length;
    const participation = outcomes.filter(policyHasPosition).length / outcomes.length;
    const rng = seededRandom(`${fingerprint}:random-baseline:${policy}`);
    const simulatedMeans: number[] = [];
    for (let iteration = 0; iteration < iterations; iteration++) {
      let total = 0;
      for (let index = 0; index < complete.length; index++) {
        total += rng() < participation ? pool[Math.floor(rng() * pool.length)] : 0;
      }
      simulatedMeans.push(total / complete.length);
    }
    const extreme = simulatedMeans.filter(value => Math.abs(value) >= Math.abs(observed)).length;
    const pTwoSided = (extreme + 1) / (simulatedMeans.length + 1);
    simulatedMeans.sort((a, b) => a - b);
    policies[policy] = {
      status: 'COMPUTED',
      observedExpectancyUsd: round(observed),
      randomExpectancyCI95: {
        low: round(percentile(simulatedMeans, 0.025)),
        high: round(percentile(simulatedMeans, 0.975))
      },
      pTwoSided: round(pTwoSided),
      bonferroniAdjustedP: round(Math.min(1, pTwoSided * ABLATION_POLICIES.length))
    };
  }
  return policies;
}

function equityMetrics(trades: any[], initialBalance: number) {
  let equity = initialBalance;
  let peak = initialBalance;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  const ordered = trades.filter(trade => trade.status === 'CLOSED' && finite(trade.pnl) && positive(trade.closeTime))
    .sort((a, b) => a.closeTime - b.closeTime || String(a.id).localeCompare(String(b.id)));
  for (const trade of ordered) {
    equity += trade.pnl;
    peak = Math.max(peak, equity);
    const drawdown = Math.max(0, peak - equity);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, drawdown);
    if (peak > 0) maxDrawdownPct = Math.max(maxDrawdownPct, (drawdown / peak) * 100);
  }
  return {
    initialBalanceUsd: round(initialBalance),
    finalClosedEquityUsd: round(equity),
    maxDrawdownUsd: round(maxDrawdownUsd),
    maxDrawdownPct: round(maxDrawdownPct),
    basis: 'INITIAL_BALANCE_PLUS_CHRONOLOGICAL_MODELLED_CLOSED_NET' as const
  };
}


/**
 * Runs the real scanner-to-virtual-entry production path against immutable
 * historical inputs. Only the supplied isolated AtomicStateStore is writable.
 */
export async function runProductionPathBacktest(
  input: ProductionPathBacktestInput
): Promise<ProductionPathBacktestReport> {
  if (!input || !Array.isArray(input.decisions)) throw new Error('DECISIONS_ARRAY_REQUIRED');
  const options = normalizedOptions(input.options);
  const originalSettings = clone(input.settings || {});
  const configurationDeviations: string[] = [];
  const settings: any = {
    ...originalSettings,
    isAutopilotEnabled: true,
    tradingMode: 'virtual',
    tradingExecutionMode: 'auto',
    tradingMarketMode: originalSettings.tradingMarketMode === 'SPOT' ? 'SPOT' : 'FUTURES',
    exchangeApiConfig: { isEnabled: false },
    isOteEntryEnabled: false,
    entryPauseAfterStartSec: 0,
    virtualBalance: options.initialBalance
  };
  if (originalSettings.tradingMode !== 'virtual') {
    configurationDeviations.push('TRADING_MODE_FORCED_VIRTUAL_REAL_PATH_NEVER_CALLED');
  }
  if (originalSettings.isAutopilotEnabled !== true) {
    configurationDeviations.push('AUTOPILOT_ENABLED_FOR_REPLAY');
  }
  if (originalSettings.isOteEntryEnabled === true) {
    configurationDeviations.push('OTE_PENDING_QUEUE_NOT_REPLAYED_EFFECTIVE_SETTING_FORCED_FALSE');
  }
  configurationDeviations.push('PROCESS_STARTUP_AND_RUNTIME_PAUSE_STATE_DISABLED_FOR_HISTORICAL_REPLAY');
  configurationDeviations.push('EXCHANGE_CREDENTIALS_REMOVED_AND_NETWORK_CLIENTS_BLOCKED');

  const orderedDecisions = input.decisions
    .map((decision, index) => ({ decision, index }))
    .sort((a, b) => a.decision.decisionTime - b.decision.decisionTime || a.index - b.index);
  for (const { decision } of orderedDecisions) {
    if (!positive(decision.decisionTime)) throw new Error('POSITIVE_DECISION_TIME_REQUIRED');
  }
  const selected = orderedDecisions.slice(0, options.maxDecisions);
  const fingerprint = fingerprintInput({
    methodology: PRODUCTION_PATH_BACKTEST_VERSION,
    costScope: PRODUCTION_PATH_COST_SCOPE,
    settings,
    decisions: input.decisions,
    knowledgeBase: input.knowledgeBase || [],
    options
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'production-path-backtest-'));
  const store = new AtomicStateStore(path.join(tempDir, 'database.json'), {
    maxBackups: 1,
    indent: 0,
    allowSharedBackups: false
  });
  const records: ProductionPathDecisionRecord[] = [];
  const positions: HistoricalPosition[] = [];
  const coverage = {
    inputDecisions: input.decisions.length,
    evaluatedDecisions: selected.length,
    truncatedDecisions: input.decisions.length - selected.length,
    accepted: 0,
    rejected: 0,
    noDecisionBundle: 0,
    preArbiter: 0,
    agentEligible: 0,
    agentSeedMissing: 0,
    complete: 0,
    incompleteCandles: 0,
    noPosition: 0,
    noFill: 0,
    completeAblation: 0,
    incompleteAblation: 0
  };

  try {
    store.writeDirect({
      trades: [],
      history: [],
      paperLedger: [],
      paperIntentLog: [],
      decisionBundles: [],
      settings: { main: clone(settings) },
      virtualBalance: options.initialBalance
    });

    for (let selectedIndex = 0; selectedIndex < selected.length; selectedIndex++) {
      const { decision, index: originalIndex } = selected[selectedIndex];
      const decisionId = typeof decision.id === 'string' && decision.id.trim()
        ? decision.id.trim().slice(0, 120)
        : `decision-${originalIndex + 1}`;
      const asOfTrades = tradesAsOf(positions, decision.decisionTime);
      let runtimeBalance = balanceAsOf(options.initialBalance, positions, decision.decisionTime);
      const decisionSettings = {
        ...clone(settings),
        virtualBalance: runtimeBalance
      };
      const previousState = store.loadState<any>({});
      store.writeDirect({
        ...previousState,
        trades: clone(asOfTrades),
        virtualBalance: runtimeBalance,
        settings: { ...(previousState.settings || {}), main: clone(decisionSettings) }
      });

      const signal: any = {
        ...clone(decision.signal || {}),
        exchange: 'weex'
      };
      const symbol = String(signal.rawSymbol || signal.symbol || 'UNKNOWN');
      const normalized = normalizeSymbol(symbol);
      const market = decision.market || {};
      const singleOhlcv = market.trueOhlcv ? clone(market.trueOhlcv) : {};
      const trueOhlcv = { [normalized]: singleOhlcv, [symbol]: singleOhlcv };
      const ticker = market.ticker ? clone(market.ticker) : null;
      const tickers = ticker ? { weex: { [symbol]: ticker, [normalized]: ticker } } : { weex: {} };
      const adx: Record<string, number> = {};
      const atr: Record<string, number> = {};
      if (finite(market.adx)) adx[normalized] = market.adx;
      if (finite(market.atr)) {
        atr[normalized] = market.atr;
        atr[symbol.replace(/[\/:]/g, '')] = market.atr;
      }
      const rawOrderBook = market.orderBook?.imbalance && typeof market.orderBook.imbalance === 'object'
        ? market.orderBook.imbalance
        : market.orderBook;
      const orderBookImbalance = rawOrderBook && !Array.isArray(rawOrderBook) && typeof rawOrderBook === 'object'
        ? { [normalized]: clone(rawOrderBook) }
        : {};
      const orderBookHistory = Array.isArray(market.orderBook) ? { [normalized]: clone(market.orderBook) } : {};
      let captured: CapturedEntry | undefined;
      const forbiddenRealCall = async (): Promise<never> => {
        throw new Error('REAL_OR_NETWORK_CALL_FORBIDDEN_IN_PRODUCTION_PATH_BACKTEST');
      };

      const deps: AutoPilotEngineDependencies = {
        getGlobalSettings: () => decisionSettings,
        getCacheSignals: () => ({
          data: [signal],
          lastUpdated: decision.decisionTime,
          marketRegime: market.marketRegime || 'NEUTRAL',
          marketHealth: 100,
          btcTrend24h: finite(market.btcTrend24h) ? market.btcTrend24h : 0
        }),
        getVirtualTrades: () => clone(asOfTrades),
        pushVirtualTrade: () => {},
        getVirtualBalance: () => runtimeBalance,
        setVirtualBalance: value => { runtimeBalance = value; },
        getStartOfDayBalance: () => options.initialBalance,
        getGlobalCcxtTickers: () => tickers,
        getGlobalTrueOhlcv: () => trueOhlcv,
        getGlobalAdx: () => adx,
        getGlobalAtr: () => atr,
        getGlobalOrderBookHistory: () => orderBookHistory,
        getOrderBookImbalance: () => orderBookImbalance,
        getGlobalMarketPulse: () => clone(market.marketPulse || { sentiment: 'NEUTRAL', bias: 0 }),
        getProlivPeaks: () => [],
        getAutopilotFailedSymbols: () => new Set<string>(),
        getSymbolsUndergoingRealOpen: () => new Set<string>(),
        isCircuitBreakerActive: () => false,
        committeeVetoShadowStats: { totalRealEntriesChecked: 0, wouldHaveBlockedCount: 0 },
        acquireExecutionLock: () => true,
        isWeexApiSupported: () => true,
        getCcxtClient: () => { throw new Error('NETWORK_CLIENT_FORBIDDEN_IN_PRODUCTION_PATH_BACKTEST'); },
        fetchCachedRealBalance: forbiddenRealCall,
        executeRealOpenOnExchange: forbiddenRealCall,
        setRealTradeSlTpOnExchange: forbiddenRealCall,
        saveTradeDB: async () => {},
        saveBalanceDB: async () => {},
        saveSettings: async () => {},
        sendTelegramMessage: () => {},
        getAtomicStoreRevision: () => store.getRevision(),
        decisionStore: store,
        now: () => decision.decisionTime,
        historicalReplay: true,
        recordRuntimeMetrics: false,
        incFunnel: () => {},
        executeMainVirtualAutoEntry: async (params, entryOptions) => {
          const result = await executeMainVirtualAutoEntry(params, {
            ...entryOptions,
            store,
            now: () => decision.decisionTime,
            forwardEvaluationSettings: decisionSettings
          });
          captured = { params, result };
          return result;
        },
        executeMainRealAutoEntry: forbiddenRealCall,
        getLossStreakSizeDampening: trades => getLossStreakSizeDampening(trades),
        getWallAdjustedTp: (_symbol, _isSell, _entry, target) => target,
        getAiKnowledgeBase: () => clone(input.knowledgeBase || []),
        getApiHealth: () => ({ weex: { lastSuccessfulSyncAt: decision.decisionTime } }),
        getTickerTimestamp: () => decision.decisionTime,
        getBtcOhlcvTimestamp: () => decision.decisionTime,
        getAiGatewayHealth: () => ({
          cooldownActive: false,
          serverKeyConfigured: false,
          dailyBudget: { enabled: false, usedTotal: 0, limit: 0 }
        })
      };

      const beforeCorrelations = new Set(
        (store.loadState<any>({}).decisionBundles || []).map((bundle: any) => bundle.correlationId)
      );
      await runAutopilotAndVirtualTradeEntry(deps);
      const afterState = store.loadState<any>({});
      const newBundles = (afterState.decisionBundles || [])
        .filter((bundle: any) => !beforeCorrelations.has(bundle.correlationId));
      const capturedCorrelation = captured?.result?.decisionBundle?.correlationId;
      const bundle = newBundles.find((item: any) => item.correlationId === capturedCorrelation)
        || newBundles[newBundles.length - 1]
        || captured?.result?.decisionBundle;
      const executed = captured?.result?.executed === true && Boolean(captured?.result?.trade);
      const agentEvaluationEligible = bundle?.agentEvaluationEligible === true;
      const seedValid = isValidForwardEvaluationSeed(bundle?.forwardEvaluationSeed);
      const candles = candleCoverage(decision);
      const record: ProductionPathDecisionRecord = {
        id: decisionId,
        decisionTime: decision.decisionTime,
        symbol,
        side: bundle?.committeeSide || bundle?.strategySide || bundle?.scannerSide || signal.side || signal.signal || 'UNKNOWN',
        decisionStage: bundle?.decisionStage || 'PRE_AGENT',
        rejectionReasonCode: bundle?.rejectionReasonCode
          || bundle?.executionResult?.reasonCode
          || (!executed ? captured?.result?.reason || bundle?.reason : undefined)
          || (!bundle ? 'NO_NEW_BUNDLE_AFTER_GLOBAL_GATE_OR_DEDUP' : undefined),
        correlationId: bundle?.correlationId,
        agentEvaluationEligible,
        executed,
        coverage: 'NO_POSITION',
        outcome: null
      };

      if (executed) coverage.accepted++;
      else coverage.rejected++;
      if (!bundle) coverage.noDecisionBundle++;
      if (record.decisionStage !== 'AGENTS_AND_ARBITER') coverage.preArbiter++;
      if (agentEvaluationEligible) {
        coverage.agentEligible++;
        if (!seedValid) coverage.agentSeedMissing++;
      }

      const availableForReplay = balanceAsOf(options.initialBalance, positions, decision.decisionTime);
      if (executed) {
        const executedTrade = {
          ...clone(captured!.result.trade),
          isReal: false,
          dataOrigin: 'PAPER',
          configVersion: PRODUCTION_PATH_BACKTEST_VERSION,
          costModelVersion: getCostModel(decisionSettings).version,
          exitLogicVersion: EXIT_LOGIC_VERSION
        };
        captured!.result.trade = executedTrade;
        if (!candles.complete) {
          record.coverage = 'INCOMPLETE_CANDLES';
          coverage.incompleteCandles++;
          positions.push({ replayId: decisionId, trade: executedTrade, outcome: null });
        } else {
          const outcome = replayProductionTrade(executedTrade, decision.candles, decisionSettings, {
            decisionTime: decision.decisionTime,
            execution: decision.execution,
            defaultLatencyMs: options.latencyMs,
            defaultFillRatio: options.defaultFillRatio,
            fundingEvents: decision.fundingEvents,
            availableBalance: availableForReplay
          });
          record.outcome = outcome;
          if (outcome.status === 'NO_FILL') {
            record.coverage = 'NO_POSITION';
            coverage.noPosition++;
            coverage.noFill++;
          } else {
            record.coverage = 'COMPLETE';
            coverage.complete++;
            positions.push({ replayId: decisionId, trade: executedTrade, outcome });
          }
        }
      } else if (agentEvaluationEligible && seedValid && !candles.complete) {
        record.coverage = 'INCOMPLETE_CANDLES';
        coverage.incompleteCandles++;
      } else {
        coverage.noPosition++;
      }

      if (agentEvaluationEligible && seedValid && candles.complete) {
        record.ablation = buildAblation(
          bundle,
          captured,
          decision,
          decisionSettings,
          availableForReplay,
          options,
          record.outcome
        );
      }
      if (record.agentEvaluationEligible) {
        const completeAblation = record.ablation
          && ABLATION_POLICIES.every(policy => policyNet(record.ablation![policy]) !== null);
        if (completeAblation) coverage.completeAblation++;
        else coverage.incompleteAblation++;
      }
      records.push(record);
    }

    const validationTrades = tradesAsOf(positions, Number.MAX_SAFE_INTEGER, true);
    const lastDecisionTime = selected.length > 0 ? selected[selected.length - 1].decision.decisionTime : 0;
    const validation = buildStrategyValidationReport(validationTrades, {
      nowTs: lastDecisionTime,
      minTrainTrades: options.minTrainTrades,
      minTestTrades: options.minTestTrades,
      bootstrapIterations: options.bootstrapIterations
    });
    const dayCount = new Set(
      validationTrades.filter(trade => trade.status === 'CLOSED' && positive(trade.closeTime))
        .map(trade => new Date(trade.closeTime).toISOString().slice(0, 10))
    ).size;
    const approximations = [
      'Historical decisions use as-of trades and balance; future close time, DCA, funding and NET never affect earlier gates',
      'OTE pending callbacks are not replayed; when requested, OTE is explicitly disabled and immediate entry is used',
      'Wall-adjusted TP uses the unchanged structural target because historical order-book wall state is not supplied',
      'All accepted and counterfactual outcomes are modelled; this run is not natural forward/OOS evidence',
      'No exchange liquidation, ADL, maintenance-margin tier, network call or real order is executed'
    ];

    return {
      schemaVersion: 1,
      methodology: PRODUCTION_PATH_BACKTEST_VERSION,
      costScope: PRODUCTION_PATH_COST_SCOPE,
      generatedAt: new Date(lastDecisionTime).toISOString(),
      inputFingerprint: fingerprint,
      status: selected.length > 0 ? 'COMPLETED' : 'INSUFFICIENT_DATA',
      evidenceClass: 'HISTORICAL_MODELLED_BACKTEST_NOT_NATURAL_FORWARD_OOS',
      executionEffects: 'ISOLATED_TEMPORARY_PAPER_STORE_NO_EXCHANGE_OR_PRODUCTION_DB_MUTATIONS',
      configurationDeviations,
      approximations,
      coverage,
      ledger: records,
      validation,
      equity: equityMetrics(validationTrades, options.initialBalance),
      agentAblation: buildAgentAblation(records, options.bootstrapIterations),
      statisticalControls: {
        calendarDayClusterCI95: {
          method: 'DETERMINISTIC_CALENDAR_DAY_CLUSTER_BOOTSTRAP_PERCENTILE',
          iterations: options.bootstrapIterations,
          sampleSize: validationTrades.filter(trade => trade.status === 'CLOSED').length,
          dayCount,
          expectancyUsdCI95: calendarDayClusterCI95(validationTrades, options.bootstrapIterations, fingerprint)
        },
        randomBaseline: {
          method: 'SEEDED_RANDOM_MASK_AND_WITH_REPLACEMENT_WITHOUT_AGENTS_OUTCOME_POOL',
          iterations: options.randomBaselineIterations,
          interpretation: 'MODELLED_RANDOM_ENTRY_COMPARISON_NOT_MARKET_ALPHA_PROOF',
          policies: buildRandomBaseline(records, options.randomBaselineIterations, fingerprint)
        },
        multipleTesting: {
          method: 'BONFERRONI',
          familySize: ABLATION_POLICIES.length,
          familyWiseAlpha: 0.05,
          perComparisonAlpha: 0.05 / ABLATION_POLICIES.length
        }
      }
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
