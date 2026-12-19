import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import express from 'express';
import { createPaperTradeRouter } from '../routes/paperTradeRoutes.ts';
import { buildAgentContributionReport } from './agentContributionAnalytics.ts';
import {
  prepareForwardCandles,
  simulateForwardPolicyOutcome,
  type ForwardAblationPolicy
} from './agentForwardEvaluationService.ts';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);

interface FixtureOptions {
  outcomes?: Partial<Record<'WITHOUT_HUNTER' | 'WITHOUT_BEAR' | 'WITHOUT_AGENTS', number>>;
  isReal?: boolean;
  configVersion?: string;
}

function makePair(index: number, pnl: number, options: FixtureOptions = {}): { trade: any; bundle: any } {
  const id = `trade-${index}`;
  const correlationId = `corr-${index}`;
  const signalId = `signal-${index}`;
  const committeeId = `committee-${index}`;
  const hunterId = `hunter-${index}`;
  const bearId = `bear-${index}`;
  const decisionTime = BASE + index * DAY;
  const configVersion = options.configVersion || 'config-a';
  const isReal = options.isReal === true;
  const common = {
    signalId,
    proposedTradeId: id,
    correlationId,
    stateRevision: index + 1,
    strategyId: 'strategy-a',
    strategyVersion: '1.0.0',
    confidence: 80,
    decisionSource: 'RULE_ENGINE',
    rationale: 'synthetic test decision',
    createdAt: decisionTime,
    status: 'OK'
  };
  const trade = {
    id,
    symbol: 'BTC/USDT',
    side: 'LONG',
    status: 'CLOSED',
    isPaper: !isReal,
    isReal,
    mode: 'AUTO',
    initialAmount: 100,
    amount: 100,
    leverage: 2,
    pnl,
    pnlSource: isReal ? 'CONFIRMED_NET_FROM_ACTUAL_FILLS' : undefined,
    openTime: decisionTime,
    closeTime: decisionTime + DAY / 2,
    configVersion,
    costModelVersion: 2,
    exitLogicVersion: 3,
    correlationId,
    committeeDecisionId: committeeId,
    signalId,
    strategyId: 'strategy-a',
    strategyVersion: '1.0.0'
  };
  const bundle: any = {
    correlationId,
    signalId,
    proposedTradeId: id,
    finalTradeId: id,
    strategyId: 'strategy-a',
    strategyVersion: '1.0.0',
    timestamp: decisionTime,
    lifecycleStatus: 'CLOSED',
    tradeIntent: { isReal },
    hunterEnvelope: {
      ...common,
      decisionId: hunterId,
      agentName: 'HUNTER',
      action: 'APPROVE',
      approved: true
    },
    bearEnvelope: {
      ...common,
      decisionId: bearId,
      agentName: 'BEAR',
      action: 'APPROVE',
      approved: true
    },
    committeeEnvelope: {
      ...common,
      decisionId: committeeId,
      agentName: 'COMMITTEE',
      action: 'APPROVE',
      approved: true,
      decisionSource: 'COMMITTEE',
      agentDecisionIds: [hunterId, bearId]
    }
  };
  if (options.outcomes) {
    bundle.agentAblationOutcomes = {
      schemaVersion: 1,
      methodology: 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS',
      configVersion,
      costModelVersion: 2,
      exitLogicVersion: 3,
      outcomes: options.outcomes
    };
  }
  return { trade, bundle };
}

function attachStrictForwardEvidence(bundle: any): void {
  const container = bundle.agentAblationOutcomes;
  if (!container) throw new Error('Strict forward fixture requires recorded outcomes');
  const unsignedSeed = {
    schemaVersion: 1 as const,
    decisionTime: bundle.timestamp,
    symbol: 'BTC/USDT',
    market: bundle.tradeIntent.isReal ? 'REAL' : 'PAPER',
    marketType: 'FUTURES',
    side: 'LONG',
    entryPrice: 100,
    amount: 1,
    leverage: 1,
    stopLoss: 95,
    takeProfit: 110,
    tpStages: [],
    hasDca: false,
    nonAgentGateApproved: true,
    configVersion: container.configVersion,
    costModelVersion: container.costModelVersion,
    exitLogicVersion: container.exitLogicVersion,
    evaluationHorizonHours: 1,
    costModel: {
      feeRatePerSide: 0.0006,
      slippageRoundTrip: 0.0004,
      version: container.costModelVersion
    },
    exitSettings: {}
  };
  const seedFingerprint = crypto.createHash('sha256').update(JSON.stringify(unsignedSeed)).digest('hex');
  bundle.forwardEvaluationSeed = { ...unsignedSeed, seedFingerprint };
  bundle.forwardEvaluationStatus = 'COMPLETE';
  const outcomes = container.outcomes;
  bundle.agentAblationOutcomes = {
    ...container,
    evaluatorVersion: 'WEEX_CLOSED_OHLCV_FORWARD_V1',
    correlationId: bundle.correlationId,
    seedFingerprint,
    evaluatedAt: bundle.timestamp + 60 * 60 * 1000,
    timeframe: '1m',
    costScope: 'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED',
    executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS',
    details: Object.fromEntries(Object.entries(outcomes).map(([policy, rawNet]) => {
      const netPnlUsd = Number(rawNet);
      return [policy, {
        policy,
        kind: 'SIMULATED_CLOSED_OHLCV',
        netPnlUsd,
        reasonCode: 'FORWARD_HORIZON_MARK',
        entryPrice: 100,
        closePrice: 101,
        closeTime: bundle.timestamp + 30 * 60 * 1000,
        grossPnlUsd: netPnlUsd + 0.16,
        feeUsd: 0.12,
        slippageUsd: 0.04,
        eventCount: 1
      }];
    })),
    approximations: ['closed post-decision OHLCV only']
  };
}

function makeRejected(
  index: number,
  outcomes?: Partial<Record<'WITHOUT_HUNTER' | 'WITHOUT_BEAR' | 'WITHOUT_AGENTS', number>>
): any {
  const { bundle } = makePair(index, 0);
  delete bundle.finalTradeId;
  delete bundle.lifecycleStatus;
  bundle.verdict = 'VETO';
  bundle.bearEnvelope.action = 'REJECT';
  bundle.bearEnvelope.approved = false;
  bundle.committeeEnvelope.action = 'REJECT';
  bundle.committeeEnvelope.approved = false;
  bundle.forwardEvaluationSeed = {
    schemaVersion: 1,
    seedFingerprint: 'a'.repeat(64),
    decisionTime: bundle.timestamp,
    market: 'PAPER',
    configVersion: 'config-a',
    costModelVersion: 2,
    exitLogicVersion: 3
  };
  bundle.forwardEvaluationStatus = outcomes ? 'COMPLETE' : 'PENDING';
  if (outcomes) {
    bundle.agentAblationOutcomes = {
      schemaVersion: 1,
      methodology: 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS',
      evaluatorVersion: 'WEEX_CLOSED_OHLCV_FORWARD_V1',
      correlationId: bundle.correlationId,
      seedFingerprint: bundle.forwardEvaluationSeed.seedFingerprint,
      configVersion: 'config-a',
      costModelVersion: 2,
      exitLogicVersion: 3,
      executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS',
      outcomes,
      details: Object.fromEntries(Object.entries(outcomes).map(([policy, netPnlUsd]) => [policy, {
        policy,
        kind: 'SIMULATED_CLOSED_OHLCV',
        netPnlUsd
      }]))
    };
  }
  return bundle;
}

function reportFromPairs(pairs: Array<{ trade: any; bundle: any }>, options: Record<string, any> = {}) {
  return buildAgentContributionReport(
    pairs.map(pair => pair.trade),
    pairs.map(pair => pair.bundle),
    { nowTs: BASE + 200 * DAY, bootstrapIterations: 300, ...options }
  );
}

describe('agentContributionAnalytics', () => {
  it('keeps observed NET separate from missing counterfactuals and never invents zero outcomes', () => {
    const pairs = [
      makePair(0, 5, { outcomes: { WITHOUT_HUNTER: 1 } }),
      makePair(1, -2),
      makePair(2, 7)
    ];
    const missingPnl = makePair(3, 100);
    delete missingPnl.trade.pnl;
    missingPnl.trade.pnlPercent = 999;
    pairs.push(missingPnl);

    const report = reportFromPairs(pairs);
    expect(report.status).toBe('OBSERVED_ONLY_COUNTERFACTUALS_MISSING');
    expect(report.coverage.eligibleExecutedSamples).toBe(3);
    expect(report.coverage.missingNetPnl).toBe(1);
    expect(report.coverage.samplesWithAnyCounterfactual).toBe(1);
    expect(report.methodology.rejectedOutcomeInference).toBe(false);

    const oos = report.cohorts[0].chronologicalHoldout.outOfSample;
    expect(oos.candidateCount).toBe(1);
    expect(oos.policies.FULL_COMMITTEE.netPnlUsd).toBe(7);
    expect(oos.policies.WITHOUT_HUNTER).toMatchObject({
      status: 'NOT_IDENTIFIABLE',
      candidateCount: 1,
      evaluatedCandidateCount: 0,
      netPnlUsd: null,
      deltaNetVsFullUsd: null,
      verdict: 'NOT_IDENTIFIABLE'
    });
  });

  it('calculates paired OOS ablation deltas, CI95 and drawdown on identical candidates', () => {
    const pairs = Array.from({ length: 60 }, (_, index) => makePair(index, index % 2 === 0 ? 4 : -2, {
      outcomes: {
        WITHOUT_HUNTER: (index % 2 === 0 ? 4 : -2) - 1,
        WITHOUT_BEAR: (index % 2 === 0 ? 4 : -2) + 2,
        WITHOUT_AGENTS: (index % 2 === 0 ? 4 : -2) - 3
      }
    }));
    const report = reportFromPairs(pairs);
    expect(report.status).toBe('ABLATION_COMPUTED');
    expect(report.coverage.samplesWithCompleteAblation).toBe(60);

    const cohort = report.cohorts[0];
    expect(cohort.verdictBasis).toBe('WALK_FORWARD_STITCHED_OOS');
    expect(cohort.forwardOutOfSample.outOfSample.candidateCount).toBe(0);
    expect(cohort.forwardOutOfSample.isStrictIndependentOos).toBe(false);
    expect(cohort.forwardOutOfSample.status).toBe('INSUFFICIENT_DATA');
    expect(cohort.forwardOutOfSample.excludedCandidateCount).toBe(60);
    const oos = cohort.primaryOutOfSample;
    expect(oos.candidateCount).toBe(30);
    expect(oos.policies.WITHOUT_HUNTER).toMatchObject({
      status: 'COMPUTED',
      coveragePct: 100,
      deltaNetVsFullUsd: -30,
      deltaExpectancyVsFullUsd: -1,
      verdict: 'POSITIVE_CONTRIBUTION_SUPPORTED'
    });
    expect(oos.policies.WITHOUT_HUNTER.deltaExpectancyCI95).toMatchObject({ low: -1, high: -1 });
    expect(oos.policies.WITHOUT_BEAR).toMatchObject({
      deltaNetVsFullUsd: 60,
      verdict: 'NEGATIVE_CONTRIBUTION_SUPPORTED'
    });
    expect(oos.policies.WITHOUT_AGENTS.deltaNetVsFullUsd).toBe(-90);
    expect(oos.policies.FULL_COMMITTEE.deltaNetVsFullUsd).toBe(0);
    expect(oos.policies.FULL_COMMITTEE.maxDrawdownUsd).toBeGreaterThan(0);
  });

  it('uses shared chronological and walk-forward windows and blocks partial-coverage verdicts', () => {
    const pairs = Array.from({ length: 65 }, (_, index) => makePair(index, 2, {
      outcomes: index === 0 ? { WITHOUT_HUNTER: -10 } : {}
    }));
    const report = reportFromPairs(pairs);
    const cohort = report.cohorts[0];

    expect(cohort.chronologicalHoldout.train.candidateCount).toBe(45);
    expect(cohort.chronologicalHoldout.outOfSample.candidateCount).toBe(20);
    expect(cohort.walkForward.folds.map(fold => [fold.testStartIndex, fold.testEndIndex])).toEqual([
      [32, 42],
      [42, 52],
      [52, 65]
    ]);
    expect(cohort.walkForward.stitchedOutOfSample?.candidateCount).toBe(33);
    expect(cohort.primaryOutOfSample.policies.WITHOUT_HUNTER).toMatchObject({
      status: 'NOT_IDENTIFIABLE',
      evaluatedCandidateCount: 0,
      netPnlUsd: null,
      deltaExpectancyCI95: null
    });
    expect(cohort.chronologicalHoldout.train.policies.WITHOUT_HUNTER).toMatchObject({
      status: 'PARTIAL_COVERAGE',
      evaluatedCandidateCount: 1,
      deltaNetVsFullUsd: null
    });
  });

  it('rejects contradictory lineage, committee IDs and counterfactual cohort mixing', () => {
    const valid = makePair(0, 5);
    const mismatched = makePair(1, 10);
    mismatched.trade.committeeDecisionId = 'different-committee';
    const invalidAgents = makePair(2, 20);
    invalidAgents.bundle.committeeEnvelope.agentDecisionIds = [];
    const wrongCohort = makePair(3, 30, {
      outcomes: { WITHOUT_HUNTER: 1, WITHOUT_BEAR: 2, WITHOUT_AGENTS: 3 },
      configVersion: 'config-b'
    });
    wrongCohort.bundle.agentAblationOutcomes.configVersion = 'config-a';

    const report = reportFromPairs([valid, mismatched, invalidAgents, wrongCohort]);
    expect(report.coverage).toMatchObject({
      eligibleExecutedSamples: 2,
      lineageMismatch: 1,
      invalidAgentEnvelopes: 1,
      counterfactualCohortMismatch: 1,
      samplesWithAnyCounterfactual: 0
    });
    expect(report.cohorts.map(cohort => cohort.market)).toEqual(['PAPER', 'PAPER']);
    expect(report.cohorts.every(cohort => cohort.primaryOutOfSample.policies.WITHOUT_HUNTER.netPnlUsd === null)).toBe(true);
  });

  it('isolates PAPER and REAL and permits identical mirrored trade projections only once', () => {
    const paper = makePair(0, 5);
    const real = makePair(1, 9, {
      isReal: true,
      outcomes: { WITHOUT_HUNTER: 8, WITHOUT_BEAR: 7, WITHOUT_AGENTS: 6 }
    });
    const report = reportFromPairs([paper, real]);
    const withMirror = buildAgentContributionReport(
      [paper.trade, { ...paper.trade }, real.trade],
      [paper.bundle, real.bundle],
      { nowTs: BASE + 200 * DAY, bootstrapIterations: 300 }
    );

    expect(report.cohorts).toHaveLength(2);
    expect(new Set(report.cohorts.map(cohort => cohort.market))).toEqual(new Set(['PAPER', 'REAL']));
    expect(withMirror.coverage.duplicateTradeIds).toBe(1);
    expect(withMirror.coverage.conflictingDuplicateTradeIds).toBe(0);
    expect(withMirror.coverage.eligibleExecutedSamples).toBe(2);
    expect(withMirror.cohorts.reduce((sum, cohort) =>
      sum + cohort.chronologicalHoldout.train.candidateCount + cohort.chronologicalHoldout.outOfSample.candidateCount, 0
    )).toBe(2);
  });

  it('includes strict rejected no-trade baselines and computes veto deltas only from recorded variants', () => {
    const rejected = Array.from({ length: 60 }, (_, index) => makeRejected(index, {
      WITHOUT_HUNTER: -1,
      WITHOUT_BEAR: 2,
      WITHOUT_AGENTS: -3
    }));
    rejected.forEach(attachStrictForwardEvidence);
    const report = buildAgentContributionReport([], rejected, {
      nowTs: BASE + 200 * DAY,
      bootstrapIterations: 300
    });

    expect(report.status).toBe('ABLATION_COMPUTED');
    expect(report.coverage).toMatchObject({
      eligibleExecutedSamples: 0,
      eligibleRejectedSamples: 60,
      rejectedDecisionBundles: 60,
      samplesWithCompleteAblation: 60
    });
    const cohort = report.cohorts[0];
    expect(cohort.verdictBasis).toBe('STRICT_FORWARD_OOS');
    expect(cohort.forwardOutOfSample.isStrictIndependentOos).toBe(true);
    expect(cohort.forwardOutOfSample.outOfSample.candidateCount).toBe(60);
    expect(report.coverage.strictForwardEligibleSamples).toBe(60);
    const oos = cohort.primaryOutOfSample;
    expect(oos.policies.FULL_COMMITTEE.netPnlUsd).toBe(0);
    expect(oos.policies.WITHOUT_HUNTER).toMatchObject({
      deltaExpectancyVsFullUsd: -1,
      verdict: 'POSITIVE_CONTRIBUTION_SUPPORTED'
    });
    expect(oos.policies.WITHOUT_BEAR).toMatchObject({
      deltaExpectancyVsFullUsd: 2,
      verdict: 'NEGATIVE_CONTRIBUTION_SUPPORTED'
    });
  });

  it('never turns a pending rejected variant into zero and excludes execution conflicts', () => {
    const pending = makeRejected(0);
    const conflicting = makeRejected(1, {
      WITHOUT_HUNTER: 0,
      WITHOUT_BEAR: 0,
      WITHOUT_AGENTS: 0
    });
    conflicting.finalTradeId = 'unexpected-position';
    const report = buildAgentContributionReport([], [pending, conflicting], {
      nowTs: BASE + 200 * DAY,
      bootstrapIterations: 300
    });

    expect(report.coverage.eligibleRejectedSamples).toBe(1);
    expect(report.coverage.rejectedExecutionConflicts).toBe(1);
    expect(report.coverage.forwardPending).toBe(1);
    expect(report.cohorts[0].chronologicalHoldout.train.policies.FULL_COMMITTEE.netPnlUsd).toBe(0);
    expect(report.cohorts[0].chronologicalHoldout.train.policies.WITHOUT_HUNTER).toMatchObject({
      status: 'NOT_IDENTIFIABLE',
      netPnlUsd: null,
      evaluatedCandidateCount: 0
    });
  });

  it('prioritizes strict forward OOS over larger legacy proxy samples', () => {
    const legacy = Array.from({ length: 60 }, (_, index) => makePair(index, 2, {
      outcomes: { WITHOUT_HUNTER: 1, WITHOUT_BEAR: 1, WITHOUT_AGENTS: 1 }
    }));
    const strict = Array.from({ length: 30 }, (_, index) => makePair(index + 100, 2, {
      outcomes: { WITHOUT_HUNTER: 3, WITHOUT_BEAR: 3, WITHOUT_AGENTS: 3 }
    }));
    strict.forEach(pair => attachStrictForwardEvidence(pair.bundle));

    const report = reportFromPairs([...legacy, ...strict]);
    const cohort = report.cohorts[0];
    expect(report.cohorts).toHaveLength(1);
    expect(report.coverage).toMatchObject({
      strictForwardEligibleSamples: 30,
      strictForwardExcludedSamples: 60
    });
    expect(cohort.verdictBasis).toBe('STRICT_FORWARD_OOS');
    expect(cohort.forwardOutOfSample).toMatchObject({
      method: 'FROZEN_DECISION_TIME_POST_DECISION_WEEX_OHLCV',
      isStrictIndependentOos: true,
      requiresCompleteAblation: true,
      excludedCandidateCount: 60
    });
    expect(cohort.primaryOutOfSample.candidateCount).toBe(30);
    expect(cohort.primaryOutOfSample.policies.WITHOUT_HUNTER).toMatchObject({
      deltaExpectancyVsFullUsd: 1,
      verdict: 'NEGATIVE_CONTRIBUTION_SUPPORTED'
    });
    expect(cohort.walkForward.stitchedOutOfSample?.candidateCount).toBeGreaterThan(30);
  });

  it('accepts canonical evaluator outcomes into strict OOS without rebuilding their NET', () => {
    const pair = makePair(0, 2, {
      outcomes: { WITHOUT_HUNTER: 0, WITHOUT_BEAR: 0, WITHOUT_AGENTS: 0 }
    });
    attachStrictForwardEvidence(pair.bundle);
    const seed = pair.bundle.forwardEvaluationSeed;
    const candles = Array.from({ length: 59 }, (_, index) => [
      BASE + (index + 1) * 60 * 1000,
      100,
      100.2,
      99.8,
      100
    ]);
    const prepared = prepareForwardCandles(seed, candles, '1m', BASE + 60 * 60 * 1000, true);
    expect(prepared).not.toBeNull();
    const policies: ForwardAblationPolicy[] = ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'];
    const details = Object.fromEntries(policies.map(policy => [
      policy,
      simulateForwardPolicyOutcome(seed, policy, prepared!)
    ]));
    pair.bundle.agentAblationOutcomes.details = details;
    pair.bundle.agentAblationOutcomes.outcomes = Object.fromEntries(policies.map(policy => [
      policy,
      details[policy].netPnlUsd
    ]));

    const report = reportFromPairs([pair]);
    expect(report.coverage.strictForwardEligibleSamples).toBe(1);
    expect(report.coverage.strictForwardExcludedSamples).toBe(0);
    expect(report.cohorts[0].verdictBasis).toBe('STRICT_FORWARD_OOS');
    expect(report.cohorts[0].primaryOutOfSample.policies.WITHOUT_HUNTER.netPnlUsd)
      .toBe(details.WITHOUT_HUNTER.netPnlUsd);
    expect(details.WITHOUT_HUNTER.netPnlUsd).toBeLessThan(0);
  });

  it('excludes premature or internally inconsistent forward evidence from strict OOS', () => {
    const valid = makePair(0, 2, {
      outcomes: { WITHOUT_HUNTER: 1, WITHOUT_BEAR: 1, WITHOUT_AGENTS: 1 }
    });
    const premature = makePair(1, 2, {
      outcomes: { WITHOUT_HUNTER: 1, WITHOUT_BEAR: 1, WITHOUT_AGENTS: 1 }
    });
    const inconsistent = makePair(2, 2, {
      outcomes: { WITHOUT_HUNTER: 1, WITHOUT_BEAR: 1, WITHOUT_AGENTS: 1 }
    });
    [valid, premature, inconsistent].forEach(pair => attachStrictForwardEvidence(pair.bundle));
    premature.bundle.agentAblationOutcomes.evaluatedAt = premature.bundle.timestamp + 30 * 60 * 1000;
    inconsistent.bundle.agentAblationOutcomes.details.WITHOUT_HUNTER.grossPnlUsd = 999;

    const report = reportFromPairs([valid, premature, inconsistent]);
    const cohort = report.cohorts[0];
    expect(report.coverage).toMatchObject({
      samplesWithCompleteAblation: 3,
      strictForwardEligibleSamples: 1,
      strictForwardExcludedSamples: 2
    });
    expect(cohort.verdictBasis).toBe('STRICT_FORWARD_OOS');
    expect(cohort.forwardOutOfSample.outOfSample.candidateCount).toBe(1);
    expect(cohort.forwardOutOfSample.excludedCandidateCount).toBe(2);
    expect(cohort.primaryOutOfSample.candidateCount).toBe(1);
    expect(cohort.chronologicalHoldout.train.candidateCount
      + cohort.chronologicalHoldout.outOfSample.candidateCount).toBe(3);
  });

  it('tracks pre-arbiter observations separately without treating them as damaged agent votes', () => {
    const early: any = {
      correlationId: 'early-1', proposedTradeId: 'early-trade-1', timestamp: BASE,
      verdict: 'REJECT', decisionStage: 'PRE_AGENT', rejectionStage: 'PRE_AGENT',
      agentEvaluationEligible: false, lifecycleStatus: 'REJECTED',
      tradeIntent: { isReal: false }, executionResult: { executed: false, status: 'REJECTED' },
      forwardEvaluationStatus: 'PENDING', forwardEvaluationSeed: {
        schemaVersion: 1, seedFingerprint: 'b'.repeat(64), decisionTime: BASE,
        market: 'PAPER', configVersion: 'config-a', costModelVersion: 2, exitLogicVersion: 3
      }
    };
    const canonical = makeRejected(1);
    const report = buildAgentContributionReport([], [early, canonical], {
      nowTs: BASE + 200 * DAY, bootstrapIterations: 100
    });

    expect(report.coverage).toMatchObject({
      preArbiterDecisionBundles: 1,
      preArbiterWithForwardSeed: 1,
      preArbiterForwardPending: 1,
      eligibleRejectedSamples: 1,
      missingLineage: 0,
      invalidAgentEnvelopes: 0
    });
    expect(report.cohorts).toHaveLength(1);
    expect(report.cohorts[0].primaryOutOfSample.candidateCount).toBe(0);
    expect(JSON.stringify(report.cohorts)).not.toContain('early-1');
  });

  it('serves bounded analytics through the read-only endpoint without copying raw state', async () => {
    const pair = makePair(0, 4, {
      outcomes: { WITHOUT_HUNTER: 3, WITHOUT_BEAR: 2, WITHOUT_AGENTS: 1 }
    });
    pair.trade.apiSecret = 'RAW_STATE_SECRET_MUST_NOT_LEAK';
    pair.bundle.providerSecret = 'RAW_PROVIDER_SECRET_MUST_NOT_LEAK';
    const app = express();
    app.use('/api', createPaperTradeRouter({
      getVirtualTrades: () => [pair.trade],
      getDecisionBundles: () => [pair.bundle],
      getGlobalSettings: () => ({ evidenceUsesArchive: false })
    } as any));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server port');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/analytics/agent-contribution`);
      const body: any = await response.json();
      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.report.coverage.eligibleExecutedSamples).toBe(1);
      expect(body.report.methodology.missingCounterfactualPnl).toBe('NEVER_ZEROED_OR_ESTIMATED');
      expect(JSON.stringify(body)).not.toContain('RAW_STATE_SECRET_MUST_NOT_LEAK');
      expect(JSON.stringify(body)).not.toContain('RAW_PROVIDER_SECRET_MUST_NOT_LEAK');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
