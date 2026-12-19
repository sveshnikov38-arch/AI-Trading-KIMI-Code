import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AtomicStateStore, resolveRuntimePaths } from '../atomicDbSaver.ts';
import {
  AGENT_FORWARD_EVALUATOR_VERSION,
  AGENT_FORWARD_EVALUATOR_VERSION_LEGACY,
  isValidForwardEvaluationSeed,
  type AgentForwardEvaluationRecord
} from './agentForwardEvaluationService.ts';
import { bootstrapMeanCI95, type MeanConfidenceInterval } from './strategyValidationAnalytics.ts';
import {
  buildAgentRuleExecutionContract,
  type AgentRuleExecutionContract
} from './agentRuleExecutionContract.ts';
import {
  compareChampionChallenger,
  type ChampionChallengerComparison
} from './cohortPerformanceAnalytics.ts';

export const AGENT_RULE_LEARNING_SCHEMA_VERSION = 1 as const;
export const AGENT_RULE_MIN_STRICT_OOS_SAMPLES = 30;
export const AGENT_RULE_REQUIRED_COVERAGE_PCT = 100;

export type LearningAgent = 'HUNTER' | 'BEAR';
export type AgentRuleDirection = 'POSITIVE_CONTRIBUTION' | 'NEGATIVE_CONTRIBUTION';
export type AgentFullNetSource = 'CLOSED_TRADE_RECORDED_NET' | 'STRICT_NO_POSITION_ZERO';

export interface AgentRuleLearningSample {
  correlationId: string;
  seedFingerprint: string;
  decisionTime: number;
  evaluationStatus: 'COMPLETE' | 'PENDING' | 'FAILED' | 'UNSUPPORTED' | 'CONFLICT';
  completeAblation: boolean;
  configVersion: string;
  costModelVersion: number;
  exitLogicVersion: number;
  symbol: string;
  market: 'PAPER' | 'REAL';
  marketType: 'SPOT' | 'FUTURES';
  side: 'LONG' | 'SHORT';
  signalFamily: string;
  marketRegime: string;
  fullNetUsd?: number;
  fullNetSource?: AgentFullNetSource;
  withoutAgentNetUsd?: number;
  agentContributionDeltaUsd?: number;
}

export interface AgentRuleCandidate {
  id: string;
  agent: LearningAgent;
  category: 'strategy';
  title: string;
  description: string;
  text: string;
  lifecycleStatus: 'CANDIDATE' | 'SUPERSEDED';
  status: 'SHADOW' | 'SUPERSEDED';
  validationStatus: 'STRICT_FORWARD_OOS_PASSED';
  source: 'NATURAL_STRICT_FORWARD_OOS_AGENT_ABLATION';
  origin: 'INDEPENDENT_AGENT_FORWARD_JOURNAL';
  isArchived: false;
  ruleFamilyId: string;
  ruleVersion: number;
  parentRuleId?: string;
  supersedesRuleId?: string;
  createdAt: number;
  updatedAt: number;
  successRate: number;
  winRate: number;
  tradesCount: number;
  usageCount: 0;
  activation: 'MANUAL_ONLY';
  affectsTradingDecisions: false;
  executionContract: AgentRuleExecutionContract;
  evidenceSignature: string;
  evidenceCorrelationIds?: string[];
  championComparison?: ChampionChallengerComparison;
  evidence: {
    cohortKey: string;
    agent: LearningAgent;
    direction: AgentRuleDirection;
    sampleSize: number;
    coveragePct: 100;
    firstDecisionTime: number;
    lastDecisionTime: number;
    configVersion: string;
    costModelVersion: number;
    exitLogicVersion: number;
    symbol: string;
    marketType: 'SPOT' | 'FUTURES';
    side: 'LONG' | 'SHORT';
    signalFamily: string;
    marketRegime: string;
    fullExpectancyUsd: number;
    withoutAgentExpectancyUsd: number;
    agentContributionDeltaExpectancyUsd: number;
    agentContributionDeltaCI95: MeanConfidenceInterval;
    isStrictIndependentOos: true;
    counterfactualExecution: 'RECORDED_MODELLED_FORWARD_OUTCOMES_NOT_ACTUAL_EXECUTION';
    causalClaim: 'NOT_ESTABLISHED_BY_OBSERVATIONAL_ABLATION';
    championComparison?: ChampionChallengerComparison;
    driftReviewRecommended?: boolean;
    activation: 'MANUAL_ONLY';
    affectsTradingDecisions: false;
  };
}

export interface AgentRuleLearningRunStats {
  agent: LearningAgent;
  inputRecords: number;
  eligibleDecisions: number;
  completeDecisions: number;
  incompleteDecisions: number;
  excludedPreArbiter: number;
  excludedInvalidLineage: number;
  missingAuthoritativeFullNet: number;
  observedClosedTrades: number;
  observedStrictNoPosition: number;
  journalSamples: number;
  evaluatedGroups: number;
  createdCandidates: number;
  skippedGroupsBelowN30: number;
  skippedGroupsCoverage: number;
  skippedGroupsCi: number;
}

export interface AgentRuleLearningState {
  schemaVersion: typeof AGENT_RULE_LEARNING_SCHEMA_VERSION;
  agent: LearningAgent;
  updatedAt: number | null;
  lastRunAt: number | null;
  samples: AgentRuleLearningSample[];
  candidates: AgentRuleCandidate[];
  lastRun: AgentRuleLearningRunStats | null;
}

export interface AgentRuleLearningOptions {
  nowTs?: number;
  bootstrapIterations?: number;
  minSamples?: number;
  /** Archive-aware authoritative executed trades; never inferred from counterfactual outcomes. */
  trades?: any[];
}

const OUTCOME_POLICIES = ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'] as const;
const ACCEPTED_EVALUATOR_VERSIONS = new Set([
  AGENT_FORWARD_EVALUATOR_VERSION,
  AGENT_FORWARD_EVALUATOR_VERSION_LEGACY
]);
const ACCEPTED_COST_SCOPES = new Set([
  'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED',
  'MODELLED_FEES_SLIPPAGE_AND_DCA_FUNDING_NOT_MODELLED'
]);

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function hash(value: any): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function cleanText(value: unknown, fallback: string, maxLength: number): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : fallback;
}

export function createEmptyAgentRuleLearningState(agent: LearningAgent): AgentRuleLearningState {
  return {
    schemaVersion: AGENT_RULE_LEARNING_SCHEMA_VERSION,
    agent,
    updatedAt: null,
    lastRunAt: null,
    samples: [],
    candidates: [],
    lastRun: null
  };
}

function normalizeState(agent: LearningAgent, value: unknown): AgentRuleLearningState {
  if (!value || typeof value !== 'object') return createEmptyAgentRuleLearningState(agent);
  const state = value as Partial<AgentRuleLearningState>;
  if (state.schemaVersion !== AGENT_RULE_LEARNING_SCHEMA_VERSION || state.agent !== agent) {
    return createEmptyAgentRuleLearningState(agent);
  }
  return {
    schemaVersion: AGENT_RULE_LEARNING_SCHEMA_VERSION,
    agent,
    updatedAt: finite(state.updatedAt) ? state.updatedAt : null,
    lastRunAt: finite(state.lastRunAt) ? state.lastRunAt : null,
    samples: Array.isArray(state.samples) ? clone(state.samples) : [],
    candidates: Array.isArray(state.candidates) ? clone(state.candidates) : [],
    lastRun: state.lastRun && typeof state.lastRun === 'object' ? clone(state.lastRun) : null
  };
}

function emptyStats(agent: LearningAgent, inputRecords: number): AgentRuleLearningRunStats {
  return {
    agent,
    inputRecords,
    eligibleDecisions: 0,
    completeDecisions: 0,
    incompleteDecisions: 0,
    excludedPreArbiter: 0,
    excludedInvalidLineage: 0,
    missingAuthoritativeFullNet: 0,
    observedClosedTrades: 0,
    observedStrictNoPosition: 0,
    journalSamples: 0,
    evaluatedGroups: 0,
    createdCandidates: 0,
    skippedGroupsBelowN30: 0,
    skippedGroupsCoverage: 0,
    skippedGroupsCi: 0
  };
}

function groupKey(sample: AgentRuleLearningSample): string {
  return [
    sample.configVersion,
    `cost:${sample.costModelVersion}`,
    `exit:${sample.exitLogicVersion}`,
    sample.symbol,
    sample.market,
    sample.marketType,
    sample.side,
    sample.signalFamily,
    sample.marketRegime
  ].join('|');
}

function validOwnEnvelope(record: AgentForwardEvaluationRecord, agent: LearningAgent): boolean {
  const envelope = record.decisionSnapshot?.[agent === 'HUNTER' ? 'hunterEnvelope' : 'bearEnvelope'];
  return Boolean(
    envelope && envelope.agentName === agent
    && typeof envelope.decisionId === 'string' && envelope.decisionId.trim()
    && typeof envelope.approved === 'boolean'
    && ['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(envelope.action)
    && finite(envelope.confidence)
    && !['UNAVAILABLE', 'TIMEOUT', 'STALE'].includes(envelope.status)
  );
}

function timestamp(value: unknown): number | null {
  if (finite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function positiveVersion(value: unknown): number | null {
  return finite(value) && value >= 1 ? Math.floor(value) : null;
}

function validDecisionLineage(record: AgentForwardEvaluationRecord): boolean {
  const snapshot = record.decisionSnapshot || {};
  const hunter = snapshot.hunterEnvelope;
  const bear = snapshot.bearEnvelope;
  const committee = snapshot.committeeEnvelope;
  return Boolean(
    record.schemaVersion === 1
    && validOwnEnvelope(record, 'HUNTER')
    && validOwnEnvelope(record, 'BEAR')
    && committee
    && committee.agentName === 'COMMITTEE'
    && typeof committee.decisionId === 'string' && committee.decisionId.trim()
    && typeof committee.approved === 'boolean'
    && ['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(committee.action)
    && hunter.decisionId !== bear.decisionId
    && hunter.decisionId !== committee.decisionId
    && bear.decisionId !== committee.decisionId
    && Array.isArray(committee.agentDecisionIds)
    && committee.agentDecisionIds.includes(hunter.decisionId)
    && committee.agentDecisionIds.includes(bear.decisionId)
    && [hunter, bear, committee].every((envelope: any) =>
      envelope.correlationId === undefined || envelope.correlationId === record.correlationId)
  );
}

/** Validates the actual three-policy production counterfactual container. */
function hasCompleteStrictAblation(record: AgentForwardEvaluationRecord): boolean {
  const seed = record.seed;
  const snapshot = record.decisionSnapshot || {};
  const outcomes = record.agentAblationOutcomes;
  if (
    record.status !== 'COMPLETE'
    || seed.hasDca
    || snapshot.timestamp !== seed.decisionTime
    || !outcomes
    || outcomes.schemaVersion !== 1
    || outcomes.methodology !== 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS'
    || !ACCEPTED_EVALUATOR_VERSIONS.has(outcomes.evaluatorVersion)
    || outcomes.correlationId !== record.correlationId
    || outcomes.seedFingerprint !== seed.seedFingerprint
    || outcomes.configVersion !== seed.configVersion
    || positiveVersion(outcomes.costModelVersion) !== seed.costModelVersion
    || positiveVersion(outcomes.exitLogicVersion) !== seed.exitLogicVersion
    || outcomes.executionEffects !== 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS'
    || !ACCEPTED_COST_SCOPES.has(outcomes.costScope)
    || !['1m', '5m', '15m'].includes(outcomes.timeframe)
    || !Array.isArray(outcomes.approximations)
    || outcomes.approximations.length === 0
  ) {
    return false;
  }
  const evaluatedAt = timestamp(outcomes.evaluatedAt);
  const horizonEnd = seed.decisionTime + seed.evaluationHorizonHours * 60 * 60 * 1000;
  if (evaluatedAt === null || evaluatedAt < horizonEnd) return false;

  return OUTCOME_POLICIES.every(policy => {
    const value = outcomes.outcomes?.[policy];
    const detail = outcomes.details?.[policy];
    if (!finite(value) || detail?.policy !== policy || detail.netPnlUsd !== value) return false;
    if (detail.kind === 'NO_TRADE_BY_VARIANT') {
      return value === 0 && detail.reasonCode === 'VARIANT_REJECTED_NO_POSITION';
    }
    if (detail.kind !== 'SIMULATED_CLOSED_OHLCV') return false;
    const closeTime = timestamp(detail.closeTime);
    return Boolean(
      typeof detail.reasonCode === 'string' && detail.reasonCode
      && detail.entryPrice === seed.entryPrice
      && finite(detail.closePrice) && detail.closePrice > 0
      && closeTime !== null && closeTime > seed.decisionTime && closeTime <= evaluatedAt
      && finite(detail.grossPnlUsd)
      && finite(detail.feeUsd) && detail.feeUsd >= 0
      && finite(detail.slippageUsd) && detail.slippageUsd >= 0
      && Math.abs(value - (detail.grossPnlUsd - detail.feeUsd - detail.slippageUsd)) <= 0.00001
      && Number.isInteger(detail.eventCount) && (detail.eventCount || 0) > 0
    );
  });
}

export type FullNetResolution = {
  kind: 'EXECUTED' | 'NO_POSITION' | 'MISSING' | 'CONFLICT';
  netUsd?: number;
  source?: AgentFullNetSource;
};

/**
 * FULL_COMMITTEE is observed execution, never a fourth counterfactual. Missing,
 * open, duplicated, or cohort-mismatched trades remain incomplete evidence.
 */
export function resolveAuthoritativeFullNet(
  record: AgentForwardEvaluationRecord,
  trades: any[]
): FullNetResolution {
  const snapshot = record.decisionSnapshot || {};
  const seed = record.seed;
  const committee = snapshot.committeeEnvelope;
  const correlationId = record.correlationId;
  const finalTradeId = typeof snapshot.finalTradeId === 'string' && snapshot.finalTradeId.trim()
    ? snapshot.finalTradeId.trim()
    : '';
  const proposedTradeId = typeof snapshot.proposedTradeId === 'string' && snapshot.proposedTradeId.trim()
    ? snapshot.proposedTradeId.trim()
    : '';
  const safeTrades = Array.isArray(trades) ? trades : [];
  const linkedTrades = safeTrades.filter(trade => Boolean(trade) && (
    trade.correlationId === correlationId
    || (finalTradeId && trade.id === finalTradeId)
    || (proposedTradeId && trade.id === proposedTradeId)
  ));
  const lifecycle = String(snapshot.lifecycleStatus || '').toUpperCase();
  const intentStatus = String(snapshot.tradeIntent?.status || '').toUpperCase();
  const hasStrictNoPositionProof = snapshot.executionEffects === 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION'
    && !finalTradeId
    && linkedTrades.length === 0
    && ['REJECTED', 'NO_TRADE'].includes(lifecycle)
    && !['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN', 'CLOSED'].includes(intentStatus);
  if (hasStrictNoPositionProof) {
    return { kind: 'NO_POSITION', netUsd: 0, source: 'STRICT_NO_POSITION_ZERO' };
  }

  const approved = snapshot.verdict === 'APPROVE'
    && committee?.approved === true
    && committee?.action === 'APPROVE';

  if (approved) {
    if (!finalTradeId) return { kind: 'MISSING' };
    const matches = safeTrades.filter(trade => trade?.id === finalTradeId);
    if (matches.length !== 1 || linkedTrades.length !== 1 || matches[0] !== linkedTrades[0]) {
      return { kind: 'CONFLICT' };
    }
    const trade = matches[0];
    const closeTime = timestamp(trade.closeTime ?? trade.closedAt);
    const pnl = finite(trade.pnl) ? trade.pnl : null;
    const marketType = trade.marketType || trade.resolvedMarketType;
    if (
      trade.correlationId !== correlationId
      || trade.committeeDecisionId !== committee.decisionId
      || String(trade.status || '').toUpperCase() !== 'CLOSED'
      || pnl === null
      || closeTime === null
      || closeTime <= seed.decisionTime
      || trade.configVersion !== seed.configVersion
      || positiveVersion(trade.costModelVersion) !== seed.costModelVersion
      || positiveVersion(trade.exitLogicVersion) !== seed.exitLogicVersion
      || typeof trade.isReal !== 'boolean'
      || (trade.isReal ? 'REAL' : 'PAPER') !== seed.market
      || trade.symbol !== seed.symbol
      || trade.side !== seed.side
      || marketType !== seed.marketType
    ) {
      return { kind: 'CONFLICT' };
    }
    return { kind: 'EXECUTED', netUsd: pnl, source: 'CLOSED_TRADE_RECORDED_NET' };
  }

  const rejected = typeof snapshot.verdict === 'string'
    && snapshot.verdict !== 'APPROVE'
    && committee?.approved === false
    && committee?.action !== 'APPROVE';
  if (
    !rejected
    || snapshot.executionEffects !== 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION'
    || finalTradeId
    || linkedTrades.length > 0
    || (lifecycle && !['REJECTED', 'NO_TRADE'].includes(lifecycle))
    || ['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN', 'CLOSED'].includes(intentStatus)
  ) {
    return { kind: 'CONFLICT' };
  }
  return { kind: 'NO_POSITION', netUsd: 0, source: 'STRICT_NO_POSITION_ZERO' };
}

function toSample(
  record: AgentForwardEvaluationRecord,
  agent: LearningAgent,
  stats: AgentRuleLearningRunStats,
  trades: any[]
): AgentRuleLearningSample | null {
  const snapshot = record.decisionSnapshot || {};
  if (snapshot.agentEvaluationEligible !== true) {
    stats.excludedPreArbiter++;
    return null;
  }
  const seed = record.seed;
  if (
    !isValidForwardEvaluationSeed(seed)
    || !record.correlationId
    || snapshot.correlationId !== record.correlationId
    || !validDecisionLineage(record)
  ) {
    stats.excludedInvalidLineage++;
    return null;
  }
  stats.eligibleDecisions++;
  const outcomeContainerValid = hasCompleteStrictAblation(record);
  const full = outcomeContainerValid
    ? resolveAuthoritativeFullNet(record, trades)
    : { kind: 'MISSING' } as FullNetResolution;
  const fullNet = full.netUsd;
  const status: AgentRuleLearningSample['evaluationStatus'] = outcomeContainerValid && finite(fullNet)
    ? 'COMPLETE'
    : record.status === 'COMPLETE' ? 'CONFLICT' : record.status;
  if (status === 'COMPLETE') {
    stats.completeDecisions++;
    if (full.kind === 'EXECUTED') stats.observedClosedTrades++;
    if (full.kind === 'NO_POSITION') stats.observedStrictNoPosition++;
  } else {
    stats.incompleteDecisions++;
    if (outcomeContainerValid) stats.missingAuthoritativeFullNet++;
  }
  const outcomes = record.agentAblationOutcomes;
  const withoutAgent = outcomeContainerValid
    ? outcomes!.outcomes[agent === 'HUNTER' ? 'WITHOUT_HUNTER' : 'WITHOUT_BEAR']
    : undefined;
  return {
    correlationId: record.correlationId,
    seedFingerprint: seed.seedFingerprint,
    decisionTime: seed.decisionTime,
    evaluationStatus: status,
    completeAblation: outcomeContainerValid,
    configVersion: seed.configVersion,
    costModelVersion: seed.costModelVersion,
    exitLogicVersion: seed.exitLogicVersion,
    symbol: seed.symbol,
    market: seed.market,
    marketType: seed.marketType,
    side: seed.side,
    signalFamily: cleanText(snapshot.signalFamily, 'UNKNOWN', 100),
    marketRegime: cleanText(snapshot.marketRegime, 'NEUTRAL', 60),
    ...(finite(fullNet) ? { fullNetUsd: fullNet, fullNetSource: full.source } : {}),
    ...(finite(withoutAgent) ? { withoutAgentNetUsd: withoutAgent } : {}),
    ...(finite(fullNet) && finite(withoutAgent)
      ? { agentContributionDeltaUsd: round(fullNet - withoutAgent) }
      : {})
  };
}


function buildCandidate(
  agent: LearningAgent,
  key: string,
  samples: AgentRuleLearningSample[],
  direction: AgentRuleDirection,
  deltaCI95: MeanConfidenceInterval,
  previousCandidates: AgentRuleCandidate[],
  evidenceSignature: string,
  nowTs: number
): { candidate: AgentRuleCandidate; supersededIds: string[] } | null {
  const first = samples[0];
  if (!first || !['PAPER', 'REAL'].includes(first.market)) return null;
  const familyId = `${agent.toLowerCase()}_family_${hash(`${agent}|${key}|${direction}`).slice(0, 20)}`;
  if (previousCandidates.some(candidate =>
    candidate.ruleFamilyId === familyId && candidate.evidenceSignature === evidenceSignature)) {
    return null;
  }
  const versions = previousCandidates
    .filter(candidate => candidate.ruleFamilyId === familyId)
    .sort((a, b) => b.ruleVersion - a.ruleVersion || b.updatedAt - a.updatedAt);
  const previous = versions[0];
  const ruleVersion = previous ? previous.ruleVersion + 1 : 1;
  const id = `${agent.toLowerCase()}_rule_${hash(`${familyId}|${ruleVersion}|${evidenceSignature}`).slice(0, 24)}`;
  const fullValues = samples.map(sample => sample.fullNetUsd!);
  const withoutValues = samples.map(sample => sample.withoutAgentNetUsd!);
  const deltas = samples.map(sample => sample.agentContributionDeltaUsd!);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const fullMean = mean(fullValues);
  const withoutMean = mean(withoutValues);
  const deltaMean = mean(deltas);
  const directionText = direction === 'POSITIVE_CONTRIBUTION'
    ? 'положительный парный вклад агента'
    : 'отрицательный парный вклад агента; требуется ручной пересмотр';
  const evidenceCorrelationIds = samples.map(sample => sample.correlationId);
  const previousEvidenceIds = new Set(previous?.evidenceCorrelationIds || []);
  const championSamples = previousEvidenceIds.size > 0
    ? samples.filter(sample => previousEvidenceIds.has(sample.correlationId))
    : [];
  const challengerSamples = previousEvidenceIds.size > 0
    ? samples.filter(sample => !previousEvidenceIds.has(sample.correlationId))
    : [];
  const championComparison = previousEvidenceIds.size > 0
    ? compareChampionChallenger(championSamples, challengerSamples)
    : undefined;
  const text = `[${agent} | STRICT FORWARD OOS | SHADOW] ${first.symbol} ${first.side} ${first.signalFamily} ${first.marketRegime}: ${directionText}. Не активировано и не влияет на торговые решения.`;
  const candidate: AgentRuleCandidate = {
    id,
    agent,
    category: 'strategy',
    title: `${agent} STRICT OOS: ${first.symbol} ${first.side} ${first.signalFamily}`,
    description: text,
    text,
    lifecycleStatus: 'CANDIDATE',
    status: 'SHADOW',
    validationStatus: 'STRICT_FORWARD_OOS_PASSED',
    source: 'NATURAL_STRICT_FORWARD_OOS_AGENT_ABLATION',
    origin: 'INDEPENDENT_AGENT_FORWARD_JOURNAL',
    isArchived: false,
    ruleFamilyId: familyId,
    ruleVersion,
    parentRuleId: previous?.id,
    supersedesRuleId: previous?.id,
    createdAt: nowTs,
    updatedAt: nowTs,
    successRate: fullValues.filter(value => value > 0).length / samples.length,
    winRate: round((fullValues.filter(value => value > 0).length / samples.length) * 100),
    tradesCount: samples.length,
    usageCount: 0,
    activation: 'MANUAL_ONLY',
    affectsTradingDecisions: false,
    executionContract: buildAgentRuleExecutionContract({
      symbol: first.symbol,
      side: first.side,
      signalFamily: first.signalFamily,
      marketRegime: first.marketRegime,
      market: first.market,
      marketType: first.marketType,
      direction
    }),
    evidenceSignature,
    evidenceCorrelationIds,
    ...(championComparison ? { championComparison } : {}),
    evidence: {
      cohortKey: key,
      agent,
      direction,
      sampleSize: samples.length,
      coveragePct: 100,
      firstDecisionTime: first.decisionTime,
      lastDecisionTime: samples[samples.length - 1].decisionTime,
      configVersion: first.configVersion,
      costModelVersion: first.costModelVersion,
      exitLogicVersion: first.exitLogicVersion,
      symbol: first.symbol,
      marketType: first.marketType,
      side: first.side,
      signalFamily: first.signalFamily,
      marketRegime: first.marketRegime,
      fullExpectancyUsd: round(fullMean),
      withoutAgentExpectancyUsd: round(withoutMean),
      agentContributionDeltaExpectancyUsd: round(deltaMean),
      agentContributionDeltaCI95: deltaCI95,
      isStrictIndependentOos: true,
      counterfactualExecution: 'RECORDED_MODELLED_FORWARD_OUTCOMES_NOT_ACTUAL_EXECUTION',
      causalClaim: 'NOT_ESTABLISHED_BY_OBSERVATIONAL_ABLATION',
      ...(championComparison ? { championComparison } : {}),
      ...(championComparison?.status === 'CHALLENGER_REJECTED' ? { driftReviewRecommended: true } : {}),
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false
    }
  };
  return { candidate, supersededIds: previous ? [previous.id] : [] };
}

export function runAgentRuleLearning(
  agent: LearningAgent,
  records: AgentForwardEvaluationRecord[],
  persistedState?: AgentRuleLearningState,
  options: AgentRuleLearningOptions = {}
): { state: AgentRuleLearningState; result: AgentRuleLearningRunStats } {
  const previous = normalizeState(agent, persistedState);
  const input = Array.isArray(records) ? records : [];
  const stats = emptyStats(agent, input.length);
  const sampleMap = new Map<string, AgentRuleLearningSample>();
  for (const sample of previous.samples) {
    if (sample && typeof sample.correlationId === 'string') sampleMap.set(sample.correlationId, sample);
  }

  for (const record of input) {
    const sample = toSample(record, agent, stats, options.trades || []);
    if (!sample) continue;
    const existing = sampleMap.get(sample.correlationId);
    if (existing && existing.seedFingerprint !== sample.seedFingerprint) {
      sampleMap.set(sample.correlationId, {
        ...sample,
        evaluationStatus: 'CONFLICT',
        completeAblation: false,
        fullNetUsd: undefined,
        withoutAgentNetUsd: undefined,
        agentContributionDeltaUsd: undefined
      });
    } else {
      sampleMap.set(sample.correlationId, sample);
    }
  }

  const samples = [...sampleMap.values()]
    .sort((a, b) => a.decisionTime - b.decisionTime || a.correlationId.localeCompare(b.correlationId));
  const candidates = previous.candidates.map(candidate => ({ ...candidate }));
  const groups = new Map<string, AgentRuleLearningSample[]>();
  for (const sample of samples) {
    const key = groupKey(sample);
    const group = groups.get(key) || [];
    group.push(sample);
    groups.set(key, group);
  }
  stats.evaluatedGroups = groups.size;
  stats.journalSamples = samples.length;
  const nowTs = options.nowTs ?? Date.now();
  const minSamples = Math.max(AGENT_RULE_MIN_STRICT_OOS_SAMPLES, Math.floor(options.minSamples ?? AGENT_RULE_MIN_STRICT_OOS_SAMPLES));
  const bootstrapIterations = Math.max(10, Math.floor(options.bootstrapIterations ?? 1000));

  for (const [key, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const complete = group.filter(sample => sample.evaluationStatus === 'COMPLETE'
      && sample.completeAblation
      && finite(sample.fullNetUsd)
      && finite(sample.withoutAgentNetUsd)
      && finite(sample.agentContributionDeltaUsd));
    const coveragePct = group.length > 0 ? (complete.length / group.length) * 100 : 0;
    if (complete.length < minSamples) {
      stats.skippedGroupsBelowN30++;
      continue;
    }
    if (coveragePct !== AGENT_RULE_REQUIRED_COVERAGE_PCT) {
      stats.skippedGroupsCoverage++;
      continue;
    }
    const deltas = complete.map(sample => sample.agentContributionDeltaUsd!);
    const deltaCI95 = bootstrapMeanCI95(deltas, `${agent}|${key}|strict-forward-delta`, bootstrapIterations);
    if (!deltaCI95 || (deltaCI95.low <= 0 && deltaCI95.high >= 0)) {
      stats.skippedGroupsCi++;
      continue;
    }
    const direction: AgentRuleDirection = deltaCI95.low > 0 ? 'POSITIVE_CONTRIBUTION' : 'NEGATIVE_CONTRIBUTION';
    const evidenceSignature = hash({
      agent,
      key,
      direction,
      samples: complete.map(sample => [
        sample.correlationId,
        sample.seedFingerprint,
        sample.fullNetUsd,
        sample.withoutAgentNetUsd,
        sample.agentContributionDeltaUsd
      ])
    });
    const built = buildCandidate(agent, key, complete, direction, deltaCI95, candidates, evidenceSignature, nowTs);
    if (!built) continue;
    for (const id of built.supersededIds) {
      const old = candidates.find(candidate => candidate.id === id);
      if (old && old.lifecycleStatus === 'CANDIDATE') {
        old.lifecycleStatus = 'SUPERSEDED';
        old.status = 'SUPERSEDED';
        old.updatedAt = nowTs;
      }
    }
    candidates.push(built.candidate);
    stats.createdCandidates++;
  }

  return {
    state: {
      schemaVersion: AGENT_RULE_LEARNING_SCHEMA_VERSION,
      agent,
      updatedAt: nowTs,
      lastRunAt: nowTs,
      samples,
      candidates,
      lastRun: stats
    },
    result: stats
  };
}


export function getAgentRuleLearningPath(agent: LearningAgent): string {
  const explicit = agent === 'HUNTER'
    ? process.env.HUNTER_RULE_LEARNING_PATH
    : process.env.BEAR_RULE_LEARNING_PATH;
  if (explicit) return path.resolve(explicit);
  if (process.env.VITEST !== undefined || process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), 'ai-trading-test', `${agent.toLowerCase()}-rule-learning.json`);
  }
  const paths = resolveRuntimePaths();
  return path.join(path.dirname(paths.dbPath), 'data', `${agent.toLowerCase()}-rule-learning.json`);
}

function readState(agent: LearningAgent, filePath: string): AgentRuleLearningState {
  if (!fs.existsSync(filePath)) return createEmptyAgentRuleLearningState(agent);
  try {
    return normalizeState(agent, JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return createEmptyAgentRuleLearningState(agent);
  }
}

export function getAgentRuleLearningStatus(agent: LearningAgent): any {
  const state = readState(agent, getAgentRuleLearningPath(agent));
  const versions = [...state.candidates].sort((a, b) =>
    b.updatedAt - a.updatedAt || a.ruleFamilyId.localeCompare(b.ruleFamilyId) || b.ruleVersion - a.ruleVersion);
  return {
    schemaVersion: state.schemaVersion,
    agent: state.agent,
    updatedAt: state.updatedAt,
    lastRunAt: state.lastRunAt,
    lastRun: state.lastRun,
    journalSamples: state.samples.length,
    recentSamples: state.samples.slice(-100).reverse(),
    currentCandidates: versions.filter(candidate => candidate.lifecycleStatus === 'CANDIDATE').length,
    versions,
    methodology: {
      evidence: 'NATURAL_STRICT_FORWARD_OOS_ONLY',
      contribution: 'FULL_COMMITTEE_MINUS_WITHOUT_OWN_AGENT_PAIRED_NET',
      minimumSamples: AGENT_RULE_MIN_STRICT_OOS_SAMPLES,
      requiredCoveragePct: AGENT_RULE_REQUIRED_COVERAGE_PCT,
      completeThreePolicyCounterfactualAblationRequired: true,
      authoritativeFullObservedNetRequired: true,
      missingFullNetPolicy: 'NEVER_ZEROED_EXCEPT_STRICT_NO_POSITION',
      ci95MustExcludeZero: true,
      counterfactualExecution: 'MODELLED_NOT_ACTUAL_EXECUTION',
      causalClaim: 'NOT_ESTABLISHED_BY_OBSERVATIONAL_ABLATION',
      automaticActivation: false,
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false
    }
  };
}

export function getAllAgentRuleLearningStatus(): any {
  return {
    schemaVersion: AGENT_RULE_LEARNING_SCHEMA_VERSION,
    independentJournals: true,
    agents: {
      HUNTER: getAgentRuleLearningStatus('HUNTER'),
      BEAR: getAgentRuleLearningStatus('BEAR')
    },
    affectsTradingDecisions: false
  };
}

export async function runAgentRuleLearningCycle(
  agent: LearningAgent,
  records: AgentForwardEvaluationRecord[],
  options: AgentRuleLearningOptions & { store?: AtomicStateStore; filePath?: string } = {}
): Promise<AgentRuleLearningRunStats> {
  const filePath = options.filePath ? path.resolve(options.filePath) : getAgentRuleLearningPath(agent);
  const store = options.store || new AtomicStateStore(filePath);
  const previous = readState(agent, store.getFilePath());
  const { state, result } = runAgentRuleLearning(agent, records, previous, options);
  await store.saveState(state);
  return result;
}

/** One agent's persistence failure never blocks its peer or the trading loop. */
export async function runDefaultAgentRuleLearningCycle(
  records: AgentForwardEvaluationRecord[],
  options: AgentRuleLearningOptions & { hunterFilePath?: string; bearFilePath?: string } = {}
): Promise<Record<LearningAgent, { status: 'FULFILLED' | 'REJECTED'; result?: AgentRuleLearningRunStats; error?: string }>> {
  const [hunter, bear] = await Promise.allSettled([
    runAgentRuleLearningCycle('HUNTER', records, { ...options, filePath: options.hunterFilePath }),
    runAgentRuleLearningCycle('BEAR', records, { ...options, filePath: options.bearFilePath })
  ]);
  return {
    HUNTER: hunter.status === 'fulfilled'
      ? { status: 'FULFILLED', result: hunter.value }
      : { status: 'REJECTED', error: String(hunter.reason?.message || hunter.reason || 'HUNTER_LEARNING_WRITE_FAILED') },
    BEAR: bear.status === 'fulfilled'
      ? { status: 'FULFILLED', result: bear.value }
      : { status: 'REJECTED', error: String(bear.reason?.message || bear.reason || 'BEAR_LEARNING_WRITE_FAILED') }
  };
}
