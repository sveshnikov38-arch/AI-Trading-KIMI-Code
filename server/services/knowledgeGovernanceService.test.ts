import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  activateAgentRuleCandidate,
  applyKnowledgeGovernanceProposal,
  createKnowledgeGovernanceProposal,
  getKnowledgeGovernanceStatus,
  rejectKnowledgeGovernanceProposal,
  rollbackAgentRuleActivation,
  submitKnowledgeGovernanceProposal
} from './knowledgeGovernanceService.ts';
import { buildAgentRuleExecutionContract } from './agentRuleExecutionContract.ts';

function tempPath(name: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-governance-')), `${name}.json`);
}

const evidence = {
  sampleSize: 30,
  coveragePct: 100,
  expectancyCI95: { low: 0.1, high: 0.8 },
  evidenceClass: 'OBSERVATIONAL_FORWARD_OOS' as const,
  causalClaim: 'NOT_ESTABLISHED' as const
};

const candidate: any = {
  id: 'candidate-v1',
  agent: 'SCOUT',
  text: 'Shadow hypothesis',
  lifecycleStatus: 'CANDIDATE',
  status: 'SHADOW',
  ruleFamilyId: 'scout-family',
  ruleVersion: 1,
  activation: 'MANUAL_ONLY',
  affectsTradingDecisions: false,
  executionContract: buildAgentRuleExecutionContract({
    symbol: 'BTC/USDT', side: 'LONG', signalFamily: 'SAR REVERSAL', marketRegime: 'RANGING',
    market: 'PAPER', marketType: 'FUTURES', direction: 'SUPPORT'
  }),
  evidence
};

 describe('Archivist proposal-only governance', () => {
  it('converts under-evidenced automatic mutation into INSUFFICIENT_DATA without changing KB', async () => {
    const filePath = tempPath('state');
    const kb: any[] = [{ id: 'r1', agent: 'SCANNER', text: 'rule' }];
    const submitted = await submitKnowledgeGovernanceProposal({
      action: 'PROPOSE_ARCHIVE', source: 'ARCHIVIST', targetRuleId: 'r1', reason: 'low win rate', cycleKey: 'cycle-1',
      evidence: { ...evidence, sampleSize: 2 }
    }, kb, { filePath, nowTs: 1000 });
    expect(submitted.proposal.action).toBe('INSUFFICIENT_DATA');
    expect(submitted.proposal.originalAction).toBe('PROPOSE_ARCHIVE');
    expect(kb[0].isArchived).toBeUndefined();
    expect(getKnowledgeGovernanceStatus(filePath).pendingProposals).toBe(1);
  });

  it('rejects application of INSUFFICIENT_DATA instead of recording a fake applied mutation', async () => {
    const filePath = tempPath('state');
    const kb: any[] = [{ id: 'r1', agent: 'SCANNER', text: 'rule' }];
    const { proposal } = await submitKnowledgeGovernanceProposal({
      action: 'PROPOSE_ARCHIVE', source: 'ARCHIVIST', targetRuleId: 'r1', reason: 'low win rate', cycleKey: 'cycle-1',
      evidence: { ...evidence, sampleSize: 2 }
    }, kb, { filePath, nowTs: 1000 });
    let persistenceCalls = 0;
    await expect(applyKnowledgeGovernanceProposal(proposal.id, kb, {
      confirmed: true,
      actor: 'owner',
      persistKnowledgeBase: async () => { persistenceCalls++; }
    }, { filePath, nowTs: 1100 })).rejects.toThrow('INSUFFICIENT_DATA_PROPOSAL_CANNOT_BE_APPLIED');
    expect(persistenceCalls).toBe(0);
    expect(getKnowledgeGovernanceStatus(filePath).proposals[0].status).toBe('PENDING_MANUAL_REVIEW');
    expect(kb).toEqual([{ id: 'r1', agent: 'SCANNER', text: 'rule' }]);
  });

  it('deduplicates pending proposals and supports manual rejection', async () => {
    const filePath = tempPath('state');
    const kb: any[] = [{ id: 'r1', agent: 'SCANNER', text: 'rule' }];
    const input = { action: 'PROPOSE_ARCHIVE' as const, source: 'ARCHIVIST' as const, targetRuleId: 'r1', reason: 'tested negative', cycleKey: 'cycle-1', evidence };
    const first = await submitKnowledgeGovernanceProposal(input, kb, { filePath, nowTs: 1000 });
    const second = await submitKnowledgeGovernanceProposal(input, kb, { filePath, nowTs: 1001 });
    expect(second.deduplicated).toBe(true);
    expect(second.proposal.id).toBe(first.proposal.id);
    const rejected = await rejectKnowledgeGovernanceProposal(first.proposal.id, { confirmed: true, actor: 'owner', reason: 'not now' }, { filePath, nowTs: 1002 });
    expect(rejected.status).toBe('REJECTED');
    expect(kb[0].isArchived).toBeUndefined();
  });

  it('applies archive only with confirmation and restores the exact prior rule on rollback', async () => {
    const filePath = tempPath('state');
    const kb: any[] = [{ id: 'r1', agent: 'SCANNER', text: 'rule', weight: 1.2 }];
    const { proposal } = await submitKnowledgeGovernanceProposal({ action: 'PROPOSE_ARCHIVE', source: 'ARCHIVIST', targetRuleId: 'r1', reason: 'negative OOS', cycleKey: 'cycle-1', evidence }, kb, { filePath, nowTs: 1000 });
    let persisted: any[] = [];
    const applied = await applyKnowledgeGovernanceProposal(proposal.id, kb, {
      confirmed: true, actor: 'owner', persistKnowledgeBase: async rules => { persisted = rules; }
    }, { filePath, nowTs: 1100 });
    expect(applied.knowledgeBase[0].lifecycleStatus).toBe('ARCHIVED');
    expect(persisted[0].isArchived).toBe(true);
    const { rollbackKnowledgeGovernanceProposal } = await import('./knowledgeGovernanceService.ts');
    const rolledBack = await rollbackKnowledgeGovernanceProposal(proposal.id, applied.knowledgeBase, {
      confirmed: true, actor: 'owner', persistKnowledgeBase: async rules => { persisted = rules; }
    }, { filePath, nowTs: 1200 });
    expect(rolledBack.knowledgeBase[0]).toMatchObject({ id: 'r1', weight: 1.2 });
    expect(rolledBack.knowledgeBase[0].isArchived).toBeUndefined();
  });

  it('never archives or retests protected hard-risk/DCA rules', () => {
    expect(() => createKnowledgeGovernanceProposal({ action: 'PROPOSE_ARCHIVE', source: 'MANUAL', targetRuleId: 'def_8', reason: 'test', cycleKey: 'manual' }, [{ id: 'def_8', agent: 'MANAGER', text: 'Правило усреднения DCA и лимит депозита' }] as any)).toThrow('HARD_RISK_OR_DCA_INVARIANT_IS_NOT_LEARNABLE');
  });

  it('activates a validated candidate manually and rolls back without deleting unrelated rules', async () => {
    const filePath = tempPath('state');
    const old: any = { id: 'old', agent: 'SCOUT', text: 'old', lifecycleStatus: 'ACTIVE', ruleFamilyId: 'scout-family', ruleVersion: 0 };
    const unrelated: any = { id: 'other', agent: 'GENERAL', text: 'keep me' };
    let persisted: any[] = [];
    const activated = await activateAgentRuleCandidate(candidate, 'SCOUT', [old, unrelated], {
      confirmed: true, actor: 'owner', persistKnowledgeBase: async rules => { persisted = rules; }
    }, { filePath, nowTs: 1000 });
    expect(activated.knowledgeBase.find(rule => rule.id === candidate.id)).toMatchObject({ lifecycleStatus: 'ACTIVE', affectsTradingDecisions: true });
    expect(activated.knowledgeBase.find(rule => rule.id === old.id)?.lifecycleStatus).toBe('SUPERSEDED');
    const rolledBack = await rollbackAgentRuleActivation(activated.activation.id, [...activated.knowledgeBase, { id: 'later', agent: 'GENERAL', text: 'later' }], {
      confirmed: true, actor: 'owner', persistKnowledgeBase: async rules => { persisted = rules; }
    }, { filePath, nowTs: 1100 });
    expect(rolledBack.knowledgeBase.find(rule => rule.id === old.id)?.lifecycleStatus).toBe('ACTIVE');
    expect(rolledBack.knowledgeBase.some(rule => rule.id === candidate.id)).toBe(false);
    expect(rolledBack.knowledgeBase.some(rule => rule.id === 'later')).toBe(true);
  });

  it('rejects candidates without a valid executable contract before activation', async () => {
    const persist = async () => {};
    await expect(activateAgentRuleCandidate({ ...candidate, executionContract: undefined }, 'SCOUT', [], {
      confirmed: true, actor: 'owner', persistKnowledgeBase: persist
    }, { filePath: tempPath('state') })).rejects.toThrow('CANDIDATE_EXECUTION_CONTRACT_INVALID');
    await expect(activateAgentRuleCandidate({
      ...candidate,
      executionContract: { ...candidate.executionContract, action: { type: 'BLOCK', points: 100 } }
    }, 'SCOUT', [], {
      confirmed: true, actor: 'owner', persistKnowledgeBase: persist
    }, { filePath: tempPath('state') })).rejects.toThrow('CANDIDATE_EXECUTION_CONTRACT_INVALID');
  });

  it('rejects candidates with missing evidence or dangerous risk instructions', async () => {
    const persist = async () => {};
    await expect(activateAgentRuleCandidate({ ...candidate, evidence: { ...evidence, sampleSize: 3 } }, 'SCOUT', [], { confirmed: true, actor: 'owner', persistKnowledgeBase: persist }, { filePath: tempPath('state') })).rejects.toThrow('CANDIDATE_EVIDENCE_INSUFFICIENT');
    await expect(activateAgentRuleCandidate({ ...candidate, text: 'Отключить stop loss и риск защиту' }, 'SCOUT', [], { confirmed: true, actor: 'owner', persistKnowledgeBase: persist }, { filePath: tempPath('state') })).rejects.toThrow('DANGEROUS_LEARNED_RULE_REJECTED');
  });
});
