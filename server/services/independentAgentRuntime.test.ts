import { describe, expect, it, vi } from 'vitest';
import type { AgentDecisionEnvelope, DecisionCorrelationContext } from './agentEngine.ts';
import type { SignalDecision, StrategyMarketInput } from './strategyEngine.ts';
import {
  normalizeAgentTimeoutMs,
  runIndependentAgentPair,
  type IndependentAgentInput
} from './independentAgentRuntime.ts';

const context: DecisionCorrelationContext = {
  correlationId: 'corr_runtime',
  proposedTradeId: 'trade_runtime',
  signalId: 'sig_runtime',
  entryIntentId: 'intent_runtime',
  strategyId: 'CANONICAL_QUANT_SCALP_V2',
  strategyVersion: '2.1.0',
  stateRevision: 7,
  emittedAt: 1000
};

const marketInput: StrategyMarketInput = {
  symbol: 'BTC/USDT',
  marketType: 'FUTURES',
  price: 65_000,
  side: 'SHORT',
  tradeIntent: {
    intentId: 'intent_runtime',
    signalId: 'sig_runtime',
    correlationId: 'corr_runtime',
    symbol: 'BTC/USDT',
    side: 'SHORT',
    requestedMode: 'PAPER',
    marketType: 'FUTURES'
  } as any
};

const signalDecision: SignalDecision = {
  action: 'SELL',
  side: 'SHORT',
  confidence: 85,
  strategyId: context.strategyId,
  strategyVersion: context.strategyVersion,
  signalId: context.signalId,
  matchedRuleIds: [],
  reason: 'synthetic runtime fixture',
  dataCompleteness: 'COMPLETE',
  scoreBonus: 0,
  gateDiagnostics: { dataCompleteness: true }
};

const input: IndependentAgentInput = { context, marketInput, signalDecision };

function approved(agentName: 'HUNTER' | 'BEAR'): AgentDecisionEnvelope {
  return {
    decisionId: `dec_${agentName.toLowerCase()}_ok`,
    agentName,
    signalId: context.signalId,
    proposedTradeId: context.proposedTradeId,
    correlationId: context.correlationId,
    stateRevision: context.stateRevision,
    strategyId: context.strategyId,
    strategyVersion: context.strategyVersion,
    action: 'APPROVE',
    confidence: 85,
    approved: true,
    decisionSource: 'RULE_ENGINE',
    rationale: `${agentName} approved`,
    createdAt: Date.now(),
    status: 'OK'
  };
}

describe('independent agent runtime', () => {
  it('starts both agents before awaiting either result', async () => {
    const started: string[] = [];
    let resolveHunter!: (value: AgentDecisionEnvelope) => void;
    let resolveBear!: (value: AgentDecisionEnvelope) => void;

    const pending = runIndependentAgentPair({
      hunter: () => {
        started.push('HUNTER');
        return new Promise<AgentDecisionEnvelope>(resolve => { resolveHunter = resolve; });
      },
      bear: () => {
        started.push('BEAR');
        return new Promise<AgentDecisionEnvelope>(resolve => { resolveBear = resolve; });
      }
    }, input, { timeoutMs: 100 });

    await vi.waitFor(() => expect(started).toEqual(['HUNTER', 'BEAR']));
    resolveBear(approved('BEAR'));
    resolveHunter(approved('HUNTER'));
    const result = await pending;

    expect(result.hunterDecision.approved).toBe(true);
    expect(result.bearDecision.approved).toBe(true);
    expect(result.runtime.execution).toBe('ISOLATED_PARALLEL');
    expect(result.runtime.agents.map(agent => agent.status)).toEqual(['OK', 'OK']);
  });

  it('isolates a rejected runner and never persists its raw error', async () => {
    const result = await runIndependentAgentPair({
      hunter: () => approved('HUNTER'),
      bear: () => { throw new Error('RAW_SECRET_OR_PROVIDER_PAYLOAD'); }
    }, input);

    expect(result.hunterDecision.status).toBe('OK');
    expect(result.bearDecision).toMatchObject({
      action: 'REJECT',
      approved: false,
      status: 'UNAVAILABLE',
      errorCode: 'AGENT_RUNNER_FAILED',
      correlationId: context.correlationId
    });
    expect(JSON.stringify(result)).not.toContain('RAW_SECRET_OR_PROVIDER_PAYLOAD');
  });

  it('converts a slow agent into a fail-closed timeout without cancelling its peer', async () => {
    const result = await runIndependentAgentPair({
      hunter: () => new Promise<AgentDecisionEnvelope>(() => {}),
      bear: () => approved('BEAR')
    }, input, { timeoutMs: 5 });

    expect(result.hunterDecision).toMatchObject({
      action: 'NO_TRADE',
      approved: false,
      status: 'TIMEOUT',
      errorCode: 'AGENT_TIMEOUT'
    });
    expect(result.bearDecision.status).toBe('OK');
    expect(result.runtime.timeoutMs).toBe(5);
  });

  it('uses separate deeply frozen snapshots so one agent cannot mutate peer input', async () => {
    const result = await runIndependentAgentPair({
      hunter: agentInput => {
        (agentInput.marketInput.tradeIntent as any).side = 'LONG';
        return approved('HUNTER');
      },
      bear: agentInput => {
        expect(agentInput.marketInput.tradeIntent?.side).toBe('SHORT');
        expect(Object.isFrozen(agentInput.context)).toBe(true);
        return approved('BEAR');
      }
    }, input);

    expect(result.hunterDecision.status).toBe('UNAVAILABLE');
    expect(result.bearDecision.status).toBe('OK');
    expect(marketInput.tradeIntent?.side).toBe('SHORT');
  });

  it('normalizes unsafe timeout values', () => {
    expect(normalizeAgentTimeoutMs(undefined)).toBe(2000);
    expect(normalizeAgentTimeoutMs(Number.NaN)).toBe(2000);
    expect(normalizeAgentTimeoutMs(0)).toBe(1);
    expect(normalizeAgentTimeoutMs(10.9)).toBe(10);
    expect(normalizeAgentTimeoutMs(100_000)).toBe(30_000);
  });
});
