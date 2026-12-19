import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { isMainThread } from 'worker_threads';
import { AtomicStateStore, dbAtomicStore, resolveRuntimePaths } from '../atomicDbSaver.ts';
import { getConfigVersion } from './buildInfo.ts';
import { getCostModel, type CostModel } from './costModel.ts';
import { buildExitPolicyConfig } from './exitPolicyConfig.ts';
import {
  evaluateExitPolicy,
  EXIT_LOGIC_VERSION,
  type ExitPolicySettings,
  type ExitTradeSnapshot
} from './exitPolicy.ts';
import { getUnifiedTradeClosePnl } from '../quant.ts';
import { fetchGapCandles, type GapCandleResult } from './gapCandleFetcher.ts';
import { inferTimeframeMs, toWeexUnifiedSymbol } from './signalOutcomeLabeler.ts';
import { normalizeSymbol } from '../quant.ts';
import { replayProductionTrade } from './productionTradeReplay.ts';

export const AGENT_FORWARD_EVALUATOR_VERSION = 'WEEX_CLOSED_OHLCV_FORWARD_V2';
export const AGENT_FORWARD_EVALUATOR_VERSION_LEGACY = 'WEEX_CLOSED_OHLCV_FORWARD_V1';
export const AGENT_FORWARD_EVALUATION_INTERVAL_MS = 5 * 60 * 1000;
export const AGENT_FORWARD_EVALUATION_MAX_BATCH = 4;
export const AGENT_FORWARD_EVALUATION_MAX_ATTEMPTS = 3;
export const AGENT_FORWARD_EVALUATION_MAX_RECORDS = 5000;

export type ForwardAblationPolicy = 'WITHOUT_HUNTER' | 'WITHOUT_BEAR' | 'WITHOUT_AGENTS';
export type ForwardEvaluationStatus = 'PENDING' | 'COMPLETE' | 'FAILED' | 'UNSUPPORTED' | 'CONFLICT';

export interface AgentForwardEvaluationSeed {
  schemaVersion: 1;
  seedFingerprint: string;
  decisionTime: number;
  symbol: string;
  market: 'PAPER' | 'REAL';
  marketType: 'SPOT' | 'FUTURES';
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  amount: number;
  leverage: number;
  stopLoss?: number;
  takeProfit?: number;
  tpStages?: any[];
  gridOrders?: any[];
  hasDca: boolean;
  nonAgentGateApproved: boolean;
  configVersion: string;
  costModelVersion: number;
  exitLogicVersion: number;
  evaluationHorizonHours: number;
  costModel: CostModel;
  exitSettings: ExitPolicySettings;
}

export interface ForwardPolicyOutcome {
  policy: ForwardAblationPolicy;
  kind: 'NO_TRADE_BY_VARIANT' | 'SIMULATED_CLOSED_OHLCV';
  netPnlUsd: number;
  reasonCode: string;
  entryPrice?: number;
  weightedEntryPrice?: number;
  closePrice?: number;
  closeTime?: number;
  grossPnlUsd?: number;
  feeUsd?: number;
  slippageUsd?: number;
  eventCount?: number;
}

export interface AgentAblationOutcomeContainer {
  schemaVersion: 1;
  methodology: 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS';
  evaluatorVersion: typeof AGENT_FORWARD_EVALUATOR_VERSION | typeof AGENT_FORWARD_EVALUATOR_VERSION_LEGACY;
  correlationId: string;
  seedFingerprint: string;
  configVersion: string;
  costModelVersion: number;
  exitLogicVersion: number;
  evaluatedAt: number;
  timeframe: string;
  costScope: 'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED' | 'MODELLED_FEES_SLIPPAGE_AND_DCA_FUNDING_NOT_MODELLED';
  executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS';
  outcomes: Record<ForwardAblationPolicy, number>;
  details: Record<ForwardAblationPolicy, ForwardPolicyOutcome>;
  approximations: string[];
}

export interface AgentForwardEvaluationRecord {
  schemaVersion: 1;
  correlationId: string;
  seed: AgentForwardEvaluationSeed;
  decisionSnapshot: Record<string, any>;
  status: ForwardEvaluationStatus;
  attempts: number;
  lastErrorCode?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  agentAblationOutcomes?: AgentAblationOutcomeContainer;
}

interface ForwardEvaluationJournalState {
  schemaVersion: 1;
  records: AgentForwardEvaluationRecord[];
  stateRevision?: number;
  updatedAt?: number;
}

export interface BuildForwardEvaluationSeedParams {
  correlationId: string;
  decisionTime: number;
  symbol: string;
  isReal: boolean;
  marketType?: string;
  side: string;
  entryPrice: number;
  amount: number;
  leverage: number;
  stopLoss?: number;
  takeProfit?: number;
  tpStages?: any[];
  gridOrders?: any[];
  nonAgentGateApproved: boolean;
  exitLogicVersion?: number;
}

export interface ForwardEvaluationRunResult {
  ingested: number;
  evaluated: number;
  completed: number;
  failed: number;
  retried: number;
  mirrored: number;
  skippedUnsupported: number;
}

export interface AgentForwardEvaluationServiceOptions {
  journalStore: AtomicStateStore;
  tradingStore?: AtomicStateStore;
  getExchange: () => any;
  fetchCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
  maxBatch?: number;
}

const APPROXIMATIONS = [
  'Используются только закрытые WEEX OHLCV свечи строго после решения',
  'Внутри свечи применяется консервативная последовательность: adverse extreme, favorable extreme, close',
  'Если SL и TP находятся внутри одной свечи, adverse extreme обрабатывается первым',
  'Grid DCA моделируется через общий production replay с взвешенной ценой входа; funding не моделируется',
  'Counterfactual NET является модельной forward-оценкой, а не фактическим исполнением'
];

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function fingerprintSeed(seed: Omit<AgentForwardEvaluationSeed, 'seedFingerprint'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(seed)).digest('hex');
}

function sanitizeTpStages(stages: any[] | undefined): any[] {
  return (Array.isArray(stages) ? stages : []).map(stage => ({
    ...(finitePositive(stage?.targetPrice) ? { targetPrice: stage.targetPrice } : {}),
    ...(typeof stage?.targetPnlPct === 'number' && Number.isFinite(stage.targetPnlPct)
      ? { targetPnlPct: stage.targetPnlPct }
      : {}),
    closeRatio: typeof stage?.closeRatio === 'number' && Number.isFinite(stage.closeRatio)
      ? stage.closeRatio
      : 0.5,
    ...(stage?.executed === true ? { executed: true } : {})
  }));
}

function sanitizeGridOrders(orders: any[] | undefined): any[] {
  return (Array.isArray(orders) ? orders : [])
    .filter(order => finitePositive(order?.price) && finitePositive(order?.amount))
    .map(order => ({
      price: order.price,
      amount: order.amount,
      ...(order.executed === true ? { executed: true } : {})
    }));
}

export function isValidForwardEvaluationSeed(seed: any): seed is AgentForwardEvaluationSeed {
  if (!seed || seed.schemaVersion !== 1 || typeof seed.seedFingerprint !== 'string') return false;
  if (!/^[a-f0-9]{64}$/.test(seed.seedFingerprint)) return false;
  if (
    typeof seed.symbol !== 'string' || !seed.symbol.trim()
    || !['PAPER', 'REAL'].includes(seed.market)
    || !['SPOT', 'FUTURES'].includes(seed.marketType)
    || !['LONG', 'SHORT'].includes(seed.side)
    || (seed.marketType === 'SPOT' && seed.side === 'SHORT')
    || !finitePositive(seed.decisionTime) || !finitePositive(seed.entryPrice)
    || !finitePositive(seed.amount) || !finitePositive(seed.leverage)
    || typeof seed.hasDca !== 'boolean' || typeof seed.nonAgentGateApproved !== 'boolean'
    || typeof seed.configVersion !== 'string' || !seed.configVersion.trim()
    || !finitePositive(seed.costModelVersion) || !Number.isInteger(seed.costModelVersion)
    || !finitePositive(seed.exitLogicVersion) || !Number.isInteger(seed.exitLogicVersion)
    || !finitePositive(seed.evaluationHorizonHours)
    || seed.evaluationHorizonHours < 1 || seed.evaluationHorizonHours > 48
    || !seed.costModel || !finiteNonNegative(seed.costModel.feeRatePerSide)
    || !finiteNonNegative(seed.costModel.slippageRoundTrip)
    || positiveInteger(seed.costModel.version) !== seed.costModelVersion
    || !seed.exitSettings || typeof seed.exitSettings !== 'object'
  ) {
    return false;
  }
  const { seedFingerprint, ...unsignedSeed } = seed;
  return fingerprintSeed(unsignedSeed) === seedFingerprint;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function sanitizeDecisionSnapshot(bundle: Record<string, any>): Record<string, any> {
  const allowed = [
    'correlationId', 'signalId', 'proposedTradeId', 'finalTradeId', 'strategyId', 'strategyVersion',
    'timestamp', 'verdict', 'reason', 'hunterEnvelope', 'bearEnvelope', 'committeeEnvelope',
    'tradeIntent', 'requestedMode', 'resolvedMarketType', 'scannerSide', 'strategySide',
    'committeeSide', 'forwardEvaluationSeed', 'decisionStage', 'rejectionStage',
    'rejectionReasonCode', 'agentEvaluationEligible', 'executionEffects', 'episodeKey',
    'signalFamily', 'marketRegime', 'agentRuleSetBindings', 'observationEnvelopes',
    'observationRuntime'
  ];
  const snapshot: Record<string, any> = {};
  for (const key of allowed) {
    if (bundle[key] !== undefined) snapshot[key] = clone(bundle[key]);
  }
  return snapshot;
}

export function buildForwardEvaluationSeed(
  params: BuildForwardEvaluationSeedParams,
  settings: any
): AgentForwardEvaluationSeed | null {
  if (
    !params.correlationId || !params.symbol || !finitePositive(params.decisionTime)
    || !finitePositive(params.entryPrice) || !finitePositive(params.amount)
    || !finitePositive(params.leverage) || !['LONG', 'SHORT'].includes(params.side)
  ) {
    return null;
  }
  const marketType: 'SPOT' | 'FUTURES' = params.marketType === 'SPOT' ? 'SPOT' : 'FUTURES';
  if (marketType === 'SPOT' && params.side === 'SHORT') return null;

  const costModel = getCostModel(settings);
  if (
    positiveInteger(costModel.version) === null
    || !finiteNonNegative(costModel.feeRatePerSide)
    || !finiteNonNegative(costModel.slippageRoundTrip)
  ) {
    return null;
  }
  const exitLogicVersion = finitePositive(params.exitLogicVersion)
    ? Math.floor(params.exitLogicVersion)
    : EXIT_LOGIC_VERSION;
  const configuredHorizon = Number(settings?.maxLifetimeHours ?? settings?.exitMaxLifetimeHours ?? 24);
  const evaluationHorizonHours = Number.isFinite(configuredHorizon)
    ? Math.max(1, Math.min(48, configuredHorizon))
    : 24;
  const tpStages = sanitizeTpStages(params.tpStages);
  const exitSettings = buildExitPolicyConfig(settings || {}, {
    isMultiTp: true,
    tpStages: clone(tpStages)
  });
  exitSettings.estimatedFeePct = costModel.feeRatePerSide;
  exitSettings.estimatedSlippagePct = costModel.slippageRoundTrip;
  exitSettings.costModel = { ...costModel };

  const base = {
    schemaVersion: 1 as const,
    decisionTime: Math.floor(params.decisionTime),
    symbol: params.symbol,
    market: params.isReal ? 'REAL' as const : 'PAPER' as const,
    marketType,
    side: params.side as 'LONG' | 'SHORT',
    entryPrice: params.entryPrice,
    amount: params.amount,
    leverage: marketType === 'SPOT' ? 1 : params.leverage,
    ...(finitePositive(params.stopLoss) ? { stopLoss: params.stopLoss } : {}),
    ...(finitePositive(params.takeProfit) ? { takeProfit: params.takeProfit } : {}),
    tpStages,
    gridOrders: sanitizeGridOrders(params.gridOrders),
    hasDca: Array.isArray(params.gridOrders) && params.gridOrders.length > 0,
    nonAgentGateApproved: params.nonAgentGateApproved === true,
    configVersion: getConfigVersion(settings),
    costModelVersion: costModel.version,
    exitLogicVersion,
    evaluationHorizonHours,
    costModel: { ...costModel },
    exitSettings
  };
  return { ...base, seedFingerprint: fingerprintSeed(base) };
}

function validAgentVote(envelope: any, expected: 'HUNTER' | 'BEAR'): boolean {
  return Boolean(
    envelope && envelope.agentName === expected && typeof envelope.decisionId === 'string'
    && envelope.decisionId.trim() && typeof envelope.approved === 'boolean'
    && ['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(envelope.action)
    && Number.isFinite(envelope.confidence)
    && !['UNAVAILABLE', 'TIMEOUT', 'STALE'].includes(envelope.status)
  );
}

export function resolveForwardVariantApproval(
  seed: AgentForwardEvaluationSeed,
  bundle: Record<string, any>,
  policy: ForwardAblationPolicy
): boolean {
  if (!seed.nonAgentGateApproved) return false;
  if (policy === 'WITHOUT_AGENTS') return true;
  const envelope = policy === 'WITHOUT_HUNTER' ? bundle.bearEnvelope : bundle.hunterEnvelope;
  const expected = policy === 'WITHOUT_HUNTER' ? 'BEAR' : 'HUNTER';
  return validAgentVote(envelope, expected) && envelope.approved === true && envelope.action === 'APPROVE';
}

export interface PreparedForwardCandles {
  candles: number[][];
  tfMs: number;
  timeframe: string;
  horizonEndTime: number;
}

export function prepareForwardCandles(
  seed: AgentForwardEvaluationSeed,
  rawCandles: any[][],
  timeframe: string | undefined,
  nowTs: number,
  fetchComplete: boolean = true
): PreparedForwardCandles | null {
  if (!fetchComplete) return null;
  const targetEnd = seed.decisionTime + seed.evaluationHorizonHours * 3600 * 1000;
  if (nowTs < targetEnd) return null;
  const tfMs = inferTimeframeMs(timeframe, rawCandles);
  const byOpenTime = new Map<number, number[]>();
  for (const candle of Array.isArray(rawCandles) ? rawCandles : []) {
    if (!Array.isArray(candle) || candle.length < 5) continue;
    const values = candle.slice(0, 5).map(Number);
    const [openTime, open, high, low, close] = values;
    if (
      !Number.isFinite(openTime) || ![open, high, low, close].every(finitePositive)
      || high < Math.max(open, close) || low > Math.min(open, close)
      || openTime <= seed.decisionTime || openTime >= targetEnd
    ) {
      continue;
    }
    const existing = byOpenTime.get(openTime);
    if (existing && JSON.stringify(existing) !== JSON.stringify(values)) return null;
    byOpenTime.set(openTime, values);
  }
  const candles = [...byOpenTime.values()].sort((a, b) => a[0] - b[0]);
  if (candles.length === 0) return null;
  const firstOpen = candles[0][0];
  const lastClose = candles[candles.length - 1][0] + tfMs;
  if (firstOpen > seed.decisionTime + tfMs) return null;
  if (lastClose < targetEnd || lastClose > targetEnd + tfMs) return null;
  const expectedBars = Math.max(1, Math.ceil((targetEnd - firstOpen) / tfMs));
  if (candles.length !== expectedBars) return null;
  for (let index = 0; index < candles.length; index++) {
    if (candles[index][0] !== firstOpen + index * tfMs) return null;
  }
  return { candles, tfMs, timeframe: timeframe || '1m', horizonEndTime: lastClose };
}

function closeSlice(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  closePrice: number,
  amount: number,
  leverage: number,
  costModel: CostModel
) {
  if (!finitePositive(closePrice) || !finitePositive(amount)) {
    throw new Error('INVALID_CLOSE_SLICE');
  }
  return getUnifiedTradeClosePnl(side, entryPrice, closePrice, amount, leverage, costModel);
}

export function simulateForwardPolicyOutcome(
  seed: AgentForwardEvaluationSeed,
  policy: ForwardAblationPolicy,
  prepared: PreparedForwardCandles
): ForwardPolicyOutcome {
  if (seed.hasDca) {
    const replay = replayProductionTrade(
      { ...seed, signalPrice: seed.entryPrice },
      prepared.candles,
      seed.exitSettings,
      {
        decisionTime: seed.decisionTime,
        execution: { orderType: 'MARKET', latencyMs: 0, fillRatio: 1 }
      }
    );
    if (replay.status !== 'CLOSED' || !finitePositive(replay.closePrice) || !finitePositive(replay.closeTime)) {
      throw new Error('DCA_FORWARD_REPLAY_FAILED');
    }
    return {
      policy,
      kind: 'SIMULATED_CLOSED_OHLCV',
      netPnlUsd: round6(replay.netPnlUsd),
      reasonCode: replay.events[replay.events.length - 1]?.reasonCode || 'FORWARD_HORIZON_MARK',
      entryPrice: replay.entryPrice ?? seed.entryPrice,
      ...(replay.weightedEntryPrice !== null ? { weightedEntryPrice: replay.weightedEntryPrice } : {}),
      closePrice: replay.closePrice,
      closeTime: replay.closeTime,
      grossPnlUsd: round6(replay.grossPnlUsd),
      feeUsd: round6(replay.feeUsd),
      slippageUsd: round6(replay.slippageUsd),
      eventCount: replay.events.length
    };
  }

  let currentAmount = seed.amount;
  let currentStopLoss = seed.stopLoss;
  let highestPrice = seed.entryPrice;
  let lowestPrice = seed.entryPrice;
  let realizedNet = 0;
  let grossPnlUsd = 0;
  let feeUsd = 0;
  let slippageUsd = 0;
  let eventCount = 0;
  const tpStages = Array.isArray(seed.tpStages) ? clone(seed.tpStages) : [];
  const isLong = seed.side === 'LONG';

  const closePosition = (price: number, time: number, reasonCode: string): ForwardPolicyOutcome => {
    const result = closeSlice(seed.side, seed.entryPrice, price, currentAmount, seed.leverage, seed.costModel);
    realizedNet += result.pnlUsd;
    grossPnlUsd += result.grossPnlUsd || 0;
    feeUsd += result.feeUsd || 0;
    slippageUsd += result.slippageUsd || 0;
    eventCount++;
    return {
      policy,
      kind: 'SIMULATED_CLOSED_OHLCV',
      netPnlUsd: round6(realizedNet),
      reasonCode,
      entryPrice: seed.entryPrice,
      closePrice: price,
      closeTime: time,
      grossPnlUsd: round6(grossPnlUsd),
      feeUsd: round6(feeUsd),
      slippageUsd: round6(slippageUsd),
      eventCount
    };
  };

  for (const candle of prepared.candles) {
    const [openTime, , high, low, close] = candle;
    const closeTime = openTime + prepared.tfMs;
    const adverse = isLong ? low : high;
    const favorable = isLong ? high : low;
    const ticks = [
      { price: adverse, time: openTime },
      { price: favorable, time: closeTime },
      { price: close, time: closeTime }
    ];

    for (const tick of ticks) {
      highestPrice = Math.max(highestPrice, tick.price);
      lowestPrice = Math.min(lowestPrice, tick.price);
      const trade: ExitTradeSnapshot = {
        id: `forward-${policy}`,
        symbol: seed.symbol,
        side: seed.side,
        entryPrice: seed.entryPrice,
        currentPrice: tick.price,
        highestPrice,
        lowestPrice,
        amount: currentAmount,
        leverage: seed.leverage,
        stopLoss: currentStopLoss,
        takeProfit: seed.takeProfit,
        tpStages,
        createdAt: seed.decisionTime
      };
      const decision = evaluateExitPolicy(trade, {
        currentPrice: tick.price,
        bid: tick.price * 0.9995,
        ask: tick.price * 1.0005,
        estimatedFeePct: seed.costModel.feeRatePerSide,
        estimatedSlippagePct: seed.costModel.slippageRoundTrip,
        currentTime: tick.time
      }, seed.exitSettings);

      if (decision.kind === 'FULL_CLOSE' || decision.kind === 'EMERGENCY_FULL_CLOSE') {
        const stagePrice = decision.reasonCode === 'TAKE_PROFIT' && decision.stageIndex !== undefined
          ? tpStages[decision.stageIndex]?.targetPrice
          : undefined;
        const executionPrice = decision.reasonCode === 'STOP_LOSS' && finitePositive(currentStopLoss)
          ? currentStopLoss
          : finitePositive(stagePrice)
            ? stagePrice
            : decision.reasonCode === 'TAKE_PROFIT' && finitePositive(seed.takeProfit)
              ? seed.takeProfit
              : tick.price;
        return closePosition(executionPrice, tick.time, decision.reasonCode);
      }
      if (decision.kind === 'PARTIAL_CLOSE') {
        const ratio = Math.max(0, Math.min(1, decision.closeRatio ?? 0.25));
        const closedAmount = currentAmount * ratio;
        if (!finitePositive(closedAmount) || closedAmount > currentAmount) throw new Error('INVALID_PARTIAL_CLOSE');
        const stageIndex = decision.stageIndex ?? 0;
        const stagePrice = tpStages[stageIndex]?.targetPrice;
        const executionPrice = finitePositive(stagePrice) ? stagePrice : tick.price;
        const result = closeSlice(seed.side, seed.entryPrice, executionPrice, closedAmount, seed.leverage, seed.costModel);
        realizedNet += result.pnlUsd;
        grossPnlUsd += result.grossPnlUsd || 0;
        feeUsd += result.feeUsd || 0;
        slippageUsd += result.slippageUsd || 0;
        currentAmount -= closedAmount;
        if (tpStages[stageIndex]) tpStages[stageIndex].executed = true;
        if (finitePositive(decision.newStopLoss)) currentStopLoss = decision.newStopLoss;
        eventCount++;
        continue;
      }
      if (decision.kind === 'MOVE_STOP' && finitePositive(decision.newStopLoss)) {
        currentStopLoss = decision.newStopLoss;
        eventCount++;
      }
    }
  }

  const last = prepared.candles[prepared.candles.length - 1];
  return closePosition(last[4], prepared.horizonEndTime, 'FORWARD_HORIZON_MARK');
}

export class AgentForwardEvaluationService {
  private readonly journalStore: AtomicStateStore;
  private readonly tradingStore?: AtomicStateStore;
  private readonly getExchange: () => any;
  private readonly fetchCandles: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
  private readonly maxBatch: number;
  private state: ForwardEvaluationJournalState | null = null;

  constructor(options: AgentForwardEvaluationServiceOptions) {
    this.journalStore = options.journalStore;
    this.tradingStore = options.tradingStore;
    this.getExchange = options.getExchange;
    this.fetchCandles = options.fetchCandles || fetchGapCandles;
    this.maxBatch = Math.max(1, Math.floor(options.maxBatch ?? AGENT_FORWARD_EVALUATION_MAX_BATCH));
  }

  private loadJournal(): ForwardEvaluationJournalState {
    if (this.state) return this.state;
    if (!fs.existsSync(this.journalStore.getFilePath())) {
      this.state = { schemaVersion: 1, records: [] };
      return this.state;
    }
    const loaded = this.journalStore.loadState<ForwardEvaluationJournalState>({ schemaVersion: 1, records: [] });
    this.state = {
      schemaVersion: 1,
      records: Array.isArray(loaded.records) ? loaded.records : [],
      stateRevision: loaded.stateRevision,
      updatedAt: loaded.updatedAt
    };
    return this.state;
  }

  private async saveJournal(): Promise<void> {
    const state = this.loadJournal();
    if (state.records.length > AGENT_FORWARD_EVALUATION_MAX_RECORDS) {
      const terminal = state.records.filter(record => record.status !== 'PENDING');
      const pending = state.records.filter(record => record.status === 'PENDING');
      state.records = [...terminal.slice(-Math.max(0, AGENT_FORWARD_EVALUATION_MAX_RECORDS - pending.length)), ...pending]
        .slice(-AGENT_FORWARD_EVALUATION_MAX_RECORDS);
    }
    await this.journalStore.saveState(state);
  }

  public getRecords(): AgentForwardEvaluationRecord[] {
    return this.loadJournal().records;
  }

  public getDecisionSnapshots(): Record<string, any>[] {
    return this.loadJournal().records.map(record => ({
      ...clone(record.decisionSnapshot),
      forwardEvaluationSeed: clone(record.seed),
      forwardEvaluationStatus: record.status,
      forwardEvaluationAttempts: record.attempts,
      ...(record.lastErrorCode ? { forwardEvaluationErrorCode: record.lastErrorCode } : {}),
      ...(record.agentAblationOutcomes
        ? { agentAblationOutcomes: clone(record.agentAblationOutcomes) }
        : {})
    }));
  }

  public getStatus() {
    const records = this.loadJournal();
    const count = (status: ForwardEvaluationStatus) => records.records.filter(record => record.status === status).length;
    return {
      evaluatorVersion: AGENT_FORWARD_EVALUATOR_VERSION,
      executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS' as const,
      pending: count('PENDING'),
      complete: count('COMPLETE'),
      failed: count('FAILED'),
      unsupported: count('UNSUPPORTED'),
      conflict: count('CONFLICT'),
      total: records.records.length
    };
  }

  private ingest(decisionBundles: any[], now: number): number {
    const state = this.loadJournal();
    const byCorrelation = new Map(state.records.map(record => [record.correlationId, record]));
    let ingested = 0;
    for (const bundle of Array.isArray(decisionBundles) ? decisionBundles : []) {
      const correlationId = typeof bundle?.correlationId === 'string' ? bundle.correlationId : '';
      const seed = bundle?.forwardEvaluationSeed as AgentForwardEvaluationSeed | undefined;
      if (!correlationId || !isValidForwardEvaluationSeed(seed)) continue;
      const existing = byCorrelation.get(correlationId);
      if (existing) {
        if (existing.seed.seedFingerprint !== seed.seedFingerprint && existing.status !== 'CONFLICT') {
          existing.status = 'CONFLICT';
          existing.lastErrorCode = 'SEED_FINGERPRINT_CONFLICT';
          existing.updatedAt = now;
          delete existing.agentAblationOutcomes;
          ingested++;
        }
        continue;
      }
      const unsupported = bundle.forwardEvaluationStatus === 'UNSUPPORTED';
      const unsupportedReason = bundle.forwardEvaluationErrorCode;
      const record: AgentForwardEvaluationRecord = {
        schemaVersion: 1,
        correlationId,
        seed: clone(seed),
        decisionSnapshot: sanitizeDecisionSnapshot(bundle),
        status: unsupported ? 'UNSUPPORTED' : 'PENDING',
        attempts: 0,
        ...(unsupportedReason ? { lastErrorCode: String(unsupportedReason).slice(0, 80) } : {}),
        createdAt: now,
        updatedAt: now
      };
      state.records.push(record);
      byCorrelation.set(correlationId, record);
      ingested++;
    }
    return ingested;
  }

  private async mirrorOutcome(record: AgentForwardEvaluationRecord, now: number): Promise<boolean> {
    if (!this.tradingStore || !record.agentAblationOutcomes) return false;
    const container = record.agentAblationOutcomes;
    const { outcome } = await this.tradingStore.runTransaction<{ mirrored: boolean; reason?: string }>((state: any) => {
      const bundles = Array.isArray(state?.decisionBundles) ? state.decisionBundles : [];
      const index = bundles.findIndex((bundle: any) => bundle?.correlationId === record.correlationId);
      if (index < 0) return { kind: 'ABORT', result: { mirrored: false, reason: 'BUNDLE_NOT_RETAINED' } };
      const bundle = bundles[index];
      if (bundle.forwardEvaluationSeed?.seedFingerprint !== record.seed.seedFingerprint) {
        return { kind: 'ABORT', result: { mirrored: false, reason: 'SEED_CONFLICT' } };
      }
      const existing = bundle.agentAblationOutcomes;
      if (existing && JSON.stringify(existing) !== JSON.stringify(container)) {
        return { kind: 'ABORT', result: { mirrored: false, reason: 'OUTCOME_CONFLICT' } };
      }
      if (existing && bundle.forwardEvaluationStatus === 'COMPLETE') {
        return { kind: 'ABORT', result: { mirrored: false, reason: 'IDEMPOTENT_REPLAY' } };
      }
      bundle.agentAblationOutcomes = clone(container);
      bundle.forwardEvaluationStatus = 'COMPLETE';
      bundle.forwardEvaluationMirroredAt = now;
      return { kind: 'COMMIT', state, result: { mirrored: true } };
    });
    return outcome.kind === 'COMMIT' && outcome.result.mirrored;
  }

  private async failRecord(record: AgentForwardEvaluationRecord, code: string, now: number): Promise<'FAILED' | 'RETRY'> {
    record.attempts++;
    record.lastErrorCode = code.slice(0, 80);
    record.updatedAt = now;
    if (record.attempts >= AGENT_FORWARD_EVALUATION_MAX_ATTEMPTS) {
      record.status = 'FAILED';
      delete record.agentAblationOutcomes;
      await this.saveJournal();
      return 'FAILED';
    }
    record.status = 'PENDING';
    await this.saveJournal();
    return 'RETRY';
  }

  public async runOnce(decisionBundles: any[], nowTs: number = Date.now()): Promise<ForwardEvaluationRunResult> {
    const result: ForwardEvaluationRunResult = {
      ingested: 0,
      evaluated: 0,
      completed: 0,
      failed: 0,
      retried: 0,
      mirrored: 0,
      skippedUnsupported: 0
    };
    result.ingested = this.ingest(decisionBundles, nowTs);
    if (result.ingested > 0) await this.saveJournal();

    const candidates = this.loadJournal().records
      .filter(record => {
        if (record.status === 'UNSUPPORTED') {
          result.skippedUnsupported++;
          return false;
        }
        if (record.status !== 'PENDING') return false;
        const dueAt = record.seed.decisionTime + record.seed.evaluationHorizonHours * 3600 * 1000;
        return nowTs >= dueAt;
      })
      .sort((a, b) => a.seed.decisionTime - b.seed.decisionTime)
      .slice(0, this.maxBatch);

    const exchange = this.getExchange();
    for (const record of candidates) {
      result.evaluated++;
      const seed = record.seed;
      if (!exchange) {
        const failure = await this.failRecord(record, 'PUBLIC_WEEX_EXCHANGE_UNAVAILABLE', nowTs);
        failure === 'FAILED' ? result.failed++ : result.retried++;
        continue;
      }
      const horizonEnd = seed.decisionTime + seed.evaluationHorizonHours * 3600 * 1000;
      let fetched: GapCandleResult;
      try {
        fetched = await this.fetchCandles(
          exchange,
          toWeexUnifiedSymbol(normalizeSymbol(seed.symbol)),
          seed.decisionTime,
          horizonEnd
        );
      } catch {
        fetched = { ok: false, reason: 'FETCH_ERROR' };
      }
      if (!fetched.ok || !Array.isArray(fetched.candles)) {
        const failure = await this.failRecord(record, fetched.reason || 'FETCH_ERROR', nowTs);
        failure === 'FAILED' ? result.failed++ : result.retried++;
        continue;
      }

      let prepared: PreparedForwardCandles | null;
      try {
        prepared = prepareForwardCandles(seed, fetched.candles, fetched.timeframe, nowTs, fetched.complete !== false);
      } catch {
        prepared = null;
      }
      if (!prepared) {
        const failure = await this.failRecord(record, 'INCOMPLETE_OR_GAPPED_FORWARD_CANDLES', nowTs);
        failure === 'FAILED' ? result.failed++ : result.retried++;
        continue;
      }

      let evaluationCompleted = false;
      try {
        const details = {} as Record<ForwardAblationPolicy, ForwardPolicyOutcome>;
        const outcomes = {} as Record<ForwardAblationPolicy, number>;
        for (const policy of ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'] as const) {
          if (!resolveForwardVariantApproval(seed, record.decisionSnapshot, policy)) {
            details[policy] = {
              policy,
              kind: 'NO_TRADE_BY_VARIANT',
              netPnlUsd: 0,
              reasonCode: 'VARIANT_REJECTED_NO_POSITION'
            };
          } else {
            details[policy] = simulateForwardPolicyOutcome(seed, policy, prepared);
          }
          outcomes[policy] = details[policy].netPnlUsd;
        }
        record.agentAblationOutcomes = {
          schemaVersion: 1,
          methodology: 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS',
          evaluatorVersion: AGENT_FORWARD_EVALUATOR_VERSION,
          correlationId: record.correlationId,
          seedFingerprint: seed.seedFingerprint,
          configVersion: seed.configVersion,
          costModelVersion: seed.costModelVersion,
          exitLogicVersion: seed.exitLogicVersion,
          evaluatedAt: nowTs,
          timeframe: prepared.timeframe,
          costScope: seed.hasDca
            ? 'MODELLED_FEES_SLIPPAGE_AND_DCA_FUNDING_NOT_MODELLED'
            : 'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED',
          executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS',
          outcomes,
          details,
          approximations: [...APPROXIMATIONS]
        };
        record.status = 'COMPLETE';
        record.completedAt = nowTs;
        record.updatedAt = nowTs;
        delete record.lastErrorCode;
        await this.saveJournal();
        result.completed++;
        evaluationCompleted = true;
      } catch (error: any) {
        delete record.agentAblationOutcomes;
        record.status = 'PENDING';
        const code = typeof error?.message === 'string' && /^[A-Z0-9_]+$/.test(error.message)
          ? error.message
          : 'FORWARD_POLICY_EVALUATION_ERROR';
        const failure = await this.failRecord(record, code, nowTs);
        failure === 'FAILED' ? result.failed++ : result.retried++;
      }
      if (evaluationCompleted) {
        try {
          if (await this.mirrorOutcome(record, nowTs)) result.mirrored++;
        } catch {
          // The completed journal outcome remains authoritative; mirror failures
          // cannot reopen evaluation or affect any trading state transition.
        }
      }
    }
    return result;
  }
}

export function selectDurableDecisionBundlesForEvidence(
  cachedBundles: any,
  durableState: any
): any[] {
  // DecisionBundle persistence commits directly to AtomicStateStore. The
  // main-thread cachedDB can therefore lag behind disk until an unrelated DB
  // flush merges disk-owned fields. Evidence readers must not wait for such a
  // flush: prefer the durable array and use cache only when it is unavailable.
  if (Array.isArray(durableState?.decisionBundles)) return durableState.decisionBundles;
  return Array.isArray(cachedBundles) ? cachedBundles : [];
}

export function mergeAgentForwardDecisionSnapshots(
  decisionBundles: any[],
  forwardSnapshots: any[]
): any[] {
  const merged = new Map<string, Record<string, any>>();
  for (const snapshot of Array.isArray(forwardSnapshots) ? forwardSnapshots : []) {
    if (typeof snapshot?.correlationId === 'string' && snapshot.correlationId) {
      merged.set(snapshot.correlationId, { ...snapshot });
    }
  }
  for (const bundle of Array.isArray(decisionBundles) ? decisionBundles : []) {
    const correlationId = typeof bundle?.correlationId === 'string' ? bundle.correlationId : '';
    if (!correlationId) continue;
    const snapshot = merged.get(correlationId);
    if (!snapshot) {
      merged.set(correlationId, bundle);
      continue;
    }
    const sameSeed = snapshot.forwardEvaluationSeed?.seedFingerprint
      && snapshot.forwardEvaluationSeed.seedFingerprint === bundle.forwardEvaluationSeed?.seedFingerprint;
    const bothOutcomes = sameSeed && snapshot.agentAblationOutcomes && bundle.agentAblationOutcomes;
    const outcomeConflict = Boolean(
      bothOutcomes
      && JSON.stringify(snapshot.agentAblationOutcomes) !== JSON.stringify(bundle.agentAblationOutcomes)
    );
    const statusConflict = sameSeed && (
      snapshot.forwardEvaluationStatus === 'CONFLICT' || bundle.forwardEvaluationStatus === 'CONFLICT'
    );
    const complete = sameSeed && (
      snapshot.forwardEvaluationStatus === 'COMPLETE' || bundle.forwardEvaluationStatus === 'COMPLETE'
    );
    merged.set(correlationId, {
      ...snapshot,
      ...bundle,
      forwardEvaluationStatus: !sameSeed || outcomeConflict || statusConflict
        ? 'CONFLICT'
        : complete
          ? 'COMPLETE'
          : (bundle.forwardEvaluationStatus || snapshot.forwardEvaluationStatus),
      agentAblationOutcomes: sameSeed && !outcomeConflict
        ? (bundle.agentAblationOutcomes || snapshot.agentAblationOutcomes)
        : undefined
    });
  }
  return [...merged.values()];
}

let defaultService: AgentForwardEvaluationService | null = null;
let forwardTimer: NodeJS.Timeout | null = null;
let forwardRunInProgress = false;

export function getDefaultAgentForwardEvaluationService(): AgentForwardEvaluationService {
  if (defaultService) return defaultService;
  const paths = resolveRuntimePaths();
  const journalPath = path.join(path.dirname(paths.dbPath), 'data', 'agent-forward-evaluations.json');
  defaultService = new AgentForwardEvaluationService({
    journalStore: new AtomicStateStore(journalPath),
    tradingStore: dbAtomicStore,
    getExchange: () => null
  });
  return defaultService;
}

export function configureDefaultAgentForwardEvaluationService(options: {
  getExchange: () => any;
  fetchCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
}): AgentForwardEvaluationService {
  const paths = resolveRuntimePaths();
  const journalPath = path.join(path.dirname(paths.dbPath), 'data', 'agent-forward-evaluations.json');
  defaultService = new AgentForwardEvaluationService({
    journalStore: new AtomicStateStore(journalPath),
    tradingStore: dbAtomicStore,
    getExchange: options.getExchange,
    fetchCandles: options.fetchCandles
  });
  return defaultService;
}

export function getDefaultAgentForwardDecisionSnapshots(): Record<string, any>[] {
  return defaultService?.getDecisionSnapshots() || [];
}

export function startAgentForwardEvaluationScheduler(deps: {
  getDecisionBundles: () => any[];
  getExchange: () => any;
  fetchCandles?: (exchange: any, symbol: string, fromTs: number, toTs: number) => Promise<GapCandleResult>;
  afterEvaluation?: (records: AgentForwardEvaluationRecord[]) => Promise<void>;
}): void {
  if (!isMainThread || forwardTimer) return;
  if (process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1') return;
  const service = configureDefaultAgentForwardEvaluationService({
    getExchange: deps.getExchange,
    fetchCandles: deps.fetchCandles
  });
  const run = async () => {
    if (forwardRunInProgress) return;
    forwardRunInProgress = true;
    try {
      await service.runOnce(deps.getDecisionBundles());
      await deps.afterEvaluation?.(service.getRecords());
    } catch {
      // Observation failures are isolated from every trading loop.
    } finally {
      forwardRunInProgress = false;
    }
  };
  forwardTimer = setInterval(run, AGENT_FORWARD_EVALUATION_INTERVAL_MS);
  forwardTimer.unref();
  const bootTimer = setTimeout(run, 60 * 1000);
  bootTimer.unref();
}

export function resetAgentForwardEvaluationForTest(): void {
  if (forwardTimer) clearInterval(forwardTimer);
  forwardTimer = null;
  defaultService = null;
  forwardRunInProgress = false;
}
