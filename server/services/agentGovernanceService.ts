import {
  listCanonicalAgents,
  knowledgeRuleBelongsToAgent,
  resolveCanonicalAgentId,
  TECHNICAL_RUNTIME_ROLES,
  type CanonicalAgentId
} from './agentRegistry.ts';
import { buildAgentRuleSetBindings } from './agentRuleSetService.ts';
import { getAllAgentRuleLearningStatus } from './agentRuleLearningService.ts';
import {
  findObservationCandidate,
  getAllAgentObservationLearningStatus
} from './agentObservationLearningService.ts';
import { getKnowledgeGovernanceStatus } from './knowledgeGovernanceService.ts';
import { isValidAgentRuleExecutionContract } from './agentRuleExecutionContract.ts';
import { isKnowledgeRuleActive } from '../../src/lib/knowledgeRuleLifecycle.ts';
import { getConfigVersion } from './buildInfo.ts';
import { getCostModel } from './costModel.ts';
import { EXIT_LOGIC_VERSION } from './exitPolicy.ts';

function compactLearningStatus(status: any) {
  if (!status) return null;
  const lastRun = status.lastRun || null;
  const eligible = Number(lastRun?.eligibleDecisions ?? lastRun?.observedDecisions ?? 0);
  const complete = Number(lastRun?.completeDecisions ?? lastRun?.completeObservations ?? 0);
  return {
    agent: status.agent,
    updatedAt: status.updatedAt ?? null,
    lastRunAt: status.lastRunAt ?? null,
    journalSamples: Number(status.journalSamples || 0),
    completeSamples: Number(status.completeSamples ?? complete),
    coveragePct: Number(status.coveragePct ?? (eligible > 0 ? complete / eligible * 100 : 0)),
    expectancyCI95: status.expectancyCI95 ?? null,
    currentCandidates: Number(status.currentCandidates || 0),
    methodology: status.methodology,
    lastRun
  };
}

function lifecycleObservation(agentId: CanonicalAgentId, governance: ReturnType<typeof getKnowledgeGovernanceStatus>) {
  if (agentId !== 'ARCHIVIST' && agentId !== 'RETROSPECTIVE') return null;
  const proposals = governance.proposals.filter(proposal => agentId === 'ARCHIVIST'
    ? proposal.source === 'ARCHIVIST' || proposal.source === 'QUANT_FALLBACK'
    : proposal.source === 'RETROSPECTIVE');
  return {
    channel: 'DURABLE_GOVERNANCE_PROPOSALS_AND_AUDIT',
    observationCount: proposals.length,
    pendingCount: proposals.filter(proposal => proposal.status === 'PENDING_MANUAL_REVIEW').length,
    latestAt: proposals[0]?.updatedAt ?? null,
    latestAction: proposals[0]?.action ?? null,
    entryEnvelopeFabricated: false,
    affectsTradingDecisions: false
  };
}

export function findAgentGovernanceCandidate(agentId: CanonicalAgentId, ruleId: string): any | null {
  if (agentId === 'HUNTER' || agentId === 'BEAR') {
    const status = getAllAgentRuleLearningStatus().agents[agentId];
    return status?.versions?.find((candidate: any) => candidate.id === ruleId && candidate.lifecycleStatus === 'CANDIDATE') || null;
  }
  return findObservationCandidate(agentId, ruleId);
}

export function getAgentGovernanceSnapshot(input: {
  knowledgeBase: any[];
  settings: any;
  governanceFilePath?: string;
  boundAt?: number;
}) {
  const knowledgeBase = Array.isArray(input.knowledgeBase) ? input.knowledgeBase : [];
  const cohort = {
    configVersion: getConfigVersion(input.settings || {}),
    costModelVersion: getCostModel(input.settings || {}).version,
    exitLogicVersion: EXIT_LOGIC_VERSION
  };
  const bindings = buildAgentRuleSetBindings(knowledgeBase, {
    boundAt: input.boundAt ?? Date.now(),
    cohort
  });
  const strict = getAllAgentRuleLearningStatus();
  const observations = getAllAgentObservationLearningStatus();
  const governance = getKnowledgeGovernanceStatus(input.governanceFilePath);
  const agents = listCanonicalAgents().map(definition => {
    const learningStatus = strict.agents[definition.id] || observations.agents[definition.id] || null;
    const candidates = (learningStatus?.versions || []).map((candidate: any) => ({
      ...candidate,
      executable: isValidAgentRuleExecutionContract(candidate.executionContract)
    }));
    const activeRules = knowledgeBase
      .filter(rule => isKnowledgeRuleActive(rule) && knowledgeRuleBelongsToAgent(rule.agent, definition.id))
      .map(rule => ({
        id: rule.id,
        text: rule.text,
        title: rule.title,
        lifecycleStatus: rule.lifecycleStatus || 'ACTIVE',
        ruleFamilyId: rule.ruleFamilyId,
        ruleVersion: rule.ruleVersion,
        activation: rule.activation,
        affectsTradingDecisions: rule.affectsTradingDecisions !== false,
        executionContract: rule.executionContract,
        activatedAt: rule.activatedAt,
        activatedBy: rule.activatedBy
      }));
    const relatedProposals = governance.proposals.filter(proposal => {
      const candidateAgent = resolveCanonicalAgentId(proposal.candidateRule?.agent);
      if (candidateAgent === definition.id) return true;
      if (definition.id === 'ARCHIVIST') return proposal.source === 'ARCHIVIST' || proposal.source === 'QUANT_FALLBACK';
      if (definition.id === 'RETROSPECTIVE') return proposal.source === 'RETROSPECTIVE';
      const target = knowledgeBase.find(rule => rule.id === proposal.targetRuleId);
      return Boolean(target && knowledgeRuleBelongsToAgent(target.agent, definition.id));
    });
    return {
      ...definition,
      ruleSet: bindings[definition.id],
      activeRules,
      candidates,
      learning: compactLearningStatus(learningStatus),
      lifecycleObservation: lifecycleObservation(definition.id, governance),
      proposals: relatedProposals,
      activations: governance.activations.filter(activation => activation.agentId === definition.id)
    };
  });
  return {
    schemaVersion: 1,
    coordinator: 'ARCHIVIST',
    automaticMutation: false,
    automaticActivation: false,
    realOrdersAuthorized: false,
    cohort,
    agents,
    governance,
    technicalRuntimeRoles: TECHNICAL_RUNTIME_ROLES
  };
}
