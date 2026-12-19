import type { DecisionSource } from './tradeSchema.ts';
import type { SignalDecision } from './strategyEngine.ts';

export interface DecisionCorrelationContext {
  correlationId: string;
  proposedTradeId: string;
  signalId: string;
  entryIntentId?: string;
  strategyId: string;
  strategyVersion: string;
  stateRevision: number;
  emittedAt: number;
  timestamp?: number;
}

export type AgentRuntimeStatus = 'OK' | 'DEGRADED' | 'UNAVAILABLE' | 'TIMEOUT' | 'STALE';

export type CommitteeRejectionCode =
  | 'INVALID_AGENT_ENVELOPE'
  | 'AGENT_CONTEXT_MISMATCH'
  | 'AGENT_UNAVAILABLE'
  | 'AGENT_DECISION_STALE'
  | 'RISK_VETO'
  | 'HUNTER_NOT_APPROVED'
  | 'RISK_NOT_APPROVED';

export interface AgentDecisionEnvelope {
  decisionId: string;
  agentName: 'HUNTER' | 'BEAR' | 'COMMITTEE' | 'SYSTEM_FALLBACK';
  signalId?: string;
  tradeId?: string;
  proposedTradeId?: string;
  correlationId?: string;
  stateRevision?: number;
  strategyId: string;
  strategyVersion: string;
  action: 'APPROVE' | 'REJECT' | 'HOLD' | 'NO_TRADE';
  confidence: number;
  approved: boolean;
  decisionSource: DecisionSource;
  rationale: string;
  inputDataHash?: string;
  createdAt: number;
  emittedAt?: number;
  status?: AgentRuntimeStatus;
  validUntil?: number;
  errorCode?: string;
  rejectionReason?: CommitteeRejectionCode;
  agentDecisionIds?: string[];
}

/**
 * Creates AI Fallback Envelope when AI key is missing, rate-limited, or fails.
 */
export function createAiFallbackDecision(
  signal: Partial<SignalDecision>,
  contextType: 'NEW_ENTRY' | 'ACTIVE_POSITION'
): AgentDecisionEnvelope {
  const decisionId = `dec_fallback_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const hasKey = Boolean(process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY);

  const rationale = hasKey
    ? 'AI сервис временно недоступен (таймаут/ошибка). Применен защитный режим (Fallback).'
    : 'Ключ AI (GEMINI_API_KEY) не настроен. Сигналы и позиции обрабатываются через детерминированный движок рисков (Fallback).';

  if (contextType === 'NEW_ENTRY') {
    return {
      decisionId,
      agentName: 'SYSTEM_FALLBACK',
      signalId: signal.signalId,
      strategyId: signal.strategyId || 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: signal.strategyVersion || '2.1.0',
      action: 'NO_TRADE',
      confidence: 0,
      approved: false,
      decisionSource: 'FALLBACK',
      rationale,
      createdAt: Date.now()
    };
  } else {
    return {
      decisionId,
      agentName: 'SYSTEM_FALLBACK',
      signalId: signal.signalId,
      strategyId: signal.strategyId || 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: signal.strategyVersion || '2.1.0',
      action: 'HOLD',
      confidence: 50,
      approved: true, // Allow position to be managed by deterministic ExitPolicy
      decisionSource: 'FALLBACK',
      rationale: `${rationale} Передача управления в ExitPolicy.`,
      createdAt: Date.now()
    };
  }
}

export interface CommitteeCorrelationExpectation {
  signalId?: string;
  proposedTradeId?: string;
  correlationId?: string;
}

/**
 * Adds lineage that is already owned by the coordinator without rewriting a
 * conflicting agent result. Conflicts are rejected by the committee.
 */
export function bindAgentDecisionToCorrelationContext(
  decision: AgentDecisionEnvelope,
  context: DecisionCorrelationContext
): AgentDecisionEnvelope {
  return {
    ...decision,
    signalId: decision.signalId ?? context.signalId,
    proposedTradeId: decision.proposedTradeId ?? context.proposedTradeId,
    correlationId: decision.correlationId ?? context.correlationId,
    stateRevision: decision.stateRevision ?? context.stateRevision,
    emittedAt: decision.emittedAt ?? context.emittedAt
  };
}

function buildCommitteeEnvelope(
  hunterDecision: AgentDecisionEnvelope,
  bearDecision: AgentDecisionEnvelope,
  fields: Pick<AgentDecisionEnvelope, 'action' | 'approved' | 'confidence' | 'rationale'> & {
    rejectionReason?: CommitteeRejectionCode;
  }
): AgentDecisionEnvelope {
  const now = Date.now();
  return {
    decisionId: `comm_${now}_${Math.random().toString(36).substring(2, 7)}`,
    agentName: 'COMMITTEE',
    signalId: hunterDecision?.signalId ?? bearDecision?.signalId,
    proposedTradeId: hunterDecision?.proposedTradeId ?? bearDecision?.proposedTradeId,
    correlationId: hunterDecision?.correlationId ?? bearDecision?.correlationId,
    stateRevision: hunterDecision?.stateRevision ?? bearDecision?.stateRevision,
    strategyId: hunterDecision?.strategyId || bearDecision?.strategyId || 'UNKNOWN',
    strategyVersion: hunterDecision?.strategyVersion || bearDecision?.strategyVersion || 'UNKNOWN',
    action: fields.action,
    confidence: fields.confidence,
    approved: fields.approved,
    decisionSource: 'COMMITTEE',
    rationale: fields.rationale,
    rejectionReason: fields.rejectionReason,
    agentDecisionIds: [hunterDecision?.decisionId, bearDecision?.decisionId]
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
    createdAt: now,
    emittedAt: now
  };
}

function rejectCommittee(
  hunterDecision: AgentDecisionEnvelope,
  bearDecision: AgentDecisionEnvelope,
  rejectionReason: CommitteeRejectionCode,
  rationale: string,
  confidence: number = 0
): AgentDecisionEnvelope {
  return buildCommitteeEnvelope(hunterDecision, bearDecision, {
    action: 'REJECT',
    approved: false,
    confidence,
    rationale,
    rejectionReason
  });
}

function validateBasicEnvelope(
  decision: AgentDecisionEnvelope,
  expectedAgent: 'HUNTER' | 'BEAR',
  now: number
): { code: CommitteeRejectionCode; reason: string } | null {
  if (!decision || typeof decision !== 'object') {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: решение отсутствует` };
  }
  if (decision.agentName !== expectedAgent || typeof decision.decisionId !== 'string' || !decision.decisionId.trim()) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: нарушены agentName или decisionId` };
  }
  if (typeof decision.strategyId !== 'string' || !decision.strategyId.trim() ||
      typeof decision.strategyVersion !== 'string' || !decision.strategyVersion.trim()) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: отсутствует версия стратегии` };
  }
  if (!['APPROVE', 'REJECT', 'HOLD', 'NO_TRADE'].includes(decision.action) ||
      typeof decision.approved !== 'boolean' ||
      !Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 100) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: некорректные action, approved или confidence` };
  }
  if (!Number.isFinite(decision.createdAt) || decision.createdAt <= 0 || decision.createdAt > now + 5000) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: некорректный createdAt` };
  }
  if ((decision.action === 'APPROVE') !== decision.approved && decision.action !== 'HOLD') {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: action и approved противоречат друг другу` };
  }
  if (decision.validUntil !== undefined && !Number.isFinite(decision.validUntil)) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: `${expectedAgent}: некорректный validUntil` };
  }
  if ((decision.validUntil !== undefined && decision.validUntil <= now) || decision.status === 'STALE') {
    return { code: 'AGENT_DECISION_STALE', reason: `${expectedAgent}: решение устарело` };
  }
  if (decision.status === 'UNAVAILABLE' || decision.status === 'TIMEOUT') {
    return { code: 'AGENT_UNAVAILABLE', reason: `${expectedAgent}: агент недоступен (${decision.status})` };
  }
  return null;
}

function validateMatchingField(
  hunterDecision: AgentDecisionEnvelope,
  bearDecision: AgentDecisionEnvelope,
  field: 'signalId' | 'proposedTradeId' | 'correlationId' | 'stateRevision' | 'strategyId' | 'strategyVersion'
): { code: CommitteeRejectionCode; reason: string } | null {
  const hunterValue = hunterDecision[field];
  const bearValue = bearDecision[field];
  if (hunterValue === undefined && bearValue === undefined) return null;
  if (hunterValue === undefined || bearValue === undefined || hunterValue !== bearValue) {
    return {
      code: 'AGENT_CONTEXT_MISMATCH',
      reason: `Конфликт контекста агентов: ${field}=${String(hunterValue)} / ${String(bearValue)}`
    };
  }
  if (field === 'stateRevision' && (!Number.isSafeInteger(hunterValue) || Number(hunterValue) < 0)) {
    return { code: 'INVALID_AGENT_ENVELOPE', reason: 'Некорректная stateRevision решений агентов' };
  }
  return null;
}

/**
 * Single fail-closed arbiter for Hunter and deterministic/AI risk decisions.
 * Risk veto, stale data and cross-signal lineage conflicts cannot be bypassed
 * by disabling the optional consensus check.
 */
export function evaluateCommitteeConsensus(
  hunterDecision: AgentDecisionEnvelope,
  bearDecision: AgentDecisionEnvelope,
  isConsensusCheckEnabled: boolean = true,
  expectedContext?: CommitteeCorrelationExpectation
): AgentDecisionEnvelope {
  const now = Date.now();
  const hunterError = validateBasicEnvelope(hunterDecision, 'HUNTER', now);
  if (hunterError) return rejectCommittee(hunterDecision, bearDecision, hunterError.code, hunterError.reason);
  const bearError = validateBasicEnvelope(bearDecision, 'BEAR', now);
  if (bearError) return rejectCommittee(hunterDecision, bearDecision, bearError.code, bearError.reason);

  if (hunterDecision.decisionId === bearDecision.decisionId) {
    return rejectCommittee(hunterDecision, bearDecision, 'INVALID_AGENT_ENVELOPE', 'decisionId агентов должен быть уникальным');
  }

  const fields = ['signalId', 'proposedTradeId', 'correlationId', 'stateRevision', 'strategyId', 'strategyVersion'] as const;
  for (const field of fields) {
    const mismatch = validateMatchingField(hunterDecision, bearDecision, field);
    if (mismatch) return rejectCommittee(hunterDecision, bearDecision, mismatch.code, mismatch.reason);
  }

  if (expectedContext) {
    for (const field of ['signalId', 'proposedTradeId', 'correlationId'] as const) {
      const expected = expectedContext[field];
      if (expected !== undefined &&
          (hunterDecision[field] !== expected || bearDecision[field] !== expected)) {
        return rejectCommittee(
          hunterDecision,
          bearDecision,
          'AGENT_CONTEXT_MISMATCH',
          `Решения агентов не принадлежат текущему контексту: ${field}`
        );
      }
    }
  }

  // Hard risk veto is unconditional, including committee shadow mode.
  if (bearDecision.action === 'REJECT' && !bearDecision.approved) {
    return rejectCommittee(
      hunterDecision,
      bearDecision,
      'RISK_VETO',
      `Комитет отклонил сигнал: Риск-менеджер (Медведь) наложил вето (${bearDecision.rationale})`,
      Math.min(hunterDecision.confidence, bearDecision.confidence)
    );
  }

  if (!hunterDecision.approved || hunterDecision.action !== 'APPROVE') {
    return rejectCommittee(
      hunterDecision,
      bearDecision,
      'HUNTER_NOT_APPROVED',
      `Охотник не одобрил вход: ${hunterDecision.rationale}`,
      hunterDecision.confidence
    );
  }

  if (!isConsensusCheckEnabled) {
    return buildCommitteeEnvelope(hunterDecision, bearDecision, {
      action: 'APPROVE',
      approved: true,
      confidence: hunterDecision.confidence,
      rationale: `[Теневой режим Комитета] Риск-вето отсутствует; принято решение Охотника: ${hunterDecision.rationale}`
    });
  }

  if (!bearDecision.approved || bearDecision.action !== 'APPROVE') {
    return rejectCommittee(
      hunterDecision,
      bearDecision,
      'RISK_NOT_APPROVED',
      `Риск-менеджер не подтвердил вход: ${bearDecision.rationale}`,
      Math.min(hunterDecision.confidence, bearDecision.confidence)
    );
  }

  const avgConfidence = Math.round((hunterDecision.confidence + bearDecision.confidence) / 2);
  return buildCommitteeEnvelope(hunterDecision, bearDecision, {
    action: 'APPROVE',
    approved: true,
    confidence: avgConfidence,
    rationale: `Консенсус Комитета достигнут (HUNTER + BEAR). Уверенность: ${avgConfidence}%`
  });
}
