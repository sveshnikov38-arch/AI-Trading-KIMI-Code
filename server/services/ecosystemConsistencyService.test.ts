import { describe, expect, it } from 'vitest';
import { buildEcosystemConsistencyReport } from './ecosystemConsistencyService.ts';

function makeBundle(overrides: Record<string, any> = {}): Record<string, any> {
  const hunter = {
    decisionId: 'hunter_1',
    agentName: 'HUNTER',
    signalId: 'sig_1',
    proposedTradeId: 'trade_1',
    correlationId: 'corr_1',
    stateRevision: 3,
    strategyId: 'strategy_1',
    strategyVersion: '1.0.0'
  };
  const bear = { ...hunter, decisionId: 'bear_1', agentName: 'BEAR' };
  return {
    correlationId: 'corr_1',
    signalId: 'sig_1',
    proposedTradeId: 'trade_1',
    finalTradeId: 'trade_1',
    strategyId: 'strategy_1',
    strategyVersion: '1.0.0',
    lifecycleStatus: 'OPEN',
    hunterEnvelope: hunter,
    bearEnvelope: bear,
    committeeEnvelope: {
      ...hunter,
      decisionId: 'committee_1',
      agentName: 'COMMITTEE',
      agentDecisionIds: ['hunter_1', 'bear_1']
    },
    tradeIntent: { isReal: false },
    tradeResult: { tradeId: 'trade_1', status: 'OPEN' },
    ...overrides
  };
}

function makeTrade(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'trade_1',
    status: 'OPEN',
    signalId: 'sig_1',
    correlationId: 'corr_1',
    committeeDecisionId: 'committee_1',
    strategyId: 'strategy_1',
    strategyVersion: '1.0.0',
    isReal: false,
    ...overrides
  };
}

describe('ecosystem consistency service', () => {
  it('accepts a synchronized open trade and closed historical projection', () => {
    const openReport = buildEcosystemConsistencyReport({
      stateRevision: 3,
      trades: [makeTrade()],
      history: [],
      decisionBundles: [makeBundle()],
      paperCloseLog: []
    }, { now: () => 1000 });
    expect(openReport).toMatchObject({
      status: 'CONSISTENT',
      coverage: 'COMPLETE',
      checkedAt: 1000,
      stateRevision: 3,
      summary: { errors: 0, warnings: 0, linkedTrades: 1 }
    });

    const closedReport = buildEcosystemConsistencyReport({
      trades: [makeTrade({ status: 'CLOSED' })],
      history: [makeTrade({ status: 'CLOSED' })],
      decisionBundles: [makeBundle({ lifecycleStatus: 'CLOSED', tradeResult: { tradeId: 'trade_1', status: 'OPEN' } })]
    });
    expect(closedReport.summary.errors).toBe(0);
    expect(closedReport.summary.mirroredTradeRecords).toBe(1);
  });

  it('detects active lineage loss, contradictory modes and lifecycle projections', () => {
    const report = buildEcosystemConsistencyReport({
      trades: [
        makeTrade({ committeeDecisionId: 'committee_other', isReal: true }),
        makeTrade({ id: 'trade_without_bundle', correlationId: 'corr_missing' })
      ],
      decisionBundles: [makeBundle({ lifecycleStatus: 'CANCELLED' })]
    });

    const codes = report.issues.map(issue => issue.code);
    expect(report.status).toBe('CONFLICTS_DETECTED');
    expect(codes).toContain('ACTIVE_TRADE_DECISION_MISSING');
    expect(codes).toContain('TRADE_LINEAGE_MISMATCH');
    expect(codes).toContain('PAPER_REAL_MISMATCH');
    expect(codes).toContain('DECISION_LIFECYCLE_MISMATCH');
    expect(codes).toContain('DECISION_PROJECTION_MISMATCH');
  });

  it('distinguishes bounded historical retention from active conflicts', () => {
    const report = buildEcosystemConsistencyReport({
      trades: [],
      history: [makeTrade({ status: 'CLOSED' })],
      decisionBundles: [makeBundle({ correlationId: 'corr_old', finalTradeId: 'trade_old', lifecycleStatus: 'CLOSED' })]
    });

    expect(report.status).toBe('CONSISTENT_WITH_WARNINGS');
    expect(report.coverage).toBe('PARTIAL_LINEAGE');
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(2);
    expect(report.issues.map(issue => issue.code)).toEqual([
      'TRADE_DECISION_NOT_RETAINED',
      'BUNDLE_TRADE_NOT_RETAINED'
    ]);
  });

  it('detects duplicate identities and agent context conflicts', () => {
    const bundle = makeBundle();
    bundle.bearEnvelope.signalId = 'sig_other';
    bundle.bearEnvelope.decisionId = 'hunter_1';
    bundle.committeeEnvelope.agentDecisionIds = [];

    const report = buildEcosystemConsistencyReport({
      trades: [makeTrade(), makeTrade({ status: 'CANCELLED' })],
      decisionBundles: [bundle, makeBundle()],
      paperCloseLog: [
        { closeEventId: 'close_1', tradeId: 'trade_1' },
        { closeEventId: 'close_1', tradeId: 'trade_1' }
      ]
    });

    const codes = report.issues.map(issue => issue.code);
    expect(codes).toContain('DUPLICATE_TRADE_ID');
    expect(codes).toContain('DUPLICATE_CORRELATION_ID');
    expect(codes).toContain('AGENT_CONTEXT_MISMATCH');
    expect(codes).toContain('DUPLICATE_AGENT_DECISION_ID');
    expect(codes).toContain('COMMITTEE_AGENT_LINEAGE_MISSING');
    expect(codes).toContain('DUPLICATE_CLOSE_EVENT_ID');
  });

  it('bounds issue output and never copies raw state or credentials', () => {
    const report = buildEcosystemConsistencyReport({
      apiSecret: 'DO_NOT_COPY_SECRET',
      trades: Array.from({ length: 8 }, (_, index) => makeTrade({
        id: `trade_${index}`,
        correlationId: `missing_${index}`
      })),
      decisionBundles: []
    }, { maxIssues: 2 });

    expect(report.issues).toHaveLength(2);
    expect(report.summary.errors).toBe(8);
    expect(report.summary.truncatedIssues).toBe(6);
    expect(JSON.stringify(report)).not.toContain('DO_NOT_COPY_SECRET');
  });
});
