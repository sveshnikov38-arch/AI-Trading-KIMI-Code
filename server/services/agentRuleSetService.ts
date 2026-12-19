import crypto from 'crypto';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import {
  CANONICAL_AGENT_IDS,
  knowledgeRuleBelongsToAgent,
  type CanonicalAgentId
} from './agentRegistry.ts';
import type { KnowledgeRule } from './knowledgeService.ts';

export const AGENT_RULE_SET_SCHEMA_VERSION = 1 as const;

export interface AgentRuleSetCohort {
  configVersion: string;
  costModelVersion: number;
  exitLogicVersion: number;
}

export interface AgentRuleSet {
  schemaVersion: typeof AGENT_RULE_SET_SCHEMA_VERSION;
  agentId: CanonicalAgentId;
  ruleSetId: string;
  ruleSetHash: string;
  version: string;
  boundAt: number;
  activeRuleIds: string[];
  matchedRuleIds: string[];
  cohort: AgentRuleSetCohort;
  bindingMode: 'OBSERVATION_ONLY';
  activation: 'MANUAL_ONLY';
  affectsTradingDecisions: false;
}

export interface BuildAgentRuleSetInput {
  agentId: CanonicalAgentId;
  knowledgeBase: KnowledgeRule[];
  boundAt: number;
  cohort: AgentRuleSetCohort;
  matchedRuleIds?: string[];
}

function canonicalize(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonicalize(value[key])])
    );
  }
  return value;
}

export function stableAgentRuleSetStringify(value: any): string {
  return JSON.stringify(canonicalize(value));
}

export function hashAgentRuleSetValue(value: any): string {
  return crypto.createHash('sha256').update(stableAgentRuleSetStringify(value)).digest('hex');
}

function finitePositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function normalizeExecutableRule(rule: KnowledgeRule) {
  return {
    id: rule.id,
    agent: typeof rule.agent === 'string' ? rule.agent : 'GENERAL',
    text: typeof rule.text === 'string' ? rule.text : '',
    title: typeof rule.title === 'string' ? rule.title : '',
    description: typeof rule.description === 'string' ? rule.description : '',
    category: typeof rule.category === 'string' ? rule.category : 'general',
    filterIndicator: rule.filterIndicator,
    filterCondition: rule.filterCondition,
    filterValue: rule.filterValue,
    filterAction: rule.filterAction,
    executionContract: rule.executionContract,
    weight: rule.weight,
    impact: rule.impact,
    lifecycleStatus: rule.lifecycleStatus || 'ACTIVE',
    ruleFamilyId: rule.ruleFamilyId,
    ruleVersion: rule.ruleVersion,
    parentRuleId: rule.parentRuleId,
    supersedesRuleId: rule.supersedesRuleId,
    source: rule.source
  };
}

export function getActiveKnowledgeRulesForAgent(
  knowledgeBase: KnowledgeRule[],
  agentId: CanonicalAgentId
): KnowledgeRule[] {
  return (Array.isArray(knowledgeBase) ? knowledgeBase : [])
    .filter(rule => Boolean(rule?.id) && isKnowledgeRuleActive(rule) && knowledgeRuleBelongsToAgent(rule.agent, agentId))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function buildAgentRuleSet(input: BuildAgentRuleSetInput): AgentRuleSet {
  if (!Number.isFinite(input.boundAt) || input.boundAt <= 0) throw new Error('INVALID_RULESET_BIND_TIME');
  if (!input.cohort.configVersion?.trim()
    || !finitePositiveInteger(input.cohort.costModelVersion)
    || !finitePositiveInteger(input.cohort.exitLogicVersion)) {
    throw new Error('INVALID_RULESET_COHORT');
  }
  const activeRules = getActiveKnowledgeRulesForAgent(input.knowledgeBase, input.agentId);
  const activeRuleIds = activeRules.map(rule => rule.id);
  const requestedMatched = new Set(Array.isArray(input.matchedRuleIds) ? input.matchedRuleIds : []);
  const matchedRuleIds = activeRuleIds.filter(id => requestedMatched.has(id));
  const unsigned = {
    schemaVersion: AGENT_RULE_SET_SCHEMA_VERSION,
    agentId: input.agentId,
    activeRules: activeRules.map(normalizeExecutableRule),
    matchedRuleIds,
    cohort: {
      configVersion: input.cohort.configVersion.trim(),
      costModelVersion: input.cohort.costModelVersion,
      exitLogicVersion: input.cohort.exitLogicVersion
    }
  };
  const ruleSetHash = hashAgentRuleSetValue(unsigned);
  return {
    schemaVersion: AGENT_RULE_SET_SCHEMA_VERSION,
    agentId: input.agentId,
    ruleSetId: `${input.agentId.toLowerCase()}_ruleset_${ruleSetHash.slice(0, 24)}`,
    ruleSetHash,
    version: `v1-${ruleSetHash.slice(0, 16)}`,
    boundAt: Math.floor(input.boundAt),
    activeRuleIds,
    matchedRuleIds,
    cohort: unsigned.cohort,
    bindingMode: 'OBSERVATION_ONLY',
    activation: 'MANUAL_ONLY',
    affectsTradingDecisions: false
  };
}

export function buildAgentRuleSetBindings(
  knowledgeBase: KnowledgeRule[],
  input: Omit<BuildAgentRuleSetInput, 'agentId' | 'knowledgeBase'>
): Record<CanonicalAgentId, AgentRuleSet> {
  return Object.fromEntries(
    CANONICAL_AGENT_IDS.map(agentId => [agentId, buildAgentRuleSet({
      ...input,
      agentId,
      knowledgeBase
    })])
  ) as Record<CanonicalAgentId, AgentRuleSet>;
}

export function isValidAgentRuleSet(value: any): value is AgentRuleSet {
  if (!value || value.schemaVersion !== AGENT_RULE_SET_SCHEMA_VERSION) return false;
  if (typeof value.agentId !== 'string' || !CANONICAL_AGENT_IDS.includes(value.agentId)) return false;
  if (!/^[a-f0-9]{64}$/.test(value.ruleSetHash || '') || typeof value.ruleSetId !== 'string') return false;
  if (value.version !== `v1-${value.ruleSetHash.slice(0, 16)}`) return false;
  if (!Number.isFinite(value.boundAt) || value.boundAt <= 0) return false;
  if (!Array.isArray(value.activeRuleIds) || !Array.isArray(value.matchedRuleIds)) return false;
  if (value.activeRuleIds.some((id: any) => typeof id !== 'string' || !id)) return false;
  if (value.matchedRuleIds.some((id: any) => !value.activeRuleIds.includes(id))) return false;
  if (value.bindingMode !== 'OBSERVATION_ONLY' || value.activation !== 'MANUAL_ONLY'
    || value.affectsTradingDecisions !== false) return false;
  return Boolean(value.cohort?.configVersion
    && finitePositiveInteger(value.cohort.costModelVersion)
    && finitePositiveInteger(value.cohort.exitLogicVersion));
}
