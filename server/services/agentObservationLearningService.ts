import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AtomicStateStore, resolveRuntimePaths } from '../atomicDbSaver.ts';
import {
  AGENT_FORWARD_EVALUATOR_VERSION,
  isValidForwardEvaluationSeed,
  type AgentForwardEvaluationRecord
} from './agentForwardEvaluationService.ts';
import { resolveAuthoritativeFullNet, type AgentFullNetSource, type FullNetResolution } from './agentRuleLearningService.ts';
import { isValidAgentRuleSet } from './agentRuleSetService.ts';
import { bootstrapMeanCI95, type MeanConfidenceInterval } from './strategyValidationAnalytics.ts';
import type { CanonicalAgentId } from './agentRegistry.ts';
import {
  buildAgentRuleExecutionContract,
  type AgentRuleExecutionContract
} from './agentRuleExecutionContract.ts';

export const AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION = 1 as const;
export const AGENT_OBSERVATION_MIN_SAMPLES = 30;
export const AGENT_OBSERVATION_REQUIRED_COVERAGE_PCT = 100;

export const OBSERVATION_LEARNING_AGENT_IDS = [
  'SCOUT',
  'BULL_ANALYST',
  'RISK_MANAGER',
  'POSITION_MANAGER',
  'ARCHIVIST',
  'RETROSPECTIVE',
  'COMMITTEE'
] as const;

export type ObservationLearningAgent = typeof OBSERVATION_LEARNING_AGENT_IDS[number];

export interface AgentForwardObservationSample {
  correlationId: string;
  seedFingerprint: string;
  agentId: ObservationLearningAgent;
  observationId: string;
  decisionTime: number;
  observedAt: number;
  evaluationStatus: 'COMPLETE' | 'INCOMPLETE' | 'CONFLICT';
  action: string;
  recommendation: string;
  ruleSetHash: string;
  ruleSetVersion: string;
  activeRuleIds: string[];
  matchedRuleIds: string[];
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
  tradeId?: string;
  closeTime?: number;
  closeReason?: string;
  mfePct?: number;
  maePct?: number;
}

export interface AgentObservationCandidate {
  id: string;
  agent: ObservationLearningAgent;
  category: 'strategy';
  title: string;
  description: string;
  text: string;
  lifecycleStatus: 'CANDIDATE' | 'SUPERSEDED';
  status: 'SHADOW' | 'SUPERSEDED';
  validationStatus: 'NATURAL_FORWARD_OBSERVATION_CONTEXT_ONLY';
  source: 'NATURAL_FORWARD_OBSERVATIONAL_JOURNAL';
  isArchived: false;
  ruleFamilyId: string;
  ruleVersion: number;
  parentRuleId?: string;
  supersedesRuleId?: string;
  createdAt: number;
  updatedAt: number;
  activation: 'MANUAL_ONLY';
  affectsTradingDecisions: false;
  executionContract: AgentRuleExecutionContract;
  evidenceSignature: string;
  evidence: {
    sampleSize: number;
    coveragePct: 100;
    expectancyUsd: number;
    expectancyCI95: MeanConfidenceInterval;
    configVersion: string;
    costModelVersion: number;
    exitLogicVersion: number;
    symbol: string;
    market: 'PAPER' | 'REAL';
    marketType: 'SPOT' | 'FUTURES';
    side: 'LONG' | 'SHORT';
    signalFamily: string;
    marketRegime: string;
    ruleSetHash: string;
    firstDecisionTime: number;
    lastDecisionTime: number;
    isStrictIndependentOos: true;
    counterfactualAvailable: false;
    causalClaim: 'NOT_ESTABLISHED_OBSERVATIONAL_ONLY';
    candidatePurpose: 'RETEST_HYPOTHESIS_NOT_CAUSAL_CONTRIBUTION';
  };
}

export interface AgentObservationRunStats {
  agent: ObservationLearningAgent;
  inputRecords: number;
  observedDecisions: number;
  completeObservations: number;
  incompleteObservations: number;
  missingObservations: number;
  invalidLineage: number;
  journalSamples: number;
  evaluatedGroups: number;
  createdCandidates: number;
  skippedBelowN30: number;
  skippedCoverage: number;
  skippedCi: number;
}

export interface AgentObservationLearningState {
  schemaVersion: typeof AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION;
  agent: ObservationLearningAgent;
  updatedAt: number | null;
  lastRunAt: number | null;
  samples: AgentForwardObservationSample[];
  candidates: AgentObservationCandidate[];
  lastRun: AgentObservationRunStats | null;
}

export interface AgentObservationLearningOptions {
  nowTs?: number;
  bootstrapIterations?: number;
  minSamples?: number;
  trades?: any[];
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function hash(value: any): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function text(value: unknown, fallback: string, maxLength = 100): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : fallback;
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

export function createEmptyAgentObservationLearningState(agent: ObservationLearningAgent): AgentObservationLearningState {
  return {
    schemaVersion: AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION,
    agent,
    updatedAt: null,
    lastRunAt: null,
    samples: [],
    candidates: [],
    lastRun: null
  };
}

function normalizeState(agent: ObservationLearningAgent, value: any): AgentObservationLearningState {
  if (!value || value.schemaVersion !== AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION || value.agent !== agent) {
    return createEmptyAgentObservationLearningState(agent);
  }
  return {
    schemaVersion: AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION,
    agent,
    updatedAt: finite(value.updatedAt) ? value.updatedAt : null,
    lastRunAt: finite(value.lastRunAt) ? value.lastRunAt : null,
    samples: Array.isArray(value.samples) ? clone(value.samples) : [],
    candidates: Array.isArray(value.candidates) ? clone(value.candidates) : [],
    lastRun: value.lastRun && typeof value.lastRun === 'object' ? clone(value.lastRun) : null
  };
}

function emptyStats(agent: ObservationLearningAgent, inputRecords: number): AgentObservationRunStats {
  return {
    agent,
    inputRecords,
    observedDecisions: 0,
    completeObservations: 0,
    incompleteObservations: 0,
    missingObservations: 0,
    invalidLineage: 0,
    journalSamples: 0,
    evaluatedGroups: 0,
    createdCandidates: 0,
    skippedBelowN30: 0,
    skippedCoverage: 0,
    skippedCi: 0
  };
}

function groupKey(sample: AgentForwardObservationSample): string {
  return [
    sample.ruleSetHash,
    sample.configVersion,
    `cost:${sample.costModelVersion}`,
    `exit:${sample.exitLogicVersion}`,
    sample.symbol,
    sample.market,
    sample.marketType,
    sample.side,
    sample.signalFamily,
    sample.marketRegime,
    sample.action,
    sample.recommendation
  ].join('|');
}

function authoritativeTrade(record: AgentForwardEvaluationRecord, trades: any[]): any | null {
  if (record.decisionSnapshot?.verdict !== 'APPROVE') return null;
  const finalTradeId = record.decisionSnapshot?.finalTradeId;
  if (typeof finalTradeId !== 'string' || !finalTradeId) return null;
  const matches = (Array.isArray(trades) ? trades : []).filter(trade => trade?.id === finalTradeId
    && trade.correlationId === record.correlationId);
  return matches.length === 1 ? matches[0] : null;
}

function toSample(
  agent: ObservationLearningAgent,
  record: AgentForwardEvaluationRecord,
  trades: any[],
  stats: AgentObservationRunStats
): AgentForwardObservationSample | null {
  const snapshot = record.decisionSnapshot || {};
  const seed = record.seed;
  if (!isValidForwardEvaluationSeed(seed) || snapshot.correlationId !== record.correlationId
    || snapshot.agentEvaluationEligible !== true) {
    stats.invalidLineage++;
    return null;
  }
  const envelope = (Array.isArray(snapshot.observationEnvelopes) ? snapshot.observationEnvelopes : [])
    .find((item: any) => item?.agentId === agent);
  if (!envelope) {
    stats.missingObservations++;
    return null;
  }
  const binding = snapshot.agentRuleSetBindings?.[agent];
  const validObservation = envelope.schemaVersion === 1
    && envelope.status === 'OK'
    && typeof envelope.observationId === 'string' && envelope.observationId.trim()
    && ['SUPPORT', 'OPPOSE', 'NEUTRAL', 'OBSERVE', 'DEFER_TO_EXIT_POLICY'].includes(envelope.action)
    && envelope.correlationId === record.correlationId
    && envelope.signalId === snapshot.signalId
    && envelope.proposedTradeId === snapshot.proposedTradeId
    && envelope.affectsTradingDecisions === false
    && envelope.executionAuthority === 'NONE'
    && isValidAgentRuleSet(binding)
    && binding.agentId === agent
    && envelope.ruleSetHash === binding.ruleSetHash
    && envelope.ruleSetVersion === binding.version
    && binding.cohort.configVersion === seed.configVersion
    && binding.cohort.costModelVersion === seed.costModelVersion
    && binding.cohort.exitLogicVersion === seed.exitLogicVersion
    && Array.isArray(envelope.activeRuleIds)
    && JSON.stringify(envelope.activeRuleIds) === JSON.stringify(binding.activeRuleIds)
    && Array.isArray(envelope.matchedRuleIds)
    && JSON.stringify(envelope.matchedRuleIds) === JSON.stringify(binding.matchedRuleIds);
  if (!validObservation) {
    stats.invalidLineage++;
    return null;
  }
  stats.observedDecisions++;
  const full: FullNetResolution = record.status === 'COMPLETE'
    ? resolveAuthoritativeFullNet(record, trades)
    : { kind: 'MISSING' };
  const evaluationStatus: AgentForwardObservationSample['evaluationStatus'] = finite(full.netUsd)
    ? 'COMPLETE'
    : record.status === 'CONFLICT' || full.kind === 'CONFLICT' ? 'CONFLICT' : 'INCOMPLETE';
  if (evaluationStatus === 'COMPLETE') stats.completeObservations++;
  else stats.incompleteObservations++;
  const trade = full.kind === 'EXECUTED' ? authoritativeTrade(record, trades) : null;
  if (full.kind === 'EXECUTED' && !trade) {
    stats.invalidLineage++;
    return null;
  }
  const closeTime = trade ? timestamp(trade.closeTime ?? trade.closedAt) : null;
  const mfe = trade ? [trade.mfePct, trade.maxFavorableExcursionPct, trade.mfePercent].find(finite) : undefined;
  const mae = trade ? [trade.maePct, trade.maxAdverseExcursionPct, trade.maePercent].find(finite) : undefined;
  return {
    correlationId: record.correlationId,
    seedFingerprint: seed.seedFingerprint,
    agentId: agent,
    observationId: text(envelope.observationId, 'MISSING', 160),
    decisionTime: seed.decisionTime,
    observedAt: timestamp(envelope.observedAt) || seed.decisionTime,
    evaluationStatus,
    action: text(envelope.action, 'OBSERVE', 60),
    recommendation: text(envelope.recommendation, 'OBSERVE', 160),
    ruleSetHash: binding.ruleSetHash,
    ruleSetVersion: binding.version,
    activeRuleIds: [...binding.activeRuleIds],
    matchedRuleIds: [...binding.matchedRuleIds],
    configVersion: seed.configVersion,
    costModelVersion: seed.costModelVersion,
    exitLogicVersion: seed.exitLogicVersion,
    symbol: seed.symbol,
    market: seed.market,
    marketType: seed.marketType,
    side: seed.side,
    signalFamily: text(snapshot.signalFamily, 'UNKNOWN'),
    marketRegime: text(snapshot.marketRegime, 'NEUTRAL', 60),
    ...(finite(full.netUsd) ? { fullNetUsd: full.netUsd, fullNetSource: full.source } : {}),
    ...(trade ? {
      tradeId: trade.id,
      ...(closeTime ? { closeTime } : {}),
      closeReason: text(trade.closeReason || trade.notes, 'RECORDED_EXIT', 300)
    } : {}),
    ...(finite(mfe) ? { mfePct: mfe } : {}),
    ...(finite(mae) ? { maePct: mae } : {})
  };
}

function buildCandidate(
  agent: ObservationLearningAgent,
  key: string,
  samples: AgentForwardObservationSample[],
  interval: MeanConfidenceInterval,
  previousCandidates: AgentObservationCandidate[],
  evidenceSignature: string,
  nowTs: number
): { candidate: AgentObservationCandidate; supersededId?: string } | null {
  const first = samples[0];
  // Passive observations remain valuable journal evidence, but cannot honestly become
  // an executable score adjustment without a directional ex-ante recommendation.
  if (!first || !['SUPPORT', 'OPPOSE'].includes(first.action)) return null;
  const familyId = `${agent.toLowerCase()}_observation_family_${hash(`${agent}|${key}`).slice(0, 20)}`;
  if (previousCandidates.some(candidate => candidate.ruleFamilyId === familyId && candidate.evidenceSignature === evidenceSignature)) return null;
  const versions = previousCandidates.filter(candidate => candidate.ruleFamilyId === familyId)
    .sort((a, b) => b.ruleVersion - a.ruleVersion || b.updatedAt - a.updatedAt);
  const previous = versions[0];
  const ruleVersion = previous ? previous.ruleVersion + 1 : 1;
  const values = samples.map(sample => sample.fullNetUsd!);
  const expectancy = values.reduce((sum, value) => sum + value, 0) / values.length;
  const candidateText = `[${agent} | NATURAL FORWARD OBSERVATION | SHADOW] ${first.symbol} ${first.side} ${first.signalFamily}: контекст для повторной проверки. Причинный вклад не установлен; торгового влияния нет.`;
  return {
    candidate: {
      id: `${agent.toLowerCase()}_observation_rule_${hash(`${familyId}|${ruleVersion}|${evidenceSignature}`).slice(0, 24)}`,
      agent,
      category: 'strategy',
      title: `${agent} observation: ${first.symbol} ${first.side}`,
      description: candidateText,
      text: candidateText,
      lifecycleStatus: 'CANDIDATE',
      status: 'SHADOW',
      validationStatus: 'NATURAL_FORWARD_OBSERVATION_CONTEXT_ONLY',
      source: 'NATURAL_FORWARD_OBSERVATIONAL_JOURNAL',
      isArchived: false,
      ruleFamilyId: familyId,
      ruleVersion,
      ...(previous ? { parentRuleId: previous.id, supersedesRuleId: previous.id } : {}),
      createdAt: nowTs,
      updatedAt: nowTs,
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false,
      executionContract: buildAgentRuleExecutionContract({
        symbol: first.symbol,
        side: first.side,
        signalFamily: first.signalFamily,
        marketRegime: first.marketRegime,
        market: first.market,
        marketType: first.marketType,
        direction: first.action as 'SUPPORT' | 'OPPOSE'
      }),
      evidenceSignature,
      evidence: {
        sampleSize: samples.length,
        coveragePct: 100,
        expectancyUsd: round(expectancy),
        expectancyCI95: interval,
        configVersion: first.configVersion,
        costModelVersion: first.costModelVersion,
        exitLogicVersion: first.exitLogicVersion,
        symbol: first.symbol,
        market: first.market,
        marketType: first.marketType,
        side: first.side,
        signalFamily: first.signalFamily,
        marketRegime: first.marketRegime,
        ruleSetHash: first.ruleSetHash,
        firstDecisionTime: first.decisionTime,
        lastDecisionTime: samples[samples.length - 1].decisionTime,
        isStrictIndependentOos: true,
        counterfactualAvailable: false,
        causalClaim: 'NOT_ESTABLISHED_OBSERVATIONAL_ONLY',
        candidatePurpose: 'RETEST_HYPOTHESIS_NOT_CAUSAL_CONTRIBUTION'
      }
    },
    supersededId: previous?.id
  };
}

export function runAgentObservationLearning(
  agent: ObservationLearningAgent,
  records: AgentForwardEvaluationRecord[],
  persistedState?: AgentObservationLearningState,
  options: AgentObservationLearningOptions = {}
): { state: AgentObservationLearningState; result: AgentObservationRunStats } {
  const previous = normalizeState(agent, persistedState);
  const input = Array.isArray(records) ? records : [];
  const stats = emptyStats(agent, input.length);
  const sampleMap = new Map<string, AgentForwardObservationSample>();
  for (const sample of previous.samples) {
    if (sample?.correlationId) sampleMap.set(sample.correlationId, sample);
  }
  for (const record of input) {
    const sample = toSample(agent, record, options.trades || [], stats);
    if (!sample) continue;
    const existing = sampleMap.get(sample.correlationId);
    if (existing && (existing.seedFingerprint !== sample.seedFingerprint || existing.ruleSetHash !== sample.ruleSetHash)) {
      sampleMap.set(sample.correlationId, { ...sample, evaluationStatus: 'CONFLICT', fullNetUsd: undefined, fullNetSource: undefined });
    } else sampleMap.set(sample.correlationId, sample);
  }
  const samples = [...sampleMap.values()].sort((a, b) => a.decisionTime - b.decisionTime || a.correlationId.localeCompare(b.correlationId));
  const groups = new Map<string, AgentForwardObservationSample[]>();
  for (const sample of samples) {
    const key = groupKey(sample);
    const group = groups.get(key) || [];
    group.push(sample);
    groups.set(key, group);
  }
  const candidates = previous.candidates.map(clone);
  const nowTs = options.nowTs ?? Date.now();
  const minSamples = Math.max(AGENT_OBSERVATION_MIN_SAMPLES, Math.floor(options.minSamples ?? AGENT_OBSERVATION_MIN_SAMPLES));
  stats.journalSamples = samples.length;
  stats.evaluatedGroups = groups.size;
  for (const [key, group] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const complete = group.filter(sample => sample.evaluationStatus === 'COMPLETE' && finite(sample.fullNetUsd));
    const coveragePct = group.length > 0 ? complete.length / group.length * 100 : 0;
    if (complete.length < minSamples) {
      stats.skippedBelowN30++;
      continue;
    }
    if (coveragePct !== AGENT_OBSERVATION_REQUIRED_COVERAGE_PCT) {
      stats.skippedCoverage++;
      continue;
    }
    const interval = bootstrapMeanCI95(complete.map(sample => sample.fullNetUsd!), `${agent}|${key}|observational-forward`, Math.max(10, options.bootstrapIterations ?? 1000));
    if (!interval || (interval.low <= 0 && interval.high >= 0)) {
      stats.skippedCi++;
      continue;
    }
    const evidenceSignature = hash({
      agent,
      key,
      samples: complete.map(sample => [sample.correlationId, sample.seedFingerprint, sample.ruleSetHash, sample.fullNetUsd])
    });
    const built = buildCandidate(agent, key, complete, interval, candidates, evidenceSignature, nowTs);
    if (!built) continue;
    if (built.supersededId) {
      const old = candidates.find(candidate => candidate.id === built.supersededId);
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
      schemaVersion: AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION,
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

export function getAgentObservationLearningPath(agent: ObservationLearningAgent): string {
  const explicit = process.env[`${agent}_OBSERVATION_LEARNING_PATH`];
  if (explicit) return path.resolve(explicit);
  if (process.env.VITEST !== undefined || process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), 'ai-trading-test', `${agent.toLowerCase()}-observation-learning.json`);
  }
  const paths = resolveRuntimePaths();
  return path.join(path.dirname(paths.dbPath), 'data', 'agent-observations', `${agent.toLowerCase()}.json`);
}

function readState(agent: ObservationLearningAgent, filePath: string): AgentObservationLearningState {
  try {
    if (!fs.existsSync(filePath)) return createEmptyAgentObservationLearningState(agent);
    return normalizeState(agent, JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return createEmptyAgentObservationLearningState(agent);
  }
}

export async function runAgentObservationLearningCycle(
  agent: ObservationLearningAgent,
  records: AgentForwardEvaluationRecord[],
  options: AgentObservationLearningOptions & { filePath?: string } = {}
): Promise<AgentObservationRunStats> {
  const filePath = options.filePath ? path.resolve(options.filePath) : getAgentObservationLearningPath(agent);
  const previous = readState(agent, filePath);
  const { state, result } = runAgentObservationLearning(agent, records, previous, options);
  const store = new AtomicStateStore(filePath, {
    allowSharedBackups: process.env.NODE_ENV !== 'test' && process.env.VITEST === undefined
      && process.env.TEST_MODE !== '1' && process.env.OFFLINE_MODE !== '1'
  });
  await store.saveState(state);
  return result;
}

export async function runDefaultAgentObservationLearningCycle(
  records: AgentForwardEvaluationRecord[],
  options: AgentObservationLearningOptions & { directoryPath?: string } = {}
): Promise<Record<ObservationLearningAgent, { status: 'FULFILLED' | 'REJECTED'; result?: AgentObservationRunStats; error?: string }>> {
  const settled = await Promise.allSettled(OBSERVATION_LEARNING_AGENT_IDS.map(agent => runAgentObservationLearningCycle(agent, records, {
    ...options,
    filePath: options.directoryPath ? path.join(options.directoryPath, `${agent.toLowerCase()}.json`) : undefined
  })));
  return Object.fromEntries(OBSERVATION_LEARNING_AGENT_IDS.map((agent, index) => {
    const result = settled[index];
    return [agent, result.status === 'fulfilled'
      ? { status: 'FULFILLED', result: result.value }
      : { status: 'REJECTED', error: String(result.reason?.message || result.reason || 'OBSERVATION_JOURNAL_WRITE_FAILED') }];
  })) as Record<ObservationLearningAgent, { status: 'FULFILLED' | 'REJECTED'; result?: AgentObservationRunStats; error?: string }>;
}

export function getAgentObservationLearningStatus(agent: ObservationLearningAgent) {
  const state = readState(agent, getAgentObservationLearningPath(agent));
  const versions = [...state.candidates].sort((a, b) => b.updatedAt - a.updatedAt || b.ruleVersion - a.ruleVersion);
  const complete = state.samples.filter(sample => sample.evaluationStatus === 'COMPLETE');
  const values = complete.map(sample => sample.fullNetUsd!);
  return {
    schemaVersion: state.schemaVersion,
    agent,
    updatedAt: state.updatedAt,
    lastRunAt: state.lastRunAt,
    lastRun: state.lastRun,
    journalSamples: state.samples.length,
    completeSamples: complete.length,
    coveragePct: state.samples.length > 0 ? round(complete.length / state.samples.length * 100) : 0,
    expectancyCI95: values.length >= 2 ? bootstrapMeanCI95(values, `${agent}|all|observational-status`, 200) : null,
    recentSamples: state.samples.slice(-100).reverse(),
    currentCandidates: versions.filter(candidate => candidate.lifecycleStatus === 'CANDIDATE').length,
    versions,
    methodology: {
      evidence: 'NATURAL_FORWARD_OBSERVATIONAL_ONLY',
      evaluatorVersion: AGENT_FORWARD_EVALUATOR_VERSION,
      authoritativeFullObservedNetRequired: true,
      missingFullNetPolicy: 'INCOMPLETE_NEVER_ZEROED_EXCEPT_STRICT_NO_POSITION',
      minimumSamples: AGENT_OBSERVATION_MIN_SAMPLES,
      requiredCoveragePct: AGENT_OBSERVATION_REQUIRED_COVERAGE_PCT,
      ci95MustExcludeZeroForCandidate: true,
      counterfactualAvailable: false,
      causalClaim: 'NOT_ESTABLISHED_OBSERVATIONAL_ONLY',
      automaticActivation: false,
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false
    }
  };
}

export function getAllAgentObservationLearningStatus() {
  return {
    schemaVersion: AGENT_OBSERVATION_LEARNING_SCHEMA_VERSION,
    independentJournals: true,
    agents: Object.fromEntries(OBSERVATION_LEARNING_AGENT_IDS.map(agent => [agent, getAgentObservationLearningStatus(agent)])),
    affectsTradingDecisions: false
  };
}

export function findObservationCandidate(agent: CanonicalAgentId, ruleId: string): any | null {
  if (!OBSERVATION_LEARNING_AGENT_IDS.includes(agent as ObservationLearningAgent)) return null;
  const status = getAgentObservationLearningStatus(agent as ObservationLearningAgent);
  return status.versions.find((candidate: any) => candidate.id === ruleId && candidate.lifecycleStatus === 'CANDIDATE') || null;
}
