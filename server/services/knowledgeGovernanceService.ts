import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AtomicStateStore, resolveRuntimePaths } from '../atomicDbSaver.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import type { CanonicalAgentId } from './agentRegistry.ts';
import type { KnowledgeRule } from './knowledgeService.ts';
import { isValidAgentRuleExecutionContract } from './agentRuleExecutionContract.ts';

export const KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION = 1 as const;
export const KNOWLEDGE_GOVERNANCE_MIN_SAMPLES = 30;
export const KNOWLEDGE_GOVERNANCE_REQUIRED_COVERAGE_PCT = 100;

export const KNOWLEDGE_PROPOSAL_ACTIONS = [
  'KEEP',
  'RETEST',
  'PROPOSE_ARCHIVE',
  'PROPOSE_UNARCHIVE',
  'PROPOSE_SUPERSEDE',
  'INSUFFICIENT_DATA'
] as const;

export type KnowledgeProposalAction = typeof KNOWLEDGE_PROPOSAL_ACTIONS[number];
export type KnowledgeProposalSource = 'ARCHIVIST' | 'RETROSPECTIVE' | 'QUANT_FALLBACK' | 'MANUAL';
export type KnowledgeProposalStatus = 'PENDING_MANUAL_REVIEW' | 'APPLIED' | 'REJECTED' | 'ROLLED_BACK';

export interface GovernanceEvidence {
  sampleSize: number;
  coveragePct: number;
  expectancyCI95: { low: number; high: number } | null;
  evidenceClass: 'STRICT_FORWARD_OOS' | 'OBSERVATIONAL_FORWARD_OOS' | 'DETERMINISTIC_AUDIT';
  causalClaim: 'NOT_ESTABLISHED' | 'SUPPORTED_BY_PAIRED_ABLATION';
}

export interface KnowledgeGovernanceProposal {
  id: string;
  dedupKey: string;
  action: KnowledgeProposalAction;
  originalAction?: Exclude<KnowledgeProposalAction, 'INSUFFICIENT_DATA'>;
  source: KnowledgeProposalSource;
  targetRuleId?: string;
  candidateRule?: KnowledgeRule;
  reason: string;
  marketRegime?: string;
  cycleKey: string;
  evidence?: GovernanceEvidence;
  status: KnowledgeProposalStatus;
  activation: 'MANUAL_ONLY';
  createdAt: number;
  updatedAt: number;
  reviewedAt?: number;
  reviewedBy?: string;
  reviewReason?: string;
  appliedAt?: number;
  rolledBackAt?: number;
  beforeRules?: KnowledgeRule[];
}

export interface KnowledgeActivationRecord {
  id: string;
  agentId: CanonicalAgentId;
  ruleId: string;
  ruleFamilyId: string;
  ruleVersion: number;
  status: 'APPLIED' | 'ROLLED_BACK';
  activatedAt: number;
  activatedBy: string;
  rolledBackAt?: number;
  rolledBackBy?: string;
  beforeRules: KnowledgeRule[];
  activatedRule: KnowledgeRule;
}

export interface KnowledgeGovernanceAuditEvent {
  id: string;
  timestamp: number;
  event: 'PROPOSED' | 'APPLIED' | 'REJECTED' | 'ACTIVATED' | 'ROLLED_BACK' | 'DEDUPLICATED';
  actor: string;
  proposalId?: string;
  activationId?: string;
  targetRuleId?: string;
  details: string;
}

export interface KnowledgeGovernanceState {
  schemaVersion: typeof KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION;
  proposals: KnowledgeGovernanceProposal[];
  activations: KnowledgeActivationRecord[];
  audit: KnowledgeGovernanceAuditEvent[];
  updatedAt?: number;
  stateRevision?: number;
}

export interface GovernanceStoreOptions {
  filePath?: string;
  nowTs?: number;
}

export interface SubmitKnowledgeProposalInput {
  action: KnowledgeProposalAction;
  source: KnowledgeProposalSource;
  targetRuleId?: string;
  candidateRule?: KnowledgeRule;
  reason: string;
  marketRegime?: string;
  cycleKey: string;
  evidence?: GovernanceEvidence;
}

const PROTECTED_DEFAULT_RULE_IDS = new Set([
  'def_3', 'def_4', 'def_5', 'def_6', 'def_8', 'def_9_m', 'def_10_m', 'def_11_m',
  'long_def_1'
]);

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nowFrom(options: GovernanceStoreOptions): number {
  return options.nowTs ?? Date.now();
}

function hash(value: any): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function cleanText(value: unknown, fallback: string, maxLength = 2000): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : fallback;
}

export function createEmptyKnowledgeGovernanceState(): KnowledgeGovernanceState {
  return {
    schemaVersion: KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION,
    proposals: [],
    activations: [],
    audit: []
  };
}

function normalizeState(value: any): KnowledgeGovernanceState {
  if (!value || value.schemaVersion !== KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION) {
    return createEmptyKnowledgeGovernanceState();
  }
  return {
    schemaVersion: KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION,
    proposals: Array.isArray(value.proposals) ? clone(value.proposals) : [],
    activations: Array.isArray(value.activations) ? clone(value.activations) : [],
    audit: Array.isArray(value.audit) ? clone(value.audit) : [],
    ...(finite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
    ...(finite(value.stateRevision) ? { stateRevision: value.stateRevision } : {})
  };
}

export function getKnowledgeGovernancePath(): string {
  if (process.env.KNOWLEDGE_GOVERNANCE_PATH) return path.resolve(process.env.KNOWLEDGE_GOVERNANCE_PATH);
  if (process.env.VITEST !== undefined || process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), 'ai-trading-test', 'knowledge-governance.json');
  }
  const paths = resolveRuntimePaths();
  return path.join(path.dirname(paths.dbPath), 'data', 'knowledge-governance.json');
}

function governanceStore(filePath: string): AtomicStateStore {
  return new AtomicStateStore(filePath, {
    allowSharedBackups: process.env.NODE_ENV !== 'test' && process.env.VITEST === undefined
      && process.env.TEST_MODE !== '1' && process.env.OFFLINE_MODE !== '1'
  });
}

export function readKnowledgeGovernanceState(filePath = getKnowledgeGovernancePath()): KnowledgeGovernanceState {
  try {
    if (!fs.existsSync(filePath)) return createEmptyKnowledgeGovernanceState();
    return normalizeState(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return createEmptyKnowledgeGovernanceState();
  }
}

async function writeKnowledgeGovernanceState(
  state: KnowledgeGovernanceState,
  filePath: string
): Promise<void> {
  const bounded = {
    ...state,
    proposals: state.proposals.slice(-1000),
    activations: state.activations.slice(-300),
    audit: state.audit.slice(-2000)
  };
  await governanceStore(filePath).saveState(bounded);
}

export function isProtectedKnowledgeRule(rule: KnowledgeRule | null | undefined): boolean {
  if (!rule) return false;
  if (rule.isHardRiskInvariant === true || rule.protected === true
    || rule.riskClass === 'HARD_INVARIANT' || PROTECTED_DEFAULT_RULE_IDS.has(rule.id)) return true;
  const category = String(rule.category || '').toLowerCase();
  const text = `${rule.title || ''} ${rule.description || ''} ${rule.text || ''}`.toLowerCase();
  const hardRiskText = /(hard[\s-]*stop|stop[\s-]*loss|ликвидац|максимальн[a-zа-яё]*\s+просадк|риск\s+на\s+сделк|не\s+превыш[a-zа-яё]*\s+3-5%)/i.test(text);
  const dcaText = /(\bdca\b|усреднен|лесенк|добор\s+сетк)/i.test(text);
  return category === 'risk' || hardRiskText || (dcaText && /(риск|депозит|марж|лимит|максим)/i.test(text));
}

export function hasSufficientGovernanceEvidence(evidence: GovernanceEvidence | undefined): boolean {
  if (!evidence || !Number.isInteger(evidence.sampleSize) || evidence.sampleSize < KNOWLEDGE_GOVERNANCE_MIN_SAMPLES) return false;
  if (evidence.coveragePct !== KNOWLEDGE_GOVERNANCE_REQUIRED_COVERAGE_PCT) return false;
  const interval = evidence.expectancyCI95;
  if (!interval || !finite(interval.low) || !finite(interval.high) || interval.low > interval.high) return false;
  return interval.low > 0 || interval.high < 0;
}

export function isDangerousLearnedRule(rule: KnowledgeRule): boolean {
  const text = `${rule.title || ''} ${rule.description || ''} ${rule.text || ''}`.toLowerCase();
  return /(отключ[a-zа-яё]*\s+(stop|sl|риск|защит)|без\s+стоп|remove\s+(stop|sl)|disable\s+(risk|stop)|игнорир[a-zа-яё]*\s+hard[\s-]*stop)/i.test(text);
}

function requiresTarget(action: KnowledgeProposalAction): boolean {
  return ['RETEST', 'PROPOSE_ARCHIVE', 'PROPOSE_UNARCHIVE', 'PROPOSE_SUPERSEDE'].includes(action);
}

function requiresEvidence(action: KnowledgeProposalAction): boolean {
  return ['RETEST', 'PROPOSE_ARCHIVE', 'PROPOSE_UNARCHIVE', 'PROPOSE_SUPERSEDE'].includes(action);
}

export function createKnowledgeGovernanceProposal(
  input: SubmitKnowledgeProposalInput,
  knowledgeBase: KnowledgeRule[],
  nowTs = Date.now()
): KnowledgeGovernanceProposal {
  if (!KNOWLEDGE_PROPOSAL_ACTIONS.includes(input.action)) throw new Error('INVALID_GOVERNANCE_ACTION');
  if (!input.cycleKey?.trim()) throw new Error('GOVERNANCE_CYCLE_KEY_REQUIRED');
  const target = input.targetRuleId
    ? (Array.isArray(knowledgeBase) ? knowledgeBase : []).find(rule => rule.id === input.targetRuleId)
    : undefined;
  if (requiresTarget(input.action) && !target) throw new Error('GOVERNANCE_TARGET_RULE_NOT_FOUND');
  if (target && isProtectedKnowledgeRule(target)
    && ['RETEST', 'PROPOSE_ARCHIVE', 'PROPOSE_SUPERSEDE'].includes(input.action)) {
    throw new Error('HARD_RISK_OR_DCA_INVARIANT_IS_NOT_LEARNABLE');
  }
  if (input.candidateRule && isDangerousLearnedRule(input.candidateRule)) {
    throw new Error('DANGEROUS_LEARNED_RULE_REJECTED');
  }

  let action = input.action;
  let originalAction: KnowledgeGovernanceProposal['originalAction'];
  let reason = cleanText(input.reason, 'Недостаточно данных для изменения правила');
  if (input.source !== 'MANUAL' && requiresEvidence(action) && !hasSufficientGovernanceEvidence(input.evidence)) {
    originalAction = action as KnowledgeGovernanceProposal['originalAction'];
    action = 'INSUFFICIENT_DATA';
    reason = `${reason} | INSUFFICIENT_DATA: требуются N>=30, coverage=100% и CI95, не пересекающий ноль.`.slice(0, 2000);
  }
  const dedupKey = hash({
    source: input.source,
    originalAction: originalAction || action,
    action,
    targetRuleId: input.targetRuleId,
    candidateId: input.candidateRule?.id,
    cycleKey: input.cycleKey.trim()
  });
  return {
    id: `kgp_${crypto.randomUUID()}`,
    dedupKey,
    action,
    ...(originalAction ? { originalAction } : {}),
    source: input.source,
    ...(input.targetRuleId ? { targetRuleId: input.targetRuleId } : {}),
    ...(input.candidateRule ? { candidateRule: clone(input.candidateRule) } : {}),
    reason,
    ...(input.marketRegime ? { marketRegime: String(input.marketRegime).slice(0, 60) } : {}),
    cycleKey: input.cycleKey.trim().slice(0, 160),
    ...(input.evidence ? { evidence: clone(input.evidence) } : {}),
    status: 'PENDING_MANUAL_REVIEW',
    activation: 'MANUAL_ONLY',
    createdAt: nowTs,
    updatedAt: nowTs
  };
}

function auditEvent(
  event: KnowledgeGovernanceAuditEvent['event'],
  actor: string,
  details: string,
  nowTs: number,
  extra: Partial<KnowledgeGovernanceAuditEvent> = {}
): KnowledgeGovernanceAuditEvent {
  return { id: `kga_${crypto.randomUUID()}`, timestamp: nowTs, event, actor, details, ...extra };
}

export async function submitKnowledgeGovernanceProposal(
  input: SubmitKnowledgeProposalInput,
  knowledgeBase: KnowledgeRule[],
  options: GovernanceStoreOptions = {}
): Promise<{ proposal: KnowledgeGovernanceProposal; deduplicated: boolean }> {
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const proposal = createKnowledgeGovernanceProposal(input, knowledgeBase, nowFrom(options));
  const existing = state.proposals.find(item => item.dedupKey === proposal.dedupKey && item.status === 'PENDING_MANUAL_REVIEW');
  if (existing) {
    state.audit.push(auditEvent('DEDUPLICATED', input.source, 'Аналогичное предложение уже ожидает ручной проверки', nowFrom(options), {
      proposalId: existing.id,
      targetRuleId: existing.targetRuleId
    }));
    await writeKnowledgeGovernanceState(state, filePath);
    return { proposal: existing, deduplicated: true };
  }
  state.proposals.push(proposal);
  state.audit.push(auditEvent('PROPOSED', input.source, proposal.reason, proposal.createdAt, {
    proposalId: proposal.id,
    targetRuleId: proposal.targetRuleId
  }));
  await writeKnowledgeGovernanceState(state, filePath);
  return { proposal, deduplicated: false };
}

function findPendingProposal(state: KnowledgeGovernanceState, proposalId: string): KnowledgeGovernanceProposal {
  const proposal = state.proposals.find(item => item.id === proposalId);
  if (!proposal) throw new Error('GOVERNANCE_PROPOSAL_NOT_FOUND');
  if (proposal.status !== 'PENDING_MANUAL_REVIEW') throw new Error('GOVERNANCE_PROPOSAL_ALREADY_REVIEWED');
  return proposal;
}

export async function rejectKnowledgeGovernanceProposal(
  proposalId: string,
  input: { confirmed: boolean; actor: string; reason: string },
  options: GovernanceStoreOptions = {}
): Promise<KnowledgeGovernanceProposal> {
  if (input.confirmed !== true || !input.actor?.trim()) throw new Error('EXPLICIT_MANUAL_CONFIRMATION_REQUIRED');
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const proposal = findPendingProposal(state, proposalId);
  const nowTs = nowFrom(options);
  proposal.status = 'REJECTED';
  proposal.reviewedAt = nowTs;
  proposal.reviewedBy = input.actor.trim().slice(0, 100);
  proposal.reviewReason = cleanText(input.reason, 'Отклонено пользователем');
  proposal.updatedAt = nowTs;
  state.audit.push(auditEvent('REJECTED', input.actor, proposal.reviewReason || 'Отклонено', nowTs, {
    proposalId,
    targetRuleId: proposal.targetRuleId
  }));
  await writeKnowledgeGovernanceState(state, filePath);
  return clone(proposal);
}

function impactedRules(knowledgeBase: KnowledgeRule[], ids: string[]): KnowledgeRule[] {
  const wanted = new Set(ids.filter(Boolean));
  return clone(knowledgeBase.filter(rule => wanted.has(rule.id)));
}

export function applyProposalToKnowledgeBase(
  proposal: KnowledgeGovernanceProposal,
  knowledgeBase: KnowledgeRule[],
  nowTs: number
): { knowledgeBase: KnowledgeRule[]; beforeRules: KnowledgeRule[] } {
  const kb = clone(Array.isArray(knowledgeBase) ? knowledgeBase : []);
  const targetId = proposal.targetRuleId;
  const beforeRules = targetId ? impactedRules(kb, [targetId]) : [];
  if (proposal.action === 'INSUFFICIENT_DATA') {
    throw new Error('INSUFFICIENT_DATA_PROPOSAL_CANNOT_BE_APPLIED');
  }
  if (proposal.action === 'KEEP') {
    return { knowledgeBase: kb, beforeRules };
  }
  if (!targetId) throw new Error('GOVERNANCE_TARGET_RULE_NOT_FOUND');
  const index = kb.findIndex(rule => rule.id === targetId);
  if (index < 0) throw new Error('GOVERNANCE_TARGET_RULE_NOT_FOUND');
  const target = kb[index];
  if (isProtectedKnowledgeRule(target) && ['RETEST', 'PROPOSE_ARCHIVE', 'PROPOSE_SUPERSEDE'].includes(proposal.action)) {
    throw new Error('HARD_RISK_OR_DCA_INVARIANT_IS_NOT_LEARNABLE');
  }
  if (proposal.action === 'PROPOSE_ARCHIVE') {
    if (!isKnowledgeRuleActive(target)) throw new Error('ONLY_ACTIVE_RULE_CAN_BE_ARCHIVED');
    kb[index] = {
      ...target,
      isArchived: true,
      lifecycleStatus: 'ARCHIVED',
      archivedAt: new Date(nowTs).toISOString(),
      archiveReason: proposal.reason,
      marketRegimeAtArchive: proposal.marketRegime,
      affectsTradingDecisions: false,
      updatedAt: nowTs
    };
  } else if (proposal.action === 'PROPOSE_UNARCHIVE' || proposal.action === 'RETEST') {
    kb[index] = {
      ...target,
      isArchived: false,
      lifecycleStatus: 'SHADOW',
      status: 'SHADOW',
      validationStatus: 'RETEST_REQUIRED',
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false,
      updatedAt: nowTs
    };
    delete kb[index].archivedAt;
    delete kb[index].archiveReason;
    delete kb[index].marketRegimeAtArchive;
  } else if (proposal.action === 'PROPOSE_SUPERSEDE') {
    if (!proposal.candidateRule?.id) throw new Error('SUPERSEDE_CANDIDATE_REQUIRED');
    if (isDangerousLearnedRule(proposal.candidateRule)) throw new Error('DANGEROUS_LEARNED_RULE_REJECTED');
    kb[index] = { ...target, lifecycleStatus: 'SUPERSEDED', status: 'SUPERSEDED', affectsTradingDecisions: false, updatedAt: nowTs };
    const candidate: KnowledgeRule = {
      ...clone(proposal.candidateRule),
      isArchived: false,
      lifecycleStatus: 'SHADOW',
      status: 'SHADOW',
      activation: 'MANUAL_ONLY',
      affectsTradingDecisions: false,
      supersedesRuleId: targetId,
      parentRuleId: targetId,
      updatedAt: nowTs
    };
    const candidateIndex = kb.findIndex(rule => rule.id === candidate.id);
    if (candidateIndex >= 0) kb[candidateIndex] = candidate;
    else kb.push(candidate);
  } else {
    throw new Error('INVALID_GOVERNANCE_ACTION');
  }
  return { knowledgeBase: kb, beforeRules };
}

export async function applyKnowledgeGovernanceProposal(
  proposalId: string,
  knowledgeBase: KnowledgeRule[],
  input: {
    confirmed: boolean;
    actor: string;
    persistKnowledgeBase: (rules: KnowledgeRule[]) => Promise<void>;
  },
  options: GovernanceStoreOptions = {}
): Promise<{ proposal: KnowledgeGovernanceProposal; knowledgeBase: KnowledgeRule[] }> {
  if (input.confirmed !== true || !input.actor?.trim()) throw new Error('EXPLICIT_MANUAL_CONFIRMATION_REQUIRED');
  if (typeof input.persistKnowledgeBase !== 'function') throw new Error('KNOWLEDGE_PERSISTENCE_CALLBACK_REQUIRED');
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const proposal = findPendingProposal(state, proposalId);
  const nowTs = nowFrom(options);
  const applied = applyProposalToKnowledgeBase(proposal, knowledgeBase, nowTs);
  const originalKnowledgeBase = clone(knowledgeBase);
  try {
    await input.persistKnowledgeBase(applied.knowledgeBase);
    proposal.status = 'APPLIED';
    proposal.reviewedAt = nowTs;
    proposal.reviewedBy = input.actor.trim().slice(0, 100);
    proposal.appliedAt = nowTs;
    proposal.updatedAt = nowTs;
    proposal.beforeRules = applied.beforeRules;
    state.audit.push(auditEvent('APPLIED', input.actor, proposal.reason, nowTs, {
      proposalId,
      targetRuleId: proposal.targetRuleId
    }));
    await writeKnowledgeGovernanceState(state, filePath);
  } catch (error) {
    try { await input.persistKnowledgeBase(originalKnowledgeBase); } catch {}
    throw error;
  }
  return { proposal: clone(proposal), knowledgeBase: applied.knowledgeBase };
}

export async function rollbackKnowledgeGovernanceProposal(
  proposalId: string,
  knowledgeBase: KnowledgeRule[],
  input: {
    confirmed: boolean;
    actor: string;
    persistKnowledgeBase: (rules: KnowledgeRule[]) => Promise<void>;
  },
  options: GovernanceStoreOptions = {}
): Promise<{ proposal: KnowledgeGovernanceProposal; knowledgeBase: KnowledgeRule[] }> {
  if (input.confirmed !== true || !input.actor?.trim()) throw new Error('EXPLICIT_MANUAL_CONFIRMATION_REQUIRED');
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const proposal = state.proposals.find(item => item.id === proposalId);
  if (!proposal || proposal.status !== 'APPLIED') throw new Error('ONLY_APPLIED_PROPOSAL_CAN_BE_ROLLED_BACK');
  if (!Array.isArray(proposal.beforeRules)) throw new Error('PROPOSAL_ROLLBACK_SNAPSHOT_MISSING');
  const kb = clone(knowledgeBase);
  const nowTs = nowFrom(options);
  if (proposal.targetRuleId) {
    const index = kb.findIndex(rule => rule.id === proposal.targetRuleId);
    const previous = proposal.beforeRules.find(rule => rule.id === proposal.targetRuleId);
    if (previous) {
      if (index >= 0) kb[index] = clone(previous);
      else kb.push(clone(previous));
    } else if (index >= 0) kb.splice(index, 1);
  }
  if (proposal.action === 'PROPOSE_SUPERSEDE' && proposal.candidateRule?.id) {
    const candidateIndex = kb.findIndex(rule => rule.id === proposal.candidateRule!.id);
    if (candidateIndex >= 0 && kb[candidateIndex].lifecycleStatus === 'SHADOW') kb.splice(candidateIndex, 1);
  }
  const original = clone(knowledgeBase);
  try {
    await input.persistKnowledgeBase(kb);
    proposal.status = 'ROLLED_BACK';
    proposal.rolledBackAt = nowTs;
    proposal.updatedAt = nowTs;
    state.audit.push(auditEvent('ROLLED_BACK', input.actor, 'Откат применённого предложения', nowTs, {
      proposalId,
      targetRuleId: proposal.targetRuleId
    }));
    await writeKnowledgeGovernanceState(state, filePath);
  } catch (error) {
    try { await input.persistKnowledgeBase(original); } catch {}
    throw error;
  }
  return { proposal: clone(proposal), knowledgeBase: kb };
}

export async function activateAgentRuleCandidate(
  candidate: KnowledgeRule,
  agentId: CanonicalAgentId,
  knowledgeBase: KnowledgeRule[],
  input: {
    confirmed: boolean;
    actor: string;
    persistKnowledgeBase: (rules: KnowledgeRule[]) => Promise<void>;
  },
  options: GovernanceStoreOptions = {}
): Promise<{ activation: KnowledgeActivationRecord; knowledgeBase: KnowledgeRule[] }> {
  if (input.confirmed !== true || !input.actor?.trim()) throw new Error('EXPLICIT_MANUAL_CONFIRMATION_REQUIRED');
  if (!candidate?.id || !candidate.ruleFamilyId || !Number.isInteger(candidate.ruleVersion)) {
    throw new Error('INVALID_AGENT_RULE_CANDIDATE');
  }
  const lifecycle = String(candidate.lifecycleStatus || candidate.status || '').toUpperCase();
  if (!['CANDIDATE', 'SHADOW'].includes(lifecycle)) throw new Error('ONLY_CURRENT_SHADOW_CANDIDATE_CAN_BE_ACTIVATED');
  if (candidate.activation !== 'MANUAL_ONLY' || candidate.affectsTradingDecisions !== false) {
    throw new Error('CANDIDATE_MANUAL_ONLY_CONTRACT_VIOLATION');
  }
  if (!isValidAgentRuleExecutionContract(candidate.executionContract)) {
    throw new Error('CANDIDATE_EXECUTION_CONTRACT_INVALID');
  }
  if (!hasSufficientGovernanceEvidence({
    sampleSize: candidate.evidence?.sampleSize,
    coveragePct: candidate.evidence?.coveragePct,
    expectancyCI95: candidate.evidence?.expectancyCI95 || candidate.evidence?.agentContributionDeltaCI95,
    evidenceClass: candidate.evidence?.isStrictIndependentOos ? 'STRICT_FORWARD_OOS' : 'OBSERVATIONAL_FORWARD_OOS',
    causalClaim: 'NOT_ESTABLISHED'
  })) throw new Error('CANDIDATE_EVIDENCE_INSUFFICIENT');
  if (isDangerousLearnedRule(candidate)) throw new Error('DANGEROUS_LEARNED_RULE_REJECTED');

  const kb = clone(Array.isArray(knowledgeBase) ? knowledgeBase : []);
  if (kb.some(rule => rule.id === candidate.id && isKnowledgeRuleActive(rule))) {
    throw new Error('CANDIDATE_ALREADY_ACTIVE');
  }
  const nowTs = nowFrom(options);
  const impacted = kb.filter(rule => rule.id === candidate.id
    || (rule.ruleFamilyId === candidate.ruleFamilyId && isKnowledgeRuleActive(rule)));
  const beforeRules = clone(impacted);
  const impactedIds = new Set(impacted.map(rule => rule.id));
  const next = kb.map(rule => impactedIds.has(rule.id) && rule.id !== candidate.id
    ? { ...rule, lifecycleStatus: 'SUPERSEDED', status: 'SUPERSEDED', affectsTradingDecisions: false, updatedAt: nowTs }
    : rule);
  const activatedRule: KnowledgeRule = {
    ...clone(candidate),
    agent: agentId,
    isArchived: false,
    lifecycleStatus: 'ACTIVE',
    status: 'ACTIVE',
    affectsTradingDecisions: true,
    activation: 'MANUAL_ONLY',
    activatedAt: nowTs,
    activatedBy: input.actor.trim().slice(0, 100),
    updatedAt: nowTs
  };
  const existingIndex = next.findIndex(rule => rule.id === candidate.id);
  if (existingIndex >= 0) next[existingIndex] = activatedRule;
  else next.push(activatedRule);
  const activation: KnowledgeActivationRecord = {
    id: `kact_${crypto.randomUUID()}`,
    agentId,
    ruleId: candidate.id,
    ruleFamilyId: candidate.ruleFamilyId,
    ruleVersion: candidate.ruleVersion,
    status: 'APPLIED',
    activatedAt: nowTs,
    activatedBy: input.actor.trim().slice(0, 100),
    beforeRules,
    activatedRule: clone(activatedRule)
  };
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const original = clone(knowledgeBase);
  try {
    await input.persistKnowledgeBase(next);
    state.activations.push(activation);
    state.audit.push(auditEvent('ACTIVATED', input.actor, `Активирован ${candidate.id} v${candidate.ruleVersion}`, nowTs, {
      activationId: activation.id,
      targetRuleId: candidate.id
    }));
    await writeKnowledgeGovernanceState(state, filePath);
  } catch (error) {
    try { await input.persistKnowledgeBase(original); } catch {}
    throw error;
  }
  return { activation: clone(activation), knowledgeBase: next };
}

export async function rollbackAgentRuleActivation(
  activationId: string,
  knowledgeBase: KnowledgeRule[],
  input: {
    confirmed: boolean;
    actor: string;
    persistKnowledgeBase: (rules: KnowledgeRule[]) => Promise<void>;
  },
  options: GovernanceStoreOptions = {}
): Promise<{ activation: KnowledgeActivationRecord; knowledgeBase: KnowledgeRule[] }> {
  if (input.confirmed !== true || !input.actor?.trim()) throw new Error('EXPLICIT_MANUAL_CONFIRMATION_REQUIRED');
  const filePath = options.filePath ? path.resolve(options.filePath) : getKnowledgeGovernancePath();
  const state = readKnowledgeGovernanceState(filePath);
  const activation = state.activations.find(item => item.id === activationId);
  if (!activation || activation.status !== 'APPLIED') throw new Error('ONLY_APPLIED_ACTIVATION_CAN_BE_ROLLED_BACK');
  const kb = clone(Array.isArray(knowledgeBase) ? knowledgeBase : []);
  const active = kb.find(rule => rule.id === activation.ruleId);
  if (!active || !isKnowledgeRuleActive(active) || active.activatedAt !== activation.activatedAt) {
    throw new Error('ACTIVATION_ROLLBACK_CONFLICT_RULE_CHANGED');
  }
  const next = kb.filter(rule => rule.id !== activation.ruleId);
  for (const previous of activation.beforeRules) {
    if (previous.id === activation.ruleId) next.push(clone(previous));
    else {
      const index = next.findIndex(rule => rule.id === previous.id);
      const restored = { ...clone(previous), updatedAt: nowFrom(options) };
      if (index >= 0) next[index] = restored;
      else next.push(restored);
    }
  }
  const original = clone(knowledgeBase);
  const nowTs = nowFrom(options);
  try {
    await input.persistKnowledgeBase(next);
    activation.status = 'ROLLED_BACK';
    activation.rolledBackAt = nowTs;
    activation.rolledBackBy = input.actor.trim().slice(0, 100);
    state.audit.push(auditEvent('ROLLED_BACK', input.actor, `Откат активации ${activation.ruleId}`, nowTs, {
      activationId,
      targetRuleId: activation.ruleId
    }));
    await writeKnowledgeGovernanceState(state, filePath);
  } catch (error) {
    try { await input.persistKnowledgeBase(original); } catch {}
    throw error;
  }
  return { activation: clone(activation), knowledgeBase: next };
}

export function getKnowledgeGovernanceStatus(filePath = getKnowledgeGovernancePath()) {
  const state = readKnowledgeGovernanceState(filePath);
  return {
    schemaVersion: KNOWLEDGE_GOVERNANCE_SCHEMA_VERSION,
    coordinator: 'ARCHIVIST',
    automaticMutation: false,
    automaticActivation: false,
    automatedUnarchiveDestination: 'RETEST_SHADOW',
    protectedHardRiskAndDcaInvariants: true,
    minimumSamples: KNOWLEDGE_GOVERNANCE_MIN_SAMPLES,
    requiredCoveragePct: KNOWLEDGE_GOVERNANCE_REQUIRED_COVERAGE_PCT,
    pendingProposals: state.proposals.filter(item => item.status === 'PENDING_MANUAL_REVIEW').length,
    proposals: [...state.proposals].sort((a, b) => b.updatedAt - a.updatedAt),
    activations: [...state.activations].sort((a, b) => b.activatedAt - a.activatedAt),
    recentAudit: state.audit.slice(-100).reverse()
  };
}
