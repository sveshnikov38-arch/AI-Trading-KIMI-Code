import crypto from 'crypto';
import type { AgentDecisionEnvelope, DecisionCorrelationContext } from './agentEngine.ts';
import type { SignalDecision, StrategyMarketInput } from './strategyEngine.ts';
import type { AgentRuleSet } from './agentRuleSetService.ts';

export const ENTRY_OBSERVATION_AGENT_IDS = [
  'SCOUT',
  'BULL_ANALYST',
  'RISK_MANAGER',
  'POSITION_MANAGER',
  'COMMITTEE'
] as const;

export type EntryObservationAgentId = typeof ENTRY_OBSERVATION_AGENT_IDS[number];
export type ObservationAction = 'SUPPORT' | 'OPPOSE' | 'NEUTRAL' | 'OBSERVE' | 'DEFER_TO_EXIT_POLICY';

export interface AgentObservationEnvelope {
  schemaVersion: 1;
  observationId: string;
  agentId: EntryObservationAgentId;
  correlationId: string;
  signalId: string;
  proposedTradeId: string;
  tradeId?: string;
  action: ObservationAction;
  recommendation: string;
  confidence: number;
  observedAt: number;
  status: 'OK' | 'UNAVAILABLE' | 'TIMEOUT';
  source: 'DETERMINISTIC_OBSERVATION' | 'CANONICAL_COMMITTEE_ENVELOPE';
  rationale: string;
  ruleSetHash: string;
  ruleSetVersion: string;
  activeRuleIds: string[];
  matchedRuleIds: string[];
  affectsTradingDecisions: false;
  executionAuthority: 'NONE';
}

export interface AgentObservationRuntimeReport {
  execution: 'ISOLATED_PARALLEL_OBSERVATION_ONLY';
  startedAt: number;
  completedAt: number;
  agents: Array<{
    agentId: EntryObservationAgentId;
    status: 'OK' | 'UNAVAILABLE' | 'TIMEOUT';
    errorCode?: 'AGENT_TIMEOUT' | 'AGENT_RUNNER_FAILED';
  }>;
}

export interface EntryObservationInput {
  context: Readonly<DecisionCorrelationContext>;
  marketInput: Readonly<StrategyMarketInput>;
  signalDecision: Readonly<SignalDecision>;
  committeeEnvelope: Readonly<AgentDecisionEnvelope>;
  ruleSets: Readonly<Record<string, AgentRuleSet>>;
}

export type EntryObservationRunner = (
  input: EntryObservationInput
) => AgentObservationEnvelope | Promise<AgentObservationEnvelope>;

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function isolatedInput(input: EntryObservationInput): EntryObservationInput {
  return deepFreeze(structuredClone(input));
}

function baseEnvelope(
  agentId: EntryObservationAgentId,
  input: EntryObservationInput,
  fields: Pick<AgentObservationEnvelope, 'action' | 'recommendation' | 'confidence' | 'rationale' | 'source'>
): AgentObservationEnvelope {
  const ruleSet = input.ruleSets[agentId];
  if (!ruleSet) throw new Error('OBSERVATION_RULESET_MISSING');
  return {
    schemaVersion: 1,
    observationId: `obs_${agentId.toLowerCase()}_${crypto.randomUUID()}`,
    agentId,
    correlationId: input.context.correlationId,
    signalId: input.context.signalId,
    proposedTradeId: input.context.proposedTradeId,
    ...(input.committeeEnvelope.tradeId ? { tradeId: input.committeeEnvelope.tradeId } : {}),
    action: fields.action,
    recommendation: fields.recommendation,
    confidence: fields.confidence,
    observedAt: input.context.timestamp || input.context.emittedAt,
    status: 'OK',
    source: fields.source,
    rationale: fields.rationale,
    ruleSetHash: ruleSet.ruleSetHash,
    ruleSetVersion: ruleSet.version,
    activeRuleIds: [...ruleSet.activeRuleIds],
    matchedRuleIds: [...ruleSet.matchedRuleIds],
    affectsTradingDecisions: false,
    executionAuthority: 'NONE'
  };
}

export function observeScout(input: EntryObservationInput): AgentObservationEnvelope {
  const scannerSide = input.marketInput.tradeIntent?.side || input.marketInput.side;
  const strategySide = input.signalDecision.side;
  const hasSignal = scannerSide === 'LONG' || scannerSide === 'SHORT';
  const agrees = hasSignal && scannerSide === strategySide;
  return baseEnvelope('SCOUT', input, {
    action: agrees ? 'SUPPORT' : hasSignal && strategySide !== 'NEUTRAL' ? 'OPPOSE' : 'NEUTRAL',
    recommendation: agrees ? 'OBSERVE_SCANNER_STRATEGY_ALIGNMENT' : 'OBSERVE_SCANNER_STRATEGY_DIVERGENCE',
    confidence: hasSignal ? Math.max(0, Math.min(100, input.signalDecision.confidence)) : 0,
    rationale: `Scanner side=${scannerSide || 'NONE'}; strategy side=${strategySide}; наблюдение не меняет арбитра.`,
    source: 'DETERMINISTIC_OBSERVATION'
  });
}

export function observeBullAnalyst(input: EntryObservationInput): AgentObservationEnvelope {
  let bullishEvidence = 0;
  if (input.marketInput.htfTrend === 'BULLISH') bullishEvidence++;
  if (typeof input.marketInput.rsi === 'number' && input.marketInput.rsi <= 35) bullishEvidence++;
  if (typeof input.marketInput.orderBookImbalance === 'number' && input.marketInput.orderBookImbalance > 0.1) bullishEvidence++;
  if (typeof input.marketInput.vwap === 'number' && input.marketInput.price >= input.marketInput.vwap) bullishEvidence++;
  const side = input.signalDecision.side;
  return baseEnvelope('BULL_ANALYST', input, {
    action: bullishEvidence >= 2 ? (side === 'LONG' ? 'SUPPORT' : side === 'SHORT' ? 'OPPOSE' : 'NEUTRAL') : 'NEUTRAL',
    recommendation: 'RECORD_BULLISH_CONTEXT_WITHOUT_ENTRY_AUTHORITY',
    confidence: bullishEvidence * 25,
    rationale: `Независимый deterministic bullish context: ${bullishEvidence}/4; дополнительный голос арбитра не создаётся.`,
    source: 'DETERMINISTIC_OBSERVATION'
  });
}

export function observeRiskManager(input: EntryObservationInput): AgentObservationEnvelope {
  const failedGates = Object.entries(input.signalDecision.gateDiagnostics || {})
    .filter(([, passed]) => passed === false)
    .map(([name]) => name);
  const incomplete = input.signalDecision.dataCompleteness !== 'COMPLETE';
  return baseEnvelope('RISK_MANAGER', input, {
    action: incomplete || failedGates.length > 0 ? 'OPPOSE' : 'OBSERVE',
    recommendation: 'HARD_GUARDS_REMAIN_UNCHANGED',
    confidence: incomplete || failedGates.length > 0 ? 100 : 50,
    rationale: incomplete
      ? 'Неполные рыночные данные зафиксированы; существующие hard guards не изменены.'
      : `Зафиксированы gate diagnostics; failed=${failedGates.join(',') || 'none'}; новых вето нет.`,
    source: 'DETERMINISTIC_OBSERVATION'
  });
}

export function observePositionManager(input: EntryObservationInput): AgentObservationEnvelope {
  return baseEnvelope('POSITION_MANAGER', input, {
    action: 'DEFER_TO_EXIT_POLICY',
    recommendation: 'PRESERVE_DETERMINISTIC_EXIT_BASELINE',
    confidence: 100,
    rationale: 'На входе менеджер позиции фиксирует версию правил; защитный ExitPolicy остаётся baseline.',
    source: 'DETERMINISTIC_OBSERVATION'
  });
}

export function observeCommittee(input: EntryObservationInput): AgentObservationEnvelope {
  return baseEnvelope('COMMITTEE', input, {
    action: input.committeeEnvelope.approved ? 'SUPPORT' : 'OPPOSE',
    recommendation: 'CANONICAL_FINAL_DECISION_OBSERVED',
    confidence: input.committeeEnvelope.confidence,
    rationale: `Единый арбитр: ${input.committeeEnvelope.action}; повторный vote не выполняется.`,
    source: 'CANONICAL_COMMITTEE_ENVELOPE'
  });
}

export const DEFAULT_ENTRY_OBSERVATION_RUNNERS: Record<EntryObservationAgentId, EntryObservationRunner> = {
  SCOUT: observeScout,
  BULL_ANALYST: observeBullAnalyst,
  RISK_MANAGER: observeRiskManager,
  POSITION_MANAGER: observePositionManager,
  COMMITTEE: observeCommittee
};

class ObservationTimeout extends Error {}

async function runOneObservation(
  agentId: EntryObservationAgentId,
  runner: EntryObservationRunner,
  input: EntryObservationInput,
  timeoutMs: number
): Promise<{ envelope: AgentObservationEnvelope; diagnostic: AgentObservationRuntimeReport['agents'][number] }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ObservationTimeout()), timeoutMs);
    timer.unref?.();
  });
  try {
    const envelope = await Promise.race([
      Promise.resolve().then(() => runner(isolatedInput(input))),
      timeout
    ]);
    if (!envelope || envelope.agentId !== agentId || envelope.affectsTradingDecisions !== false) {
      throw new Error('INVALID_OBSERVATION_ENVELOPE');
    }
    return { envelope, diagnostic: { agentId, status: envelope.status } };
  } catch (error) {
    const timedOut = error instanceof ObservationTimeout;
    const fallback = baseEnvelope(agentId, input, {
      action: 'OBSERVE',
      recommendation: 'OBSERVATION_UNAVAILABLE_NO_TRADING_EFFECT',
      confidence: 0,
      rationale: timedOut ? 'Observation timeout; canonical торговый контур продолжен без изменений.' : 'Observation unavailable; canonical торговый контур продолжен без изменений.',
      source: 'DETERMINISTIC_OBSERVATION'
    });
    fallback.status = timedOut ? 'TIMEOUT' : 'UNAVAILABLE';
    return {
      envelope: fallback,
      diagnostic: {
        agentId,
        status: fallback.status,
        errorCode: timedOut ? 'AGENT_TIMEOUT' : 'AGENT_RUNNER_FAILED'
      }
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runEntryAgentObservations(
  input: EntryObservationInput,
  runners: Partial<Record<EntryObservationAgentId, EntryObservationRunner>> = {},
  options: { timeoutMs?: number } = {}
): Promise<{ envelopes: AgentObservationEnvelope[]; runtime: AgentObservationRuntimeReport }> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.min(5000, Math.floor(options.timeoutMs ?? 500)));
  const tasks = ENTRY_OBSERVATION_AGENT_IDS.map(agentId =>
    runOneObservation(agentId, runners[agentId] || DEFAULT_ENTRY_OBSERVATION_RUNNERS[agentId], input, timeoutMs));
  const settled = await Promise.allSettled(tasks);
  const successful = settled.filter((result): result is PromiseFulfilledResult<{ envelope: AgentObservationEnvelope; diagnostic: AgentObservationRuntimeReport['agents'][number] }> => result.status === 'fulfilled');
  // runOneObservation contains its own failure isolation; this guard keeps even an
  // unexpected rejection observational and excludes it rather than blocking entry.
  const byAgent = new Map(successful.map(result => [result.value.envelope.agentId, result.value]));
  const envelopes = ENTRY_OBSERVATION_AGENT_IDS.map(agentId => byAgent.get(agentId)?.envelope).filter(Boolean) as AgentObservationEnvelope[];
  return {
    envelopes,
    runtime: {
      execution: 'ISOLATED_PARALLEL_OBSERVATION_ONLY',
      startedAt,
      completedAt: Date.now(),
      agents: ENTRY_OBSERVATION_AGENT_IDS.map(agentId => byAgent.get(agentId)?.diagnostic || {
        agentId,
        status: 'UNAVAILABLE' as const,
        errorCode: 'AGENT_RUNNER_FAILED' as const
      })
    }
  };
}
