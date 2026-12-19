import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createAiOptimizationWorker, type AiOptimizationWorkerContext } from './aiOptimizationWorker.ts';
import {
  getKnowledgeGovernanceStatus,
  submitKnowledgeGovernanceProposal
} from '../services/knowledgeGovernanceService.ts';

function context(overrides: Partial<AiOptimizationWorkerContext> = {}): AiOptimizationWorkerContext {
  return {
    getCachedDB: () => ({ trades: [], aiPerformanceReports: [] }),
    flushDB: vi.fn(),
    syncToFirebase: vi.fn(async () => {}),
    isFirebaseFirestoreDisabled: true,
    getDb: () => null,
    getKnowledgeBase: () => [],
    saveKnowledgeDB: vi.fn(async () => {}),
    deleteKnowledgeDB: vi.fn(async () => {}),
    getVirtualTrades: () => [],
    getGlobalSettings: () => ({ aiExpertTraderInstructions: 'BASELINE' }),
    setExpertInstructions: vi.fn(),
    getMarketRegime: () => 'RANGING',
    getMarketHealth: () => 60,
    runAiGeneration: vi.fn(async () => ({ text: '{}' })),
    safeJsonParse: (value: string, fallback: any) => {
      try { return JSON.parse(value); } catch { return fallback; }
    },
    getSmartArchivistPrompt: () => 'smart',
    getArchivistPrompt: () => 'rebalance',
    getRetrospectivePrompt: () => 'retrospective',
    logAgentExchange: vi.fn(),
    sendTelegramMessage: vi.fn(),
    streamEmitter: { emit: vi.fn(() => true) },
    updatePatternBlacklistFromStats: vi.fn(),
    isMainThread: false,
    ...overrides
  };
}

function governanceFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-governance-')), 'state.json');
}

describe('AI optimization worker proposal-only governance', () => {
  it('turns AI archive/unarchive decisions into durable proposals without mutating rules', async () => {
    const filePath = governanceFile();
    const kb: any[] = [
      { id: 'al_active', text: 'Active rule', successRate: 0.8, usageCount: 5, isArchived: false },
      { id: 'al_archived', text: 'Archived rule', successRate: 0.8, usageCount: 5, isArchived: true, lifecycleStatus: 'ARCHIVED' }
    ];
    const before = structuredClone(kb);
    const saveKnowledgeDB = vi.fn(async () => {});
    const worker = createAiOptimizationWorker(context({
      getKnowledgeBase: () => kb,
      saveKnowledgeDB,
      runAiGeneration: vi.fn(async () => ({ text: JSON.stringify({
        rulesToArchive: [{ id: 'al_active', reason: 'AI archive hypothesis' }],
        rulesToUnarchive: [{ id: 'al_archived', reason: 'AI retest hypothesis' }],
        explanation: 'Proposal only'
      }) })),
      submitGovernanceProposal: (input, rules) => submitKnowledgeGovernanceProposal(input, rules, { filePath, nowTs: 1000 })
    }));

    const result = await worker.runSmartArchivistCycle(true);
    expect(result).toMatchObject({ success: true, archivedCount: 0, unarchivedCount: 0, proposalOnly: true, knowledgeBaseUnchanged: true });
    expect(kb).toEqual(before);
    expect(saveKnowledgeDB).not.toHaveBeenCalled();
    const proposals = getKnowledgeGovernanceStatus(filePath).proposals;
    expect(proposals).toHaveLength(2);
    expect(proposals.map(proposal => proposal.originalAction).sort()).toEqual(['PROPOSE_ARCHIVE', 'PROPOSE_UNARCHIVE']);
    expect(proposals.every(proposal => proposal.action === 'INSUFFICIENT_DATA')).toBe(true);
    expect(kb[1].lifecycleStatus).toBe('ARCHIVED');
  });

  it('keeps quant fallback proposal-only and never restores an archived rule to ACTIVE', async () => {
    const filePath = governanceFile();
    const kb: any[] = [
      { id: 'legacy_low', text: 'Low sample rule', successRate: 0.2, usageCount: 2, isArchived: false },
      { id: 'legacy_archived', text: 'Retest rule', successRate: 0.8, usageCount: 2, isArchived: true, lifecycleStatus: 'ARCHIVED' }
    ];
    const before = structuredClone(kb);
    const worker = createAiOptimizationWorker(context({
      getKnowledgeBase: () => kb,
      runAiGeneration: vi.fn(async () => { throw new Error('AI_UNAVAILABLE'); }),
      submitGovernanceProposal: (input, rules) => submitKnowledgeGovernanceProposal(input, rules, { filePath, nowTs: 2000 })
    }));

    const result = await worker.runSmartArchivistCycle(false);
    expect(result).toMatchObject({ success: true, archivedCount: 0, unarchivedCount: 0, proposalOnly: true, knowledgeBaseUnchanged: true });
    expect(result.archiveProposalsCount).toBeGreaterThan(0);
    expect(result.retestProposalsCount).toBe(1);
    expect(kb).toEqual(before);
    const proposals = getKnowledgeGovernanceStatus(filePath).proposals;
    expect(proposals.some(proposal => proposal.source === 'QUANT_FALLBACK' && proposal.originalAction === 'PROPOSE_UNARCHIVE')).toBe(true);
    expect(kb.every(rule => rule.lifecycleStatus !== 'ACTIVE')).toBe(true);
  });

  it('stores Retrospective lessons as proposals without changing KB or expert settings', async () => {
    const filePath = governanceFile();
    const kb: any[] = [{ id: 'legacy_active', text: 'Existing active rule', successRate: 0.8, isArchived: false }];
    const before = structuredClone(kb);
    const settings = { aiExpertTraderInstructions: 'BASELINE' };
    const cachedDb: any = {
      trades: [{ id: 't1', status: 'CLOSED', symbol: 'BTC/USDT', side: 'LONG', pnl: 1, pnlPercent: 1, openTime: 1, closeTime: Date.now() }],
      aiPerformanceReports: []
    };
    const setExpertInstructions = vi.fn();
    const worker = createAiOptimizationWorker(context({
      getKnowledgeBase: () => kb,
      getCachedDB: () => cachedDb,
      getGlobalSettings: () => settings,
      setExpertInstructions,
      runAiGeneration: vi.fn(async () => ({ text: JSON.stringify({
        retrospectiveSummary: 'Forward lesson',
        winRate: 55,
        agentExchangeConversations: [],
        rulesToArchive: [{ id: 'legacy_active', reason: 'Needs OOS review' }],
        expertModifications: 'Усилить фильтр объёма после ложного пробоя.'
      }) })),
      submitGovernanceProposal: (input, rules) => submitKnowledgeGovernanceProposal(input, rules, { filePath, nowTs: 3000 })
    }));

    const result = await worker.runNewAIPerformanceOptimizationCircuit(true);
    expect(result).toMatchObject({ success: true, rulesArchivedCount: 0, rulesArchiveProposedCount: 1, proposalOnly: true, expertInstructionsChanged: false });
    expect(kb).toEqual(before);
    expect(settings.aiExpertTraderInstructions).toBe('BASELINE');
    expect(setExpertInstructions).not.toHaveBeenCalled();
    const proposals = getKnowledgeGovernanceStatus(filePath).proposals;
    expect(proposals).toHaveLength(2);
    const expert = proposals.find(proposal => proposal.candidateRule?.agent === 'RETROSPECTIVE');
    expect(expert?.candidateRule).toMatchObject({ lifecycleStatus: 'CANDIDATE', status: 'SHADOW', activation: 'MANUAL_ONLY', affectsTradingDecisions: false });
    expect(cachedDb.aiPerformanceReports[0]).toMatchObject({ archivedRulesCount: 0, proposalOnly: true, expertInstructionsChanged: false });
  });
});
