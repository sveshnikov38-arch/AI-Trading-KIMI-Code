import { describe, expect, it } from 'vitest';
import { buildForwardEvaluationSeed, type AgentForwardEvaluationRecord } from './agentForwardEvaluationService.ts';
import { buildAgentRuleSetBindings } from './agentRuleSetService.ts';
import { runAgentObservationLearning } from './agentObservationLearningService.ts';

function makeRecord(index: number, net = 1, observationStatus = 'OK'): AgentForwardEvaluationRecord {
  const decisionTime = 1700000000000 + index * 3600000;
  const correlationId = `corr-${index}`;
  const seed = buildForwardEvaluationSeed({
    correlationId, decisionTime, symbol: 'BTC/USDT:USDT', isReal: false, marketType: 'FUTURES', side: 'LONG',
    entryPrice: 100, amount: 1, leverage: 1, nonAgentGateApproved: true
  }, {})!;
  const ruleSets = buildAgentRuleSetBindings([], { boundAt: decisionTime, cohort: {
    configVersion: seed.configVersion, costModelVersion: seed.costModelVersion, exitLogicVersion: seed.exitLogicVersion
  } });
  const binding = ruleSets.SCOUT;
  const observation = {
    schemaVersion: 1,
    observationId: `obs-${index}`,
    agentId: 'SCOUT',
    correlationId,
    signalId: `sig-${index}`,
    proposedTradeId: `trade-${index}`,
    action: 'SUPPORT',
    recommendation: 'OBSERVE_SCANNER_STRATEGY_ALIGNMENT',
    confidence: 80,
    observedAt: decisionTime,
    status: observationStatus,
    source: 'DETERMINISTIC_OBSERVATION',
    rationale: 'observation',
    ruleSetHash: binding.ruleSetHash,
    ruleSetVersion: binding.version,
    activeRuleIds: binding.activeRuleIds,
    matchedRuleIds: binding.matchedRuleIds,
    affectsTradingDecisions: false,
    executionAuthority: 'NONE'
  };
  return {
    schemaVersion: 1,
    correlationId,
    seed,
    status: 'COMPLETE',
    attempts: 1,
    createdAt: decisionTime,
    updatedAt: decisionTime + 1000,
    decisionSnapshot: {
      correlationId,
      signalId: `sig-${index}`,
      proposedTradeId: `trade-${index}`,
      finalTradeId: `trade-${index}`,
      timestamp: decisionTime,
      verdict: 'APPROVE',
      agentEvaluationEligible: true,
      signalFamily: 'TEST',
      marketRegime: 'NEUTRAL',
      committeeEnvelope: { decisionId: `committee-${index}`, agentName: 'COMMITTEE', action: 'APPROVE', approved: true },
      observationEnvelopes: [observation],
      agentRuleSetBindings: ruleSets
    }
  };
}

function tradeFor(record: AgentForwardEvaluationRecord, net: number): any {
  return {
    id: record.decisionSnapshot.finalTradeId,
    correlationId: record.correlationId,
    committeeDecisionId: record.decisionSnapshot.committeeEnvelope.decisionId,
    status: 'CLOSED',
    pnl: net,
    closeTime: record.seed.decisionTime + 60000,
    configVersion: record.seed.configVersion,
    costModelVersion: record.seed.costModelVersion,
    exitLogicVersion: record.seed.exitLogicVersion,
    isReal: false,
    symbol: record.seed.symbol,
    side: record.seed.side,
    marketType: record.seed.marketType,
    closeReason: 'TEST_EXIT'
  };
}

 describe('natural forward observational learning', () => {
  it('requires N>=30, 100% coverage and CI95 before creating a shadow hypothesis', () => {
    const records = Array.from({ length: 29 }, (_, index) => makeRecord(index));
    const trades = records.map(record => tradeFor(record, 1));
    const below = runAgentObservationLearning('SCOUT', records, undefined, { trades, nowTs: 2000 });
    expect(below.result.skippedBelowN30).toBe(1);
    expect(below.state.candidates).toHaveLength(0);
    const thirty = [...records, makeRecord(29)];
    const complete = runAgentObservationLearning('SCOUT', thirty, below.state, { trades: [...trades, tradeFor(thirty[29], 1)], nowTs: 3000, bootstrapIterations: 200 });
    expect(complete.result.createdCandidates).toBe(1);
    expect(complete.state.candidates[0]).toMatchObject({
      lifecycleStatus: 'CANDIDATE', activation: 'MANUAL_ONLY', affectsTradingDecisions: false,
      executionContract: {
        scope: { symbol: 'BTC/USDT:USDT', side: 'LONG', market: 'PAPER', timeframe: 'UNSPECIFIED' },
        action: { type: 'SCORE_BONUS', points: 1 }
      }
    });
    expect(complete.state.candidates[0].evidence).toMatchObject({ sampleSize: 30, coveragePct: 100, counterfactualAvailable: false, causalClaim: 'NOT_ESTABLISHED_OBSERVATIONAL_ONLY' });
  });

  it('never zero-fills a missing or conflicting authoritative trade', () => {
    const records = Array.from({ length: 30 }, (_, index) => makeRecord(index));
    const result = runAgentObservationLearning('SCOUT', records, undefined, { trades: [], nowTs: 2000 });
    expect(result.state.samples).toHaveLength(30);
    expect(result.state.samples.every(sample => ['INCOMPLETE', 'CONFLICT'].includes(sample.evaluationStatus) && sample.fullNetUsd === undefined)).toBe(true);
    expect(result.state.candidates).toHaveLength(0);
  });

  it('binds samples to the exact RuleSet and keeps durable position fields only when available', () => {
    const record = makeRecord(0, 2);
    const trade = { ...tradeFor(record, 2), mfePct: 3, maePct: -1 };
    const result = runAgentObservationLearning('SCOUT', [record], undefined, { trades: [trade], nowTs: 2000 });
    expect(result.state.samples[0]).toMatchObject({ ruleSetHash: record.decisionSnapshot.agentRuleSetBindings.SCOUT.ruleSetHash, fullNetUsd: 2, tradeId: trade.id, mfePct: 3, maePct: -1 });
  });
});
