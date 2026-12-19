export const CANONICAL_AGENT_IDS = [
  'SCOUT',
  'HUNTER',
  'BULL_ANALYST',
  'BEAR',
  'RISK_MANAGER',
  'POSITION_MANAGER',
  'ARCHIVIST',
  'RETROSPECTIVE',
  'COMMITTEE'
] as const;

export type CanonicalAgentId = typeof CANONICAL_AGENT_IDS[number];
export type AgentEvidenceMode = 'STRICT_ABLATION' | 'OBSERVATIONAL_FORWARD' | 'LIFECYCLE_AUDIT';
export type AgentExecutionAuthority =
  | 'NONE'
  | 'ENTRY_VOTE_ONLY'
  | 'HARD_RISK_GUARDS_ONLY'
  | 'DETERMINISTIC_EXIT_BASELINE'
  | 'KNOWLEDGE_LIFECYCLE_COORDINATOR'
  | 'SOLE_FINAL_ENTRY_ARBITER';

export interface CanonicalAgentDefinition {
  id: CanonicalAgentId;
  nameRu: string;
  legacyAliases: string[];
  knowledgeAgents: string[];
  capabilities: string[];
  executionAuthority: AgentExecutionAuthority;
  failureMode: 'FAIL_CLOSED' | 'OBSERVE_AND_DEGRADE';
  evidenceMode: AgentEvidenceMode;
  runtimeIntegration: 'CANONICAL' | 'OBSERVATION_RUNTIME' | 'EXISTING_WORKER' | 'RECORDED_EXIT_EVENTS';
  ownsIndependentRules: true;
  automaticActivation: false;
}

const definitions: CanonicalAgentDefinition[] = [
  {
    id: 'SCOUT',
    nameRu: 'Скаут / ИИ-Сканер',
    legacyAliases: ['scout_agent', 'SCANNER', 'ИИ-Сканер', 'Scout Agent'],
    knowledgeAgents: ['SCANNER', 'SCOUT', 'scout_agent'],
    capabilities: ['MARKET_SCANNING', 'SIGNAL_CONTEXT', 'LIQUIDITY_CONTEXT'],
    executionAuthority: 'NONE',
    failureMode: 'OBSERVE_AND_DEGRADE',
    evidenceMode: 'OBSERVATIONAL_FORWARD',
    runtimeIntegration: 'OBSERVATION_RUNTIME',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'HUNTER',
    nameRu: 'Hunter / Охотник за ликвидностью',
    legacyAliases: ['liquidity_hunter', 'LIQUIDITY_HUNTER', 'Охотник за Ликвидностью'],
    knowledgeAgents: ['HUNTER', 'LIQUIDITY_HUNTER', 'liquidity_hunter'],
    capabilities: ['ENTRY_SETUP_EVALUATION', 'INDEPENDENT_ENTRY_VOTE'],
    executionAuthority: 'ENTRY_VOTE_ONLY',
    failureMode: 'FAIL_CLOSED',
    evidenceMode: 'STRICT_ABLATION',
    runtimeIntegration: 'CANONICAL',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'BULL_ANALYST',
    nameRu: 'Бычий аналитик',
    legacyAliases: ['bull_analyst', 'LONG_MANAGER', 'Бычий Аналитик'],
    knowledgeAgents: ['BULL_ANALYST', 'bull_analyst', 'LONG_MANAGER'],
    capabilities: ['LONG_CONTEXT_ANALYSIS', 'COUNTER_ARGUMENT_ANALYSIS'],
    executionAuthority: 'NONE',
    failureMode: 'OBSERVE_AND_DEGRADE',
    evidenceMode: 'OBSERVATIONAL_FORWARD',
    runtimeIntegration: 'OBSERVATION_RUNTIME',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'BEAR',
    nameRu: 'Bear / Медвежий аналитик',
    legacyAliases: ['bear_analyst', 'BEAR_ANALYST', 'Медвежий Аналитик'],
    knowledgeAgents: ['BEAR', 'bear_analyst', 'BEAR_ANALYST'],
    capabilities: ['RISK_VETO_VOTE', 'INDEPENDENT_ENTRY_VOTE', 'ADVERSE_SCENARIO_ANALYSIS'],
    executionAuthority: 'ENTRY_VOTE_ONLY',
    failureMode: 'FAIL_CLOSED',
    evidenceMode: 'STRICT_ABLATION',
    runtimeIntegration: 'CANONICAL',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'RISK_MANAGER',
    nameRu: 'Риск-менеджер / Риск-Страж',
    legacyAliases: ['risk_sentinel', 'RISK_SENTINEL', 'SENTINEL_SHIELD', 'MANAGER', 'Риск-Страж'],
    knowledgeAgents: ['RISK_MANAGER', 'risk_sentinel', 'RISK_SENTINEL', 'SENTINEL_SHIELD', 'MANAGER'],
    capabilities: ['HARD_RISK_INVARIANTS', 'CAPACITY_GUARDS', 'RISK_OBSERVATION'],
    executionAuthority: 'HARD_RISK_GUARDS_ONLY',
    failureMode: 'FAIL_CLOSED',
    evidenceMode: 'OBSERVATIONAL_FORWARD',
    runtimeIntegration: 'OBSERVATION_RUNTIME',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'POSITION_MANAGER',
    nameRu: 'Менеджер позиции',
    legacyAliases: ['position_manager', 'POSITION_MANAGER', 'Position Manager'],
    knowledgeAgents: ['POSITION_MANAGER', 'position_manager'],
    capabilities: ['EXIT_OBSERVATION', 'MFE_MAE_CONTEXT', 'DETERMINISTIC_EXIT_BASELINE'],
    executionAuthority: 'DETERMINISTIC_EXIT_BASELINE',
    failureMode: 'FAIL_CLOSED',
    evidenceMode: 'OBSERVATIONAL_FORWARD',
    runtimeIntegration: 'RECORDED_EXIT_EVENTS',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'ARCHIVIST',
    nameRu: 'Архивариус',
    legacyAliases: ['archivist', 'smart_archivist', 'SMART_ARCHIVIST', '4-й Агент-Архивариус'],
    knowledgeAgents: ['ARCHIVIST', 'archivist', 'SMART_ARCHIVIST'],
    capabilities: ['KNOWLEDGE_AUDIT', 'PROPOSAL_COORDINATION', 'LINEAGE_AND_ROLLBACK'],
    executionAuthority: 'KNOWLEDGE_LIFECYCLE_COORDINATOR',
    failureMode: 'OBSERVE_AND_DEGRADE',
    evidenceMode: 'LIFECYCLE_AUDIT',
    runtimeIntegration: 'EXISTING_WORKER',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'RETROSPECTIVE',
    nameRu: 'Ретроспектива',
    legacyAliases: ['retrospective', 'RETROSPECTIVE', 'Retrospective Engine'],
    knowledgeAgents: ['RETROSPECTIVE', 'retrospective'],
    capabilities: ['LESSON_EXTRACTION', 'HYPOTHESIS_GENERATION', 'PERFORMANCE_REVIEW'],
    executionAuthority: 'NONE',
    failureMode: 'OBSERVE_AND_DEGRADE',
    evidenceMode: 'LIFECYCLE_AUDIT',
    runtimeIntegration: 'EXISTING_WORKER',
    ownsIndependentRules: true,
    automaticActivation: false
  },
  {
    id: 'COMMITTEE',
    nameRu: 'Единый арбитр',
    legacyAliases: ['CHIEF_JUDGE', 'chief_judge', 'Consensus Committee', 'COMMITTEE'],
    knowledgeAgents: ['COMMITTEE', 'CHIEF_JUDGE', 'chief_judge'],
    capabilities: ['SINGLE_FINAL_ENTRY_DECISION', 'FAIL_CLOSED_LINEAGE_VALIDATION'],
    executionAuthority: 'SOLE_FINAL_ENTRY_ARBITER',
    failureMode: 'FAIL_CLOSED',
    evidenceMode: 'OBSERVATIONAL_FORWARD',
    runtimeIntegration: 'CANONICAL',
    ownsIndependentRules: true,
    automaticActivation: false
  }
];

const byId = new Map<CanonicalAgentId, CanonicalAgentDefinition>(
  definitions.map(definition => [definition.id, definition])
);

const aliasIndex = new Map<string, CanonicalAgentId>();
for (const definition of definitions) {
  for (const alias of [definition.id, ...definition.legacyAliases, ...definition.knowledgeAgents]) {
    aliasIndex.set(alias.trim().toUpperCase(), definition.id);
  }
}

export function listCanonicalAgents(): CanonicalAgentDefinition[] {
  return definitions.map(definition => ({
    ...definition,
    legacyAliases: [...definition.legacyAliases],
    knowledgeAgents: [...definition.knowledgeAgents],
    capabilities: [...definition.capabilities]
  }));
}

export function getCanonicalAgent(agentId: CanonicalAgentId): CanonicalAgentDefinition {
  const definition = byId.get(agentId);
  if (!definition) throw new Error(`UNKNOWN_CANONICAL_AGENT: ${String(agentId)}`);
  return {
    ...definition,
    legacyAliases: [...definition.legacyAliases],
    knowledgeAgents: [...definition.knowledgeAgents],
    capabilities: [...definition.capabilities]
  };
}

export function resolveCanonicalAgentId(value: unknown): CanonicalAgentId | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return aliasIndex.get(value.trim().toUpperCase()) || null;
}

export function isCanonicalAgentId(value: unknown): value is CanonicalAgentId {
  return typeof value === 'string' && byId.has(value as CanonicalAgentId);
}

export function knowledgeRuleBelongsToAgent(ruleAgent: unknown, agentId: CanonicalAgentId): boolean {
  if (typeof ruleAgent !== 'string' || !ruleAgent.trim()) return false;
  const normalized = ruleAgent.trim().toUpperCase();
  if (normalized === 'GENERAL') return true;
  return resolveCanonicalAgentId(normalized) === agentId;
}

export const TECHNICAL_RUNTIME_ROLES = [{
  id: 'SYSTEM_FALLBACK',
  trainable: false,
  independentVotingAgent: false,
  purpose: 'Технический fail-closed envelope; не является обучаемым агентом'
}] as const;
