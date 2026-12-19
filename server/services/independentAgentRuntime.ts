import { randomUUID } from 'node:crypto';
import type {
  AgentDecisionEnvelope,
  AgentRuntimeStatus,
  DecisionCorrelationContext
} from './agentEngine.ts';
import type { SignalDecision, StrategyMarketInput } from './strategyEngine.ts';

export const DEFAULT_AGENT_TIMEOUT_MS = 2000;
export const MAX_AGENT_TIMEOUT_MS = 30_000;

export interface IndependentAgentInput {
  context: Readonly<DecisionCorrelationContext>;
  marketInput: Readonly<StrategyMarketInput>;
  signalDecision: Readonly<SignalDecision>;
}

export type IndependentAgentRunner = (
  input: IndependentAgentInput
) => Promise<AgentDecisionEnvelope> | AgentDecisionEnvelope;

export interface IndependentAgentRunners {
  hunter: IndependentAgentRunner;
  bear: IndependentAgentRunner;
}

export interface AgentExecutionDiagnostic {
  agentName: 'HUNTER' | 'BEAR';
  status: AgentRuntimeStatus;
  durationMs: number;
  errorCode?: string;
}

export interface IndependentAgentRuntimeReport {
  execution: 'ISOLATED_PARALLEL';
  timeoutMs: number;
  startedAt: number;
  completedAt: number;
  agents: AgentExecutionDiagnostic[];
}

export interface IndependentAgentPairResult {
  hunterDecision: AgentDecisionEnvelope;
  bearDecision: AgentDecisionEnvelope;
  runtime: IndependentAgentRuntimeReport;
}

export interface IndependentAgentRuntimeOptions {
  timeoutMs?: number;
  now?: () => number;
}

interface AgentRunResult {
  decision: AgentDecisionEnvelope;
  diagnostic: AgentExecutionDiagnostic;
}

class AgentTimeout extends Error {}

export function normalizeAgentTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_AGENT_TIMEOUT_MS;
  if (!Number.isFinite(value)) return DEFAULT_AGENT_TIMEOUT_MS;
  return Math.min(MAX_AGENT_TIMEOUT_MS, Math.max(1, Math.floor(Number(value))));
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== 'object') return value;
  const objectValue = value as object;
  if (seen.has(objectValue)) return value;
  seen.add(objectValue);
  for (const key of Reflect.ownKeys(objectValue)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function createIsolatedInput(input: IndependentAgentInput): IndependentAgentInput {
  // structuredClone prevents one agent from mutating nested data observed by the other.
  return deepFreeze(structuredClone({
    context: input.context,
    marketInput: input.marketInput,
    signalDecision: input.signalDecision
  }));
}

function createFailureDecision(
  agentName: 'HUNTER' | 'BEAR',
  context: DecisionCorrelationContext,
  status: 'UNAVAILABLE' | 'TIMEOUT',
  errorCode: 'AGENT_RUNNER_FAILED' | 'AGENT_TIMEOUT',
  createdAt: number
): AgentDecisionEnvelope {
  const isHunter = agentName === 'HUNTER';
  return {
    decisionId: `dec_${agentName.toLowerCase()}_${status.toLowerCase()}_${randomUUID()}`,
    agentName,
    signalId: context.signalId,
    proposedTradeId: context.proposedTradeId,
    correlationId: context.correlationId,
    stateRevision: context.stateRevision,
    strategyId: context.strategyId,
    strategyVersion: context.strategyVersion,
    action: isHunter ? 'NO_TRADE' : 'REJECT',
    confidence: 0,
    approved: false,
    decisionSource: 'FALLBACK',
    rationale: isHunter
      ? `${status}: независимый агент не вернул решение; вход запрещён`
      : `${status}: независимый риск-агент не подтвердил вход; применено защитное вето`,
    createdAt,
    emittedAt: createdAt,
    status,
    errorCode
  };
}

async function runAgent(
  agentName: 'HUNTER' | 'BEAR',
  runner: IndependentAgentRunner,
  input: IndependentAgentInput,
  timeoutMs: number,
  now: () => number
): Promise<AgentRunResult> {
  const startedAt = now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AgentTimeout()), timeoutMs);
    timer.unref?.();
  });

  try {
    const decision = await Promise.race([
      Promise.resolve().then(() => runner(createIsolatedInput(input))),
      timeout
    ]);
    const durationMs = Math.max(0, now() - startedAt);
    if (!decision || typeof decision !== 'object') {
      return {
        decision: createFailureDecision(agentName, input.context, 'UNAVAILABLE', 'AGENT_RUNNER_FAILED', now()),
        diagnostic: {
          agentName,
          status: 'UNAVAILABLE',
          durationMs,
          errorCode: 'AGENT_RUNNER_FAILED'
        }
      };
    }
    return {
      decision,
      diagnostic: {
        agentName,
        status: decision.status || 'OK',
        durationMs,
        ...(decision.errorCode ? { errorCode: decision.errorCode } : {})
      }
    };
  } catch (error) {
    const timedOut = error instanceof AgentTimeout;
    const status = timedOut ? 'TIMEOUT' : 'UNAVAILABLE';
    const errorCode = timedOut ? 'AGENT_TIMEOUT' : 'AGENT_RUNNER_FAILED';
    return {
      decision: createFailureDecision(agentName, input.context, status, errorCode, now()),
      diagnostic: {
        agentName,
        status,
        durationMs: Math.max(0, now() - startedAt),
        errorCode
      }
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Executes analytical agents without sharing execution capabilities or mutable
 * snapshots. Both runners are started before either result is awaited. Raw
 * errors never enter durable decisions; failures become fail-closed envelopes.
 */
export async function runIndependentAgentPair(
  runners: IndependentAgentRunners,
  input: IndependentAgentInput,
  options: IndependentAgentRuntimeOptions = {}
): Promise<IndependentAgentPairResult> {
  const now = options.now || Date.now;
  const timeoutMs = normalizeAgentTimeoutMs(options.timeoutMs);
  const startedAt = now();

  const hunterPromise = runAgent('HUNTER', runners.hunter, input, timeoutMs, now);
  const bearPromise = runAgent('BEAR', runners.bear, input, timeoutMs, now);
  const [hunter, bear] = await Promise.all([hunterPromise, bearPromise]);

  return {
    hunterDecision: hunter.decision,
    bearDecision: bear.decision,
    runtime: {
      execution: 'ISOLATED_PARALLEL',
      timeoutMs,
      startedAt,
      completedAt: now(),
      agents: [hunter.diagnostic, bear.diagnostic]
    }
  };
}
