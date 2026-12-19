import { describe, it, expect } from 'vitest';
import { createAiFallbackDecision, evaluateCommitteeConsensus, type AgentDecisionEnvelope } from './agentEngine.ts';

describe('AgentEngine - Decision Envelopes & AI Fallback Mode', () => {
  it('creates NO_TRADE fallback envelope for new entry when AI fails or key is unconfigured', () => {
    const fallback = createAiFallbackDecision({ signalId: 'sig_100', strategyId: 'CANONICAL_V2' }, 'NEW_ENTRY');

    expect(fallback.agentName).toBe('SYSTEM_FALLBACK');
    expect(fallback.action).toBe('NO_TRADE');
    expect(fallback.approved).toBe(false);
    expect(fallback.decisionSource).toBe('FALLBACK');
    expect(fallback.decisionId).toBeDefined();
  });

  it('creates HOLD fallback envelope for active position during AI outage', () => {
    const fallback = createAiFallbackDecision({ signalId: 'sig_101' }, 'ACTIVE_POSITION');

    expect(fallback.agentName).toBe('SYSTEM_FALLBACK');
    expect(fallback.action).toBe('HOLD');
    expect(fallback.approved).toBe(true);
    expect(fallback.decisionSource).toBe('FALLBACK');
  });

  it('evaluates committee veto when Risk-Bear rejects Hunter approval', () => {
    const hunter: AgentDecisionEnvelope = {
      decisionId: 'dec_h_1',
      agentName: 'HUNTER',
      signalId: 'sig_102',
      strategyId: 'CANONICAL_V2',
      strategyVersion: '2.1.0',
      action: 'APPROVE',
      confidence: 85,
      approved: true,
      decisionSource: 'AI',
      rationale: 'Strong momentum',
      createdAt: Date.now()
    };

    const bear: AgentDecisionEnvelope = {
      decisionId: 'dec_b_1',
      agentName: 'BEAR',
      signalId: 'sig_102',
      strategyId: 'CANONICAL_V2',
      strategyVersion: '2.1.0',
      action: 'REJECT',
      confidence: 90,
      approved: false,
      decisionSource: 'RULE_ENGINE',
      rationale: 'Overbought resistance level',
      createdAt: Date.now()
    };

    const consensus = evaluateCommitteeConsensus(hunter, bear, true);
    expect(consensus.action).toBe('REJECT');
    expect(consensus.approved).toBe(false);
    expect(consensus.decisionSource).toBe('COMMITTEE');
    expect(consensus.rationale).toContain('Медведь');
  });
});


describe('AgentEngine - Fail-closed correlation and runtime guards', () => {
  const makeEnvelope = (
    agentName: 'HUNTER' | 'BEAR',
    overrides: Partial<AgentDecisionEnvelope> = {}
  ): AgentDecisionEnvelope => ({
    decisionId: agentName === 'HUNTER' ? 'hunter_base' : 'bear_base',
    agentName,
    signalId: 'sig_base',
    proposedTradeId: 'proposed_base',
    correlationId: 'corr_base',
    stateRevision: 4,
    strategyId: 'CANONICAL_QUANT_SCALP_V2',
    strategyVersion: '2.1.0',
    action: 'APPROVE',
    confidence: 80,
    approved: true,
    decisionSource: 'RULE_ENGINE',
    rationale: `${agentName} validation`,
    createdAt: Date.now(),
    status: 'OK',
    ...overrides
  });

  it.each([
    { field: 'signalId', hunterValue: 'sig_hunter', bearValue: 'sig_bear' },
    { field: 'proposedTradeId', hunterValue: 'proposed_hunter', bearValue: 'proposed_bear' },
    { field: 'correlationId', hunterValue: 'corr_hunter', bearValue: 'corr_bear' },
    { field: 'stateRevision', hunterValue: 4, bearValue: 5 },
    { field: 'strategyId', hunterValue: 'STRATEGY_A', bearValue: 'STRATEGY_B' },
    { field: 'strategyVersion', hunterValue: '2.1.0', bearValue: '2.2.0' }
  ] as const)('rejects mismatched $field before execution', ({ field, hunterValue, bearValue }) => {
    const hunter = makeEnvelope('HUNTER', { [field]: hunterValue });
    const bear = makeEnvelope('BEAR', { [field]: bearValue });

    const consensus = evaluateCommitteeConsensus(hunter, bear, false);
    expect(consensus.approved).toBe(false);
    expect(consensus.action).toBe('REJECT');
    expect(consensus.rejectionReason).toBe('AGENT_CONTEXT_MISMATCH');
  });

  it.each([
    { status: 'UNAVAILABLE' as const, expectedCode: 'AGENT_UNAVAILABLE' },
    { status: 'TIMEOUT' as const, expectedCode: 'AGENT_UNAVAILABLE' },
    { status: 'STALE' as const, expectedCode: 'AGENT_DECISION_STALE' }
  ])('rejects $status agent decisions even in shadow mode', ({ status, expectedCode }) => {
    const consensus = evaluateCommitteeConsensus(
      makeEnvelope('HUNTER'),
      makeEnvelope('BEAR', { status }),
      false
    );

    expect(consensus.approved).toBe(false);
    expect(consensus.rejectionReason).toBe(expectedCode);
  });

  it('rejects an expired decision and a coordinator context mismatch', () => {
    const expired = evaluateCommitteeConsensus(
      makeEnvelope('HUNTER'),
      makeEnvelope('BEAR', { validUntil: Date.now() - 1 }),
      true
    );
    expect(expired.rejectionReason).toBe('AGENT_DECISION_STALE');

    const wrongCoordinatorContext = evaluateCommitteeConsensus(
      makeEnvelope('HUNTER'),
      makeEnvelope('BEAR'),
      true,
      { signalId: 'sig_other', proposedTradeId: 'proposed_base', correlationId: 'corr_base' }
    );
    expect(wrongCoordinatorContext.rejectionReason).toBe('AGENT_CONTEXT_MISMATCH');
  });

  it('keeps complete committee lineage for a valid approval', () => {
    const consensus = evaluateCommitteeConsensus(
      makeEnvelope('HUNTER'),
      makeEnvelope('BEAR'),
      true,
      { signalId: 'sig_base', proposedTradeId: 'proposed_base', correlationId: 'corr_base' }
    );

    expect(consensus.approved).toBe(true);
    expect(consensus.signalId).toBe('sig_base');
    expect(consensus.proposedTradeId).toBe('proposed_base');
    expect(consensus.correlationId).toBe('corr_base');
    expect(consensus.stateRevision).toBe(4);
    expect(consensus.agentDecisionIds).toEqual(['hunter_base', 'bear_base']);
  });
});
