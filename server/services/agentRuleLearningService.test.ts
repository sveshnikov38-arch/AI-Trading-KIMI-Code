import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { createKnowledgeRouter } from '../routes/knowledgeRoutes.ts';
import {
  buildForwardEvaluationSeed,
  type AgentForwardEvaluationRecord,
  type ForwardAblationPolicy
} from './agentForwardEvaluationService.ts';
import {
  runAgentRuleLearning,
  runDefaultAgentRuleLearningCycle,
  type AgentRuleLearningOptions,
  type AgentRuleLearningState,
  type LearningAgent
} from './agentRuleLearningService.ts';

const T0 = 1_700_000_000_000;
const POLICIES: ForwardAblationPolicy[] = ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'];

function makeRecord(index: number, overrides: any = {}): AgentForwardEvaluationRecord {
  const correlationId = `corr-${index}`;
  const decisionTime = T0 + index * 3_600_000;
  const tradeId = `trade-${index}`;
  const seed = buildForwardEvaluationSeed({
    correlationId,
    decisionTime,
    symbol: 'BTC/USDT',
    isReal: false,
    marketType: 'FUTURES',
    side: 'LONG',
    entryPrice: 100,
    amount: 100,
    leverage: 2,
    stopLoss: 95,
    takeProfit: 110,
    tpStages: [],
    gridOrders: [],
    nonAgentGateApproved: true
  }, { maxLifetimeHours: 24 });
  if (!seed) throw new Error('Test seed was not created');
  const numericOutcomes: Record<ForwardAblationPolicy, number> = {
    WITHOUT_HUNTER: 1,
    WITHOUT_BEAR: 0.5,
    WITHOUT_AGENTS: 0.25,
    ...(overrides.numericOutcomes || {})
  };
  const details: any = {};
  for (const policy of POLICIES) {
    const netPnlUsd = numericOutcomes[policy];
    details[policy] = {
      policy,
      kind: 'SIMULATED_CLOSED_OHLCV',
      netPnlUsd,
      reasonCode: 'FORWARD_HORIZON_MARK',
      entryPrice: 100,
      closePrice: 101,
      closeTime: decisionTime + 30 * 60 * 1000,
      grossPnlUsd: netPnlUsd + 0.16,
      feeUsd: 0.12,
      slippageUsd: 0.04,
      eventCount: 1
    };
  }
  const hunterEnvelope = {
    decisionId: `hunter-${index}`, agentName: 'HUNTER', approved: true,
    action: 'APPROVE', confidence: 90, status: 'OK', correlationId
  };
  const bearEnvelope = {
    decisionId: `bear-${index}`, agentName: 'BEAR', approved: true,
    action: 'APPROVE', confidence: 85, status: 'OK', correlationId
  };
  const committeeEnvelope = {
    decisionId: `committee-${index}`, agentName: 'COMMITTEE', approved: true,
    action: 'APPROVE', confidence: 88, status: 'OK', correlationId,
    agentDecisionIds: [hunterEnvelope.decisionId, bearEnvelope.decisionId]
  };
  const decisionSnapshot: Record<string, any> = {
    correlationId,
    proposedTradeId: tradeId,
    finalTradeId: tradeId,
    timestamp: decisionTime,
    verdict: 'APPROVE',
    decisionStage: 'AGENTS_AND_ARBITER',
    agentEvaluationEligible: true,
    signalFamily: 'SAR REVERSAL',
    marketRegime: 'RANGING',
    tradeIntent: { isReal: false, status: 'OPEN' },
    hunterEnvelope,
    bearEnvelope,
    committeeEnvelope
  };
  if (overrides.noPosition === true) {
    delete decisionSnapshot.finalTradeId;
    decisionSnapshot.verdict = 'VETO';
    decisionSnapshot.lifecycleStatus = 'REJECTED';
    decisionSnapshot.executionEffects = 'NONE_NO_POSITION_NO_ORDERS_NO_BALANCE_MUTATION';
    decisionSnapshot.tradeIntent = { isReal: false, status: 'REJECTED' };
    decisionSnapshot.bearEnvelope = {
      ...bearEnvelope, approved: false, action: 'REJECT'
    };
    decisionSnapshot.committeeEnvelope = {
      ...committeeEnvelope, approved: false, action: 'REJECT'
    };
  }
  Object.assign(decisionSnapshot, overrides.decisionSnapshot || {});

  const status = overrides.status || 'COMPLETE';
  const evaluatedAt = decisionTime + 24 * 60 * 60 * 1000;
  return {
    schemaVersion: 1,
    correlationId,
    seed,
    decisionSnapshot,
    status,
    attempts: 1,
    createdAt: decisionTime,
    updatedAt: evaluatedAt,
    completedAt: status === 'COMPLETE' ? evaluatedAt : undefined,
    ...(status === 'COMPLETE' && overrides.withoutOutcomes !== true ? {
      agentAblationOutcomes: {
        schemaVersion: 1,
        methodology: 'RECORDED_COUNTERFACTUAL_NET_AFTER_COSTS',
        evaluatorVersion: 'WEEX_CLOSED_OHLCV_FORWARD_V1',
        correlationId,
        seedFingerprint: seed.seedFingerprint,
        configVersion: seed.configVersion,
        costModelVersion: seed.costModelVersion,
        exitLogicVersion: seed.exitLogicVersion,
        evaluatedAt,
        timeframe: '1m',
        costScope: 'MODELLED_FEES_AND_SLIPPAGE_FUNDING_NOT_MODELLED',
        executionEffects: 'OBSERVATION_ONLY_NO_ORDERS_BALANCE_OR_TRADING_MUTATIONS',
        outcomes: numericOutcomes,
        details,
        approximations: ['CONSERVATIVE_INTRABAR_SL_BEFORE_TP']
      }
    } : {})
  };
}

function records(count: number, overrides: any = {}): AgentForwardEvaluationRecord[] {
  return Array.from({ length: count }, (_, index) => makeRecord(index, overrides));
}

function tradeFor(record: AgentForwardEvaluationRecord, overrides: any = {}): any {
  const snapshot = record.decisionSnapshot;
  return {
    id: snapshot.finalTradeId,
    symbol: record.seed.symbol,
    side: record.seed.side,
    marketType: record.seed.marketType,
    status: 'CLOSED',
    mode: 'AUTO',
    isReal: false,
    isPaper: true,
    dataOrigin: 'PAPER',
    openTime: record.seed.decisionTime + 1000,
    closeTime: record.seed.decisionTime + 60 * 60 * 1000,
    pnl: 2,
    correlationId: record.correlationId,
    committeeDecisionId: snapshot.committeeEnvelope.decisionId,
    configVersion: record.seed.configVersion,
    costModelVersion: record.seed.costModelVersion,
    exitLogicVersion: record.seed.exitLogicVersion,
    ...overrides
  };
}

function tradesFor(input: AgentForwardEvaluationRecord[]): any[] {
  return input
    .filter(record => record.decisionSnapshot.verdict === 'APPROVE' && record.decisionSnapshot.finalTradeId)
    .map(record => tradeFor(record));
}

function learn(
  agent: LearningAgent,
  input: AgentForwardEvaluationRecord[],
  persistedState?: AgentRuleLearningState,
  options: AgentRuleLearningOptions = {}
) {
  return runAgentRuleLearning(agent, input, persistedState, {
    ...options,
    trades: Object.prototype.hasOwnProperty.call(options, 'trades') ? options.trades : tradesFor(input)
  });
}

describe('independent HUNTER and BEAR strict-forward rule learning', () => {
  it('does not create candidates below N=30', () => {
    for (const agent of ['HUNTER', 'BEAR'] as const) {
      const { state, result } = learn(agent, records(29), undefined, { nowTs: T0 + 100_000_000 });
      expect(result.eligibleDecisions).toBe(29);
      expect(result.completeDecisions).toBe(29);
      expect(result.observedClosedTrades).toBe(29);
      expect(result.createdCandidates).toBe(0);
      expect(state.candidates).toEqual([]);
    }
  });

  it('uses three production counterfactuals plus authoritative CLOSED trade NET', () => {
    const input = records(30);
    expect(input[0].agentAblationOutcomes?.outcomes).not.toHaveProperty('FULL_COMMITTEE');
    const hunter = learn('HUNTER', input, undefined, {
      nowTs: T0 + 100_000_000, bootstrapIterations: 50
    });
    const bear = learn('BEAR', input, undefined, {
      nowTs: T0 + 100_000_000, bootstrapIterations: 50
    });
    expect(hunter.result.createdCandidates).toBe(1);
    expect(bear.result.createdCandidates).toBe(1);
    expect(hunter.state.candidates[0]).toMatchObject({
      agent: 'HUNTER', lifecycleStatus: 'CANDIDATE', status: 'SHADOW',
      activation: 'MANUAL_ONLY', affectsTradingDecisions: false,
      source: 'NATURAL_STRICT_FORWARD_OOS_AGENT_ABLATION',
      executionContract: {
        version: 1,
        scope: {
          symbol: 'BTC/USDT', side: 'LONG', signalFamily: 'SAR REVERSAL', marketRegime: 'RANGING',
          market: 'PAPER', marketType: 'FUTURES', timeframe: 'UNSPECIFIED'
        },
        action: { type: 'SCORE_BONUS', points: 1 }
      }
    });
    expect(bear.state.candidates[0].agent).toBe('BEAR');
    expect(hunter.state.samples[0]).toMatchObject({
      fullNetUsd: 2,
      fullNetSource: 'CLOSED_TRADE_RECORDED_NET',
      withoutAgentNetUsd: 1,
      agentContributionDeltaUsd: 1
    });
    expect(hunter.state.candidates[0].evidence).toMatchObject({
      sampleSize: 30,
      coveragePct: 100,
      isStrictIndependentOos: true,
      agentContributionDeltaExpectancyUsd: 1
    });
    expect(hunter.state.candidates[0].evidence.agentContributionDeltaCI95.low).toBeGreaterThan(0);
    expect(hunter.state.candidates[0].championComparison).toMatchObject({
      status: 'CHALLENGER_SUPPORTED',
      pairedSamples: 30,
      deltaExpectancyUsd: 1
    });
    expect(hunter.state.candidates[0].evidence.championChallengerBasis).toBe('WITHOUT_OWN_AGENT_VS_FULL_COMMITTEE_PAIRED_BY_CORRELATION_ID');
    expect(bear.state.candidates[0].evidence.agentContributionDeltaExpectancyUsd).toBe(1.5);
    expect(hunter.state.candidates[0].ruleFamilyId).not.toBe(bear.state.candidates[0].ruleFamilyId);
  });

  it('rejects a harmful challenger on paired FULL versus WITHOUT_AGENT evidence', () => {
    const { state } = learn('HUNTER', records(30, {
      numericOutcomes: { WITHOUT_HUNTER: 3 }
    }), undefined, { nowTs: T0 + 100_000_000, bootstrapIterations: 50 });

    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0].championComparison).toMatchObject({
      status: 'CHALLENGER_REJECTED',
      pairedSamples: 30,
      deltaExpectancyUsd: -1
    });
    expect(state.candidates[0].evidence.driftReviewRecommended).toBe(true);
    expect(state.candidates[0]).toMatchObject({ activation: 'MANUAL_ONLY', affectsTradingDecisions: false });
  });

  it('blocks the whole group when strict-forward coverage is below 100%', () => {
    const input = records(30);
    input[29].status = 'PENDING';
    delete input[29].agentAblationOutcomes;
    delete input[29].completedAt;
    for (const agent of ['HUNTER', 'BEAR'] as const) {
      const { state, result } = learn(agent, input, undefined, { nowTs: T0 + 100_000_000 });
      expect(result.completeDecisions).toBe(29);
      expect(result.incompleteDecisions).toBe(1);
      expect(result.createdCandidates).toBe(0);
      expect(state.candidates).toEqual([]);
    }
  });

  it('never zeroes an accepted COMPLETE decision without an authoritative CLOSED trade', () => {
    const { state, result } = learn('HUNTER', records(30), undefined, {
      trades: [], nowTs: T0 + 100_000_000
    });
    expect(result.completeDecisions).toBe(0);
    expect(result.incompleteDecisions).toBe(30);
    expect(result.missingAuthoritativeFullNet).toBe(30);
    expect(state.samples.every(sample => sample.fullNetUsd === undefined)).toBe(true);
    expect(state.samples.every(sample => sample.evaluationStatus === 'CONFLICT')).toBe(true);
    expect(state.candidates).toEqual([]);
  });

  it('rejects cohort and correlation mismatches instead of creating candidates', () => {
    const cohortInput = records(30);
    const cohortTrades = tradesFor(cohortInput).map(trade => ({ ...trade, configVersion: 'other-config' }));
    const cohort = learn('HUNTER', cohortInput, undefined, {
      trades: cohortTrades, nowTs: T0 + 100_000_000
    });
    expect(cohort.result.missingAuthoritativeFullNet).toBe(30);
    expect(cohort.state.candidates).toEqual([]);

    const correlationInput = records(30);
    const correlationTrades = tradesFor(correlationInput).map(trade => ({ ...trade, correlationId: 'other-correlation' }));
    const correlation = learn('BEAR', correlationInput, undefined, {
      trades: correlationTrades, nowTs: T0 + 100_000_000
    });
    expect(correlation.result.missingAuthoritativeFullNet).toBe(30);
    expect(correlation.state.candidates).toEqual([]);
  });

  it('allows FULL=0 only for a strict committee rejection with no linked position', () => {
    const { state, result } = learn('BEAR', records(1, { noPosition: true }), undefined, {
      nowTs: T0 + 100_000_000
    });
    expect(result.completeDecisions).toBe(1);
    expect(result.observedStrictNoPosition).toBe(1);
    expect(state.samples[0]).toMatchObject({
      evaluationStatus: 'COMPLETE',
      fullNetUsd: 0,
      fullNetSource: 'STRICT_NO_POSITION_ZERO'
    });
    expect(state.candidates).toEqual([]);
  });

  it('allows strict no-position evidence when execution rejects an approved committee intent', () => {
    const executionRejected = makeRecord(0, {
      noPosition: true,
      decisionSnapshot: {
        verdict: 'REJECT',
        committeeEnvelope: {
          decisionId: 'committee-0', agentName: 'COMMITTEE', approved: true,
          action: 'APPROVE', confidence: 88, status: 'OK', correlationId: 'corr-0',
          agentDecisionIds: ['hunter-0', 'bear-0']
        }
      }
    });
    const { state, result } = learn('HUNTER', [executionRejected], undefined, {
      nowTs: T0 + 100_000_000
    });
    expect(result.completeDecisions).toBe(1);
    expect(result.observedStrictNoPosition).toBe(1);
    expect(state.samples[0]).toMatchObject({
      evaluationStatus: 'COMPLETE',
      fullNetUsd: 0,
      fullNetSource: 'STRICT_NO_POSITION_ZERO'
    });
  });

  it('blocks an executed/rejected conflict even when no trade list is supplied', () => {
    const conflicted = makeRecord(0, {
      noPosition: true,
      decisionSnapshot: { finalTradeId: 'trade-0' }
    });
    const { state, result } = learn('HUNTER', [conflicted], undefined, {
      trades: [], nowTs: T0 + 100_000_000
    });
    expect(result.completeDecisions).toBe(0);
    expect(result.missingAuthoritativeFullNet).toBe(1);
    expect(state.samples[0].evaluationStatus).toBe('CONFLICT');
    expect(state.samples[0].fullNetUsd).toBeUndefined();
  });

  it('excludes pre-arbiter observations and invalid own-agent lineage', () => {
    const early = makeRecord(90, {
      decisionSnapshot: { agentEvaluationEligible: false }
    });
    const invalid = makeRecord(91, {
      decisionSnapshot: { hunterEnvelope: { agentName: 'BEAR' } }
    });
    const hunter = learn('HUNTER', [early, invalid], undefined, { nowTs: T0 });
    expect(hunter.result.excludedPreArbiter).toBe(1);
    expect(hunter.result.excludedInvalidLineage).toBe(1);
    expect(hunter.state.samples).toEqual([]);
  });

  it('versions new evidence with parent/supersedes lineage and preserves old rules', () => {
    const first = learn('HUNTER', records(30), undefined, {
      nowTs: T0 + 100_000_000, bootstrapIterations: 20
    });
    const original = first.state.candidates[0];
    const second = learn('HUNTER', records(31), first.state, {
      nowTs: T0 + 200_000_000, bootstrapIterations: 20
    });
    expect(second.result.createdCandidates).toBe(1);
    expect(second.state.candidates).toHaveLength(2);
    const old = second.state.candidates.find(candidate => candidate.id === original.id)!;
    const current = second.state.candidates.find(candidate => candidate.id !== original.id)!;
    expect(old).toMatchObject({ lifecycleStatus: 'SUPERSEDED', status: 'SUPERSEDED' });
    expect(current).toMatchObject({
      ruleVersion: 2,
      parentRuleId: original.id,
      supersedesRuleId: original.id,
      ruleFamilyId: original.ruleFamilyId,
      status: 'SHADOW',
      affectsTradingDecisions: false
    });
    expect(original.evidenceCorrelationIds).toHaveLength(30);
    expect(current.championComparison).toBeDefined();
    expect(current.championComparison?.status).toBe('CHALLENGER_SUPPORTED');
    expect(current.championComparison?.pairedSamples).toBe(31);
    expect(current.championComparison?.deltaExpectancyUsd).toBe(1);
    expect(current.evidence.driftReviewRecommended).not.toBe(true);
  });

  it('exposes only a read-only status route with no activation mutation', () => {
    const router = createKnowledgeRouter({} as any);
    const routes = router.stack.filter((item: any) => item.route?.path === '/agent-rule-learning/status');
    expect(routes).toHaveLength(1);
    const route: any = routes[0].route;
    expect(route.methods).toMatchObject({ get: true });
    expect(route.methods.post).not.toBe(true);
    expect(route.methods.put).not.toBe(true);
    expect(route.methods.delete).not.toBe(true);
  });

  it('keeps the peer journal durable when one agent persistence fails', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rule-learning-'));
    try {
      const input = records(30);
      const hunterDirectoryInsteadOfFile = path.join(tempDir, 'hunter-invalid');
      fs.mkdirSync(hunterDirectoryInsteadOfFile);
      const bearFilePath = path.join(tempDir, 'bear.json');
      const result = await runDefaultAgentRuleLearningCycle(input, {
        trades: tradesFor(input),
        hunterFilePath: hunterDirectoryInsteadOfFile,
        bearFilePath,
        nowTs: T0 + 100_000_000,
        bootstrapIterations: 20
      });
      expect(result.HUNTER.status).toBe('REJECTED');
      expect(result.BEAR.status).toBe('FULFILLED');
      const bearState = JSON.parse(fs.readFileSync(bearFilePath, 'utf8'));
      expect(bearState.agent).toBe('BEAR');
      expect(bearState.candidates).toHaveLength(1);
      expect(bearState.candidates[0].affectsTradingDecisions).toBe(false);
      expect(fs.existsSync(hunterDirectoryInsteadOfFile)).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);
});
