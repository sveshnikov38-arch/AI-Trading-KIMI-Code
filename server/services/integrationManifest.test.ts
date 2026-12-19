import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { buildExitPolicyConfig } from './exitPolicyConfig.ts';
import { createDefaultGlobalSettings } from './settingsManager.ts';
import { EXIT_LOGIC_VERSION } from './exitPolicy.ts';
import { CANONICAL_AGENT_IDS } from './agentRegistry.ts';
import { AGENT_RULE_EXECUTION_CONTRACT_VERSION } from './agentRuleExecutionContract.ts';
import {
  KNOWLEDGE_GOVERNANCE_MIN_SAMPLES,
  KNOWLEDGE_GOVERNANCE_REQUIRED_COVERAGE_PCT,
  KNOWLEDGE_PROPOSAL_ACTIONS
} from './knowledgeGovernanceService.ts';

describe('integration manifest and documented production defaults', () => {
  it('keeps manifest exit defaults identical to the canonical production builder', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'INTEGRATION_MANIFEST.json'), 'utf8')
    );
    const actual = buildExitPolicyConfig({}, { isMultiTp: true, tpStages: [] });
    expect(manifest.exitPolicy).toMatchObject({
      minNormalAutoCloseNetPnlPct: actual.minNormalAutoCloseNetPnlPct,
      minPttpActivationNetPnlPct: actual.minPttpActivationNetPnlPct,
      minPttpPeakNetPnlPct: actual.minPttpPeakNetPnlPct,
      pttpTrailingDropPct: actual.pttpTrailingDropPct
    });
    expect(manifest.exitPolicy).toMatchObject({
      minNormalAutoCloseNetPnlPct: 6,
      minPttpActivationNetPnlPct: 12,
      minPttpPeakNetPnlPct: 18,
      pttpTrailingDropPct: 35
    });
  });

  it('declares the production-path backtest as isolated modelled evidence', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'INTEGRATION_MANIFEST.json'), 'utf8')
    );
    expect(manifest.productionPathBacktest).toMatchObject({
      methodology: 'WEEX_PRODUCTION_PATH_BACKTEST_V1',
      costScope: 'MODELLED_FEES_SLIPPAGE_LATENCY_PARTIAL_FILLS_FUNDING_AND_DCA',
      endpoint: '/api/backtest/production-path',
      evidenceClass: 'HISTORICAL_MODELLED_BACKTEST_NOT_NATURAL_FORWARD_OOS',
      isolatedTemporaryPaperStore: true,
      exchangeCalls: false,
      realOrders: false
    });
  });

  it('declares independent agent learning as shadow-only strict-forward evidence', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'INTEGRATION_MANIFEST.json'), 'utf8')
    );
    expect(manifest.agentRuleLearning).toMatchObject({
      schemaVersion: 1,
      evidenceClass: 'NATURAL_STRICT_FORWARD_OOS_WITH_MODELLED_COUNTERFACTUALS',
      counterfactualPolicies: ['WITHOUT_HUNTER', 'WITHOUT_BEAR', 'WITHOUT_AGENTS'],
      fullCommitteeNet: 'AUTHORITATIVE_CLOSED_TRADE_OR_STRICT_NO_POSITION_ONLY',
      missingFullNetPolicy: 'NEVER_ZEROED_EXCEPT_STRICT_NO_POSITION',
      minimumSamples: 30,
      requiredCoveragePct: 100,
      ci95MustExcludeZero: true,
      championChallengerBasis: 'WITHOUT_OWN_AGENT_VS_FULL_COMMITTEE_PAIRED_BY_CORRELATION_ID',
      statusEndpoint: '/api/agent-rule-learning/status',
      automaticActivation: false,
      candidateAffectsTradingDecisions: false,
      automaticKnowledgeBaseInjection: false,
      knowledgeBaseInjection: 'MANUAL_ACTIVATION_ONLY',
      realOrders: false
    });
    expect(manifest.agentRuleLearning.independentJournals.HUNTER)
      .not.toBe(manifest.agentRuleLearning.independentJournals.BEAR);
  });

  it('declares nine governed roles, a bounded execution contract and manual-only lifecycle', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'INTEGRATION_MANIFEST.json'), 'utf8')
    );
    expect(manifest.agentGovernance).toMatchObject({
      schemaVersion: 1,
      coordinator: 'ARCHIVIST',
      canonicalAgents: [...CANONICAL_AGENT_IDS],
      soleFinalEntryArbiter: 'COMMITTEE',
      independentEntryVoters: ['HUNTER', 'BEAR'],
      technicalRuntimeRoles: ['SYSTEM_FALLBACK'],
      technicalRuntimeRolesTrainable: false,
      proposalOnlyWorkers: true,
      automaticMutation: false,
      automaticActivation: false,
      manualConfirmationRequired: true,
      manualActorRequired: true,
      minimumSamples: KNOWLEDGE_GOVERNANCE_MIN_SAMPLES,
      requiredCoveragePct: KNOWLEDGE_GOVERNANCE_REQUIRED_COVERAGE_PCT,
      ci95MustExcludeZero: true,
      insufficientDataCanBeApplied: false,
      automatedUnarchiveDestination: 'RETEST_SHADOW',
      hardRiskAndDcaInvariantsProtected: true,
      rollbackPreservesUnrelatedLaterRules: true,
      observationalEvidenceProvesCausality: false,
      profitabilityProven: false,
      exponentialGrowthPromised: false,
      realOrders: false
    });
    expect(manifest.agentGovernance.proposalActions).toEqual([...KNOWLEDGE_PROPOSAL_ACTIONS]);
    expect(manifest.agentGovernance.executionContract).toMatchObject({
      version: AGENT_RULE_EXECUTION_CONTRACT_VERSION,
      requiredForNewCandidateActivation: true,
      matchFailurePolicy: 'NO_MATCH_FAIL_CLOSED_NEVER_LEGACY_FALLBACK',
      actions: ['SCORE_BONUS', 'SCORE_PENALTY'],
      points: 1,
      blockVetoOrAdditionalArbiterVote: false,
      stopLossDcaOrHardRiskMutation: false,
      paperRealCohortsSeparated: true,
      passiveObservationsExecutable: false
    });
    expect(manifest.agentGovernance.endpoints).toMatchObject({
      status: 'GET /api/agent-governance/status',
      agentDetails: 'GET /api/agent-governance/agents/:agentId',
      activateCandidate: 'POST /api/agent-governance/agents/:agentId/candidates/:ruleId/activate',
      rollbackActivation: 'POST /api/agent-governance/activations/:activationId/rollback'
    });
    expect(manifest.verificationScripts.testAgentGovernance).toBe('npm run test:agent-governance');
  });

  it('keeps evidence and REAL safety defaults aligned with the production contract', () => {
    const defaults = createDefaultGlobalSettings();
    expect(defaults.evidenceRequiredExitLogicVersion).toBe(EXIT_LOGIC_VERSION);
    expect(defaults.realStartingDepositUsd).toBe(150);
    expect(defaults.realMaxDrawdownPct).toBe(3);
    expect(defaults.realPerTradeRiskPct).toBe(0.75);
    expect(defaults.tradingMode).toBe('virtual');
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'INTEGRATION_MANIFEST.json'), 'utf8')
    );
    expect(manifest.cohortPerformanceAnalytics).toMatchObject({
      schemaVersion: 2,
      evidenceClass: 'CLOSED_TRADE_RECORDED_NET_AFTER_COSTS_ONLY',
      closedOnly: true,
      paperRealCohortsSeparated: true
    });
  });
});
