import { describe, expect, it } from 'vitest';
import { buildAgentRuleSetBindings } from './agentRuleSetService.ts';
import { runEntryAgentObservations, type EntryObservationInput } from './agentObservationRuntime.ts';

function input(): EntryObservationInput {
  const context: any = { correlationId: 'corr', signalId: 'sig', proposedTradeId: 'trade', entryIntentId: 'intent', strategyId: 'strategy', strategyVersion: '1', stateRevision: 1, emittedAt: 1000, timestamp: 1000 };
  return {
    context,
    marketInput: { symbol: 'BTC/USDT:USDT', price: 100, side: 'LONG', htfTrend: 'BULLISH', rsi: 30 } as any,
    signalDecision: { action: 'BUY', side: 'LONG', confidence: 80, strategyId: 'strategy', strategyVersion: '1', signalId: 'sig', matchedRuleIds: [], reason: 'ok', dataCompleteness: 'COMPLETE', scoreBonus: 0, gateDiagnostics: {} },
    committeeEnvelope: { decisionId: 'committee', agentName: 'COMMITTEE', strategyId: 'strategy', strategyVersion: '1', action: 'APPROVE', approved: true, confidence: 80, decisionSource: 'COMMITTEE', rationale: 'approved', createdAt: 1000 },
    ruleSets: buildAgentRuleSetBindings([], { boundAt: 1000, cohort: { configVersion: 'cfg', costModelVersion: 1, exitLogicVersion: 2 } })
  };
}

 describe('observation-only agent runtime', () => {
  it('runs every role independently without execution authority', async () => {
    const result = await runEntryAgentObservations(input());
    expect(result.envelopes).toHaveLength(5);
    expect(result.runtime.execution).toBe('ISOLATED_PARALLEL_OBSERVATION_ONLY');
    expect(result.envelopes.every(envelope => envelope.affectsTradingDecisions === false && envelope.executionAuthority === 'NONE')).toBe(true);
    expect(result.envelopes.find(envelope => envelope.agentId === 'COMMITTEE')?.source).toBe('CANONICAL_COMMITTEE_ENVELOPE');
  });

  it('isolates timeout and runner failure from peers and canonical verdict', async () => {
    const source = input();
    const result = await runEntryAgentObservations(source, {
      SCOUT: () => { throw new Error('secret internal failure'); },
      BULL_ANALYST: () => new Promise(() => {})
    }, { timeoutMs: 5 });
    expect(result.envelopes.find(envelope => envelope.agentId === 'SCOUT')?.status).toBe('UNAVAILABLE');
    expect(result.envelopes.find(envelope => envelope.agentId === 'BULL_ANALYST')?.status).toBe('TIMEOUT');
    expect(result.envelopes.find(envelope => envelope.agentId === 'RISK_MANAGER')?.status).toBe('OK');
    expect(source.committeeEnvelope.action).toBe('APPROVE');
    expect(JSON.stringify(result.envelopes)).not.toContain('secret internal failure');
  });
});
