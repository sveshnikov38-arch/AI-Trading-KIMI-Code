import { isOperationalTrade } from './tradeMetrics.ts';
import {
  bootstrapMeanCI95,
  type MeanConfidenceInterval,
  type ValidationMarket
} from './strategyValidationAnalytics.ts';
import type { AgentDecisionEnvelope } from './agentEngine.ts';
import {
  AGENT_FORWARD_EVALUATOR_VERSION,
  AGENT_FORWARD_EVALUATOR_VERSION_LEGACY,
  isValidForwardEvaluationSeed
} from './agentForwardEvaluationService.ts';

const ACCEPTED_EVALUATOR_VERSIONS = new Set([
  AGENT_FORWARD_EVALUATOR_VERSION,
  AGENT_FORWARD_EVALUATOR_VERSION_LEGACY
]);
const ACCEPTED_COST_SCOPES = new Set([
  'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED',
  'MODELLED_FEES_SLIPPAGE_AND_DCA_FUNDING_NOT_MODELLED'
]);

export type AgentAblationPolicy =
  | 'FULL_COMMITTEE'
  | 'WITHOUT_HUNTER'
  | 'WITHOUT_BEAR'
  | 'WITHOUT_AGENTS';

export type AgentContributionVerdict =
  | 'BASELINE'
  | 'INSUFFICIENT_DATA'
  | 'NOT_IDENTIFIABLE'
  | 'POSITIVE_CONTRIBUTION_SUPPORTED'
  | 'NEGATIVE_CONTRIBUTION_SUPPORTED'
  | 'CONTRIBUTION_NOT_CONFIRMED';

export interface AgentAblationMetrics {
  policy: AgentAblationPolicy;
  status: 'COMPUTED' | 'INSUFFICIENT_DATA' | 'NOT_IDENTIFIABLE' | 'PARTIAL_COVERAGE';
  candidateCount: number;
  evaluatedCandidateCount: number;
  coveragePct: number;
  netPnlUsd: number | null;
  expectancyPerCandidateUsd: number | null;
  expectancyCI95: MeanConfidenceInterval | null;
  maxDrawdownUsd: number | null;
  maxDrawdownPct: null;
  deltaNetVsFullUsd: number | null;
  deltaExpectancyVsFullUsd: number | null;
  deltaExpectancyCI95: MeanConfidenceInterval | null;
  verdict: AgentContributionVerdict;
}

export interface AgentAblationWindow {
  candidateCount: number;
  fromDecisionTime: number | null;
  toDecisionTime: number | null;
  policies: Record<AgentAblationPolicy, AgentAblationMetrics>;
}

export interface AgentAblationWalkForwardFold {
  fold: number;
  trainCandidateCount: number;
  testCandidateCount: number;
  testStartIndex: number;
  testEndIndex: number;
  trainFromDecisionTime: number;
  trainToDecisionTime: number;
  testFromDecisionTime: number;
  testToDecisionTime: number;
  test: AgentAblationWindow;
}

export interface AgentContributionCohort {
  key: string;
  market: ValidationMarket;
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
  firstDecisionTime: number;
  lastDecisionTime: number;
  pnlSources: Record<string, number>;
  chronologicalHoldout: {
    method: 'CHRONOLOGICAL_70_30_PROXY';
    isStrictIndependentOos: false;
    train: AgentAblationWindow;
    outOfSample: AgentAblationWindow;
  };
  walkForward: {
    method: 'ANCHORED_EXPANDING_WINDOW_SHARED_CANDIDATES';
    performsOptimization: false;
    minTrainCandidates: number;
    minTestCandidates: number;
    status: 'INSUFFICIENT_DATA' | 'COMPUTED';
    folds: AgentAblationWalkForwardFold[];
    stitchedOutOfSample: AgentAblationWindow | null;
  };
  forwardOutOfSample: {
    method: 'FROZEN_DECISION_TIME_POST_DECISION_WEEX_OHLCV';
    isStrictIndependentOos: boolean;
    status: 'COMPUTED' | 'INSUFFICIENT_DATA';
    requiresCompleteAblation: true;
    excludedCandidateCount: number;
    outOfSample: AgentAblationWindow;
  };
  primaryOutOfSample: AgentAblationWindow;
  verdictBasis: 'STRICT_FORWARD_OOS' | 'CHRONOLOGICAL_HOLDOUT' | 'WALK_FORWARD_STITCHED_OOS';
}

export interface AgentContributionReport {
  schemaVersion: 1;
  generatedAt: string;
  status: 'INSUFFICIENT_LINEAGE' | 'OBSERVED_ONLY_COUNTERFACTUALS_MISSING' | 'ABLATION_COMPUTED';
  methodology: {
    executionEffects: 'READ_ONLY_NO_TRADING_MUTATIONS';
    observedNet: 'RECORDED_NET_AFTER_COSTS_ONLY';
    counterfactualNet: 'EXPLICIT_RECORDED_OUTCOMES_REQUIRED';
    missingCounterfactualPnl: 'NEVER_ZEROED_OR_ESTIMATED';
    filteredCandidatePnl: 'MUST_BE_RECORDED_BY_INDEPENDENT_EVALUATOR';
    rejectedOutcomeInference: false;
    paperAndRealMixed: false;
    configurationVersionsMixed: false;
    causalClaim: 'NOT_ESTABLISHED_BY_OBSERVATIONAL_ABLATION';
    holdout: 'CHRONOLOGICAL_PROXY_NOT_STRICT_OOS';
    walkForward: 'SHARED_CANDIDATES_WITHOUT_OPTIMIZATION';
    forwardOos: 'FROZEN_AT_DECISION_COMPLETE_POST_DECISION_OHLCV_ONLY';
    forwardCounterfactualExecution: 'MODELLED_NOT_ACTUAL_EXECUTION';
    drawdownPercentRequiresAccountEquity: true;
  };
  coverage: {
    inputTrades: number;
    duplicateTradeIds: number;
    conflictingDuplicateTradeIds: number;
    missingTradeId: number;
    nonOperational: number;
    notClosed: number;
    missingCloseTime: number;
    missingNetPnl: number;
    missingLineage: number;
    bundleNotFound: number;
    lineageMismatch: number;
    invalidAgentEnvelopes: number;
    committeeNotApproved: number;
    counterfactualCohortMismatch: number;
    eligibleExecutedSamples: number;
    eligibleRejectedSamples: number;
    rejectedExecutionConflicts: number;
    decisionBundles: number;
    rejectedDecisionBundles: number;
    rejectedWithRecordedOutcomes: number;
    forwardPending: number;
    forwardFailed: number;
    forwardUnsupported: number;
    forwardConflict: number;
    samplesWithAnyCounterfactual: number;
    samplesWithCompleteAblation: number;
    strictForwardEligibleSamples: number;
    strictForwardExcludedSamples: number;
    preArbiterDecisionBundles: number;
    preArbiterWithForwardSeed: number;
    preArbiterForwardComplete: number;
    preArbiterForwardPending: number;
    preArbiterForwardFailed: number;
    preArbiterForwardUnsupported: number;
    preArbiterForwardConflict: number;
  };
  cohorts: AgentContributionCohort[];
}

export interface AgentContributionOptions {
  nowTs?: number;
  minTrainCandidates?: number;
  minTestCandidates?: number;
  bootstrapIterations?: number;
}

interface AgentEvaluationSample {
  id: string;
  decisionTime: number;
  market: ValidationMarket;
  configVersion: string;
  costModelVersion: number | null;
  exitLogicVersion: number | null;
  pnlSource: string;
  strictForwardOos: boolean;
  outcomes: Partial<Record<AgentAblationPolicy, number>>;
}

const POLICIES: AgentAblationPolicy[] = [
  'FULL_COMMITTEE',
  'WITHOUT_HUNTER',
  'WITHOUT_BEAR',
  'WITHOUT_AGENTS'
];
const COUNTERFACTUAL_POLICIES = POLICIES.filter(policy => policy !== 'FULL_COMMITTEE');
const round = (value: number): number => Number(value.toFixed(6));

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function timestamp(value: unknown): number | null {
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

function compareSamples(a: AgentEvaluationSample, b: AgentEvaluationSample): number {
  return a.decisionTime - b.decisionTime || a.id.localeCompare(b.id);
}

function emptyCoverage(inputTrades: number, decisionBundles: number): AgentContributionReport['coverage'] {
  return {
    inputTrades,
    duplicateTradeIds: 0,
    conflictingDuplicateTradeIds: 0,
    missingTradeId: 0,
    nonOperational: 0,
    notClosed: 0,
    missingCloseTime: 0,
    missingNetPnl: 0,
    missingLineage: 0,
    bundleNotFound: 0,
    lineageMismatch: 0,
    invalidAgentEnvelopes: 0,
    committeeNotApproved: 0,
    counterfactualCohortMismatch: 0,
    eligibleExecutedSamples: 0,
    eligibleRejectedSamples: 0,
    rejectedExecutionConflicts: 0,
    decisionBundles,
    rejectedDecisionBundles: 0,
    rejectedWithRecordedOutcomes: 0,
    forwardPending: 0,
    forwardFailed: 0,
    forwardUnsupported: 0,
    forwardConflict: 0,
    samplesWithAnyCounterfactual: 0,
    samplesWithCompleteAblation: 0,
    strictForwardEligibleSamples: 0,
    strictForwardExcludedSamples: 0,
    preArbiterDecisionBundles: 0,
    preArbiterWithForwardSeed: 0,
    preArbiterForwardComplete: 0,
    preArbiterForwardPending: 0,
    preArbiterForwardFailed: 0,
    preArbiterForwardUnsupported: 0,
    preArbiterForwardConflict: 0
  };
}

function validAgentEnvelope(
  envelope: AgentDecisionEnvelope | undefined,
  agentName: 'HUNTER' | 'BEAR'
): boolean {
  return Boolean(
    envelope
    && envelope.agentName === agentName
    && typeof envelope.decisionId === 'string'
    && envelope.decisionId.trim()
    && typeof envelope.approved === 'boolean'
    && ['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(envelope.action)
    && finiteNumber(envelope.confidence) !== null
    && envelope.status !== 'UNAVAILABLE'
    && envelope.status !== 'TIMEOUT'
    && envelope.status !== 'STALE'
  );
}

function hasStrictForwardEvidence(
  bundle: Record<string, any>,
  expected: Pick<AgentEvaluationSample, 'decisionTime' | 'market' | 'configVersion' | 'costModelVersion' | 'exitLogicVersion'>
): boolean {
  const seed = bundle.forwardEvaluationSeed;
  const container = bundle.agentAblationOutcomes;
  if (
    bundle.forwardEvaluationStatus !== 'COMPLETE'
    || !isValidForwardEvaluationSeed(seed)
    || seed.hasDca
    || seed.decisionTime !== expected.decisionTime
    || seed.market !== expected.market
    || seed.configVersion.trim() !== expected.configVersion
    || seed.costModelVersion !== expected.costModelVersion
    || seed.exitLogicVersion !== expected.exitLogicVersion
    || !container
    || container.schemaVersion !== 1
    || container.methodology !== 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS'
    || !ACCEPTED_EVALUATOR_VERSIONS.has(container.evaluatorVersion)
    || container.correlationId !== bundle.correlationId
    || container.seedFingerprint !== seed.seedFingerprint
    || container.configVersion !== expected.configVersion
    || positiveVersion(container.costModelVersion) !== expected.costModelVersion
    || positiveVersion(container.exitLogicVersion) !== expected.exitLogicVersion
    || container.executionEffects !== 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS'
    || !ACCEPTED_COST_SCOPES.has(container.costScope)
    || !['1m', '5m', '15m'].includes(container.timeframe)
    || !Array.isArray(container.approximations)
    || container.approximations.length === 0
  ) {
    return false;
  }

  const evaluatedAt = timestamp(container.evaluatedAt);
  const horizonEnd = seed.decisionTime + seed.evaluationHorizonHours * 60 * 60 * 1000;
  if (evaluatedAt === null || evaluatedAt < horizonEnd) return false;

  return COUNTERFACTUAL_POLICIES.every(policy => {
    const value = finiteNumber(container.outcomes?.[policy]);
    const detail = container.details?.[policy];
    if (value === null || detail?.policy !== policy || finiteNumber(detail?.netPnlUsd) !== value) return false;
    if (detail.kind === 'NO_TRADE_BY_VARIANT') {
      return value === 0 && detail.reasonCode === 'VARIANT_REJECTED_NO_POSITION';
    }
    if (detail.kind !== 'SIMULATED_CLOSED_OHLCV') return false;
    const closeTime = timestamp(detail.closeTime);
    return Boolean(
      typeof detail.reasonCode === 'string' && detail.reasonCode
      && detail.entryPrice === seed.entryPrice
      && finiteNumber(detail.closePrice) !== null && detail.closePrice > 0
      && closeTime !== null && closeTime > seed.decisionTime && closeTime <= evaluatedAt
      && finiteNumber(detail.grossPnlUsd) !== null
      && finiteNumber(detail.feeUsd) !== null && detail.feeUsd >= 0
      && finiteNumber(detail.slippageUsd) !== null && detail.slippageUsd >= 0
      && Math.abs(value - (detail.grossPnlUsd - detail.feeUsd - detail.slippageUsd)) <= 0.00001
      && Number.isInteger(detail.eventCount) && detail.eventCount > 0
    );
  });
}

function readCounterfactualOutcomes(
  bundle: Record<string, any>,
  cohort: Pick<AgentEvaluationSample, 'configVersion' | 'costModelVersion' | 'exitLogicVersion'>,
  coverage: AgentContributionReport['coverage']
): Partial<Record<AgentAblationPolicy, number>> {
  const container = bundle.agentAblationOutcomes;
  if (!container || typeof container !== 'object') return {};
  if (bundle.forwardEvaluationSeed && bundle.forwardEvaluationStatus !== 'COMPLETE') return {};
  if (
    bundle.forwardEvaluationSeed && (
      container.correlationId !== bundle.correlationId
      || container.seedFingerprint !== bundle.forwardEvaluationSeed.seedFingerprint
      || container.evaluatorVersion !== 'WEEX_CLOSED_OHLCV_FORWARD_V1'
    )
  ) {
    coverage.counterfactualCohortMismatch++;
    return {};
  }
  if (
    container.schemaVersion !== 1
    || container.methodology !== 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS'
    || container.configVersion !== cohort.configVersion
    || positiveVersion(container.costModelVersion) !== cohort.costModelVersion
    || positiveVersion(container.exitLogicVersion) !== cohort.exitLogicVersion
  ) {
    coverage.counterfactualCohortMismatch++;
    return {};
  }

  const outcomes: Partial<Record<AgentAblationPolicy, number>> = {};
  for (const policy of COUNTERFACTUAL_POLICIES) {
    const value = finiteNumber(container.outcomes?.[policy]);
    if (value !== null) outcomes[policy] = value;
  }
  return outcomes;
}

function selectExecutedSamples(
  trades: any[],
  decisionBundles: any[],
  coverage: AgentContributionReport['coverage']
): AgentEvaluationSample[] {
  const bundleMap = new Map<string, Record<string, any>>();
  for (const bundle of decisionBundles) {
    if (!bundle || typeof bundle.correlationId !== 'string' || !bundle.correlationId.trim()) continue;
    if (!bundleMap.has(bundle.correlationId)) {
      bundleMap.set(bundle.correlationId, bundle);
      const committee = bundle.committeeEnvelope;
      const isRejected = typeof bundle.verdict === 'string'
        ? bundle.verdict !== 'APPROVE'
        : committee?.approved === false;
      if (isRejected) {
        coverage.rejectedDecisionBundles++;
        const hasOutcome = COUNTERFACTUAL_POLICIES.some(policy =>
          finiteNumber(bundle.agentAblationOutcomes?.outcomes?.[policy]) !== null
        );
        if (hasOutcome) coverage.rejectedWithRecordedOutcomes++;
      }
      if (bundle.forwardEvaluationSeed) {
        if (bundle.forwardEvaluationStatus === 'PENDING') coverage.forwardPending++;
        else if (bundle.forwardEvaluationStatus === 'FAILED') coverage.forwardFailed++;
        else if (bundle.forwardEvaluationStatus === 'UNSUPPORTED') coverage.forwardUnsupported++;
        else if (bundle.forwardEvaluationStatus === 'CONFLICT') coverage.forwardConflict++;
      }
    }
  }

  const deduplicated = new Map<string, any>();
  const conflictingIds = new Set<string>();
  const signatures = new Map<string, string>();
  for (const trade of Array.isArray(trades) ? trades : []) {
    if (!trade || typeof trade.id !== 'string' || !trade.id.trim()) {
      coverage.missingTradeId++;
      continue;
    }
    const id = trade.id.trim();
    const signature = JSON.stringify([
      trade.status,
      trade.correlationId,
      trade.committeeDecisionId,
      finiteNumber(trade.pnl),
      timestamp(trade.closeTime ?? trade.closedAt),
      trade.isReal === true
    ]);
    if (deduplicated.has(id)) {
      coverage.duplicateTradeIds++;
      if (signatures.get(id) !== signature) conflictingIds.add(id);
      continue;
    }
    deduplicated.set(id, trade);
    signatures.set(id, signature);
  }
  coverage.conflictingDuplicateTradeIds = conflictingIds.size;

  const samples: AgentEvaluationSample[] = [];
  for (const trade of deduplicated.values()) {
    if (conflictingIds.has(trade.id)) {
      coverage.lineageMismatch++;
      continue;
    }
    if (!isOperationalTrade(trade, { includePaper: true })) {
      coverage.nonOperational++;
      continue;
    }
    if (String(trade.status || '').toUpperCase() !== 'CLOSED') {
      coverage.notClosed++;
      continue;
    }
    const closeTime = timestamp(trade.closeTime ?? trade.closedAt);
    if (closeTime === null) {
      coverage.missingCloseTime++;
      continue;
    }
    const pnlUsd = finiteNumber(trade.pnl);
    if (pnlUsd === null) {
      coverage.missingNetPnl++;
      continue;
    }

    const correlationId = typeof trade.correlationId === 'string' ? trade.correlationId.trim() : '';
    const committeeDecisionId = typeof trade.committeeDecisionId === 'string'
      ? trade.committeeDecisionId.trim()
      : '';
    if (!correlationId || !committeeDecisionId) {
      coverage.missingLineage++;
      continue;
    }

    const bundle = bundleMap.get(correlationId)
      || (trade.decisionBundle?.correlationId === correlationId ? trade.decisionBundle : undefined);
    if (!bundle) {
      coverage.bundleNotFound++;
      continue;
    }

    const hunter = bundle.hunterEnvelope as AgentDecisionEnvelope | undefined;
    const bear = bundle.bearEnvelope as AgentDecisionEnvelope | undefined;
    const committee = bundle.committeeEnvelope as AgentDecisionEnvelope | undefined;
    const finalTradeIdConflict = typeof bundle.finalTradeId === 'string' && bundle.finalTradeId !== trade.id;
    const proposedTradeIdConflict = typeof bundle.proposedTradeId === 'string' && bundle.proposedTradeId !== trade.id;
    const committeeIdConflict = committee?.decisionId !== committeeDecisionId;
    const correlationConflict = bundle.correlationId !== correlationId;
    const strategyConflict = ['signalId', 'strategyId', 'strategyVersion'].some(field =>
      trade[field] !== undefined && bundle[field] !== undefined && trade[field] !== bundle[field]
    );
    const modeConflict = typeof trade.isReal === 'boolean'
      && typeof bundle.tradeIntent?.isReal === 'boolean'
      && trade.isReal !== bundle.tradeIntent.isReal;
    if (
      finalTradeIdConflict || proposedTradeIdConflict || committeeIdConflict
      || correlationConflict || strategyConflict || modeConflict
    ) {
      coverage.lineageMismatch++;
      continue;
    }

    if (committee?.approved !== true || committee.action !== 'APPROVE') {
      coverage.committeeNotApproved++;
      continue;
    }
    if (
      !validAgentEnvelope(hunter, 'HUNTER')
      || !validAgentEnvelope(bear, 'BEAR')
      || hunter?.approved !== true
      || bear?.approved !== true
      || hunter.action !== 'APPROVE'
      || bear.action !== 'APPROVE'
      || hunter.decisionId === bear.decisionId
      || hunter.decisionId === committee.decisionId
      || bear.decisionId === committee.decisionId
      || !Array.isArray(committee.agentDecisionIds)
      || !committee.agentDecisionIds.includes(hunter.decisionId)
      || !committee.agentDecisionIds.includes(bear.decisionId)
    ) {
      coverage.invalidAgentEnvelopes++;
      continue;
    }

    const contextConflict = [hunter, bear, committee].some(envelope =>
      (envelope.correlationId !== undefined && envelope.correlationId !== correlationId)
      || (envelope.proposedTradeId !== undefined && envelope.proposedTradeId !== trade.id)
      || (envelope.strategyId !== undefined && bundle.strategyId !== undefined && envelope.strategyId !== bundle.strategyId)
      || (envelope.strategyVersion !== undefined && bundle.strategyVersion !== undefined && envelope.strategyVersion !== bundle.strategyVersion)
    );
    if (contextConflict) {
      coverage.lineageMismatch++;
      continue;
    }

    const decisionTime = timestamp(bundle.timestamp) ?? timestamp(trade.openTime) ?? timestamp(trade.createdAt);
    if (decisionTime === null) {
      coverage.missingLineage++;
      continue;
    }
    const market: ValidationMarket = trade.isReal === true ? 'REAL' : 'PAPER';
    const configVersion = typeof trade.configVersion === 'string' && trade.configVersion.trim()
      ? trade.configVersion.trim()
      : 'UNVERSIONED';
    const costModelVersion = positiveVersion(trade.costModelVersion);
    const exitLogicVersion = positiveVersion(trade.exitLogicVersion);
    const counterfactualOutcomes = readCounterfactualOutcomes(
      bundle,
      { configVersion, costModelVersion, exitLogicVersion },
      coverage
    );
    const counterfactualCount = COUNTERFACTUAL_POLICIES.filter(policy =>
      counterfactualOutcomes[policy] !== undefined
    ).length;
    if (counterfactualCount > 0) coverage.samplesWithAnyCounterfactual++;
    if (counterfactualCount === COUNTERFACTUAL_POLICIES.length) coverage.samplesWithCompleteAblation++;
    const strictForwardOos = counterfactualCount === COUNTERFACTUAL_POLICIES.length
      && hasStrictForwardEvidence(bundle, {
        decisionTime,
        market,
        configVersion,
        costModelVersion,
        exitLogicVersion
      });
    if (strictForwardOos) coverage.strictForwardEligibleSamples++;
    else coverage.strictForwardExcludedSamples++;

    samples.push({
      id: String(trade.id),
      decisionTime,
      market,
      configVersion,
      costModelVersion,
      exitLogicVersion,
      strictForwardOos,
      pnlSource: market === 'REAL'
        ? (typeof trade.pnlSource === 'string' && trade.pnlSource ? trade.pnlSource : 'LEGACY_OR_UNSPECIFIED_NET')
        : 'RECORDED_MODELED_NET',
      outcomes: {
        FULL_COMMITTEE: pnlUsd,
        ...counterfactualOutcomes
      }
    });
  }

  coverage.eligibleExecutedSamples = samples.length;
  return samples.sort(compareSamples);
}

function selectRejectedSamples(
  trades: any[],
  decisionBundles: any[],
  executedCorrelationIds: Set<string>,
  coverage: AgentContributionReport['coverage']
): AgentEvaluationSample[] {
  const tradeIds = new Set<string>();
  const tradeCorrelationIds = new Set<string>();
  for (const trade of Array.isArray(trades) ? trades : []) {
    if (typeof trade?.id === 'string' && trade.id) tradeIds.add(trade.id);
    if (typeof trade?.correlationId === 'string' && trade.correlationId) {
      tradeCorrelationIds.add(trade.correlationId);
    }
  }

  const bundleMap = new Map<string, Record<string, any>>();
  for (const bundle of Array.isArray(decisionBundles) ? decisionBundles : []) {
    const correlationId = typeof bundle?.correlationId === 'string' ? bundle.correlationId.trim() : '';
    if (correlationId && !bundleMap.has(correlationId)) bundleMap.set(correlationId, bundle);
  }

  const samples: AgentEvaluationSample[] = [];
  for (const [correlationId, bundle] of bundleMap) {
    const committee = bundle.committeeEnvelope as AgentDecisionEnvelope | undefined;
    const isRejected = typeof bundle.verdict === 'string'
      ? bundle.verdict !== 'APPROVE'
      : committee?.approved === false;
    if (!isRejected || executedCorrelationIds.has(correlationId)) continue;

    const isPreArbiterObservation = bundle.agentEvaluationEligible === false
      || ['PRE_AGENT', 'PRE_COORDINATOR', 'PRE_EXECUTION'].includes(String(bundle.decisionStage || ''));
    if (isPreArbiterObservation) {
      coverage.preArbiterDecisionBundles++;
      const earlySeed = bundle.forwardEvaluationSeed;
      if (earlySeed) coverage.preArbiterWithForwardSeed++;
      if (bundle.forwardEvaluationStatus === 'COMPLETE') coverage.preArbiterForwardComplete++;
      else if (bundle.forwardEvaluationStatus === 'PENDING') coverage.preArbiterForwardPending++;
      else if (bundle.forwardEvaluationStatus === 'FAILED') coverage.preArbiterForwardFailed++;
      else if (bundle.forwardEvaluationStatus === 'UNSUPPORTED') coverage.preArbiterForwardUnsupported++;
      else if (bundle.forwardEvaluationStatus === 'CONFLICT') coverage.preArbiterForwardConflict++;

      const earlyLinkedTrade = tradeCorrelationIds.has(correlationId)
        || (typeof bundle.finalTradeId === 'string' && tradeIds.has(bundle.finalTradeId))
        || (typeof bundle.proposedTradeId === 'string' && tradeIds.has(bundle.proposedTradeId));
      const earlyExecutionEvidence = [bundle.executionResult, bundle.tradeResult].some(result =>
        result && (
          result.executed === true
          || typeof result.tradeId === 'string'
          || ['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN', 'CLOSED'].includes(String(result.status || '').toUpperCase())
        )
      );
      if (earlyLinkedTrade || earlyExecutionEvidence) coverage.rejectedExecutionConflicts++;
      // These records describe non-agent gates. They must never be interpreted
      // as Hunter/Bear votes or as a zero-PnL agent-ablation observation.
      continue;
    }

    const seed = bundle.forwardEvaluationSeed;
    const decisionTime = timestamp(seed?.decisionTime);
    const bundleDecisionTime = timestamp(bundle.timestamp);
    if (
      !seed || seed.schemaVersion !== 1
      || typeof seed.seedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(seed.seedFingerprint)
      || decisionTime === null || bundleDecisionTime !== decisionTime
      || !['PAPER', 'REAL'].includes(seed.market)
      || typeof seed.configVersion !== 'string' || !seed.configVersion.trim()
      || positiveVersion(seed.costModelVersion) === null
      || positiveVersion(seed.exitLogicVersion) === null
    ) {
      coverage.missingLineage++;
      continue;
    }

    const linkedTrade = tradeCorrelationIds.has(correlationId)
      || (typeof bundle.finalTradeId === 'string' && tradeIds.has(bundle.finalTradeId))
      || (typeof bundle.proposedTradeId === 'string' && tradeIds.has(bundle.proposedTradeId));
    const executionEvidence = [bundle.executionResult, bundle.tradeResult].some(result =>
      result && (
        result.executed === true
        || typeof result.tradeId === 'string'
        || ['PENDING_OPEN', 'OPEN', 'OPEN_UNKNOWN', 'CLOSED'].includes(String(result.status || '').toUpperCase())
      )
    );
    const invalidLifecycle = bundle.lifecycleStatus !== undefined
      && !['REJECTED', 'NO_TRADE'].includes(String(bundle.lifecycleStatus).toUpperCase());
    if (
      linkedTrade || executionEvidence || invalidLifecycle
      || (typeof bundle.finalTradeId === 'string' && bundle.finalTradeId.trim())
      || bundle.forwardEvaluationStatus === 'CONFLICT'
    ) {
      coverage.rejectedExecutionConflicts++;
      continue;
    }

    const hunter = bundle.hunterEnvelope as AgentDecisionEnvelope | undefined;
    const bear = bundle.bearEnvelope as AgentDecisionEnvelope | undefined;
    if (
      !validAgentEnvelope(hunter, 'HUNTER') || !validAgentEnvelope(bear, 'BEAR')
      || !committee || typeof committee.decisionId !== 'string' || !committee.decisionId.trim()
      || typeof committee.approved !== 'boolean'
      || !['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(committee.action)
      || hunter.decisionId === bear.decisionId
      || hunter.decisionId === committee.decisionId
      || bear.decisionId === committee.decisionId
      || !Array.isArray(committee.agentDecisionIds)
      || !committee.agentDecisionIds.includes(hunter.decisionId)
      || !committee.agentDecisionIds.includes(bear.decisionId)
    ) {
      coverage.invalidAgentEnvelopes++;
      continue;
    }
    const contextConflict = [hunter, bear, committee].some(envelope =>
      (envelope.correlationId !== undefined && envelope.correlationId !== correlationId)
      || (envelope.proposedTradeId !== undefined && envelope.proposedTradeId !== bundle.proposedTradeId)
      || (envelope.strategyId !== undefined && bundle.strategyId !== undefined && envelope.strategyId !== bundle.strategyId)
      || (envelope.strategyVersion !== undefined && bundle.strategyVersion !== undefined && envelope.strategyVersion !== bundle.strategyVersion)
    );
    const modeConflict = typeof bundle.tradeIntent?.isReal === 'boolean'
      && (bundle.tradeIntent.isReal ? 'REAL' : 'PAPER') !== seed.market;
    if (contextConflict || modeConflict) {
      coverage.lineageMismatch++;
      continue;
    }

    const cohort = {
      configVersion: seed.configVersion.trim(),
      costModelVersion: positiveVersion(seed.costModelVersion),
      exitLogicVersion: positiveVersion(seed.exitLogicVersion)
    };
    let counterfactualOutcomes: Partial<Record<AgentAblationPolicy, number>> = {};
    if (bundle.forwardEvaluationStatus === 'COMPLETE') {
      const container = bundle.agentAblationOutcomes;
      if (
        container?.correlationId !== correlationId
        || container?.seedFingerprint !== seed.seedFingerprint
        || container?.evaluatorVersion !== 'WEEX_CLOSED_OHLCV_FORWARD_V1'
        || container?.executionEffects !== 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS'
      ) {
        coverage.counterfactualCohortMismatch++;
      } else {
        counterfactualOutcomes = readCounterfactualOutcomes(bundle, cohort, coverage);
        for (const policy of COUNTERFACTUAL_POLICIES) {
          const value = counterfactualOutcomes[policy];
          const detail = container.details?.[policy];
          if (
            value !== undefined && (
              detail?.policy !== policy
              || !['NO_TRADE_BY_VARIANT', 'SIMULATED_CLOSED_OHLCV'].includes(detail?.kind)
              || finiteNumber(detail?.netPnlUsd) !== value
            )
          ) {
            delete counterfactualOutcomes[policy];
            coverage.counterfactualCohortMismatch++;
          }
        }
      }
    }

    const counterfactualCount = COUNTERFACTUAL_POLICIES.filter(policy =>
      counterfactualOutcomes[policy] !== undefined
    ).length;
    if (counterfactualCount > 0) coverage.samplesWithAnyCounterfactual++;
    if (counterfactualCount === COUNTERFACTUAL_POLICIES.length) coverage.samplesWithCompleteAblation++;
    const strictForwardOos = counterfactualCount === COUNTERFACTUAL_POLICIES.length
      && hasStrictForwardEvidence(bundle, {
        decisionTime,
        market: seed.market,
        ...cohort
      });
    if (strictForwardOos) coverage.strictForwardEligibleSamples++;
    else coverage.strictForwardExcludedSamples++;

    samples.push({
      id: `rejected:${correlationId}`,
      decisionTime,
      market: seed.market,
      ...cohort,
      strictForwardOos,
      pnlSource: 'OBSERVED_NO_POSITION_BASELINE_ZERO',
      outcomes: {
        FULL_COMMITTEE: 0,
        ...counterfactualOutcomes
      }
    });
  }
  coverage.eligibleRejectedSamples = samples.length;
  return samples.sort(compareSamples);
}

function emptyMetrics(
  policy: AgentAblationPolicy,
  candidateCount: number,
  evaluatedCandidateCount: number
): AgentAblationMetrics {
  const coveragePct = candidateCount > 0
    ? round((evaluatedCandidateCount / candidateCount) * 100)
    : 0;
  return {
    policy,
    status: candidateCount === 0
      ? 'INSUFFICIENT_DATA'
      : evaluatedCandidateCount === 0
        ? 'NOT_IDENTIFIABLE'
        : 'PARTIAL_COVERAGE',
    candidateCount,
    evaluatedCandidateCount,
    coveragePct,
    netPnlUsd: null,
    expectancyPerCandidateUsd: null,
    expectancyCI95: null,
    maxDrawdownUsd: null,
    maxDrawdownPct: null,
    deltaNetVsFullUsd: null,
    deltaExpectancyVsFullUsd: null,
    deltaExpectancyCI95: null,
    verdict: policy === 'FULL_COMMITTEE' && candidateCount === 0 ? 'BASELINE' : 'NOT_IDENTIFIABLE'
  };
}

function calculateMaxDrawdown(values: number[]): number {
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const value of values) {
    equity += value;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  return round(maxDrawdown);
}

function calculatePolicyMetrics(
  candidates: AgentEvaluationSample[],
  policy: AgentAblationPolicy,
  seedKey: string,
  bootstrapIterations: number
): AgentAblationMetrics {
  const fullValues = candidates.map(sample => sample.outcomes.FULL_COMMITTEE!);
  const values = candidates.map(sample => sample.outcomes[policy]);
  const evaluatedCandidateCount = values.filter(value => value !== undefined).length;
  if (candidates.length === 0 || evaluatedCandidateCount !== candidates.length) {
    return emptyMetrics(policy, candidates.length, evaluatedCandidateCount);
  }

  const numericValues = values as number[];
  const netPnlUsd = numericValues.reduce((sum, value) => sum + value, 0);
  const expectancy = netPnlUsd / candidates.length;
  const deltas = numericValues.map((value, index) => value - fullValues[index]);
  const deltaNet = deltas.reduce((sum, value) => sum + value, 0);
  const deltaExpectancy = deltaNet / candidates.length;
  const deltaCI = policy === 'FULL_COMMITTEE'
    ? null
    : bootstrapMeanCI95(deltas, `${seedKey}:${policy}:paired-delta`, bootstrapIterations);

  let verdict: AgentContributionVerdict = 'BASELINE';
  if (policy !== 'FULL_COMMITTEE') {
    if (candidates.length < 30) verdict = 'INSUFFICIENT_DATA';
    else if (deltaCI && deltaCI.high < 0) verdict = 'POSITIVE_CONTRIBUTION_SUPPORTED';
    else if (deltaCI && deltaCI.low > 0) verdict = 'NEGATIVE_CONTRIBUTION_SUPPORTED';
    else verdict = 'CONTRIBUTION_NOT_CONFIRMED';
  }

  return {
    policy,
    status: 'COMPUTED',
    candidateCount: candidates.length,
    evaluatedCandidateCount,
    coveragePct: 100,
    netPnlUsd: round(netPnlUsd),
    expectancyPerCandidateUsd: round(expectancy),
    expectancyCI95: bootstrapMeanCI95(numericValues, `${seedKey}:${policy}:expectancy`, bootstrapIterations),
    maxDrawdownUsd: calculateMaxDrawdown(numericValues),
    maxDrawdownPct: null,
    deltaNetVsFullUsd: round(deltaNet),
    deltaExpectancyVsFullUsd: round(deltaExpectancy),
    deltaExpectancyCI95: deltaCI,
    verdict
  };
}

function buildWindow(
  candidates: AgentEvaluationSample[],
  seedKey: string,
  bootstrapIterations: number
): AgentAblationWindow {
  const policies = Object.fromEntries(POLICIES.map(policy => [
    policy,
    calculatePolicyMetrics(candidates, policy, `${seedKey}:${policy}`, bootstrapIterations)
  ])) as Record<AgentAblationPolicy, AgentAblationMetrics>;
  return {
    candidateCount: candidates.length,
    fromDecisionTime: candidates.length > 0 ? candidates[0].decisionTime : null,
    toDecisionTime: candidates.length > 0 ? candidates[candidates.length - 1].decisionTime : null,
    policies
  };
}

function buildCohort(
  inputSamples: AgentEvaluationSample[],
  minTrainCandidates: number,
  minTestCandidates: number,
  bootstrapIterations: number
): AgentContributionCohort {
  const samples = [...inputSamples].sort(compareSamples);
  const first = samples[0];
  const versionLabel = `cost:${first.costModelVersion ?? 'UNVERSIONED'}|exit:${first.exitLogicVersion ?? 'UNVERSIONED'}`;
  const key = `${first.market}|${first.configVersion}|${versionLabel}`;
  const trainSize = samples.length >= 2
    ? Math.max(1, Math.min(samples.length - 1, Math.floor(samples.length * 0.7)))
    : samples.length;
  const trainSamples = samples.slice(0, trainSize);
  const outOfSample = samples.slice(trainSize);

  const folds: AgentAblationWalkForwardFold[] = [];
  let trainEnd = Math.max(minTrainCandidates, Math.floor(samples.length * 0.5));
  if (samples.length - trainEnd < minTestCandidates) trainEnd = samples.length - minTestCandidates;
  if (trainEnd >= minTrainCandidates) {
    while (samples.length - trainEnd >= minTestCandidates) {
      let testEnd = Math.min(samples.length, trainEnd + minTestCandidates);
      if (samples.length - testEnd > 0 && samples.length - testEnd < minTestCandidates) {
        testEnd = samples.length;
      }
      const train = samples.slice(0, trainEnd);
      const test = samples.slice(trainEnd, testEnd);
      folds.push({
        fold: folds.length + 1,
        trainCandidateCount: train.length,
        testCandidateCount: test.length,
        testStartIndex: trainEnd,
        testEndIndex: testEnd,
        trainFromDecisionTime: train[0].decisionTime,
        trainToDecisionTime: train[train.length - 1].decisionTime,
        testFromDecisionTime: test[0].decisionTime,
        testToDecisionTime: test[test.length - 1].decisionTime,
        test: buildWindow(test, `${key}:wf:${folds.length + 1}:test`, bootstrapIterations)
      });
      trainEnd = testEnd;
    }
  }

  const stitchedSamples = folds.flatMap(fold => samples.slice(fold.testStartIndex, fold.testEndIndex));
  const stitched = folds.length > 0
    ? buildWindow(stitchedSamples, `${key}:wf:stitched`, bootstrapIterations)
    : null;
  const holdoutWindow = buildWindow(outOfSample, `${key}:holdout:oos`, bootstrapIterations);
  const strictForwardSamples = samples.filter(sample => sample.strictForwardOos);
  const strictForwardWindow = buildWindow(strictForwardSamples, `${key}:forward:strict-oos`, bootstrapIterations);
  const verdictBasis = strictForwardSamples.length > 0
    ? 'STRICT_FORWARD_OOS'
    : folds.length >= 2 && stitched
      ? 'WALK_FORWARD_STITCHED_OOS'
      : 'CHRONOLOGICAL_HOLDOUT';
  const pnlSources: Record<string, number> = {};
  for (const sample of samples) pnlSources[sample.pnlSource] = (pnlSources[sample.pnlSource] || 0) + 1;

  return {
    key,
    market: first.market,
    configVersion: first.configVersion,
    costModelVersion: first.costModelVersion,
    exitLogicVersion: first.exitLogicVersion,
    firstDecisionTime: first.decisionTime,
    lastDecisionTime: samples[samples.length - 1].decisionTime,
    pnlSources,
    chronologicalHoldout: {
      method: 'CHRONOLOGICAL_70_30_PROXY',
      isStrictIndependentOos: false,
      train: buildWindow(trainSamples, `${key}:holdout:train`, bootstrapIterations),
      outOfSample: holdoutWindow
    },
    walkForward: {
      method: 'ANCHORED_EXPANDING_WINDOW_SHARED_CANDIDATES',
      performsOptimization: false,
      minTrainCandidates,
      minTestCandidates,
      status: folds.length >= 2 ? 'COMPUTED' : 'INSUFFICIENT_DATA',
      folds,
      stitchedOutOfSample: stitched
    },
    forwardOutOfSample: {
      method: 'FROZEN_DECISION_TIME_POST_DECISION_WEEX_OHLCV',
      isStrictIndependentOos: strictForwardSamples.length > 0,
      status: strictForwardSamples.length > 0 ? 'COMPUTED' : 'INSUFFICIENT_DATA',
      requiresCompleteAblation: true,
      excludedCandidateCount: samples.length - strictForwardSamples.length,
      outOfSample: strictForwardWindow
    },
    primaryOutOfSample: verdictBasis === 'STRICT_FORWARD_OOS'
      ? strictForwardWindow
      : verdictBasis === 'WALK_FORWARD_STITCHED_OOS'
        ? stitched!
        : holdoutWindow,
    verdictBasis
  };
}

/**
 * Read-only observed NET and paired policy-ablation analytics. Counterfactual
 * outcomes are accepted only from an explicit versioned evaluation record;
 * rejected or unobserved trades never receive an invented PnL.
 */
export function buildAgentContributionReport(
  trades: any[],
  decisionBundles: any[] = [],
  options: AgentContributionOptions = {}
): AgentContributionReport {
  const inputTrades = Array.isArray(trades) ? trades : [];
  const bundles = Array.isArray(decisionBundles) ? decisionBundles : [];
  const coverage = emptyCoverage(inputTrades.length, bundles.length);
  const executedSamples = selectExecutedSamples(inputTrades, bundles, coverage);
  const executedCorrelationIds = new Set<string>();
  for (const trade of inputTrades) {
    if (typeof trade?.correlationId === 'string' && trade.correlationId) {
      executedCorrelationIds.add(trade.correlationId);
    }
  }
  const rejectedSamples = selectRejectedSamples(
    inputTrades,
    bundles,
    executedCorrelationIds,
    coverage
  );
  const samples = [...executedSamples, ...rejectedSamples].sort(compareSamples);
  const minTrainCandidates = Math.max(2, Math.floor(options.minTrainCandidates ?? 20));
  const minTestCandidates = Math.max(2, Math.floor(options.minTestCandidates ?? 10));
  const bootstrapIterations = options.bootstrapIterations ?? 1000;
  const buckets = new Map<string, AgentEvaluationSample[]>();

  for (const sample of samples) {
    const key = `${sample.market}|${sample.configVersion}|${sample.costModelVersion ?? 'UNVERSIONED'}|${sample.exitLogicVersion ?? 'UNVERSIONED'}`;
    const bucket = buckets.get(key) || [];
    bucket.push(sample);
    buckets.set(key, bucket);
  }

  const cohorts = [...buckets.values()]
    .map(bucket => buildCohort(bucket, minTrainCandidates, minTestCandidates, bootstrapIterations))
    .sort((a, b) => b.lastDecisionTime - a.lastDecisionTime || b.primaryOutOfSample.candidateCount - a.primaryOutOfSample.candidateCount || a.key.localeCompare(b.key));
  const hasComputedAblation = cohorts.some(cohort =>
    COUNTERFACTUAL_POLICIES.some(policy =>
      cohort.primaryOutOfSample.policies[policy].status === 'COMPUTED'
    )
  );

  return {
    schemaVersion: 1,
    generatedAt: new Date(options.nowTs ?? Date.now()).toISOString(),
    status: cohorts.length === 0
      ? 'INSUFFICIENT_LINEAGE'
      : hasComputedAblation
        ? 'ABLATION_COMPUTED'
        : 'OBSERVED_ONLY_COUNTERFACTUALS_MISSING',
    methodology: {
      executionEffects: 'READ_ONLY_NO_TRADING_MUTATIONS',
      observedNet: 'RECORDED_NET_AFTER_COSTS_ONLY',
      counterfactualNet: 'EXPLICIT_RECORDED_OUTCOMES_REQUIRED',
      missingCounterfactualPnl: 'NEVER_ZEROED_OR_ESTIMATED',
      filteredCandidatePnl: 'MUST_BE_RECORDED_BY_INDEPENDENT_EVALUATOR',
      rejectedOutcomeInference: false,
      paperAndRealMixed: false,
      configurationVersionsMixed: false,
      causalClaim: 'NOT_ESTABLISHED_BY_OBSERVATIONAL_ABLATION',
      holdout: 'CHRONOLOGICAL_PROXY_NOT_STRICT_OOS',
      walkForward: 'SHARED_CANDIDATES_WITHOUT_OPTIMIZATION',
      forwardOos: 'FROZEN_AT_DECISION_COMPLETE_POST_DECISION_OHLCV_ONLY',
      forwardCounterfactualExecution: 'MODELLED_NOT_ACTUAL_EXECUTION',
      drawdownPercentRequiresAccountEquity: true
    },
    coverage,
    cohorts
  };
}
