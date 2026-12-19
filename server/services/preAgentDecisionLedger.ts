import { normalizeSymbol } from '../quant.ts';
import type { AtomicStateStore } from '../atomicDbSaver.ts';
import type { DecisionCorrelationContext, AgentDecisionEnvelope } from './agentEngine.ts';
import { persistDecisionBundle, type DecisionBundle } from './autoEntryCoordinator.ts';
import { buildForwardEvaluationSeed } from './agentForwardEvaluationService.ts';
import { EXIT_LOGIC_VERSION } from './exitPolicy.ts';

export const PRE_AGENT_REJECTION_DEDUP_MS = 15 * 60 * 1000;

export type EarlyDecisionStage = 'PRE_AGENT' | 'PRE_COORDINATOR' | 'PRE_EXECUTION';
export type EarlyDecisionSide = 'LONG' | 'SHORT' | 'UNKNOWN';

export interface EarlyDecisionContextParams {
  currentSig: any;
  symbol: string;
  isReal: boolean;
  settings?: any;
  stateRevision?: number;
  timestamp?: number;
}

export interface RecordEarlyDecisionParams {
  store?: AtomicStateStore;
  context: DecisionCorrelationContext;
  currentSig: any;
  symbol: string;
  side: EarlyDecisionSide;
  isReal: boolean;
  marketType?: string;
  stage: EarlyDecisionStage;
  reasonCode: string;
  reason: string;
  settings: any;
  price?: number;
  amount?: number;
  leverage?: number;
  stopLoss?: number;
  takeProfit?: number;
  tpStages?: any[];
  gridOrders?: any[];
  gateDiagnostics?: Record<string, any>;
  marketRegime?: string;
  hunterEnvelope?: AgentDecisionEnvelope;
  bearEnvelope?: AgentDecisionEnvelope;
  committeeEnvelope?: AgentDecisionEnvelope;
  timestamp?: number;
}

export interface EarlyDecisionRecordResult {
  recorded: boolean;
  duplicate: boolean;
  persisted: boolean;
  correlationId: string;
  error?: string;
}

const recentEpisodes = new Map<string, { signature: string; evaluatedAt: number }>();

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function safeNumber(value: unknown): number | undefined {
  return finiteNumber(value) ? value : undefined;
}

function safeText(value: unknown, maxLength: number = 160): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, maxLength)
    : undefined;
}

function randomId(prefix: string, timestamp: number, length: number = 8): string {
  return `${prefix}_${timestamp}_${Math.random().toString(36).slice(2, 2 + length)}`;
}

export function createEarlyDecisionContext(params: EarlyDecisionContextParams): DecisionCorrelationContext {
  const timestamp = Math.floor(params.timestamp ?? Date.now());
  const signalId = safeText(params.currentSig?.id, 120) || randomId('sig', timestamp, 7);
  const tradePrefix = params.isReal ? 'TR-REAL' : 'TR';
  return {
    correlationId: randomId('corr_early', timestamp),
    signalId,
    proposedTradeId: `${tradePrefix}-${timestamp}-${Math.floor(Math.random() * 1000).toString(36).toUpperCase()}`,
    entryIntentId: randomId('intent', timestamp),
    strategyId: safeText(params.settings?.activeStrategy, 80) || 'CANONICAL_QUANT_SCALP_V2',
    strategyVersion: '2.1.0',
    stateRevision: params.stateRevision,
    emittedAt: timestamp,
    timestamp
  };
}

export function resolveEarlyDecisionSide(currentSig: any): EarlyDecisionSide {
  const explicit = String(currentSig?.side || '').toUpperCase();
  if (explicit === 'LONG' || explicit === 'SHORT') return explicit;
  const action = String(currentSig?.action || '').toUpperCase();
  if (action === 'BUY') return 'LONG';
  if (action === 'SELL') return 'SHORT';
  const signal = String(currentSig?.signal || '').toUpperCase();
  if (signal.includes('SELL') || signal.includes('SHORT')) return 'SHORT';
  if (signal.includes('BUY') || signal.includes('LONG')) return 'LONG';
  return 'UNKNOWN';
}

function buildSafeMarketSnapshot(params: RecordEarlyDecisionParams): Record<string, any> {
  const signal = params.currentSig || {};
  const indicators = signal.indicators && typeof signal.indicators === 'object' ? signal.indicators : {};
  const snapshot: Record<string, any> = {
    symbol: params.symbol,
    price: safeNumber(params.price ?? signal.price),
    high: safeNumber(signal.high),
    low: safeNumber(signal.low),
    open: safeNumber(signal.open),
    vwap: safeNumber(signal.vwap ?? indicators.vwap),
    sar: safeNumber(signal.sar ?? indicators.sar),
    rsi: safeNumber(signal.rsi ?? indicators.rsi1h),
    change24h: safeNumber(signal.change24h),
    volume24h: safeNumber(signal.volume24h ?? signal.volume),
    volumeSpike: safeNumber(signal.volumeSpike ?? indicators.volumeSpike),
    fundingRate: safeNumber(signal.fundingRate ?? signal.funding),
    dataQuality: safeText(signal.dataQuality ?? signal.decisionTrace?.metadata?.dataQuality, 40),
    marketRegime: safeText(params.marketRegime, 60)
  };
  for (const key of Object.keys(snapshot)) {
    if (snapshot[key] === undefined) delete snapshot[key];
  }
  return snapshot;
}

function episodeIdentity(params: RecordEarlyDecisionParams): { key: string; mapKey: string; signature: string } {
  const symbol = normalizeSymbol(params.symbol || 'UNKNOWN');
  const key = `${params.isReal ? 'REAL' : 'PAPER'}|${symbol}|${params.side}`;
  const signature = `${params.stage}|${params.reasonCode}`;
  const storePath = params.store?.getFilePath() || 'NO_STORE';
  return { key, signature, mapKey: `${storePath}|${key}` };
}

function isDuplicateEpisode(params: RecordEarlyDecisionParams, timestamp: number): { duplicate: boolean; key: string; mapKey: string; signature: string } {
  const identity = episodeIdentity(params);
  const previous = recentEpisodes.get(identity.mapKey);
  return {
    ...identity,
    duplicate: previous?.signature === identity.signature && timestamp - previous.evaluatedAt < PRE_AGENT_REJECTION_DEDUP_MS
  };
}

export function clearEarlyDecisionEpisode(
  store: AtomicStateStore | undefined,
  symbol: string,
  side: EarlyDecisionSide,
  isReal: boolean
): void {
  const key = `${isReal ? 'REAL' : 'PAPER'}|${normalizeSymbol(symbol || 'UNKNOWN')}|${side}`;
  recentEpisodes.delete(`${store?.getFilePath() || 'NO_STORE'}|${key}`);
}

/**
 * Observation-only terminal recorder for decisions rejected before the canonical
 * coordinator. It never invokes agents, an arbiter, an executor, or a balance
 * mutation. Missing sizing/exit inputs remain missing instead of becoming a
 * fabricated zero counterfactual.
 */
export async function recordEarlyDecisionRejection(
  params: RecordEarlyDecisionParams
): Promise<EarlyDecisionRecordResult> {
  const timestamp = Math.floor(params.timestamp ?? params.context.timestamp ?? Date.now());
  const correlationId = params.context.correlationId;
  if (!params.store) {
    return { recorded: false, duplicate: false, persisted: false, correlationId, error: 'STORE_NOT_CONFIGURED' };
  }
  const episode = isDuplicateEpisode(params, timestamp);
  if (episode.duplicate) {
    return { recorded: false, duplicate: true, persisted: false, correlationId };
  }

  const reasonCode = safeText(params.reasonCode, 100) || 'UNSPECIFIED_PRE_COORDINATOR_REJECTION';
  const reason = safeText(params.reason, 500) || reasonCode;
  const bundle: DecisionBundle = {
    correlationId,
    signalId: params.context.signalId,
    proposedTradeId: params.context.proposedTradeId,
    entryIntentId: params.context.entryIntentId,
    strategyId: params.context.strategyId,
    strategyVersion: params.context.strategyVersion,
    stateRevision: params.store.getRevision(),
    timestamp,
    symbol: params.symbol,
    verdict: 'REJECT',
    reason: `${reasonCode}: ${reason}`,
    rejectionStage: params.stage,
    rejectionReasonCode: reasonCode,
    decisionStage: params.stage,
    agentEvaluationEligible: false,
    executionEffects: 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION',
    episodeKey: episode.key,
    rejectionSignature: episode.signature,
    scannerSide: params.side,
    requestedMode: params.settings?.tradingMarketMode,
    resolvedMarketType: params.marketType,
    marketSnapshot: buildSafeMarketSnapshot(params),
    tradeIntent: {
      symbol: params.symbol,
      side: params.side,
      isReal: params.isReal,
      status: 'REJECTED'
    },
    executionResult: {
      executed: false,
      status: 'REJECTED',
      reasonCode,
      sideEffects: 'NONE'
    },
    lifecycleStatus: 'REJECTED',
    gateDiagnostics: params.gateDiagnostics,
    ...(params.hunterEnvelope ? { hunterEnvelope: params.hunterEnvelope } : {}),
    ...(params.bearEnvelope ? { bearEnvelope: params.bearEnvelope } : {}),
    ...(params.committeeEnvelope ? { committeeEnvelope: params.committeeEnvelope } : {}),
    events: [{
      time: timestamp,
      event: `EARLY_DECISION_REJECTED: ${params.stage}`,
      details: { reasonCode, agentEvaluationEligible: false }
    }]
  };

  // A frozen counterfactual is valid only when the actual production sizing and
  // exit inputs are already known. Early gates normally have no such inputs.
  if (
    params.side !== 'UNKNOWN'
    && finitePositive(params.price)
    && finitePositive(params.amount)
    && finitePositive(params.leverage)
  ) {
    try {
      const seed = buildForwardEvaluationSeed({
        correlationId,
        decisionTime: timestamp,
        symbol: params.symbol,
        isReal: params.isReal,
        marketType: params.marketType,
        side: params.side,
        entryPrice: params.price,
        amount: params.amount,
        leverage: params.leverage,
        stopLoss: params.stopLoss,
        takeProfit: params.takeProfit,
        tpStages: params.tpStages,
        gridOrders: params.gridOrders,
        nonAgentGateApproved: false,
        exitLogicVersion: EXIT_LOGIC_VERSION
      }, params.settings || {});
      if (seed) {
        bundle.forwardEvaluationSeed = seed;
        bundle.forwardEvaluationStatus = seed.hasDca ? 'UNSUPPORTED' : 'PENDING';
        if (seed.hasDca) bundle.forwardEvaluationErrorCode = 'DCA_FORWARD_MODEL_NOT_SUPPORTED';
      }
    } catch {
      // Absence of analytical evidence must not alter the original rejection.
    }
  }

  try {
    await persistDecisionBundle(params.store, bundle);
    recentEpisodes.set(episode.mapKey, { signature: episode.signature, evaluatedAt: timestamp });
    return { recorded: true, duplicate: false, persisted: true, correlationId };
  } catch (error: any) {
    return {
      recorded: false,
      duplicate: false,
      persisted: false,
      correlationId,
      error: safeText(error?.message || error, 160) || 'PERSISTENCE_FAILED'
    };
  }
}

export function resetEarlyDecisionLedgerForTest(): void {
  recentEpisodes.clear();
}
